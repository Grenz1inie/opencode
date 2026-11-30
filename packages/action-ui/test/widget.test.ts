import { expect, test } from "bun:test"
import { Widget } from "@opencode/action-ui"

test("preserves exact binding values and scopes repeated rows", () => {
  const items = [{ name: "Ada", rating: 5 }, { name: "Lin", rating: 4 }]
  const scope = { $attrs: { items, average: 4.5, empty: false, missing: null } }
  expect(Widget.bind("{!$attrs.items}", scope)).toBe(items)
  expect(Widget.bind("{!$attrs.average}", scope)).toBe(4.5)
  expect(Widget.bind("{!$attrs.empty}", scope)).toBe(false)
  expect(Widget.bind("{!$attrs.missing}", scope)).toBeNull()
  const tree = Widget.render("test", {
    definition: "tile/widget",
    children: [{
      definition: "tile/text",
      meta: { forEach: "{!$attrs.items}" },
      attributes: { text: "{!$Item.name}: {!$Item.rating}/5" },
    }],
  }, { items })
  expect(tree.children.map((node) => node.text)).toEqual(["Ada: 5/5", "Lin: 4/5"])
})

test("binds registered components and button content in each loop item", () => {
  const components = {
    "tile/badge": {
      renderer: "badge",
      attributes: { label: { required: true }, variant: { values: ["info", "warning"] } },
    },
    "inventory/details": {
      renderer: "button",
      attributes: { label: {} },
      click: ["action/sendMessage", "action/openLink"],
    },
  } as const
  const badge = { definition: "tile/badge", attributes: { label: "{!$item.label}", variant: "{!$item.variant}" } }
  const node: Widget.Node = {
    definition: "tile/widget",
    children: [{
      definition: "tile/row",
      meta: { forEach: "{!$attrs.items}", forItem: "$item" },
      children: [badge, {
        definition: "inventory/details",
        attributes: {
          label: "Details",
          actions: { click: [{
            definition: "action/sendMessage",
            attributes: { content: "{!'Show R&D for ' & $item.label & '?'}" },
          }, {
            definition: "action/openLink",
            attributes: { url: "{!'https://example.test/' & $item.label}", target: "_blank" },
          }] },
        },
      }],
    }],
  }
  const items = [{ label: "A-101", variant: "info" }, { label: "B-202", variant: "warning" }]
  const tree = Widget.render("inventory/view", node, { items }, components)
  const badges = tree.children.map((row) => row.children[0])
  expect(badges.map((badge) => [badge?.renderer, badge?.attributes])).toEqual([
    ["badge", { label: "A-101", variant: "info" }],
    ["badge", { label: "B-202", variant: "warning" }],
  ])
  expect(tree.children.map((row) => row.children[1]?.clicks?.[0]?.attributes.content))
    .toEqual(["Show R&D for A-101?", "Show R&D for B-202?"])
  expect(tree.children.map((row) => row.children[1]?.clicks?.[1]?.attributes)).toEqual([
    { url: "https://example.test/A-101", target: "_blank" },
    { url: "https://example.test/B-202", target: "_blank" },
  ])
  expect(() => Widget.render("inventory/view", node, { items }))
    .toThrow("inventory/view · $.children[0].children[0].definition")
  expect(() => Widget.render("inventory/view", node, { items: [{ ...items[0], variant: "bad" }] }, components))
    .toThrow("inventory/view · $.children[0].children[0].attributes.variant")
})

test("keeps a single click on existing button definitions", () => {
  const tree = Widget.render("legacy/button", {
    definition: "tile/button",
    id: "details",
    attributes: {
      label: "Details",
      actions: { click: [{ definition: "action/details", attributes: { content: "Open details" } }] },
    },
  }, {})
  expect(Widget.operation("legacy/button", tree)).toEqual({
    widget: "legacy/button", node: "details", definition: "action/details",
  })
})

test("only true shows a conditional and errors identify resource and node", () => {
  const node = {
    definition: "tile/widget",
    children: [{ definition: "tile/text", meta: { if: "{!$attrs.show}" }, attributes: { text: "shown" } }],
  }
  expect(Widget.render("conditional", node, {show:true}).children).toHaveLength(1)
  for (const attrs of [{show:false}, {}, {show:null}]) {
    expect(Widget.render("conditional", node, attrs).children).toHaveLength(0)
  }
  expect(() => Widget.render("conditional", node, {show:"false"})).toThrow("conditional · $.children[0].meta.if")
  expect(() => Widget.render("bad", { definition: "tile/text", attributes: { text: "{!$attrs.x + 1}" } }, {}))
    .toThrow("bad · $.attributes.text")
  expect(() => Widget.render("bad", { definition: "tile/text", attributes: { text: "{!$review.name}" } }, {}))
    .toThrow("bad · $.attributes.text: Unknown binding scope")
})

test("locates an invalid rendered component attribute without exposing its value", () => {
  expect(() => Widget.render("sample/attributes", {
    definition: "tile/widget",
    children: [{ definition: "tile/text", attributes: { text: { data: "PRIVATE_ATTRIBUTE" } } }],
  }, {})).toThrow("sample/attributes · $.children[0].attributes.text: Expected a string")
  expect(() => Widget.render("sample/attributes", {
    definition: "tile/column",
    meta: { forEach: "{!$attrs.entries}" },
    children: [{ definition: "tile/text", attributes: { txt: "misspelled" } }],
  }, { entries: [] })).toThrow("sample/attributes · $.children[0].attributes.txt: Unsupported attribute")
})

test("binds one follow-up operation per rendered button and rejects mixed or client-supplied inputs", () => {
  const followup = { definition: "action/followup", attributes: { operation: "{!$Item.operation}" } }
  const button = (click: { definition: string; attributes: Record<string, string> }[]): Widget.Node => ({
    definition: "tile/button",
    meta: { forEach: "{!$attrs.rows}" },
    attributes: { actions: { click } },
  })
  const rows = [{ operation: "reserve-A" }, { operation: "reserve-B" }]
  const tree = Widget.render("offers", { definition: "tile/widget", children: [button([followup])] }, { rows })
  expect(tree.children.map((node) => [node.followup, node.clicks])).toEqual([
    ["reserve-A", undefined], ["reserve-B", undefined],
  ])
  for (const clicks of [
    [followup, { definition: "action/sendMessage", attributes: { content: "book" } }],
    [{ ...followup, attributes: { operation: "reserve-A", price: "1" } }],
  ]) {
    expect(() => Widget.render("offers", button(clicks), { rows: [] })).toThrow("offers · $.attributes.actions.click")
  }
})
