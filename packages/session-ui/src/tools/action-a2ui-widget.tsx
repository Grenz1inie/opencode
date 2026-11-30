import { A2uiSurface, type LitComponentApi } from "@a2ui/lit"
import { MessageProcessor } from "@a2ui/web_core"
import { basicCatalog } from "@a2ui/web_core/catalogs/basic/v1"
import type { ActionOutput } from "@opencode/action-ui"
import type { Schema } from "effect"
import { createUniqueId, onCleanup } from "solid-js"

const catalog = basicCatalog.derive<LitComponentApi>({
  catalogId: basicCatalog.id,
  components: ["Column", "Text"],
  functions: ["formatString"],
})

export default function ActionA2uiWidget(props: { template: ActionOutput.A2uiView; attributes: Schema.JsonObject }) {
  const processor = new MessageProcessor([catalog])
  onCleanup(() => processor.dispose())

  const template = props.template
  const surfaceId = createUniqueId()
  processor.processMessages([{
    version: template.version,
    createSurface: { surfaceId, catalogId: template.catalogId, components: [...template.body], dataModel: props.attributes },
  }])

  const surface = processor.getSurface(surfaceId)

  if (!surface) throw new Error("A2UI did not create a Surface")
  const element = new A2uiSurface()
  element.surface = surface

  return (
    <section
      aria-label={template.label}
      data-component="action-a2ui-widget"
      class="min-w-0 rounded-md border border-border-weak-base p-3 [--a2ui-text-color-text:var(--text-base)] [--a2ui-line-height-body:var(--line-height-base)]"
    >
      {element}
    </section>
  )
}
