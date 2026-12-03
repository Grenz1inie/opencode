import { ActionInputCard } from "@opencode/schema/action-input-card"
import type { ActionFollowup } from "@opencode/schema/action-followup"
import type { ConfigAgent } from "@opencode/schema/config/agent"
import type { Form } from "@opencode/schema/form"
import type { Tool } from "@opencode/schema/tool"
import type { WidgetResource } from "@opencode/schema/widget-resource"
import { Schema, type Effect, type Scope } from "effect"
import type { Registration } from "./effect/registration.js"

export { WidgetResource } from "@opencode/schema/widget-resource"

type Field = { readonly type: string }

export type ActionContext = Tool.RequestContext
export type FollowupCondition = (input: Schema.JsonObject, context: ActionContext) => Effect.Effect<boolean>

export interface InputField extends Field {
  readonly title?: string
  readonly is_required?: boolean
  readonly is_user_input?: boolean
  /** Supplies the encoded value from the current session at execution. Bound inputs are omitted from the model schema. */
  readonly bind?: (context: ActionContext) => Effect.Effect<Schema.Json | undefined, Tool.Error>
}

export type StandardInputType =
  | "lightning__textType"
  | "lightning__dateType"
  | "lightning__numberType"
  | "lightning__integerType"
  | "lightning__booleanType"

export interface EditorField {
  readonly path: readonly [string, ...string[]]
  readonly type: StandardInputType | "select" | "multiselect"
  readonly title: string
  readonly required?: boolean
  /** Required by choice controls. Values are the encoded string values accepted by the input type. */
  readonly options?: readonly Form.Option[]
}

export interface Editor {
  readonly definition: string
  readonly title: string
  readonly fields: readonly [EditorField, ...EditorField[]]
}

export interface Renderer {
  readonly type: string
  readonly widget: string
  /** Binds the Widget to one displayable object output. Omit to bind the full user projection. */
  readonly output?: string
  /** Maps Widget attributes to dotted paths in the user-visible named outputs. */
  readonly bindings?: Readonly<Record<string, string>>
  /** Automatically displays one A2UI Widget per record, in the order returned by the Action. */
  readonly collection?: {
    /** Dotted path to the list in the user-visible named outputs. */
    readonly path: string
    /** Dotted path to a unique, stable string ID within each record. */
    readonly key: string
    /** Maps Widget attributes to dotted paths within each record. */
    readonly bindings: Readonly<Record<string, string>>
  }
}

/** A named A2UI Widget that collects missing Action input in the chat history. */
export const InputCard = Schema.Struct({
  widget: Schema.NonEmptyString,
  event: Schema.NonEmptyString,
  fields: Schema.NonEmptyArray(Schema.NonEmptyString),
  /** Defaults to resuming the agent with the submitted inputs. */
  submit: Schema.optionalKey(ActionInputCard.SubmitMode),
  bindings: Schema.optionalKey(Schema.Record(Schema.String, Schema.NonEmptyString)),
})
export type InputCard = typeof InputCard.Type

export interface Definition {
  readonly name: string
  readonly description: string
  readonly target: string
  /** Restrict this Action to a mounted business subagent that declares it. */
  readonly scope?: "subagent"
  /** Restrict execution to a host entry rule or a confirmed Widget follow-up on a saved result. */
  readonly invocation?: "rule" | "widget"
  readonly widget?: string
  /** Selects a registered renderer for a displayable output type and takes precedence over the direct Widget. */
  readonly renderer?: string
  /** Named presentation choices. Each points to a registered renderer and describes when to use it. */
  readonly presentations?: Readonly<Record<string, { readonly renderer: string; readonly description: string }>>
  /** Ordered default names for automatic presentation. A single choice needs no explicit default. */
  readonly defaultPresentations?: readonly string[]
  /** Opens a saved input card instead of waiting when the Widget covers the missing fields. */
  readonly inputCard?: InputCard
  /** A session metadata condition preserved when a host adopts this Action. */
  readonly availableWhen?: ConfigAgent.SubagentRoute["when"]
  /** Reads current state during model discovery and again before execution. */
  readonly available?: (context: ActionContext) => Effect.Effect<boolean>
  /** Requires a fresh, explicit user decision for this invocation. */
  readonly confirmation?: { readonly title: string; readonly message: string }
  /** Card commands keyed by stable operation ID. Editing only exposes the declared input field. */
  readonly followups?: Readonly<Record<string, ActionFollowup.Operation & {
    /** Rechecks whether this saved input is eligible when the operation is requested and before dispatch. */
    readonly available?: FollowupCondition
  }>>
  readonly inputs: Readonly<Record<string, InputField>>
  readonly outputs: Readonly<
    Record<string, Field & { readonly is_displayable?: boolean; readonly filter_from_agent?: boolean }>
  >
}

export type Target = (input: Schema.JsonObject, context: Tool.Context) => Effect.Effect<unknown, Tool.Error>

export interface ActionHooks {
  readonly available?: NonNullable<Definition["available"]>
  readonly bind?: Readonly<Record<string, NonNullable<InputField["bind"]>>>
  readonly followups?: Readonly<Record<string, FollowupCondition>>
}

export interface McpTarget extends Schema.Schema.Type<typeof McpTarget> {}
/** Resolves the original tool name on a configured MCP server in the Action's Location. */
export const McpTarget = Schema.Struct({
  kind: Schema.Literal("mcp"),
  server: Schema.NonEmptyString,
  tool: Schema.NonEmptyString,
  /** Extracts the named reviews value from the existing Pronto Invocable response. */
  adapter: Schema.optionalKey(Schema.Literal("pronto-review-invocable")),
})

export interface Catalog {
  readonly actions: readonly Definition[]
  readonly targets: Readonly<Record<string, Target | McpTarget>>
  readonly types: Readonly<Record<string, Schema.Codec<Schema.Json, Schema.Json>>>
  /** Runtime callbacks keyed by Action name for adopted declarations that are no longer published. */
  readonly actionHooks?: Readonly<Record<string, ActionHooks>>
  /** Editors keyed by input type and then by channel, such as `lightningDesktopGenAi`. */
  readonly editors?: Readonly<Record<string, Readonly<Record<string, Editor>>>>
  readonly renderers?: Readonly<Record<string, Renderer>>
  /** Widgets available by name in this Location. An Action prefers its own catalog's Widget. */
  readonly widgets?: Readonly<Record<string, WidgetResource.Definition>>
  /** Components shared in this Location. A Widget prefers its own catalog's components. Built-in nodes keep their definitions. */
  readonly components?: WidgetResource.Components
}

export interface ExperimentalActionDomain {
  /** Adds the catalog to this Location until disposal. Shared resource names use the latest active registration. */
  readonly register: (catalog: Catalog) => Effect.Effect<Registration, never, Scope.Scope>
}
