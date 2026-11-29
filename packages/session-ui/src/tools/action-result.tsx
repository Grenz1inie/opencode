import { ActionOutput } from "@opencode/action-ui"
import { FlightAction } from "@opencode/flight-action"
import type { ActionFollowup } from "@opencode/schema/action-followup"
import { Button } from "@opencode/ui/button"
import { useI18n } from "@opencode/ui/context/i18n"
import { Loader } from "@opencode/ui/loader"
import { Option, Schema } from "effect"
import { createMemo, For, Match, Show, Switch } from "solid-js"
import { useData, type ActionFollowupHost } from "../context"
import { ActionWidget, renderActionWidget, type WidgetActions } from "./action-widget"
import { createCardChange } from "./card-change"
import { createFlightChange } from "./flight-change"
import { FlightFailure, FlightWidget } from "./flight-widget"
import type { ToolProps } from "./tool-renderer"

const presentation = Schema.decodeUnknownOption(ActionOutput.Presentation)

const readSelection = Schema.decodeUnknownOption(ActionOutput.Selection)

const readDiagnostic = Schema.decodeUnknownOption(ActionOutput.Diagnostic)

const legacyView = Schema.decodeUnknownOption(FlightAction.View)

const readFlightFailure = Schema.decodeUnknownOption(FlightAction.Input)

const readFollowupError = Schema.decodeUnknownOption(Schema.Struct({
  type: Schema.String,
}))

const errorCode = (cause: unknown) => Option.getOrUndefined(readFollowupError(cause))?.type

type FollowupCard = { card: ActionFollowup.Card; host: ActionFollowupHost }

