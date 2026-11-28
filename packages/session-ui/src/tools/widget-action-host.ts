import { onCleanup, untrack } from "solid-js"
import { createStore, produce } from "solid-js/store"
import {
  initialWidgetAction,
  transitionWidgetAction,
  widgetActionView,
  type WidgetActionEvent,
  type WidgetActionState,
} from "./widget-action-machine"

export type WidgetActionHost = ReturnType<typeof createWidgetActionHost>

export function createWidgetActionHost(io: {
  sendMessage: (sessionID: string, text: string) => Promise<void>
  openLink: (url: string) => void
}) {
  // The transcript can unmount a button while the session is still admitting its message.
  const [states, setStates] = createStore<Record<string, WidgetActionState | undefined>>({})
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const state = (key: string) => states[key] ?? initialWidgetAction

  onCleanup(() => timers.forEach(clearTimeout))

  const transition = (key: string, event: WidgetActionEvent) => {
    const previous = untrack(() => state(key))
    const next = transitionWidgetAction(previous, event)

    if (next.state !== previous)
      setStates(produce((draft) => {
        if (next.state === initialWidgetAction) delete draft[key]
        else draft[key] = next.state
      }))

    return next.actions
  }

  return {
    view: (key: string) => widgetActionView(state(key)),
    activate(key: string, sessionID: string, clicks: Extract<WidgetActionEvent, { type: "click" }>["clicks"]) {
      const attempt = Symbol()
      const actions = transition(key, { type: "click", attempt, clicks })

      if (!actions) return

      const success = () => transition(key, { type: "succeeded", attempt })
      const fail = (action: string) => transition(key, { type: "failed", attempt, action })

      if (actions.url) {
        try {
          // Opening the link needs the original user gesture even when the click also sends a message.
          io.openLink(actions.url)
        } catch {
          fail("action/openLink")

          return
        }
      }

      const text = actions.text

      if (!text) {
        success()

        return
      }

      const expired = () => {
        timers.delete(timer)
        fail("action/sendMessage")
      }

      const timer = setTimeout(expired, 30_000)
      timers.add(timer)

      const finish = (settle: () => void) => {
        clearTimeout(timer)
        timers.delete(timer)
        settle()
      }

      void Promise.try(() => io.sendMessage(sessionID, text)).then(
        () => finish(success),
        () => finish(() => fail("action/sendMessage")),
      )
    },
  }
}
