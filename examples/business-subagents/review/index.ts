import type { Catalog, Target } from "@opencode/plugin/action"
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Schema } from "effect"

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

export const reviewRole = {
  name: "demo.review",
  version: "v1",
  description: "Approve a case whose generated CASE identifier is already known or bound by a handoff.",
  instructions:
    "Call demo_approve for the case supplied by the handoff. Wait for the user's confirmation in OpenCode. " +
    "If the caller wants the approval card, call show_action_result with the approval resultId when the tool completes. Reply in Chinese.",
  actions: ["demo_approve"],
}

export const reviewCatalog = {
  actions: [
    {
      name: "demo_approve",
      description: "Approve the bound case. OpenCode asks the user to confirm.",
      target: "demo.approve",
      scope: "subagent",
      inputs: { record: { type: "lightning__textType", is_required: true } },
      confirmation: { title: "确认审批", message: "批准这条模拟记录？" },
      outputs: {
        status: { type: "demoText" },
        receipt: { type: "demoApprovalReceipt", is_displayable: true, filter_from_agent: true },
      },
      renderer: "demo/review",
    },
    {
      name: "demo_flag_quote",
      description: "Flag a demo quote of at least 100 for review.",
      target: "demo.flag",
      invocation: "rule",
      inputs: { amount: { type: "lightning__numberType", is_required: true } },
      outputs: { status: { type: "demoText" } },
    },
  ],
  targets: {
    "demo.approve": trace("demo_approve", (input) =>
      Effect.succeed({
        status: "已批准",
        receipt: { label: "已批准", record: input.record },
      }),
    ),
    "demo.flag": trace("demo_flag_quote", () => Effect.succeed({ status: "报价已标记复核" })),
  },
  types: {
    demoText: Schema.String,
    demoText: Schema.String,
    demoApprovalReceipt: Schema.Struct({ label: Schema.String, record: Schema.String }),
  },
  renderers: { "demo/review": { type: "demoApprovalReceipt", output: "receipt", widget: "demo/approval-card" } },
  widgets: {
    "demo/approval-card": {
      label: "审批卡",
      body: {
        definition: "tile/widget",
        children: [
          { definition: "tile/text", attributes: { variant: "h2", text: "审批记录" } },
          { definition: "tile/text", attributes: { text: "{!$attrs.label} · {!$attrs.record}" } },
        ],
      },
    },
  },
} satisfies Catalog

export default Plugin.define({
  id: "example.business-review",
  effect: Effect.fnUntraced(function* (context) {
    yield* context.experimental.action.register(reviewCatalog)
    yield* context.experimental.subagent.register(reviewRole)
  }),
})
