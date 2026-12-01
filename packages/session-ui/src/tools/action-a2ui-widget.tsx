import { A2uiSurface, type LitComponentApi } from "@a2ui/lit"
import { MessageProcessor } from "@a2ui/web_core"
import { basicCatalog } from "@a2ui/web_core/catalogs/basic/v1"
import type { ActionOutput } from "@opencode/action-ui"
import type { Schema } from "effect"
import { createEffect, createMemo, createUniqueId, onCleanup } from "solid-js"
import type { WidgetFollowup } from "./action-widget"

const catalog = basicCatalog.derive<LitComponentApi>({
  catalogId: basicCatalog.id,
  components: ["Button", "Column", "Row", "Text"],
  functions: ["formatString", "not"],
})

export default function ActionA2uiWidget(props: {
  template: ActionOutput.A2uiView
  attributes: Schema.JsonObject
  recordID?: string
  followup?: WidgetFollowup
}) {
  const processor = new MessageProcessor([catalog])
  onCleanup(() => processor.dispose())

  const template = props.template
  const surfaceId = createUniqueId()

  const allowed = (operation: string) => {
    const followup = props.followup

    return followup && !followup.busy && followup.operations.some(({ id }) => id === operation)
  }

  const buttons = template.body.filter((component) => component.component === "Button")

  // Basic Catalog uses checks to disable its native button.
  const checked = createMemo(() => buttons.map((button) => ({
    ...button,
    "@checks": allowed(button.action.event.name) ? [] : [{ condition: { "@call": "not", args: { value: true } } }],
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

  const actions = surface.onAction.subscribe(({ surfaceId: source, sourceComponentId, name }) => {
    if (source !== surfaceId || !allowed(name)) return

    if (!buttons.some(({ id, action }) => id === sourceComponentId && action.event.name === name)) return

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
