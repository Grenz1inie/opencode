import { expect, test } from "bun:test"
import { Schema } from "effect"
import { WidgetResource } from "../src/widget-resource.js"

const encode = Schema.encodeSync(WidgetResource.Definition)

test("keeps undefined optional Widget fields out of stored resources", () => {
  expect(encode({ label: "HXL", format: undefined, body: { definition: "tile/text" } })).toEqual({
    label: "HXL",
    body: { definition: "tile/text" },
  })
  const template = {
    label: "A2UI",
    format: "a2ui",
    version: "1.0",
    catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
  } as const
  const text = { id: "root", component: "Text", text: "Confirmed" } as const
  expect(encode({ ...template, body: [{ ...text, variant: undefined }] })).toEqual({ ...template, body: [text] })
})
