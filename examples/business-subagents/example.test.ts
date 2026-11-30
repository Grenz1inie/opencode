import { expect, test } from "bun:test"
import { Widget } from "../../packages/action-ui/src"
import { Agent } from "../../packages/schema/src/agent"
import { Session } from "../../packages/schema/src/session"
import { SessionMessage } from "../../packages/schema/src/session-message"
import { Tool } from "../../packages/schema/src/tool"
import { Effect, Schema } from "effect"
import { lookupCatalog, lookupRole } from "./lookup/index"
import { reviewCatalog, reviewRole } from "./review/index"
import host from "./host.json"

const context = {
  agent: Agent.ID.make("sample-a"),
  sessionID: Session.ID.make("ses_demo"),
  messageID: SessionMessage.ID.make("msg_demo"),
  id: Tool.CallID.make("call_demo"),
  progress: () => Effect.void,
}

test("both hosts pin the same author version and delegate a bound quote", () => {
  const a = host.agents["sample-a"]
  const b = host.agents["sample-b"]
  expect(a.subagents["demo.lookup"]).toMatchObject({ version: "v1" })
  expect(b.subagents["demo.lookup"]).toBe("v1")
  expect(a?.subagent_routes).toEqual([
    {
      target: "demo.lookup",
      when: { field: "task", equals: "quote" },
      bind: { reference: "quoteReference" },
      delegate: {
        returns: { action: "demo_quote", fields: { amount: "number" } },
        then: [
          { when: { field: "amount", gte: 100 }, run: { action: "demo_flag_quote", inputs: { amount: "amount" } } },
        ],
      },
    },
  ])
})

test("installing v2 keeps the v1 target available to other host adoptions", async () => {
  const first = lookupCatalog("v1")
  const current = lookupCatalog("v2")
  expect(lookupRole("v2").actions).toContain("demo_lookup_v2")
  expect(current.actions.map(({ name }) => name)).not.toContain("demo_lookup")
  const previous = first.actions.find(({ name }) => name === "demo_lookup")
  if (previous?.target !== "demo.lookup-v1") throw new Error("Missing v1 target")
  const run = current.targets[previous.target]
  const output = await Effect.runPromise(run({ reference: "CASE-01", date: "2026-12-05" }, context))
  expect(output).toMatchObject({ needsApproval: false, receipt: { label: "查询回执 v1" } })
})

test("handoff binds the generated record and approval uses a different Widget", async () => {
  const lookup = lookupCatalog("v1")
  const run = lookup.targets["demo.lookup-v1"]
  const output = await Effect.runPromise(run({ reference: "REVIEW-01", date: "2026-12-05" }, context))
  expect(output).toMatchObject({
    id: expect.stringMatching(/^CASE-/),
    needsApproval: true,
    receipt: { reference: "REVIEW-01" },
  })
  expect(lookupRole("v1").handoffs).toEqual([
    {
      action: "demo_lookup",
      target: reviewRole.name,
      when: { field: "needsApproval", equals: true },
      store: { recordID: "id" },
      bind: { record: "id" },
    },
  ])

  const first = lookup.renderers["demo/lookup"]
  const second = reviewCatalog.renderers["demo/review"]
  expect(first.type).not.toBe(second.type)
  expect(first.widget).not.toBe(second.widget)
  if (first.widget !== "demo/lookup-card") throw new Error("Missing lookup Widget mapping")
  const rendered = Widget.render(
    first.widget,
    lookup.widgets[first.widget].body,
    {
      label: "查询回执 v1",
      reference: "REVIEW-01",
      date: "2026-12-05",
      showChecks: true,
      checks: [{ label: "日期已匹配" }],
    },
    lookup.components,
  )
  expect(rendered.children.map(({ text }) => text)).toContain("日期已匹配")
  expect(rendered.children.flatMap(({ clicks }) => clicks ?? [])).toContainEqual({
    definition: "action/sendMessage",
    attributes: { content: "请查询工单 REVIEW-01，日期 2026-12-05。" },
  })
  expect(rendered.children.flatMap(({ clicks }) => clicks ?? [])).toContainEqual({
    definition: "action/openLink",
    attributes: {
      url: "https://developer.salesforce.com/docs/platform/hxl/guide/agentforce-action-output.html",
      target: "_blank",
    },
  })
})

test("the schedule Editor submits the complete named input", () => {
  const catalog = lookupCatalog("v1")
  expect(catalog.editors.demoDesk.lightningDesktopGenAi.fields.map(({ path }) => path)).toEqual([["branch"], ["desk"]])
  expect(Schema.decodeUnknownSync(catalog.types.demoDesk)({ branch: "东区", desk: "A 台" })).toEqual({
    branch: "东区",
    desk: "A 台",
  })
  expect(() => Schema.decodeUnknownSync(catalog.types.demoDesk)({ desk: "A 台" })).toThrow()
})

test("each Action output names a type registered by its plugin", () => {
  for (const catalog of [lookupCatalog("v1"), reviewCatalog]) {
    for (const action of catalog.actions) {
      for (const output of Object.values(action.outputs)) {
        expect(Object.hasOwn(catalog.types, output.type)).toBe(true)
      }
    }
  }
})
