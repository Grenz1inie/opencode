import { A2uiSurface } from "@a2ui/lit"
import { MessageProcessor } from "@a2ui/web_core"
import type { Schema } from "../../../packages/core/node_modules/effect/dist/index.js"
import type { WidgetResource } from "../../../packages/schema/src/widget-resource"
import { catalog } from "./catalog"

const { widget, samples }: { widget: WidgetResource.A2ui; samples: readonly Schema.JsonObject[] } = await (
  await fetch("/preview.json")
).json()
const picker = document.querySelector<HTMLSelectElement>("#count")!
const cards = document.querySelector("#cards")!
document.querySelector("#title")!.textContent = widget.label

for (const count of new Set([0, Math.min(1, samples.length), samples.length])) {
  picker.add(new Option(`${count} 条`, String(count)))
}
picker.value = String(Math.min(1, samples.length))

let previous: MessageProcessor | undefined
function display() {
  previous?.dispose()
  const processor = new MessageProcessor([catalog])
  previous = processor
  const records = samples.slice(0, Number(picker.value))
  if (!records.length) {
    cards.textContent = "此样例没有记录。"
    return
  }

  cards.replaceChildren(
    ...records.map((dataModel, index) => {
      const surfaceId = `preview-${index}`
      processor.processMessages([
        {
          version: widget.version,
          createSurface: { surfaceId, catalogId: widget.catalogId, components: [...widget.body], dataModel },
        },
      ])
      const element = new A2uiSurface()
      element.surface = processor.getSurface(surfaceId)
      return element
    }),
  )
}

picker.addEventListener("change", display)
display()
