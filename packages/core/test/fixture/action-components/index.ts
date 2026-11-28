import type { Catalog, Definition } from "@opencode/plugin/action"
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Schema } from "effect"
import storefrontMenu from "./pronto/storefrontMenu.json" with { type: "json" }

const menuWidget = "@widget/c/storefrontMenu"
const inspectionWidget = "checks/inspection"
const menu = {
  name: "show_registered_menu",
  description: "Display a storefront menu using the supplied name and price for the first dish.",
  target: "fixture://menu",
  renderer: "pronto/menu",
  inputs: {
    storefrontName: { type: "lightning__textType", is_required: true },
    firstPrice: { type: "lightning__textType", is_required: true },
  },
  outputs: { menu: { type: "menu", is_displayable: true } },
} satisfies Definition

const inspection = {
  name: "show_registered_inspection",
  description: "Display two inspection checks with their status badges.",
  target: "fixture://inspection",
  renderer: "checks/inspection",
  inputs: { firstReady: { type: "lightning__booleanType", is_required: true } },
  outputs: { inspection: { type: "inspection", is_displayable: true } },
} satisfies Definition

export default Plugin.define({
  id: "fixture.action-components",
  effect: (context) => context.experimental.action.register({
    actions: [
      menu,
      inspection,
      { ...inspection, name: "show_unknown_component", renderer: "checks/unknown" },
      { ...inspection, name: "show_unsupported_attribute", renderer: "checks/unsupported" },
    ],
    types: {
      menu: Schema.Struct({
        storefrontName: Schema.String,
        summaryLabel: Schema.String,
        items: Schema.Array(Schema.Struct({ name: Schema.String, priceLabel: Schema.String, description: Schema.String })),
      }),
      inspection: Schema.Struct({
        checks: Schema.Array(Schema.Struct({ reference: Schema.String, label: Schema.String, variant: Schema.String })),
      }),
    },
    targets: {
      [menu.target]: (input) => Effect.succeed({
        menu: {
          storefrontName: input.storefrontName,
          summaryLabel: "2 dishes",
          items: [
            { name: "Ginger Yam", priceLabel: input.firstPrice, description: "Roasted yam with ginger." },
            { name: "Lime Rice", priceLabel: "$11.20", description: "Steamed rice with lime." },
          ],
        },
      }),
      [inspection.target]: (input) => Effect.succeed({
        inspection: {
          checks: [
            { reference: "QA-31", label: "Pressure check", variant: input.firstReady ? "success" : "warning" },
            { reference: "QA-32", label: "Visual check", variant: "info" },
          ],
        },
      }),
    },
    renderers: {
      [menu.renderer]: { type: "menu", output: "menu", widget: menuWidget },
      [inspection.renderer]: { type: "inspection", output: "inspection", widget: inspectionWidget },
      "checks/unknown": { type: "inspection", output: "inspection", widget: "checks/unknown" },
      "checks/unsupported": { type: "inspection", output: "inspection", widget: "checks/unsupported" },
    },
    components: {
      "tile/badge": {
        renderer: "badge",
        attributes: {
          label: { required: true },
          variant: { values: ["secondary", "info", "success", "warning", "error"] },
        },
      },
    },
    widgets: {
      [menuWidget]: { label: "Storefront menu", body: storefrontMenu.contentBody.widgetBody },
      [inspectionWidget]: {
        label: "Dispatch checks",
        body: {
          definition: "tile/widget",
          children: [
            { definition: "tile/text", attributes: { text: "Dispatch checks", variant: "h2" } },
            {
              definition: "tile/column",
              meta: { forEach: "{!$attrs.checks}", forItem: "$check" },
              children: [{
                definition: "tile/row",
                attributes: { gap: "md", justify: "between" },
                children: [
                  { definition: "tile/text", attributes: { text: "{!$check.reference}" } },
                  { definition: "tile/badge", attributes: { label: "{!$check.label}", variant: "{!$check.variant}" } },
                ],
              }],
            },
          ],
        },
      },
      "checks/unknown": {
        label: "Unknown component fixture",
        body: { definition: "tile/not-registered" },
      },
      "checks/unsupported": {
        label: "Unsupported attribute fixture",
        body: { definition: "tile/badge", attributes: { label: "Probe", title: "Unsupported" } },
      },
    },
  } satisfies Catalog).pipe(Effect.asVoid),
})
