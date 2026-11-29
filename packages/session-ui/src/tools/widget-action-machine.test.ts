import { expect, test } from "bun:test"
import { Widget } from "@opencode/flight-action"
import { createRoot } from "solid-js"
import { createWidgetActionHost } from "./widget-action-host"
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
  expect(sending.actions).toEqual({ text: "Inspect BETA", url: undefined })
  expect(widgetActionView(sending.state).busy).toBe(true)
  expect(transitionWidgetAction(sending.state, { ...click, attempt: Symbol() })).toEqual({ state: sending.state })
  expect(transitionWidgetAction(sending.state, { type: "succeeded", attempt: Symbol() })).toEqual({ state: sending.state })

  const failed = transitionWidgetAction(sending.state, { type: "failed", attempt, action: "action/sendMessage" })

  expect(widgetActionView(failed.state)).toEqual({
    busy: false,
    diagnostic: { reason: "failed", action: "action/sendMessage" },
  })
  expect(transitionWidgetAction(sending.state, { type: "succeeded", attempt }).state).toBe(initialWidgetAction)
})

test("resolves external links using the platform URL policy", () => {
  const request = (url: string) => transitionWidgetAction(initialWidgetAction, {
    type: "click",
    attempt: Symbol(),
    clicks: [{ definition: "action/openLink", attributes: { url } }],
  })

  expect(request("https://example.test/path?item=BETA")).toMatchObject({
    state: { status: "running" },
    actions: { url: "https://example.test/path?item=BETA" },
  })
  expect(widgetActionView(request("ftp://example.test/path").state).diagnostic).toEqual({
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
  }).state)

  expect(request([{ definition: "action/unregistered", attributes: {} }])).toEqual({
    busy: false,
    diagnostic: { reason: "unsupported", action: "action/unregistered" },
  })

  expect(request([message, message]).diagnostic).toEqual({ reason: "invalid", action: message.definition })

  expect(request([{ ...message, attributes: { content: " " } }]).diagnostic)
    .toEqual({ reason: "invalid", action: message.definition })
  expect(request([{ ...message, attributes: { content: 31 } }]).diagnostic)
    .toEqual({ reason: "invalid", action: message.definition })
})

test("validates both declared actions before emitting work", () => {
  const message = { definition: "action/sendMessage", attributes: { content: "Inspect BETA" } }
  const link = (url: string) => ({ definition: "action/openLink", attributes: { url } })

  const request = (clicks: Widget.Rendered["clicks"]) => transitionWidgetAction(initialWidgetAction, {
    type: "click", attempt: Symbol(), clicks,
  })

  expect(request([message, link("https://example.test/BETA")]).actions).toEqual({
    text: "Inspect BETA", url: "https://example.test/BETA",
  })
  expect(request([message, link("ftp://example.test/BETA")]).actions).toBeUndefined()
})

test("keeps the pending claim available when the transcript remounts a button", () => {
  const calls: string[] = []
  const clicks = [{ definition: "action/sendMessage", attributes: { content: "Inspect BETA" } }]

  createRoot((dispose) => {
    try {
      const host = createWidgetActionHost({
        sendMessage: (sessionID, text) => {
          calls.push(sessionID + " " + text)

          return Promise.withResolvers<void>().promise
        },
        openLink: () => undefined,
      })

      host.activate("card/row/1", "session", clicks)
      expect(host.view("card/row/1").busy).toBe(true)
      host.activate("card/row/1", "session", clicks)
      expect(calls).toEqual(["session Inspect BETA"])
      expect(host.view("card/row/0").busy).toBe(false)
    } finally {
      dispose()
    }
  })
})
