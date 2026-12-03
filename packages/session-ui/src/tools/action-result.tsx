import { ActionOutput, type Widget } from "@opencode/action-ui"
import { FlightAction } from "@opencode/flight-action"
import type { ActionFollowup } from "@opencode/schema/action-followup"
import { ActionInputCard } from "@opencode/schema/action-input-card"
import type { ActionPresentation } from "@opencode/schema/action-presentation"
import { Button } from "@opencode/ui/button"
import { useI18n } from "@opencode/ui/context/i18n"
import { Loader } from "@opencode/ui/loader"
import { Option, Schema } from "effect"
import { createMemo, createResource, createSignal, ErrorBoundary, For, Match, onCleanup, Show, Suspense, Switch,
  type ComponentProps, type JSX } from "solid-js"
import { Dynamic } from "solid-js/web"
import { useData } from "../context"
import type ActionA2uiWidget from "./action-a2ui-widget"
import type { AgentFunctionMessage, A2uiFollowup } from "./action-a2ui-widget"
import { actionResultSelections } from "./action-result-state"
import { ActionWidget, renderActionWidget } from "./action-widget"
import { createCardChange, type CardChangeHost } from "./card-change"
import { FlightFailure, FlightWidget } from "./flight-widget"
import type { ToolProps } from "./tool-renderer"

const presentation = Schema.decodeUnknownOption(ActionOutput.Presentation)

const readInputCard = Schema.decodeUnknownOption(ActionOutput.InputCard)

const readInputCardSource = Schema.decodeUnknownOption(ActionInputCard.Submit.fields.card)

const readDiagnostic = Schema.decodeUnknownOption(ActionOutput.Diagnostic)

const readPresentationView = Schema.decodeUnknownOption(ActionOutput.View)

const legacyView = Schema.decodeUnknownOption(FlightAction.View)

const readFlightFailure = Schema.decodeUnknownOption(FlightAction.Input)

const readFollowupError = Schema.decodeUnknownOption(
  Schema.Union([Schema.Struct({ type: Schema.String }), Schema.Struct({ code: Schema.String })]),
)

const errorCode = (cause: unknown) => {
  const error = Option.getOrUndefined(readFollowupError(cause))

  if (error) return "type" in error ? error.type : error.code
}

type FollowupOperation = { operation: string } | {
  message: AgentFunctionMessage
  reply: ReturnType<typeof Promise.withResolvers<ActionFollowup.FunctionResponse>>
}

type FollowupCard = {
  card: ActionFollowup.Card
  host: CardChangeHost<ActionFollowup.Result, FollowupOperation>
}

type ResultProps = Pick<ToolProps, "tool" | "status" | "metadata" | "sessionID" | "messageID" | "callID"> & {
  frozenRevision?: string
  readOnly?: boolean
}

export function ActionResult(props: ResultProps) {
  const selections = createMemo(() => actionResultSelections(props.metadata))

  return (
    <For each={selections()} fallback={<ResultCard {...props} />}>
      {(selection) => <ResultCard {...props} selection={selection} />}
    </For>
  )
}

