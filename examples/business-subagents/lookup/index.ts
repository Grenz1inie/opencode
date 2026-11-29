import type { Catalog, Target } from "@opencode/plugin/action"
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Schema } from "effect"

type Version = "v1" | "v2"
const lookupName = (version: Version) => (version === "v1" ? "demo_lookup" : "demo_lookup_v2")
const lookupTarget = (version: Version) => "demo.lookup-" + version
const text = { type: "lightning__textType", is_required: true }
const available: NonNullable<Catalog["actions"][number]["available"]> = ({ sessionMetadata }) =>
  Effect.succeed(sessionMetadata?.lookupPaused !== true)
const lookupReceipt = Schema.Struct({
  label: Schema.String,
  reference: Schema.String,
  date: Schema.String,
  showChecks: Schema.Boolean,
  checks: Schema.Array(Schema.Struct({ label: Schema.String })),
})

const trace =
  (action: string, target: Target): Target =>
  (input, context) =>
    target(input, context).pipe(
      Effect.tap((output) =>
        Effect.logInfo(
          "demo.business " +
            JSON.stringify({
              action,
              input,
              output,
              sessionID: context.sessionID,
              callID: context.id,
              role: context.subagent?.name,
            }),
        ),
      ),
    )

const lookup = (version: Version): Target =>
  trace(lookupName(version), (input) =>
    Effect.sync(() => {
      const reference = String(input.reference)
      const date = String(input.date)
      return {
        id: "CASE-" + crypto.randomUUID(),
        needsApproval: reference.startsWith("REVIEW-"),
        receipt: {
          label: "查询回执 " + version,
          reference,
          date,
          showChecks: true,
          checks: [{ label: "日期已匹配" }, { label: "编号已匹配" }],
        },
      }
    }),
  )

export const lookupRole = (version: Version) => ({
  name: "demo.lookup",
  version,
  description:
    "Look up a dated case, get its quote, or schedule a desk visit. For a new REVIEW case, look it up first.",
  instructions:
    "Use the matching demo tool for the user's request. Omit missing date or desk fields so the user can fill them. " +
    "To show a card, call show_action_result with the resultId from that action. Reply in Chinese.",
  actions: [lookupName(version), "demo_quote", "demo_schedule"],
  handoffs: [
    {
      action: lookupName(version),
      target: "demo.review",
      when: { field: "needsApproval", equals: true },
      store: { recordID: "id" },
      bind: { record: "id" },
    },
  ],
})

export const lookupCatalog = (version: Version) =>
  ({
    actions: [
      {
        name: lookupName(version),
        description:
          "Look up a case using its reference and YYYY-MM-DD date. Omit date if the user has not supplied one.",
        target: lookupTarget(version),
        scope: "subagent",
        available,
        renderer: "demo/lookup",
        inputs: {
          reference: text,
          date: { type: "lightning__dateType", title: "查询日期", is_required: true, is_user_input: true },
        },
        outputs: {
          id: { type: "demoText" },
          needsApproval: { type: "demoBoolean" },
          receipt: { type: "demoLookupReceipt", is_displayable: true, filter_from_agent: true },
        },
        followups: { "change-date": { kind: "edit", field: "date", label: "改查询日期" } },
      },
      {
        name: "demo_quote",
        description: "Get the numeric quote for the case reference supplied by the host.",
        target: "demo.quote",
        scope: "subagent",
        inputs: { reference: text },
        outputs: { amount: { type: "demoAmount" } },
      },
      {
        name: "demo_schedule",
        description:
          "Schedule a desk visit. Include known desk fields in the nested desk object and leave unknown fields out.",
        target: "demo.schedule",
        scope: "subagent",
        inputs: {
          reference: text,
          desk: { type: "demoDesk", is_required: true, is_user_input: true },
          site: { ...text, bind: ({ sessionMetadata }) => Effect.succeed(sessionMetadata?.site ?? "demo-site") },
        },
        outputs: { booking: { type: "demoDesk" } },
      },
    ],
    targets: {
      "demo.lookup-v1": lookup("v1"),
      "demo.lookup-v2": lookup("v2"),
      "demo.quote": trace("demo_quote", () =>
        Effect.promise(async () => {
          const quote = await Bun.file(new URL("./quote.json", import.meta.url)).json()
          return { amount: Number(quote.amount) }
        }),
      ),
      "demo.schedule": trace("demo_schedule", (input) => Effect.succeed({ booking: input.desk })),
    },
    // v2 publishes a new declaration. Existing v1 adoptions still need the callback and target.
    actionHooks: { demo_lookup: { available } },
    types: {
      demoText: Schema.String,
      demoBoolean: Schema.Boolean,
      demoAmount: Schema.Number,
      demoLookupReceipt: lookupReceipt,
      demoDesk: Schema.Struct({ branch: Schema.String, desk: Schema.String }),
    },
    editors: {
      demoDesk: {
        lightningDesktopGenAi: {
          definition: "demo/desk-editor",
          title: "柜台信息",
          fields: [
            { path: ["branch"], type: "lightning__textType", title: "馆区", required: true },
            { path: ["desk"], type: "lightning__textType", title: "柜台", required: true },
          ],
        },
      },
    },
    renderers: { "demo/lookup": { type: "demoLookupReceipt", output: "receipt", widget: "demo/lookup-card" } },
    components: { "demo/note": { renderer: "text", attributes: { text: { required: true } } } },
    widgets: {
      "demo/lookup-card": {
        label: "查询卡",
        body: {
          definition: "tile/widget",
          children: [
            { definition: "tile/text", attributes: { variant: "h2", text: "{!$attrs.label}" } },
            { definition: "demo/note", attributes: { text: "{!$attrs.reference} · {!$attrs.date}" } },
            { definition: "tile/text", meta: { if: "{!$attrs.showChecks}" }, attributes: { text: "核对项" } },
            {
              definition: "tile/text",
              meta: { forEach: "{!$attrs.checks}", forItem: "$check" },
              attributes: { text: "{!$check.label}" },
            },
            {
              id: "search-again",
              definition: "tile/button",
              attributes: {
                label: "再查一次",
                actions: {
                  click: [
                    {
                      definition: "action/sendMessage",
                      attributes: { content: "请查询工单 {!$attrs.reference}，日期 {!$attrs.date}。" },
                    },
                  ],
                },
              },
            },
            {
              id: "hxl-docs",
              definition: "tile/button",
              attributes: {
                label: "HXL 文档",
                actions: {
                  click: [
                    {
                      definition: "action/openLink",
                      attributes: {
                        url: "https://developer.salesforce.com/docs/platform/hxl/guide/agentforce-action-output.html",
                        target: "_blank",
                      },
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    },
  }) satisfies Catalog

const version: Version = "v1"

export default Plugin.define({
  id: "example.business-lookup",
  effect: Effect.fnUntraced(function* (context) {
    yield* context.experimental.action.register(lookupCatalog(version))
    yield* context.experimental.subagent.register(lookupRole(version))
  }),
})
