import { A2uiSurface, type LitComponentApi } from "@a2ui/lit"
import { MessageProcessor } from "@a2ui/web_core"
import { basicCatalog } from "@a2ui/web_core/catalogs/basic/v1"
import type { ActionOutput } from "@opencode/action-ui"
import { ActionFollowup } from "@opencode/schema/action-followup"
import { Schema } from "effect"
import { createEffect, createMemo, createUniqueId, onCleanup } from "solid-js"
import type { WidgetFollowup } from "./action-widget"
import { cardChangeTimeout } from "./card-change"

export type AgentFunctionMessage = Omit<ActionFollowup.FunctionRun, "card" | "revision">

export type A2uiFollowup = Omit<WidgetFollowup, "operations"> & {
  operations: ActionFollowup.Result["operations"]
  callAgentFunction: (message: AgentFunctionMessage) => Promise<ActionFollowup.FunctionResponse>
}

const readAgentFunction = Schema.decodeUnknownSync(Schema.Struct({
  version: ActionFollowup.FunctionRun.fields.version,
  callAgentFunction: ActionFollowup.FunctionRun.fields.callAgentFunction,
}))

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
}) {
  const template = props.template
  const surfaceId = createUniqueId()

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

  // Basic Catalog uses checks to disable its native button.
  const checked = createMemo(() => buttons.map((button) => {
    const action = button.action

    const enabled = "event" in action
      ? allowed(action.event.name)
      : allowed(action.functionCall.args.operation, props.recordID)

    return {
      ...button,
      "@checks": enabled ? [] : [{ condition: { "@call": "not", args: { value: true } } }],
    }
  }))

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

  const actions = surface.onAction.subscribe(({ surfaceId: source, sourceComponentId, name }) => {
    if (source !== surfaceId || !allowed(name)) return

    if (!buttons.some(({ id, action }) => id === sourceComponentId && "event" in action && action.event.name === name))
      return

    props.followup?.run(name)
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
    </section>
  )
}