function ResultCard(props: ResultProps & { selection?: ActionOutput.Selection }) {
  const i18n = useI18n()
  const data = useData()

  const initial = createMemo(() => {
    const selected = props.selection

    return selected
      ? ActionOutput.selectedPresentation(selected)
      : Option.getOrUndefined(presentation(props.metadata.actionOutput))
  })

  const source = createMemo(() => {
    const sessionID = props.sessionID ?? data.sessionID
    const { messageID, callID } = props.selection?.origin ?? props

    if (sessionID && messageID && callID) return { sessionID, messageID, callID }
  })

  const inputCard = createMemo(() => {
    const submit = data.submitInputCard

    if (props.readOnly || props.frozenRevision || props.status !== "completed" || !submit) return

    const saved = Option.getOrUndefined(readInputCard(props.metadata.actionInputCard))
    const card = Option.getOrUndefined(readInputCardSource(source()))

    if (saved && card) {
      return {
        card, revision: saved.revision, event: saved.event, fields: saved.fields, submit,
        saved: data.actionHistory?.latestInput?.(card, saved.revision, saved.fields),
      }
    }
  })

  const draftPrompt = createMemo(() => {
    const sessionID = props.sessionID ?? data.sessionID
    const insert = data.draftWidgetPrompt

    if (sessionID && insert && props.status === "completed" && !props.readOnly)
      return (text: string) => insert(sessionID, text)
  })

  const legacy = createMemo(() =>
    props.tool === FlightAction.definition.name && !Object.hasOwn(props.metadata, "actionOutput")
      ? Option.getOrUndefined(legacyView(props.metadata.flightAction))
      : undefined,
  )

  const flightFailure = createMemo(() =>
    props.tool === FlightAction.definition.name && props.status === "error"
      ? Option.getOrUndefined(readFlightFailure(props.metadata.flightFailure))
      : undefined,
  )

  const followupCard = createMemo<FollowupCard | undefined>(() => {
    const host = data.actionFollowup
    const card = source()
    const follows = props.selection?.origin.followup ?? (props.metadata.actionFollowup === true)

    if (props.readOnly || !host || !card || !follows || (!props.frozenRevision && data.actionHistory?.hasResult(card))) return

    return {
      card,
      host: {
        ...host,
        change: (input, signal) => {
          const operation = input.operation

          if ("operation" in operation) return host.change({ ...input, operation: operation.operation }, signal)

          return host.callAgentFunction({ ...operation.message, card: input.card, revision: input.revision }, signal)
            .then((response) => {
              const answer = response.agentFunctionResponse

              if (answer.functionCallId !== operation.message.callAgentFunction.functionCallId)
                throw new Error("Action function response does not match its request")

              operation.reply.resolve(response)

              if ("error" in answer)
                throw Object.assign(new Error(answer.error.message), { code: answer.error.code })

              return answer.value
            })
            .catch((error) => {
              operation.reply.reject(error)
              throw error
            })
        },
      },
    }
  })

  const followup = createCardChange<ActionFollowup.Result, FollowupOperation, FollowupCard>(
    followupCard,
    (_, result, operation) => {
      if (!result || (props.frozenRevision && result.revision !== props.frozenRevision)) return false

      if ("operation" in operation)
        return result.operations.some(({ id, recordIDs }) => id === operation.operation && !recordIDs)

      const { recordID, callAgentFunction: call } = operation.message

      return result.operations.some(({ id, recordIDs }) =>
        id === call.callFunction.args?.operation &&
        (recordIDs === undefined ? recordID === undefined : recordID !== undefined && recordIDs.includes(recordID)),
      )
    },
    (cause) => {
      switch (errorCode(cause)) {
        case "Conflict": return i18n.t("ui.actionOutput.followupConflict")
        case "ConditionFailed": return i18n.t("ui.actionOutput.followupCondition")
        case "PermissionDenied": return i18n.t("ui.actionOutput.followupPermission")
        default: return i18n.t("ui.actionOutput.followupUnavailable")
      }
    },
  )

  const controls = createMemo<A2uiFollowup | undefined>(() => {
    const state = followup.view()

    if (!data.flag("action_ui") || !state.available || !state.result ||
      (props.frozenRevision && state.result.revision !== props.frozenRevision)) return

    return {
      operations: state.result.operations,
      busy: state.busy,
      run: (operation) => followup.run({ operation }),
      callAgentFunction: (message) => {
        const reply = Promise.withResolvers<ActionFollowup.FunctionResponse>()

        if (!followup.run({ message, reply })) throw new Error("Action operation is unavailable")

        return reply.promise
      },
    }
  })

  const revision = createMemo(() => {
    const value = followup.view().result

    return !props.frozenRevision && value && value.revision !== source()?.callID ? value : undefined
  })

  const status = () => {
    const revised = revision()

    return revised ? revised.status === "failed" ? "error" : revised.status : props.status
  }

  const result = createMemo<ActionOutput.Presentation | undefined>(() => {
    const updated = revision()

    if (updated) {
      const answer = Option.getOrUndefined(presentation(updated.output))
      const selected = props.selection

      return answer && selected?.renderer && selected.renderer.widget === answer.view?.id
        ? ActionOutput.selectedPresentation({ ...selected, result: answer })
        : answer
    }

    return initial()
  })

  const interaction = createMemo(() => {
    const resource = result()?.view?.id
    const card = source()
    const host = data.widgetActions

    if (!props.readOnly && data.flag("action_ui") && resource && card && host)
      return { resource, sessionID: card.sessionID, host, cardKey: JSON.stringify([card.sessionID, card.messageID, card.callID, resource]) }
  })

  const widget = createMemo(() => {
    const item = result()

    return item
      ? renderActionWidget(item.widget, item.outputs, props.tool, i18n.t("ui.flightAction.empty"), item.view)
      : undefined
  })

  const collection = createMemo(() => {
    const template = widget()?.a2ui?.template

    if (template?.records) return { template, records: new Map(template.records.map((record) => [record.id, record])) }
  })

  const operations = createMemo(() => {
    const view = widget()
    const items = controls()?.operations.filter(({ recordIDs }) => recordIDs === undefined)

    if (!items?.length) return items

    if (view?.a2ui) {
      const { body } = view.a2ui.template

      return items.filter(({ id }) => !body.some((component) => {
        if (component.component !== "Button") return false

        const action = component.action

        return ("event" in action ? action.event.name : action.functionCall.args.operation) === id
      }))
    }

    const tree = view?.tree

    if (!tree) return items

    const bound = new Set<string>()

    function visit(node: Widget.Rendered) {
      if (node.followup) bound.add(node.followup)
      node.children.forEach(visit)
    }

    visit(tree)

    return items.filter(({ id }) => !bound.has(id))
  })

  const widgetLabel = () => widget()?.title ?? i18n.t(widget()?.label ?? "ui.actionOutput.completed")

  const reported = createMemo(() => {
    const revised = revision()
    const diagnostic = Option.getOrUndefined(readDiagnostic(revised ? revised.diagnostic : props.metadata.actionDiagnostic))

    return diagnostic && i18n.t(`ui.actionOutput.diagnostic.${diagnostic.stage}`, { path: diagnostic.path })
  })

  const visible = createMemo(() => {
    const rejected = widget()?.rejectedOutput

    return Object.entries(result()?.outputs ?? {}).filter(([name]) => name !== rejected)
  })

  const output = createMemo(() => visible().length ? JSON.stringify(Object.fromEntries(visible()), null, 2) : undefined)

  const details = createMemo(() => {
    if (result()?.presentations) return

    const selected = props.selection

    if (!selected || !(widget()?.a2ui || widget()?.tree)) return output()

    if (selected.choice) return
    const rendered = selected.renderer?.output

    if (!rendered) return output()
    const extra = visible().filter(([name]) => name !== rendered)

    return extra.length ? JSON.stringify(Object.fromEntries(extra), null, 2) : undefined
  })

  const empty = createMemo(() => {
    if (result()?.presentations) return false

    const batch = collection()

    if (batch) return batch.records.size === 0
    const lists = visible().flatMap(([, value]) => Array.isArray(value) ? [value] : [])

    return lists.length > 0 && lists.every((items) => items.length === 0)
  })

  const diagnostic = createMemo(() => {
    const message = reported()

    if (message) return message

    const path = Object.hasOwn(props.metadata, "actionOutput") && !result()
      ? "$.metadata.actionOutput"
      : widget()?.diagnostic

    return path && i18n.t("ui.actionOutput.invalid", { path })
  })

  return (
    <Show when={props.frozenRevision || props.selection?.choice || !source() || !data.actionHistory?.hasResult(source()!)}>
    <div data-component="action-result">
      <Switch>
        <Match when={status() === "streaming" || status() === "running"}>
          <span role="status">{i18n.t("ui.actionOutput.pending")}</span>
        </Match>
        <Match when={status() === "unconfirmed"}>
          <span role="status">{i18n.t("ui.actionOutput.followupUnconfirmed")}</span>
        </Match>
        <Match when={!revision() && flightFailure()}>
          {(input) => <FlightFailure input={input()} />}
        </Match>
        <Match when={status() !== "completed"}>
          <Show when={reported()} fallback={<span role="status">{i18n.t(props.frozenRevision ? "ui.actionOutput.historyFailed" : "ui.actionOutput.failed")}</span>}>
            {(message) => (
              <>
                <p role="alert">{message()}</p>
                <Show when={output()}>{(text) => <OutputText text={text()} />}</Show>
              </>
            )}
          </Show>
        </Match>
        <Match when={true}>
          <Switch fallback={
            <Show when={!diagnostic() && !empty()}>
              <span role="status">{i18n.t("ui.actionOutput.completed")}</span>
            </Show>
          }>
            <Match when={result()?.presentations}>
              {(named) => (
                <div class="flex flex-col gap-2">
                  <For each={named()}>
                    {(item) => (
                      <PresentationSlot item={item} card={props.readOnly ? undefined : source()}>
                        {(saved) => {
                          const view = renderActionWidget(undefined, result()!.outputs, undefined, undefined, saved)

                          if (view.a2ui) {
                            const a2ui = view.a2ui

                            return a2ui.template.records ? (
                              <For each={a2ui.template.records}>
                                {(record) => <A2uiCard template={a2ui.template} attributes={record.attributes}
                                  recordID={record.id} followup={controls()} draftPrompt={draftPrompt()} />}
                              </For>
                            ) : <A2uiCard template={a2ui.template} attributes={a2ui.attributes}
                              followup={controls()} draftPrompt={draftPrompt()} />
                          }

                          if (view.tree) return <ActionWidget tree={view.tree} showInactiveActions followup={controls()}
                            label={view.title ?? item.name} />

                          return <p role="status">{i18n.t("ui.actionOutput.invalid", { path: view.diagnostic ?? item.name })}</p>
                        }}
                      </PresentationSlot>
                    )}
                  </For>
                </div>
              )}
            </Match>
            <Match when={collection()}>
              {(batch) => (
                <div class="flex flex-col gap-2">
                  <For each={Array.from(batch().records.keys())}>
                    {(id) => (
                      <Show when={batch().records.get(id)}>
                        {(record) => (
                          <A2uiCard
                            template={batch().template}
                            attributes={record().attributes}
                            recordID={id}
                            followup={controls()}
                            draftPrompt={draftPrompt()}
                          />
                        )}
                      </Show>
                    )}
                  </For>
                </div>
              )}
            </Match>
            <Match when={widget()?.a2ui} keyed>
              {(a2ui) => (
                <A2uiCard
                  template={a2ui.template}
                  attributes={a2ui.attributes}
                  followup={controls()}
                  inputCard={inputCard()}
                  draftPrompt={draftPrompt()}
                />
              )}
            </Match>
            <Match when={widget()?.tree}>
              {(tree) => (
                <ActionWidget
                  tree={tree()}
                  label={widgetLabel()}
                  followup={controls()}
                  interaction={interaction()}
                  showInactiveActions={result()?.view !== undefined}
                />
              )}
            </Match>
            <Match when={legacy()}>
              {(flight) => <FlightWidget view={flight()} label={i18n.t("ui.flightAction.results")} />}
            </Match>
          </Switch>
          <Show when={empty() && !diagnostic()}>
            <span role="status">{i18n.t("ui.actionOutput.empty")}</span>
          </Show>
          <Show
            when={diagnostic()}
            fallback={
              <Show when={details()}>
                {(text) => (
                  <details>
                    <summary>{i18n.t("ui.actionOutput.details")}</summary>
                    <OutputText text={text()} />
                  </details>
                )}
              </Show>
            }
          >
            {(message) => (
              <>
                <p role="status">{message()}</p>
                <Show when={output()}>{(text) => <OutputText text={text()} />}</Show>
              </>
            )}
          </Show>
        </Match>
      </Switch>
      <Show when={operations()?.length}>
        <div data-component="action-followup-controls" class="flex flex-wrap items-center gap-2">
          <For each={operations()}>
            {(operation) => (
              <Button
                type="button"
                size="small"
                variant="outline"
                disabled={followup.view().busy}
                onClick={() => followup.run({ operation: operation.id })}
              >
                {operation.label}
              </Button>
            )}
          </For>
          <Show when={followup.view().busy}><Loader /></Show>
        </div>
      </Show>
      <Show when={(!props.frozenRevision || followup.view().result) && followup.view().error}>{(message) => <p role="alert">{message()}</p>}</Show>
    </div>
    </Show>
  )
}

