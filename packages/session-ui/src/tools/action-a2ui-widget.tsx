import { A2uiSurface, type LitComponentApi } from "@a2ui/lit"
import { MessageProcessor } from "@a2ui/web_core"
import { basicCatalog } from "@a2ui/web_core/catalogs/basic/v1"
import type { ActionOutput } from "@opencode/action-ui"
import { ActionFollowup } from "@opencode/schema/action-followup"
import { ActionInputCard } from "@opencode/schema/action-input-card"
import { Button } from "@opencode/ui/button"
import { useI18n } from "@opencode/ui/context/i18n"
import { Option, Schema } from "effect"
import { createEffect, createMemo, createSignal, createUniqueId, onCleanup, Show } from "solid-js"
import type { ForkInputCard } from "../context/data"
import type { WidgetFollowup } from "./action-widget"
import { cardChangeTimeout } from "./card-change"
import { createInputCardSubmission, type SubmitInputCard } from "./action-input-submit"

export type AgentFunctionMessage = Omit<ActionFollowup.FunctionRun, "card" | "revision">

export type A2uiFollowup = Omit<WidgetFollowup, "operations"> & {
  operations: ActionFollowup.Result["operations"]
  callAgentFunction: (message: AgentFunctionMessage) => Promise<ActionFollowup.FunctionResponse>
}

const readAgentFunction = Schema.decodeUnknownSync(Schema.Struct({
  version: ActionFollowup.FunctionRun.fields.version,
  callAgentFunction: ActionFollowup.FunctionRun.fields.callAgentFunction,
}))

const readInputAction = Schema.decodeUnknownOption(ActionInputCard.Action)

const readDraftText = Schema.decodeUnknownOption(Schema.NonEmptyString)

const draftEvent = "opencode.draftPrompt"

const catalog = basicCatalog.derive<LitComponentApi>({
  catalogId: basicCatalog.id,
  components: ["Button", "Column", "DateTimeInput", "Row", "Text"],
  functions: ["formatString", "not"],
})

