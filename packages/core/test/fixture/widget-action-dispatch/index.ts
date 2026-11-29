import type { Catalog, Definition, WidgetResource } from "@opencode/plugin/action"
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Schema } from "effect"
import storefrontMenu from "../action-components/pronto/storefrontMenu.json" with { type: "json" }

const text = { type: "lightning__textType", is_required: true }
const menu = {
  name: "dispatch_show_menu",
  description: "Show a storefront menu with its declared message button.",
  target: "fixture://widget-menu",
  renderer: "dispatch/menu",
  inputs: { marker: text },
  outputs: { menu: { type: "menu", is_displayable: true } },
} satisfies Definition
const link = {
  name: "dispatch_show_reference",
  description: "Show a reference with its declared navigation button.",
  target: "fixture://widget-reference",
  renderer: "dispatch/reference",
  inputs: { marker: text, url: text },
  outputs: { reference: { type: "reference", is_displayable: true } },
} satisfies Definition
const followup = {
  name: "dispatch_record_followup",
  description: "Record the storefront selected in the user message.",
  target: "fixture://widget-followup",
  inputs: { marker: text },
  outputs: { receipt: { type: "marker", is_displayable: true } },
} satisfies Definition

function relabelMenu(node: WidgetResource.Node): WidgetResource.Node {
  if (node.definition === "tile/button")
    return { ...node, attributes: { ...node.attributes, label: "Review selected storefront" } }

  return { ...node, ...(node.children && { children: node.children.map(relabelMenu) }) }
}

function referenceWidget(label: string, definition = "action/openLink"): WidgetResource.Definition {
  return {
    label: "Reference destination",
    body: {
      definition: "tile/widget",
      children: [
        { definition: "tile/text", attributes: { text: "{!$attrs.marker}", variant: "h2" } },
        {
          definition: "tile/button",
          attributes: {
            label,
            actions: { click: [{
              definition,
              attributes: { url: "{!$attrs.url}", target: "_blank" },
            }] },
          },
        },
      ],
    },
  }
}

export default Plugin.define({
  id: "fixture.widget-action-dispatch",
  effect: (context) => context.experimental.action.register({
    actions: [
      menu,
      { ...menu, name: "dispatch_show_menu_renamed", renderer: "dispatch/menu-renamed" },
      link,
      { ...link, name: "dispatch_show_reference_renamed", renderer: "dispatch/reference-renamed" },
      { ...link, name: "dispatch_show_unknown", renderer: "dispatch/unknown" },
      followup,
    ],
    types: {
      menu: Schema.Struct({
        storefrontName: Schema.String,
        summaryLabel: Schema.String,
        items: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String, priceLabel: Schema.String })),
      }),
      reference: Schema.Struct({ marker: Schema.String, url: Schema.String }),
      marker: Schema.String,
    },
    targets: {
      [menu.target]: (input, context) =>
        Effect.logInfo("Widget menu fixture ran", { marker: input.marker, callID: context.id }).pipe(
          Effect.as({
            menu: {
              storefrontName: input.marker,
              summaryLabel: "1 dish",
              items: [{ name: "Fixture dish", description: "Storefront fixture.", priceLabel: "$8.40" }],
            },
          }),
        ),
      [link.target]: (input, context) =>
        Effect.logInfo("Widget reference fixture ran", { marker: input.marker, callID: context.id }).pipe(
          Effect.as({ reference: { marker: input.marker, url: input.url } }),
        ),
      [followup.target]: (input, context) =>
        Effect.logInfo("Widget follow-up fixture ran", { marker: input.marker, callID: context.id })
          .pipe(Effect.as({ receipt: input.marker })),
    },
    renderers: {
      [menu.renderer]: { type: "menu", output: "menu", widget: "@widget/c/storefrontMenu" },
      "dispatch/menu-renamed": { type: "menu", output: "menu", widget: "dispatch/menu-renamed" },
      [link.renderer]: { type: "reference", output: "reference", widget: "dispatch/reference" },
      "dispatch/reference-renamed": { type: "reference", output: "reference", widget: "dispatch/reference-renamed" },
      "dispatch/unknown": { type: "reference", output: "reference", widget: "dispatch/unknown" },
    },
    components: {
      "tile/badge": { renderer: "badge", attributes: { label: { required: true }, variant: {} } },
    },
    widgets: {
      "@widget/c/storefrontMenu": { label: "Storefront menu", body: storefrontMenu.contentBody.widgetBody },
      "dispatch/menu-renamed": { label: "Storefront menu", body: relabelMenu(storefrontMenu.contentBody.widgetBody) },
      "dispatch/reference": referenceWidget("Visit reference page"),
      "dispatch/reference-renamed": referenceWidget("Open selected reference"),
      "dispatch/unknown": referenceWidget("Run unresolved action", "action/notRegistered"),
    },
  } satisfies Catalog).pipe(Effect.asVoid),
})
