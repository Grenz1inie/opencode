export type Revision = { revision: string }

type Bound<T> = { target: T; readAttempt?: symbol }

export type State<R extends Revision, T> =
  | { status: "absent" }
  | (Bound<T> & { status: "loading" })
  | (Bound<T> & { status: "ready"; result: R | null; error?: string })
  | (Bound<T> & { status: "changing"; changeAttempt: symbol; result: R | null })

export type Event<R extends Revision, T> =
  | { type: "bind"; target: T | undefined }
  | { type: "read.start"; target: T; attempt: symbol }
  | { type: "read"; target: T; attempt: symbol; result: R | null; error?: string }
  | { type: "start"; target: T; attempt: symbol }
  | { type: "settled"; target: T; attempt: symbol; result?: R | null; baseRevision?: string; error?: string }
  | { type: "invalid"; target: T; error: string }

export const initial = { status: "absent" } as const

export function transition<R extends Revision, T>(state: State<R, T>, event: Event<R, T>): State<R, T> {
  if (event.type === "bind") return event.target ? { status: "loading", target: event.target } : initial

  if (state.status === "absent" || state.target !== event.target) return state

  switch (event.type) {
    case "read.start":
      return { ...state, readAttempt: event.attempt }
    case "read": {
      if (state.readAttempt !== event.attempt) return state

      const result = event.result ?? (state.status === "loading" ? null : state.result)

      if (state.status === "changing") return { ...state, readAttempt: undefined, result }

      return { status: "ready", target: state.target, result, error: event.error }
    }

    case "invalid":
      return state.status === "ready" ? { ...state, error: event.error } : state
    case "start":
      if (state.status !== "ready" || state.readAttempt !== undefined) return state

      return { status: "changing", target: state.target, result: state.result, changeAttempt: event.attempt }
    case "settled":
      if (state.status !== "changing" || state.changeAttempt !== event.attempt) return state

      return {
        status: "ready",
        target: state.target,
        result: state.result?.revision === event.baseRevision ? (event.result ?? state.result) : state.result,
        readAttempt: state.readAttempt,
        error: event.error,
      }
  }
}

export function presentation<R extends Revision, T>(state: State<R, T>) {
  return {
    available: state.status === "ready" || state.status === "changing",
    busy: state.status === "changing" || (state.status === "ready" && state.readAttempt !== undefined),
    result: "result" in state ? state.result : null,
    error: state.status === "ready" ? state.error : undefined,
  }
}
