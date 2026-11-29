import type { ActionFollowup } from "@opencode/schema/action-followup"
import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { initial, presentation, transition, type Event, type Revision, type State } from "./card-change-machine"

export type CardChangeHost<R extends Revision, O> = {
  get: (input: ActionFollowup.Card, signal: AbortSignal) => Promise<R | null>
  change: (input: { card: ActionFollowup.Card; revision: string; operation: O }, signal: AbortSignal) => Promise<R | null>
  listen: (card: ActionFollowup.Card, receive: (event: { card: ActionFollowup.Card; result: R }) => void, refresh: () => void) => VoidFunction
}

type Target<R extends Revision, O> = { card: ActionFollowup.Card; host: CardChangeHost<R, O> }

function sameCard(left: ActionFollowup.Card, right: ActionFollowup.Card) {
  return left.sessionID === right.sessionID && left.messageID === right.messageID && left.callID === right.callID
}

export function createCardChange<R extends Revision, O, T extends Target<R, O>>(
  card: () => T | undefined,
  allowed: (target: T, result: R | null, operation: O) => boolean,
  unavailable: (cause?: unknown) => string,
) {
  const [state, setState] = createSignal<State<R, T>>(initial)
  const dispatch = (event: Event<R, T>) => setState((current) => transition(current, event))
  let activeRead: AbortController | undefined

  const read = (target: T) => {
    const current = state()

    if (current.status === "absent" || current.target !== target) return

    activeRead?.abort()

    const controller = new AbortController()
    const attempt = Symbol()

    activeRead = controller
    dispatch({ type: "read.start", target, attempt })

    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])

    void Promise.try(() => target.host.get(target.card, signal)).then(
      (result) => {
        if (!controller.signal.aborted) dispatch({ type: "read", target, attempt, result })
      },
      (error) => {
        if (!controller.signal.aborted)
          dispatch({ type: "read", target, attempt, result: null, error: unavailable(error) })
      },
    )
  }

  createEffect(on(card, (target) => {
    dispatch({ type: "bind", target })

    if (!target) return

    const stop = target.host.listen(target.card, (event) => {
      if (sameCard(event.card, target.card)) read(target)
    }, () => read(target))

    onCleanup(() => {
      activeRead?.abort()
      stop()
      dispatch({ type: "bind", target: undefined })
    })
    read(target)
  }))

  const run = (operation: O | undefined) => {
    const previous = state()

    if (previous.status !== "ready" || presentation(previous).busy) return

    const target = previous.target

    if (operation === undefined || !allowed(target, previous.result, operation)) {
      dispatch({ type: "invalid", target, error: unavailable() })

      return
    }

    const attempt = Symbol()

    dispatch({ type: "start", target, attempt })
    void Promise.try(() =>
      target.host.change(
        { card: target.card, operation, revision: previous.result?.revision ?? target.card.callID },
        AbortSignal.timeout(300_000),
      ),
    ).then(
      (result) => {
        // Reconcile with storage in case another tab saved a later revision.
        if (result) read(target)

        dispatch({ type: "settled", target, attempt, result, baseRevision: previous.result?.revision })
      },
      (error) => dispatch({ type: "settled", target, attempt, error: unavailable(error) }),
    )
  }

  return { view: createMemo(() => presentation(state())), run }
}
