import type { ActionInputCard } from "@opencode/schema/action-input-card"
import type { DataContext } from "@a2ui/web_core"
import { SessionMessage } from "@opencode/schema/session-message"
import { Option, Predicate, Schema } from "effect"
import { createSignal, onCleanup, untrack } from "solid-js"
import { cardChangeTimeout } from "./card-change"

export type SubmitInputCard = (input: ActionInputCard.Submit, signal: AbortSignal) => Promise<{ messageID: SessionMessage.ID }>

const readPath = Schema.decodeUnknownOption(Schema.Struct({ "@path": Schema.NonEmptyString }))

export function bindInputFields(bindings: DataContext, fields: readonly string[],
  context: Schema.JsonObject | undefined, saved: Schema.JsonObject | undefined,
  update: (name: string, value: Schema.Json | undefined) => void) {
  const subscriptions = fields.map((name) => {
    const binding = context?.[name]

    if (saved && Object.hasOwn(saved, name)) {
      const path = Option.getOrUndefined(readPath(binding))

      if (path) bindings.set(path["@path"], saved[name])
    }

    const sub = bindings.subscribeDynamicValue<Schema.Json>(binding, (value) => update(name, value))
    update(name, sub.value)

    return sub
  })

  return () => subscriptions.forEach((sub) => sub.unsubscribe())
}

type Attempt = { id: SessionMessage.ID; context: string }

type Receipt = { id: string; context: string }

type State =
  | { type: "idle" }
  | { type: "submitted"; attempt: Receipt }
  | { type: "pending"; attempt: Attempt; accepted?: Receipt }
  | { type: "failed"; attempt: Attempt; message: string; accepted?: Receipt }
  | { type: "disposed" }

type Event =
  | { type: "start"; attempt: Attempt }
  | { type: "restore"; receipt: Receipt }
  | { type: "accepted"; id: SessionMessage.ID }
  | { type: "failed"; id: SessionMessage.ID; message: string }
  | { type: "dispose" }

export function transition(state: State, event: Event): State {
  if (state.type === "disposed") return state

  if (event.type === "dispose") return { type: "disposed" }

  if (event.type === "restore") {
    if (state.type === "pending") return { ...state, accepted: event.receipt }

    return { type: "submitted", attempt: event.receipt }
  }

  if (event.type === "start") {
    const accepted = lastAccepted(state)

    if (state.type === "pending" || accepted?.context === event.attempt.context) return state

    return { type: "pending", attempt: event.attempt, ...(accepted && { accepted }) }
  }

  if (state.type !== "pending" || state.attempt.id !== event.id) return state

  if (state.accepted?.id === event.id) return { type: "submitted", attempt: state.accepted }

  if (event.type === "accepted") return { type: "submitted", attempt: state.attempt }

  return { ...state, type: "failed", message: event.message }
}

function lastAccepted(state: State) {
  if (state.type === "submitted") return state.attempt

  if (state.type === "pending" || state.type === "failed") return state.accepted
}

const fingerprint = (context: Schema.JsonObject, fields: readonly string[]) =>
  JSON.stringify(fields.map((name) => context[name]))

const readMessage = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.NonEmptyString }))

export function createInputCardSubmission(fallback: () => string) {
  const [state, setState] = createSignal<State>({ type: "idle" })
  const dispatch = (event: Event) => setState((current) => transition(current, event))
  let controller: AbortController | undefined

  const enabled = (context: Schema.JsonObject, fields: readonly string[]) =>
    fields.every((field) => {
      const value = context[field]

      return value != null && (!Predicate.isString(value) || !!value.trim())
    }) && state().type !== "pending" && state().type !== "disposed" && fingerprint(context, fields) !== lastAccepted(state())?.context

  const send = (input: Omit<ActionInputCard.Submit, "submissionID">, submit: SubmitInputCard, fields: readonly string[]) => {
    if (!enabled(input.action.context, fields)) return
    const previous = state()
    const context = fingerprint(input.action.context, fields)

    const id = previous.type === "failed" && previous.attempt.context === context
      ? previous.attempt.id
      : SessionMessage.ID.create()

    const next = dispatch({ type: "start", attempt: { id, context } })

    if (next === previous) return

    controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(cardChangeTimeout)])

    return Promise.resolve().then(() => submit({ ...input, submissionID: id }, signal)).then(
      () => dispatch({ type: "accepted", id }),
      (cause: unknown) => dispatch({
        type: "failed", id, message: Option.getOrUndefined(readMessage(cause))?.message ?? fallback(),
      }),
    )
  }

  onCleanup(() => {
    dispatch({ type: "dispose" })
    controller?.abort()
  })

  return {
    send,
    restore: (id: string, values: Schema.JsonObject, fields: readonly string[], draft: Schema.JsonObject) => {
      const current = untrack(state)
      const previous = lastAccepted(current)

      if (previous?.id === id) return false
      dispatch({ type: "restore", receipt: { id, context: fingerprint(values, fields) } })

      return current.type !== "pending" && current.type !== "disposed" &&
        (previous ? fingerprint(draft, fields) === previous.context : !fields.some((name) => draft[name] != null && draft[name] !== ""))
    },
    enabled,
    error: () => {
      const current = state()

      return current.type === "failed" ? current.message : undefined
    },
  }
}
