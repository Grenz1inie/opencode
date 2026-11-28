import { expect, test } from "bun:test"
import { Widget } from "@opencode/flight-action"
import { initialWidgetAction, transitionWidgetAction, widgetActionView } from "./widget-action-machine"

test("claims one click using the selected row's already bound message", () => {
  const tree = Widget.render("fixture/storefronts", {
    definition: "tile/widget",
    children: [{
      definition: "tile/button",
      meta: { forEach: "{!$attrs.stores}" },
      attributes: {
        label: "Open storefront",
        actions: { click: [{
          definition: "action/sendMessage",
          attributes: { content: "{!'Inspect ' & $Item.marker}" },
        }] },
      },
    }],
  }, { stores: [{ marker: "ALPHA" }, { marker: "BETA" }] })

  const attempt = Symbol()
  const click = { type: "click", attempt, clicks: tree.children[1]?.clicks } as const
  const sending = transitionWidgetAction(initialWidgetAction, click)

  expect(tree.children[1]?.id).toBeUndefined()
  expect(sending).toEqual({ status: "running", attempt, action: { type: "message", text: "Inspect BETA" } })
  expect(widgetActionView(sending).busy).toBe(true)
  expect(transitionWidgetAction(sending, { ...click, attempt: Symbol() })).toBe(sending)
  expect(transitionWidgetAction(sending, { type: "succeeded", attempt: Symbol() })).toBe(sending)
  const failed = transitionWidgetAction(sending, { type: "failed", attempt })
  expect(widgetActionView(failed)).toEqual({
    busy: false,
    diagnostic: { reason: "failed", action: "action/sendMessage" },
  })
  expect(transitionWidgetAction(sending, { type: "succeeded", attempt })).toBe(initialWidgetAction)
})

test("resolves external links using the platform URL policy", () => {
  const request = (url: string) => transitionWidgetAction(initialWidgetAction, {
    type: "click",
    attempt: Symbol(),
    clicks: [{ definition: "action/openLink", attributes: { url } }],
  })

  expect(request("https://example.test/path?item=BETA")).toMatchObject({
    status: "running",
    action: { type: "link", url: "https://example.test/path?item=BETA" },
  })
  expect(widgetActionView(request("ftp://example.test/path")).diagnostic).toEqual({
    reason: "linkBlocked",
    action: "action/openLink",
  })
})

test("rejects unsupported or ambiguous click actions before admitting host work", () => {
  const message = { definition: "action/sendMessage", attributes: { content: "Inspect BETA" } }
  const request = (clicks: Widget.Rendered["clicks"]) => widgetActionView(transitionWidgetAction(initialWidgetAction, {
    type: "click",
    attempt: Symbol(),
    clicks,
  }))

  expect(request([{ definition: "action/unregistered", attributes: {} }])).toEqual({
    busy: false,
    diagnostic: { reason: "unsupported", action: "action/unregistered" },
  })
  expect(request([message, message]).diagnostic).toEqual({ reason: "invalid", action: "click" })
  expect(request([{ ...message, attributes: { content: " " } }]).diagnostic)
    .toEqual({ reason: "invalid", action: message.definition })
})
