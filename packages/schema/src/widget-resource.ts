export * as WidgetResource from "./widget-resource.js"

import { Schema } from "effect"
import { ActionFollowup } from "./action-followup.js"
import { optional } from "./schema.js"

export const ComponentRenderer = Schema.Literals(["widget", "column", "row", "text", "icon", "separator", "button", "badge"])
  .annotate({ identifier: "WidgetResource.ComponentRenderer" })
export type ComponentRenderer = typeof ComponentRenderer.Type

const Attribute = Schema.Struct({
  required: optional(Schema.Boolean),
  values: optional(Schema.Array(Schema.String)),
})

export const Component = Schema.Struct({
  renderer: ComponentRenderer,
  attributes: Schema.Record(Schema.String, Attribute),
  click: optional(Schema.Union([Schema.Literal(true), Schema.Array(Schema.NonEmptyString)])),
}).annotate({ identifier: "WidgetResource.Component" })
export interface Component extends Schema.Schema.Type<typeof Component> {}

export const Components = Schema.Record(Schema.String, Component).annotate({ identifier: "WidgetResource.Components" })
export type Components = typeof Components.Type

export type Node = {
  readonly definition: string
  readonly id?: string
  readonly attributes?: Readonly<Record<string, Schema.Json | undefined>>
  readonly children?: readonly Node[]
  readonly meta?: { readonly forEach?: string; readonly forItem?: string; readonly if?: string }
}

export const Node: Schema.Codec<Node> = Schema.Struct({
  definition: Schema.NonEmptyString,
  id: Schema.optionalKey(Schema.String),
  attributes: Schema.optionalKey(Schema.JsonObject),
  children: Schema.optionalKey(Schema.Array(Schema.suspend(() => Node))),
  meta: Schema.optionalKey(
    Schema.Struct({
      forEach: Schema.optionalKey(Schema.String),
      forItem: Schema.optionalKey(Schema.String),
      if: Schema.optionalKey(Schema.String),
    }),
  ),
})

export interface Hxl extends Schema.Schema.Type<typeof Hxl> {}
export const Hxl = Schema.Struct({
  format: optional(Schema.Literal("hxl")),
  label: Schema.NonEmptyString,
  body: Node,
}).annotate({ identifier: "WidgetResource.Hxl" })

const A2uiComponent = Schema.Union([
  Schema.Struct({
    id: Schema.NonEmptyString,
    component: Schema.Literals(["Column", "Row"]),
    children: Schema.Array(Schema.NonEmptyString),
    align: optional(Schema.Literals(["start", "center", "end", "stretch"])),
    justify: optional(Schema.Literals(["start", "center", "end", "spaceBetween", "spaceAround", "spaceEvenly", "stretch"])),
  }),
  Schema.Struct({
    id: Schema.NonEmptyString,
    component: Schema.Literal("Button"),
    child: Schema.NonEmptyString,
    variant: optional(Schema.Literals(["default", "primary", "borderless"])),
    action: Schema.Union([
      Schema.Struct({ event: Schema.Struct({ name: Schema.NonEmptyString }) }),
      Schema.Struct({ functionCall: ActionFollowup.FunctionCall }),
    ]),
  }),
  Schema.Struct({
    id: Schema.NonEmptyString,
    component: Schema.Literal("Text"),
    text: Schema.Union([
      Schema.String,
      Schema.Struct({ "@path": Schema.NonEmptyString }),
      Schema.Struct({ "@call": Schema.Literal("formatString"), args: Schema.Struct({ value: Schema.String }) }),
    ]),
    variant: optional(Schema.Literals(["body", "caption"])),
  }),
])

export interface A2uiTemplate extends Schema.Schema.Type<typeof A2uiTemplate> {}
export const A2uiTemplate = Schema.Struct({
  format: Schema.Literal("a2ui"),
  version: Schema.Literal("1.0"),
  catalogId: Schema.Literal("https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"),
  body: Schema.Array(A2uiComponent).check(
    Schema.makeFilter((components) => components.some((component) => component.id === "root") || "Expected a root component"),
  ),
}).annotate({ identifier: "WidgetResource.A2uiTemplate" })

export interface A2ui extends Schema.Schema.Type<typeof A2ui> {}
export const A2ui = Schema.Struct({ label: Schema.NonEmptyString, ...A2uiTemplate.fields })
  .annotate({ identifier: "WidgetResource.A2ui" })

export const Definition = Schema.Union([Hxl, A2ui]).annotate({ identifier: "WidgetResource.Definition" })
export type Definition = typeof Definition.Type
