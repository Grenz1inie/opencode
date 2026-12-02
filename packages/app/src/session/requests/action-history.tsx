import type { FormInfo, SessionMessageInfo } from "@opencode/client/promise"
import { ActionFormHistory } from "@opencode/schema/action-form-history"
import type { ActionFollowup } from "@opencode/schema/action-followup"
import { ActionInteraction } from "@opencode/schema/action-interaction"
import { SessionID } from "@opencode/schema/session-id"
import { ActionResult } from "@opencode/session-ui/action-result"
import { Button } from "@opencode/ui/button"
import { uuid } from "@opencode/util/uuid"
import { Option, Schema } from "effect"
import { createMemo, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { useData } from "@/runtime/server/current"
import { showToast } from "@/shell/notifications/toast"
import { latestInput, transitionReplayEditor, type HistoryEntryData, type ReplayEditor } from "./action-history-machine"
import { SessionElicitationDock, SubmittedElicitationFields } from "./session-elicitation-dock"

const read = Schema.decodeUnknownOption(ActionInteraction.Info)

const sameCard = (a: ActionFollowup.Card, b: ActionFollowup.Card) =>
  a.sessionID === b.sessionID && a.messageID === b.messageID && a.callID === b.callID

function actionEntries(messages: SessionMessageInfo[]) {
  return messages.flatMap((message): HistoryEntryData[] => {
    const raw = message.metadata?.actionInteraction
    if (!raw || (message.type !== "user" && message.type !== "system")) return []
    const info = Option.getOrUndefined(read(raw))
    return info ? [{ id: message.id, info, ...(message.type === "user" && { text: message.text }) }] : []
  })
}

export function actionHistoryHost(viewingSessionID: () => string | undefined, messages: () => SessionMessageInfo[], navigate: (sessionID: string) => void) {
  const entries = createMemo(() => actionEntries(messages()))
  const byID = createMemo(() => new Map(entries().map((entry) => [entry.id, entry])))
  const forms = createMemo(
    () => new Set<string>(entries().flatMap(({ info }) => (info.kind === "form" && info.form ? [info.form.id] : []))),
  )
  return {
    hasForm: (id: string) => forms().has(id),
    latestInput: (card: ActionFollowup.Card, revision: string, fields: readonly string[]) => latestInput(entries(), card, revision, fields),
    hasResult: (card: ActionFollowup.Card) =>
      entries().some(({ info }) => info.kind === "result" && sameCard(info.card ?? info.source, card)),
    render: (id: string) => (
      <Show when={byID().get(id)}>
        {(entry) => <HistoryEntry sessionID={viewingSessionID()} entry={entry()} entries={entries()} navigate={navigate} />}
      </Show>
    ),
  }
}

function HistoryEntry(props: { sessionID?: string; entry: HistoryEntryData; entries: HistoryEntryData[]; navigate: (sessionID: string) => void }) {
  const language = useLanguage()
  const sdk = useServerSDK()
  const data = useData()
  const info = () => props.entry.info
  const card = () => info().card ?? info().source
  const owns = () => !!props.sessionID && info().source.sessionID === props.sessionID &&
    card().sessionID === props.sessionID && (!info().form || info().form?.sessionID === props.sessionID)
  const sessionID = () => props.sessionID!
  const location = () => data.session.get(sessionID())?.location
  const form = createMemo(() => {
    const saved = info().form
    if (!saved) return
    return {
      id: saved.id,
      sessionID: sessionID(),
      title: saved.title,
      fields: [...saved.fields] as FormInfo["fields"],
      metadata: { kind: "action", ...saved.metadata },
    } as FormInfo
  })
  const related = createMemo(() => {
    const here = props.entries.findIndex((entry) => entry.id === props.entry.id)
    const before = props.entries.slice(0, here).filter((entry) => sameCard(entry.info.source, info().source))
    const attempt = before.filter((entry) => entry.info.attemptID === info().attemptID)
    return {
      form: before.findLast(
        (entry) =>
          entry.info.kind === "form" &&
          (entry.info.form?.id === info().form?.id || (!info().form && entry.info.attemptID === info().attemptID)),
      ),
      submission: attempt.findLast(({ info }) => ["submit", "confirm", "retry"].includes(info.kind)),
      selection: attempt.findLast(({ info }) => info.kind === "select"),
      quote: before.findLast((entry) => entry.info.kind === "result" && entry.info.attemptID === info().revision),
    }
  })
  const pending = createMemo(
    () => owns() && info().kind === "form" && data.session.form.list(sessionID())?.find((request) => request.id === form()?.id),
  )
  const answered = createMemo(() =>
    props.entries.some(
      ({ info: item }) => item.kind !== "form" && item.form?.id === form()?.id && item.form !== undefined,
    ),
  )
  const [editor, setEditor] = createSignal<ReplayEditor>({ type: "initial" })
  const dispatch = (event: Parameters<typeof transitionReplayEditor>[1]) =>
    setEditor((state) => transitionReplayEditor(state, event))
  onCleanup(() => {
    const state = editor()
    if (state.type === "opening") state.controller.abort()
  })
  async function open(fork: boolean) {
    const saved = info().form
    if (!owns() || !saved || editor().type === "opening" || editor().type === "editing") return
    const controller = new AbortController()
    dispatch({ type: "open", controller })
    try {
      const opened = await sdk.api.rpc(ActionFormHistory.Definition).open(
        {
          sessionID: SessionID.make(sessionID()),
          formID: saved.id,
          fork,
        },
        { location: location(), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]) },
      )
      if (controller.signal.aborted) return
      if (fork) {
        dispatch({ type: "opened", controller })
        props.navigate(opened.sessionID)
        return
      }
      dispatch({ type: "opened", controller, value: opened })
    } catch (error) {
      if (controller.signal.aborted) return
      dispatch({ type: "opened", controller })
      showToast({ title: language.t("common.requestFailed"), description: String(error) })
    }
  }
  const replay = createMemo(() => {
    if (!owns()) return
    const state = editor()
    if (state.type === "editing") return state.value
    const saved = info().form
    if (info().kind === "form" && saved?.metadata?.replay === true && !answered() && state.type === "initial")
      return { sessionID: SessionID.make(sessionID()), formID: saved.id, form: { ...saved, known: info().known ?? {} } }
  })
  const known = () => Object.entries(replay()?.form.known ?? info().known ?? {})
  const operation = () => language.t(`session.actionHistory.${info().kind}`)
  const title = () => form()?.title ?? info().label ?? operation()

  return (
    <section aria-label={title()} class="flex min-w-0 flex-col gap-2 py-2 text-13-regular">
      <details open>
        <summary class="cursor-pointer font-medium">{title()}</summary>
        <Show when={info().kind !== "form" && info().kind !== "result" && title() !== operation()}>
          <span>{operation()}</span>
        </Show>
        <Show when={!pending() && !replay() && typeof form()?.metadata?.message === "string"}>
          <p>{String(form()?.metadata?.message)}</p>
        </Show>
        <Show when={known().length}>
          <dl class="flex flex-wrap gap-x-4">
            <For each={known()}>
              {([key, value]) => (
                <div>
                  <dt class="text-v2-text-text-muted">{key}</dt>
                  <dd>{typeof value === "string" ? value : JSON.stringify(value)}</dd>
                </div>
              )}
            </For>
          </dl>
        </Show>
        <For each={info().details}>{(detail) => <div>{detail}</div>}</For>
        <Switch>
          <Match when={pending()} keyed>
            {(request) => <SessionElicitationDock request={request} />}
          </Match>
          <Match when={replay()} keyed>
            {(opened) => {
              let last: { key: string; submissionID: string } | undefined
              const request: FormInfo = {
                ...form()!,
                id: opened.formID,
                sessionID: opened.sessionID,
                title: opened.form.title,
                fields: [...opened.form.fields] as FormInfo["fields"],
              }
              return (
                <SessionElicitationDock
                  request={request}
                  forms={{
                    reply: async ({ answer }) => {
                      if (!owns() || opened.sessionID !== props.sessionID) throw new Error(language.t("common.requestFailed"))
                      const key = JSON.stringify(answer)
                      if (last?.key !== key) last = { key, submissionID: uuid() }
                      await sdk.api.rpc(ActionFormHistory.Definition).submit(
                        {
                          sessionID: opened.sessionID,
                          formID: opened.formID,
                          submissionID: last.submissionID,
                          answer,
                        },
                        { location: location() },
                      )
                      dispatch({ type: "close" })
                    },
                    cancel: async () => {
                      dispatch({ type: "close" })
                    },
                  }}
                />
              )
            }}
          </Match>
          <Match when={form()}>
            {(saved) => (
              <Show
                when={
                  info().kind !== "confirm" && info().kind !== "cancel" && saved().metadata?.operation !== "confirm"
                }
              >
                <SubmittedElicitationFields form={saved()} answer={info().answer ?? {}} />
              </Show>
            )}
          </Match>
          <Match when={info().kind === "result"}>
            <ActionResult
              tool=""
              status={info().status === "failed" ? "error" : info().status}
              metadata={{ actionOutput: info().output, actionFollowup: owns() }}
              sessionID={card().sessionID}
              messageID={card().messageID}
              callID={card().callID}
              readOnly={!owns()}
              frozenRevision={info().attemptID}
            />
          </Match>
        </Switch>
        <Show
          when={
            owns() && info().kind === "form" && info().reusable && (answered() || form()?.metadata?.replay === true) && !replay()
          }
        >
          <div class="flex gap-2">
            <Button size="small" disabled={editor().type === "opening"} onClick={() => open(false)}>
              {language.t("session.actionHistory.refill")}
            </Button>
            <Button size="small" disabled={editor().type === "opening"} onClick={() => open(true)}>
              {language.t("session.actionHistory.fork")}
            </Button>
          </div>
        </Show>
        <nav class="flex flex-wrap gap-x-3 underline">
          <Show when={related().form}>
            {(entry) => <a href={`#message-${entry().id}`}>{language.t("session.actionHistory.source")}</a>}
          </Show>
          <Show when={info().kind === "result" && related().submission}>
            {(entry) => <a href={`#message-${entry().id}`}>{language.t("session.actionHistory.submission")}</a>}
          </Show>
          <Show when={related().selection}>
            {(entry) => <a href={`#message-${entry().id}`}>{language.t("session.actionHistory.selection")}</a>}
          </Show>
          <Show when={related().quote}>
            {(entry) => <a href={`#message-${entry().id}`}>{language.t("session.actionHistory.quote")}</a>}
          </Show>
        </nav>
      </details>
    </section>
  )
}
