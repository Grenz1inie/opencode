import type { ActionInputCard } from "@opencode/schema/action-input-card"
import { SessionMessage } from "@opencode/schema/session-message"
import { Option, Schema } from "effect"
import { createSignal, onCleanup } from "solid-js"
import { cardChangeTimeout } from "./card-change"

export type SubmitInputCard = (input: ActionInputCard.Submit, signal: AbortSignal) => Promise<{ messageID: SessionMessage.ID }>

type Attempt = { id: SessionMessage.ID; context: string }

type State =
  | { type: "idle" }
  | { type: "pending" | "submitted"; attempt: Attempt }
  | { type: "failed"; attempt: Attempt; message: string }
  | { type: "disposed" }

type Event =
  | { type: "start"; attempt: Attempt }
  | { type: "accepted"; id: SessionMessage.ID }
  | { type: "failed"; id: SessionMessage.ID; message: string }
  | { type: "reopen" }
  | { type: "dispose" }

export function transition(state: State, event: Event): State {
  if (state.type === "disposed") return state

  if (event.type === "dispose") return { type: "disposed" }

  if (event.type === "reopen") return state.type === "submitted" ? { type: "idle" } : state

  if (event.type === "start") {
    if (state.type === "pending" || state.type === "submitted") return state

    return { type: "pending", attempt: event.attempt }
  }

  if (state.type !== "pending" || state.attempt.id !== event.id) return state

  if (event.type === "accepted") return { type: "submitted", attempt: state.attempt }

  return { type: "failed", attempt: state.attempt, message: event.message }
}

const readMessage = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.NonEmptyString }))

export function createInputCardSubmission(fallback: () => string) {
  const [state, setState] = createSignal<State>({ type: "idle" })
  const dispatch = (event: Event) => setState((current) => transition(current, event))
  let controller: AbortController | undefined

  const send = (input: Omit<ActionInputCard.Submit, "submissionID">, submit: SubmitInputCard) => {
    const previous = state()
    const context = JSON.stringify(input.action.context)

    const id = previous.type === "failed" && previous.attempt.context === context
      ? previous.attempt.id
      : SessionMessage.ID.create()

    const next = dispatch({ type: "start", attempt: { id, context } })

    if (next === previous) return

    controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(cardChangeTimeout)])
    void Promise.resolve().then(() => submit({ ...input, submissionID: id }, signal)).then(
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
    reopen: () => dispatch({ type: "reopen" }),
    submitted: () => state().type === "submitted",
    pending: () => state().type === "pending",
    enabled: () => state().type === "idle" || state().type === "failed",
    error: () => {
      const current = state()

      return current.type === "failed" ? current.message : undefined
    },
  }
}
