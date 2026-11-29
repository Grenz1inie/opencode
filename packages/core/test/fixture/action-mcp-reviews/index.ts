import type { Catalog, Definition } from "@opencode/plugin/action"
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Schema } from "effect"
import { markers } from "./data"

const server = "branch-reviews"
const text = { type: "text", is_required: true }
const inputs = { branch: text, report: text }
const review = { reviews: { type: "review-summary", is_displayable: true } }
const visibility = {
  shared: { type: "text", is_displayable: true },
  userOnly: { type: "text", is_displayable: true, filter_from_agent: true },
  modelOnly: { type: "text", filter_from_agent: false },
  hidden: { type: "text", is_displayable: false, filter_from_agent: true },
  defaulted: { type: "text" },
}

const reviewAction = (name: string, target: string): Definition => ({
  name, target, inputs, outputs: review, renderer: "review",
  description: "Read the selected branch's customer reviews.",
})

const visibilityAction = (name: string, target: string, widget: string): Definition => ({
  name, target, inputs, outputs: visibility, widget,
  description: "Read the branch's displayable and model-only audit fields.",
})

const catalog: Catalog = {
  actions: [
    reviewAction("show_branch_reviews", "direct"),
    reviewAction("show_invocable_reviews", "invocable"),
    reviewAction("show_reviews_without_schema", "no-schema"),
    reviewAction("show_reviews_from_unlisted_tool", "unlisted"),
    visibilityAction("show_mcp_audit", "mcp-audit", "audit/fields"),
    visibilityAction("show_local_audit", "local-audit", "audit/fields"),
    visibilityAction("show_mcp_audit_fallback", "mcp-audit", "audit/invalid"),
    visibilityAction("show_local_audit_fallback", "local-audit", "audit/invalid"),
  ],
  targets: {
    direct: { kind: "mcp", server, tool: "read_reviews" },
    invocable: { kind: "mcp", server, tool: "read_invocable", adapter: "pronto-review-invocable" },
    "no-schema": { kind: "mcp", server, tool: "read_without_schema" },
    unlisted: { kind: "mcp", server, tool: "not_listed" },
    "mcp-audit": { kind: "mcp", server, tool: "read_audit" },
    "local-audit": (input) => Effect.logDebug("Review fixture local target invoked", { input }).pipe(
      Effect.as(markers("LOCAL")),
    ),
  },
  types: {
    text: Schema.String,
    "review-summary": Schema.Struct({
      reviewCount: Schema.Int,
      averageRating: Schema.Finite,
      items: Schema.Array(Schema.Struct({
        customerName: Schema.String, rating: Schema.Finite, orderDate: Schema.String, comments: Schema.String,
      })),
    }),
  },
  renderers: { review: { type: "review-summary", output: "reviews", widget: "review/customer-reviews" } },
  widgets: {
    "review/customer-reviews": {
      label: "Branch customer reviews",
      body: {
        definition: "tile/widget",
        children: [
          { definition: "tile/text", attributes: { text: "Branch reviews", variant: "h2" } },
          { definition: "tile/text", attributes: { text: "Average: {!$attrs.averageRating}/5 ({!$attrs.reviewCount} reviews)" } },
          {
            definition: "tile/column",
            meta: { forEach: "{!$attrs.items}", forItem: "$review" },
            children: [
              { definition: "tile/text", attributes: { text: "{!$review.customerName}", variant: "h4" } },
              { definition: "tile/text", attributes: { text: "{!$review.orderDate} · {!$review.rating}/5" } },
              { definition: "tile/text", attributes: { text: "{!$review.comments}" } },
            ],
          },
        ],
      },
    },
    "audit/fields": {
      label: "Branch audit fields",
      body: {
        definition: "tile/widget",
        children: [
          { definition: "tile/text", attributes: { text: "{!$attrs.shared}", variant: "h2" } },
          { definition: "tile/text", attributes: { text: "{!$attrs.userOnly}" } },
        ],
      },
    },
    "audit/invalid": {
      label: "Invalid audit widget",
      body: { definition: "tile/text", attributes: { text: "{!$attrs.shared}", emphasis: "{!$attrs.userOnly}" } },
    },
  },
}

export default Plugin.define({
  id: "fixture.action-mcp-reviews",
  effect: (context) => context.experimental.action.register(catalog).pipe(Effect.asVoid),
})
