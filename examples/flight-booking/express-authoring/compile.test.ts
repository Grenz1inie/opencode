import { expect, test } from "bun:test"
import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { compileWidget, publishWidget } from "./compile"

const contract = JSON.stringify({
  type: "object",
  properties: {
    attributes: {
      "lightning:type": "lightning__objectType",
      required: ["flight"],
      properties: { flight: { "lightning:type": "lightning__textType" } },
    },
  },
})

test("compiles an Express layout into a reproducible v1.0 Widget", () => {
  const source = `root = Row([flight])\nflight = Text($/flight)`
  const widget = compileWidget(source, contract)
  expect(widget).toEqual({
    format: "a2ui",
    version: "1.0",
    catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
    body: [
      { id: "root", component: "Row", children: ["flight"] },
      { id: "flight", component: "Text", text: { "@path": "/flight" } },
    ],
  })
  expect(compileWidget(source, contract)).toEqual(widget)
})

test.each([
  ["root = Column([quote])\nquote = Text($/privateFare)", "quote.text: undeclared public field /privateFare"],
  [
    'root = Column([quote])\nquote = Text(formatString("${/privateFare}"))',
    "quote.text.args.value: undeclared public field /privateFare",
  ],
  ['root = VendorBadge("custom")', "Component 'VendorBadge' is not defined in the catalog"],
])("rejects an invalid Widget without publishing it (%s)", async (layout, diagnostic) => {
  using fixture = mkdtempDisposableSync(path.join(tmpdir(), "opencode-express-"))
  const directory = path.join(fixture.path, "flightOffer")
  const source = path.join(fixture.path, "quote.express")
  await Bun.write(path.join(directory, "schema.json"), contract)
  await Bun.write(source, layout)

  await expect(publishWidget(source, directory)).rejects.toThrow(diagnostic)
  expect(await Bun.file(path.join(directory, "flightOffer.json")).exists()).toBe(false)
})
