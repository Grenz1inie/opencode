import { MessageProcessor } from "@a2ui/web_core"
import { getValue } from "@a2ui/web_core/reactivity"
import { DataContext } from "@a2ui/web_core/resolution"
import { expect, test } from "bun:test"
import { mkdtempDisposableSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { catalog } from "./catalog"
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

test.each(["default", "primary", "borderless"])("preserves the standard %s Button variant", (variant) => {
  const widget = compileWidget([
    "root = Column([bookButton])",
    'bookLabel = Text("预订")',
    `bookButton = Button(bookLabel, "${variant}", runAction("book"))`,
  ].join("\n"), contract)

  expect(widget.body.find((component) => component.id === "bookButton")).toEqual({
    id: "bookButton",
    component: "Button",
    child: "bookLabel",
    variant,
    action: { functionCall: { "@call": "runAction", args: { operation: "book" } } },
  })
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

test("resolves nested formatString bindings and preserves literal interpolation text", () => {
  const value = "Flight ${formatString(value: 'code ${/flight}, literal \\\\${/privateFare}')}"
  const widget = compileWidget(
    ["root = Column([quote, note])", `quote = Text(formatString(r"${value}"))`, 'note = Text("${/privateFare}")'].join(
      "\n",
    ),
    contract,
  )
  const processor = new MessageProcessor([catalog])
  processor.processMessages([
    {
      version: widget.version,
      createSurface: {
        surfaceId: "preview",
        catalogId: widget.catalogId,
        components: [...widget.body],
        dataModel: { flight: "FB101" },
      },
    },
  ])
  const context = new DataContext(processor.getSurface("preview")!, "/")
  const rendered = widget.body.flatMap((component) =>
    component.component === "Text" ? [getValue(context.resolveSignal(component.text))] : [],
  )
  processor.dispose()
  expect(rendered).toEqual(["Flight code FB101, literal ${/privateFare}", "${/privateFare}"])
})

test("locates an undeclared nested binding and keeps the previous Widget", async () => {
  using fixture = mkdtempDisposableSync(path.join(tmpdir(), "opencode-express-"))
  const directory = path.join(fixture.path, "flightOffer")
  const source = path.join(fixture.path, "quote.express")
  await Bun.write(path.join(directory, "schema.json"), contract)
  await Bun.write(source, "root = Text($/flight)")
  const output = await publishWidget(source, directory)
  const original = await Bun.file(output).text()

  const value = "Flight ${formatString(value: '${/privateFare}')}"
  await Bun.write(source, `root = Column([quote])\nquote = Text(formatString(r"${value}"))`)

  await expect(publishWidget(source, directory)).rejects.toThrow(
    "quote.text.args.value: undeclared public field /privateFare",
  )
  expect(await Bun.file(output).text()).toBe(original)
})
