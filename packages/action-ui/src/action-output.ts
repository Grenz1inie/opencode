export * as ActionOutput from "./action-output.js"

import { Schema } from "effect"
import { ActionInputCard } from "@opencode/schema/action-input-card"
import { Agent } from "@opencode/schema/agent"
import { Location } from "@opencode/schema/location"
import { SessionMessage } from "@opencode/schema/session-message"
import { WidgetResource } from "@opencode/schema/widget-resource"

type Policy = { readonly is_displayable?: boolean; readonly filter_from_agent?: boolean }
type Projections = { readonly user: Schema.JsonObject; readonly model: Schema.JsonObject }

export type Binding<View> = { view?: View; path?: string; rejectedOutput?: string }

export const Diagnostic = Schema.Struct({
  stage: Schema.Literals(["call", "structured", "mcpSchema", "actionSchema", "actionResult", "renderer", "widget"]),
  path: Schema.String,
  package: Schema.optionalKey(Schema.String),
})
export type Diagnostic = typeof Diagnostic.Type

const viewFields = {
  id: Schema.NonEmptyString,
  output: Schema.optionalKey(Schema.NonEmptyString),
  attributes: Schema.optionalKey(Schema.JsonObject),
}

const HxlView = Schema.Struct({
  ...viewFields,
  ...WidgetResource.Hxl.fields,
  components: Schema.optionalKey(WidgetResource.Components),
})
const A2uiView = Schema.Struct({
  ...viewFields,
  ...WidgetResource.A2ui.fields,
  records: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.NonEmptyString, attributes: Schema.JsonObject }))),
})
export type A2uiView = typeof A2uiView.Type

export const View = Schema.Union([HxlView, A2uiView])
export type View = typeof View.Type

const namedPresentation = { name: Schema.NonEmptyString, resultId: Schema.NonEmptyString }
export const NamedPresentation = Schema.Union([
  Schema.Struct({ ...namedPresentation, view: View }),
  Schema.Struct({ ...namedPresentation, diagnostic: Diagnostic }),
])
export type NamedPresentation = typeof NamedPresentation.Type

export const Presentation = Schema.Struct({
  outputs: Schema.JsonObject,
  widget: Schema.optionalKey(Schema.String),
  view: Schema.optionalKey(View),
  presentations: Schema.optionalKey(Schema.Array(NamedPresentation)),
})
export type Presentation = typeof Presentation.Type

export const InputCard = Schema.Struct({
  action: Schema.NonEmptyString,
  provider: Schema.NonEmptyString,
  location: Location.Ref,
  promptID: SessionMessage.ID,
  submit: Schema.optionalKey(ActionInputCard.SubmitMode),
  dispatch: Schema.optionalKey(Schema.Struct({ id: Schema.String, definition: Schema.String })),
  subagent: Schema.optionalKey(Schema.Struct({
    name: Agent.BusinessSubagentSelection.fields.name,
    version: Agent.BusinessSubagentSelection.fields.version,
  })),
  boundFields: Schema.optionalKey(Schema.Array(Schema.String)),
  fields: Schema.NonEmptyArray(Schema.NonEmptyString),
  event: Schema.Struct({ name: Schema.NonEmptyString, component: Schema.NonEmptyString }),
  revision: Schema.NonEmptyString,
})
export type InputCard = typeof InputCard.Type

export const RendererReference = Schema.Struct({
  type: Schema.NonEmptyString,
  widget: Schema.NonEmptyString,
  output: Schema.optionalKey(Schema.NonEmptyString),
})
export type RendererReference = typeof RendererReference.Type

const referenceFields = {
  id: Schema.NonEmptyString,
  types: Schema.Record(Schema.String, Schema.NonEmptyString),
  renderer: Schema.optionalKey(RendererReference),
  automatic: Schema.optionalKey(Schema.Literal(true)),
}

export const Reference = Schema.Struct({
  ...referenceFields,
  recovery: Schema.optionalKey(Schema.Struct({
    action: Schema.NonEmptyString,
    provider: Schema.NonEmptyString,
    agent: Agent.ID,
    subagent: Schema.optionalKey(Schema.Struct({
      name: Agent.BusinessSubagentSelection.fields.name,
      version: Agent.BusinessSubagentSelection.fields.version,
    })),
  })),
  presentations: Schema.optionalKey(Schema.Record(
    Schema.NonEmptyString,
    Schema.Struct({ renderer: RendererReference, view: View }),
  )),
})

const isAutomatic = Schema.is(Schema.Struct({ automatic: Schema.Literal(true) }))

export function automaticallyDisplayed(metadata: Readonly<Record<string, unknown>> | undefined) {
  return isAutomatic(metadata?.actionResult)
}

export const Selection = Schema.Struct({
  ...referenceFields,
  choice: Schema.optionalKey(Schema.Literal(true)),
  result: Presentation,
  origin: Schema.Struct({
    messageID: Schema.NonEmptyString,
    callID: Schema.NonEmptyString,
    followup: Schema.Boolean,
  }),
})
export type Selection = typeof Selection.Type

export function selectedPresentation({ result, types, renderer, choice }: Selection): Presentation | undefined {
  if (!Object.keys(result.outputs).length) return
  if (!renderer) return result

  const { output, type, widget } = renderer
  const fields = output === undefined ? Object.keys(result.outputs) : [output]
  if (
    !result.view || result.view.id !== widget ||
    !fields.some((name) => Object.hasOwn(result.outputs, name) && types[name] === type)
  ) return
  const { output: _, ...view } = result.view
  const outputs = choice
    ? view.attributes ?? (output === undefined ? result.outputs : { [output]: result.outputs[output] })
    : result.outputs
  return { outputs, view: { ...view, ...(output !== undefined && { output }) } }
}

/** One policy governs the entire named value. Undeclared outputs stay out of both projections. */
export function project(policies: Readonly<Record<string, Policy>>, validated: Schema.JsonObject): Projections {
  const entries = Object.entries(policies).flatMap(([name, policy]) => {
    const value = validated[name]
    return Object.hasOwn(validated, name) && value !== undefined ? [{ name, policy, value }] : []
  })
  return {
    user: Object.fromEntries(entries.filter(({ policy }) => policy.is_displayable === true).map(({ name, value }) => [name, value])),
    model: Object.fromEntries(entries.filter(({ policy }) => policy.filter_from_agent !== true).map(({ name, value }) => [name, value])),
  }
}

export function result(projections: Projections, widget?: string | View, diagnostic?: Diagnostic) {
  const presentation =
    typeof widget === "object" ? { view: widget }
    : widget !== undefined && Object.keys(projections.user).length > 0 ? { widget }
    : {}

  return {
    content: JSON.stringify(projections.model),
    metadata: {
      ...(diagnostic && { actionDiagnostic: diagnostic }),
      actionOutput: {
        outputs: projections.user,
        ...presentation,
      },
    },
  }
}