function PresentationSlot(props: {
  item: ActionOutput.NamedPresentation
  card?: ActionFollowup.Card
  children: (view: ActionOutput.View) => JSX.Element
}) {
  const i18n = useI18n()
  const data = useData()
  const controller = new AbortController()
  const [busy, setBusy] = createSignal(false)

  const input = (): ActionPresentation.Input | undefined =>
    props.card && "diagnostic" in props.item && data.actionFollowup?.presentation
      ? { card: props.card, resultId: props.item.resultId }
      : undefined

  onCleanup(() => controller.abort())

  const query = async (input: ActionPresentation.Input, recover: boolean) =>
    data.actionFollowup?.presentation?.(input, recover, controller.signal)
      .then((view) => Option.getOrUndefined(readPresentationView(view)), () => undefined)

  const [restored, { mutate }] = createResource(input, (input) => query(input, false))
  const view = () => "view" in props.item ? props.item.view : restored()

  async function retry(input: ActionPresentation.Input) {
    setBusy(true)
    mutate(await query(input, true))
    setBusy(false)
  }

  return (
    <Show when={view()} keyed fallback={
      <Show when={"diagnostic" in props.item ? props.item.diagnostic : undefined}>
        {(diagnostic) => (
          <div class="flex flex-col items-start gap-2">
            <p role="status">{i18n.t(`ui.actionOutput.diagnostic.${diagnostic().stage}`, {
              path: `${props.item.name} · ${diagnostic().path}`,
            })}</p>
            <Show when={input()}>
              {(input) => <Button type="button" size="small" variant="outline" disabled={busy() || restored.loading}
                onClick={() => void retry(input())}>{i18n.t("ui.actionOutput.retryDisplay")}</Button>}
            </Show>
          </div>
        )}
      </Show>
    }>
      {props.children}
    </Show>
  )
}

function A2uiCard(props: ComponentProps<typeof ActionA2uiWidget>) {
  const i18n = useI18n()
  // History can replace the first card while other cards are waiting on the same import.
  const [widget] = createResource(() => import("./action-a2ui-widget"))

  return (
    <ErrorBoundary fallback={<p role="status">{i18n.t("ui.actionOutput.invalid", { path: props.template.id })}</p>}>
      <Suspense fallback={<span role="status">{i18n.t("ui.actionOutput.pending")}</span>}>
        <Dynamic component={widget()?.default} {...props} />
      </Suspense>
    </ErrorBoundary>
  )
}

function OutputText(props: { text: string }) {
  return <pre class="whitespace-pre-wrap break-all">{props.text}</pre>
}