export function ActionResult(
  props: Pick<ToolProps, "tool" | "status" | "metadata" | "sessionID" | "messageID" | "callID">,
) {
  const i18n = useI18n()
  const data = useData()
  const selection = createMemo(() => Option.getOrUndefined(readSelection(props.metadata.actionResultSelection)))

  const initial = createMemo(() => {
    const selected = selection()

    return selected
      ? ActionOutput.selectedPresentation(selected)
      : Option.getOrUndefined(presentation(props.metadata.actionOutput))
  })

  const source = createMemo(() => {
    const sessionID = props.sessionID ?? data.sessionID
    const { messageID, callID } = selection()?.origin ?? props

    if (sessionID && messageID && callID) return { sessionID, messageID, callID }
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

  const card = createMemo(() => {
    const host = data.flightReschedule
    const sessionID = props.sessionID ?? data.sessionID
    const current = initial()

    if (
      !host || !sessionID || !props.messageID || !props.callID ||
      current?.view || props.tool !== FlightAction.definition.name || (props.status !== "completed" && !flightFailure())
    ) return

    const view = current?.widget === FlightAction.widget ? FlightAction.bind(current.outputs).view : legacy()

    if (view || flightFailure()) return { host, card: { sessionID, messageID: props.messageID, callID: props.callID }, view }
  })

  const change = createFlightChange(card, (cause) => i18n.t(errorCode(cause) === "PermissionDenied"
    ? "ui.actionOutput.followupPermission"
    : "ui.flightAction.unavailable"))

  const flightAvailable = () => !!card() && data.flag("flight_action") &&
    change.view().available && change.view().result?.available !== false

  const followupCard = createMemo<FollowupCard | undefined>(() => {
    const host = data.actionFollowup
    const card = source()
    const follows = selection()?.origin.followup ?? (props.metadata.actionFollowup === true)

    if (host && card && follows) return { host, card }
  })

  const followup = createCardChange<ActionFollowup.Result, string, FollowupCard>(
    followupCard,
    (_, result, operation) => result?.operations.some(({ id }) => id === operation) === true,
    (cause) => {
      switch (errorCode(cause)) {
        case "Conflict": return i18n.t("ui.actionOutput.followupConflict")
        case "ConditionFailed": return i18n.t("ui.actionOutput.followupCondition")
        case "PermissionDenied": return i18n.t("ui.actionOutput.followupPermission")
        default: return i18n.t("ui.actionOutput.followupUnavailable")
      }
    },
  )

  const operations = () => data.flag("action_ui") && followup.view().available ? followup.view().result?.operations : undefined

  const revision = createMemo(() => {
    const value = followup.view().result

    return value && value.revision !== source()?.callID ? value : undefined
  })

  const status = () => {
    const revised = revision()

    return revised ? revised.status === "failed" ? "error" : revised.status : props.status
  }

  const currentFailure = createMemo(() => {
    const revised = change.view().result

    return revised ? Option.getOrUndefined(readFlightFailure(revised.failure)) : flightFailure()
  })

  const result = createMemo<ActionOutput.Presentation | undefined>(() => {
    const updated = revision()

    if (updated) {
      const answer = Option.getOrUndefined(presentation(updated.output))
      const selected = selection()

      return answer && selected ? ActionOutput.selectedPresentation({ ...selected, result: answer }) : answer
    }

    const revised = change.view().result

    if (!revised) return initial()

    return revised.failure ? undefined : { widget: FlightAction.widget, outputs: revised.outputs }
  })

  const actions = createMemo<WidgetActions | undefined>(() => {
    const state = change.view()

    if (!flightAvailable()) return

    return {
      widget: FlightAction.widget,
      disabled: state.busy,
      buttonLabel: i18n.t("ui.flightAction.changeDate"),
      run: change.run,
    }
  })

  const interaction = createMemo(() => {
    const resource = result()?.view?.id
    const card = source()
    const host = data.widgetActions

    if (data.flag("action_ui") && resource && card && host)
      return { resource, sessionID: card.sessionID, host, cardKey: JSON.stringify([card.sessionID, card.messageID, card.callID, resource]) }
  })

  const widget = createMemo(() => {
    const item = result()

    return item
      ? renderActionWidget(item.widget, item.outputs, props.tool, i18n.t("ui.flightAction.empty"), item.view)
      : undefined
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

  const empty = createMemo(() => {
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
    <div data-component="action-result">
      <Switch>
        <Match when={status() === "streaming" || status() === "running"}>
          <span role="status">{i18n.t("ui.actionOutput.pending")}</span>
        </Match>
        <Match when={status() === "unconfirmed"}>
          <span role="status">{i18n.t("ui.actionOutput.followupUnconfirmed")}</span>
        </Match>
        <Match when={currentFailure()}>
          {(input) => (
            <>
              <FlightFailure
                input={input()}
                disabled={change.view().busy}
                onRetry={flightAvailable() ? () => change.run(FlightAction.retry) : undefined}
              />
              <Show when={change.view().error}>
                {(message) => <p role="alert">{message()}</p>}
              </Show>
            </>
          )}
        </Match>
        <Match when={status() !== "completed" && !change.view().result}>
          <Show when={reported()} fallback={<span role="status">{i18n.t("ui.actionOutput.failed")}</span>}>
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
            <Match when={widget()?.tree}>
              {(tree) => (
                <ActionWidget
                  tree={tree()}
                  label={widgetLabel()}
                  actions={actions()}
                  interaction={interaction()}
                  showInactiveActions={result()?.view !== undefined}
                />
              )}
            </Match>
            <Match when={legacy()}>
              {(flight) => <FlightWidget view={flight()} label={i18n.t("ui.flightAction.results")} actions={actions()} />}
            </Match>
          </Switch>
          <Show when={empty() && !diagnostic()}>
            <span role="status">{i18n.t("ui.actionOutput.empty")}</span>
          </Show>
          <Show when={change.view().error}>
            {(message) => <p role="alert">{message()}</p>}
          </Show>
          <Show
            when={diagnostic()}
            fallback={
              <Show when={output()}>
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
                onClick={() => followup.run(operation.id)}
              >
                {operation.label}
              </Button>
            )}
          </For>
          <Show when={followup.view().busy}><Loader /></Show>
        </div>
      </Show>
      <Show when={followup.view().error}>{(message) => <p role="alert">{message()}</p>}</Show>
    </div>
  )
}

function OutputText(props: { text: string }) {
  return <pre class="whitespace-pre-wrap break-all">{props.text}</pre>
}