export default function ActionA2uiWidget(props: {
  template: ActionOutput.A2uiView
  attributes: Schema.JsonObject
  recordID?: string
  followup?: A2uiFollowup
  draftPrompt?: (text: string) => void
  inputCard?: Pick<ActionInputCard.Submit, "card" | "revision"> & Pick<ActionOutput.InputCard, "event" | "fields"> & {
    submit: SubmitInputCard
    fork?: ForkInputCard
  }
}) {
  const i18n = useI18n()
  const template = props.template
  const surfaceId = createUniqueId()
  const submission = createInputCardSubmission(() => i18n.t("ui.actionOutput.followupUnavailable"))
  const [forking, setForking] = createSignal(false)
  const [forkFailed, setForkFailed] = createSignal(false)
  let forkController: AbortController | undefined

  onCleanup(() => forkController?.abort())

  const requestFork = () => {
    const input = props.inputCard

    if (!input?.fork || forking() || submission.pending()) return

    forkController = new AbortController()
    const signal = AbortSignal.any([forkController.signal, AbortSignal.timeout(cardChangeTimeout)])
    setForkFailed(false)
    setForking(true)
    void input.fork({ card: input.card, revision: input.revision }, signal)
      .catch(() => setForkFailed(true))
      .finally(() => setForking(false))
  }

  const processor = new MessageProcessor([catalog], undefined, {
    defaultTimeoutMs: cardChangeTimeout,
    async outboundListener(message) {
      if (!("callAgentFunction" in message) || message.callAgentFunction.surfaceId !== surfaceId) return

      const call = readAgentFunction(message)
      const followup = props.followup

      if (!followup) throw new Error("Action operation is unavailable")

      const id = call.callAgentFunction.callFunction.args?.operation
      const operation = followup.operations.find((item) => item.id === id)
      const recordID = operation?.recordIDs && props.recordID

      const response = await followup.callAgentFunction({
        ...call,
        ...(recordID !== undefined && { recordID }),
      })

      if (processor.getSurface(surfaceId)) processor.processMessages([response])
    },
  })

  onCleanup(() => processor.dispose())

  const allowed = (operation: string, recordID?: string) => {
    const followup = props.followup

    return followup && !followup.busy && followup.operations.some(({ id, recordIDs }) =>
      id === operation && (recordIDs === undefined || (recordID !== undefined && recordIDs.includes(recordID))),
    )
  }

  const buttons = template.body.filter((component) => component.component === "Button")

  const isSubmit = (name: string, component: string) =>
    props.inputCard?.event.name === name && props.inputCard.event.component === component

  const isDraft = (name: string) =>
    name === draftEvent && !props.followup?.operations.some((operation) => operation.id === name)

  const enabled = (button: (typeof buttons)[number]) => {
    const action = button.action

    if (!("event" in action)) return allowed(action.functionCall.args.operation, props.recordID)

    const name = action.event.name

    if (isSubmit(name, button.id)) return submission.enabled() && !forking()

    if (isDraft(name)) return !!props.draftPrompt

    return allowed(name)
  }

  // Basic Catalog uses checks to disable its native button.
  const checked = createMemo(() => buttons.map((button) => ({
    ...button,
    "@checks": enabled(button) ? [] : [{ condition: { "@call": "not", args: { value: true } } }],
  })))

  const initial = checked()

  processor.processMessages([{
    version: template.version,
    createSurface: {
      surfaceId,
      catalogId: template.catalogId,
      components: [...template.body.filter((component) => component.component !== "Button"), ...initial],
      dataModel: props.attributes,
    },
  }])
  let applied = JSON.stringify(props.attributes)
  createEffect(() => {
    const attributes = props.attributes
    const data = JSON.stringify(attributes)

    if (data === applied) return
    applied = data
    processor.processMessages([{ version: template.version, updateDataModel: { surfaceId, value: attributes } }])
  })

  const surface = processor.getSurface(surfaceId)

  if (!surface) throw new Error("A2UI did not create a Surface")

  const actions = surface.onAction.subscribe((message) => {
    if (message.surfaceId !== surfaceId) return
    const { sourceComponentId, name } = message

    if (!buttons.some(({ id, action }) => id === sourceComponentId && "event" in action && action.event.name === name))
      return

    const input = props.inputCard

    if (input && isSubmit(name, sourceComponentId)) {
      const context = Object.fromEntries(
        Object.entries(message.context ?? {}).filter(([name, value]) => value !== undefined && input.fields.includes(name)),
      )

      const action = Option.getOrUndefined(readInputAction({ ...message, context }))

      if (action) {
        submission.send({ card: input.card, revision: input.revision, version: template.version, action }, input.submit)
      }

      return
    }

    if (isDraft(name)) {
      const text = Option.getOrUndefined(readDraftText(message.context?.text))

      if (text?.trim()) props.draftPrompt?.(text)

      return
    }

    if (allowed(name)) props.followup?.run(name)
  })

  onCleanup(() => actions.unsubscribe())

  createEffect(() => {
    const components = checked()

    if (!components.length || components === initial) return

    processor.processMessages([{ version: template.version, updateComponents: { surfaceId, components } }])
  })

  const element = new A2uiSurface()
  element.surface = surface

  return (
    <section
      aria-label={template.label}
      data-component="action-a2ui-widget"
      data-record-id={props.recordID}
      class="min-w-0 rounded-md border border-border-weak-base p-3 [--a2ui-text-color-text:var(--text-base)] [--a2ui-line-height-body:var(--line-height-base)]"
    >
      {element}
      <Show when={props.inputCard && (props.inputCard.fork || submission.submitted())}>
        <div class="mt-2 flex flex-wrap gap-2">
          <Show when={submission.submitted()}>
            <Button type="button" size="small" variant="neutral" disabled={forking()} onClick={submission.reopen}>
              {i18n.t("ui.actionOutput.inputRefill")}
            </Button>
          </Show>
          <Show when={props.inputCard?.fork}>
            <Button type="button" size="small" variant="ghost" disabled={forking() || submission.pending()} onClick={requestFork}>
              {i18n.t("ui.actionOutput.inputFork")}
            </Button>
          </Show>
        </div>
      </Show>
      <Show when={submission.error() ?? (forkFailed() ? i18n.t("ui.actionOutput.inputForkFailed") : undefined)}>
        {(error) => <p role="alert" class="mt-2 text-13-regular">{error()}</p>}
      </Show>
    </section>
  )
}
