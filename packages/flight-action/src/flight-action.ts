import type { ActionConfig } from "@opencode/schema/mcp"
export * as FlightAction from "./flight-action.js"

export { CustomerReviews } from "./customer-reviews.js"
export { ActionOutput, Widget } from "@opencode/action-ui"
export { LightningEditor } from "./lightning-editor.js"
export { CaseAction } from "./case-action.js"

import { Schema, SchemaIssue } from "effect"
import { ActionOutput, type Widget } from "@opencode/action-ui"
import type { ActionFollowup } from "@opencode/schema/action-followup"
import { LightningEditor } from "./lightning-editor.js"

const city = LightningEditor.NonblankText
const date = LightningEditor.CalendarDate

export const Input = Schema.Struct({
  originCity: city.annotate({ description: "The origin city provided by the user." }),
  destinationCity: city.annotate({ description: "The destination city provided by the user." }),
  dateOfTravel: date.annotate({ description: "The travel date specified by the user, YYYY-MM-DD. Omit if unknown." }),
})
export type Input = typeof Input.Type

const Flight = Schema.Struct({
  number: Schema.String,
  departure: Schema.String,
  arrival: Schema.String,
  duration: Schema.String,
  fare: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
})
export const Results = Schema.Struct({ ...Input.fields, flights: Schema.Array(Flight) })
type Results = typeof Results.Type

export const definition = {
  name: "find_flights",
  target: "local://flight-search",
  inputs: {
    originCity: { lightningType: "lightning__textType", is_required: true, is_user_input: true },
    destinationCity: { lightningType: "lightning__textType", is_required: true, is_user_input: true },
    dateOfTravel: { lightningType: "lightning__dateType", is_required: true, is_user_input: true },
  },
  outputs: {
    results: { complex_data_type_name: "c__flightResults", is_displayable: true, filter_from_agent: false },
  },
} as const

type InputKey = keyof Input
type InputPolicy = Partial<Record<InputKey, { is_required?: boolean; is_user_input?: boolean }>>
const inputKeys = ["originCity", "destinationCity", "dateOfTravel"] as const
const labels = { originCity: "Origin city", destinationCity: "Destination city", dateOfTravel: "Departure date" }

type InputField = LightningEditor.Field<InputKey> & { required: true }
type InputRequest = { values: Partial<Input>; fields: InputField[] }

const dateField = LightningEditor.standardField("dateOfTravel", "lightning__dateType", labels.dateOfTravel, true)
const Draft = Schema.Struct({
  originCity: Schema.optionalKey(Schema.Unknown),
  destinationCity: Schema.optionalKey(Schema.Unknown),
  dateOfTravel: Schema.optionalKey(Schema.Unknown),
})

export function formable(key: string, policy: InputPolicy = definition.inputs) {
  return inputKeys.some((field) => field === key && policy[field]?.is_user_input === true)
}

export function prepare(input: unknown, policy: InputPolicy = definition.inputs): InputRequest {
  const draft = Schema.decodeUnknownSync(Draft)(input)
  const values: Partial<Record<InputKey, string>> = {}
  const fields = inputKeys.flatMap<InputField>((key) => {
    const value = Schema.decodeUnknownOption(Input.fields[key])(draft[key])
    if (value._tag === "Some") {
      values[key] = value.value
      return []
    }
    if (policy[key]?.is_required !== true) return []
    if (!formable(key, policy)) throw new Error(`Missing or invalid input: ${labels[key]}`)
    return [LightningEditor.standardField(key, definition.inputs[key].lightningType, labels[key], true)]
  })
  return { values, fields }
}

export const renderer = {
  renderer: {
    componentOverrides: {
      $: {
        definition: "@widget/c/flightResults",
        attributes: {
          originCity: "{!$attrs.originCity}",
          destinationCity: "{!$attrs.destinationCity}",
          dateOfTravel: "{!$attrs.dateOfTravel}",
          flights: "{!$attrs.flights}",
        },
      },
    },
  },
} as const

const override = renderer.renderer.componentOverrides.$
export const widget = override.definition

export const View = Schema.Struct({
  definition: Schema.Literal(override.definition),
  attributes: Results,
})
export type View = typeof View.Type

export const changeDate = {
  widget,
  node: "change-date",
  definition: "action/sendMessage",
} as const satisfies Widget.Operation

export const retry = { widget, node: "retry-search", definition: "action/sendMessage" } as const satisfies Widget.Operation

export const followups = {
  [changeDate.node]: {
    kind: "edit",
    field: "dateOfTravel",
    label: "Change flight date",
    trigger: changeDate,
    attempt: "reschedule",
  },
  [retry.node]: {
    kind: "retry",
    label: "Retry flight search",
    trigger: retry,
    attempt: "retry",
  },
} as const satisfies Record<string, ActionFollowup.Operation & { trigger: Widget.Operation; attempt: Attempt }>

export function followup(operation: Widget.Operation | undefined) {
  if (operation?.widget !== widget) return

  return Object.values(followups).find(({ trigger }) =>
    trigger.node === operation.node && trigger.definition === operation.definition,
  )
}

export function reschedule(view: View, operation: Widget.Operation | undefined) {
  const registered = followup(operation)

  if (operation?.widget !== view.definition || registered?.kind !== "edit") return

  const { originCity, destinationCity } = view.attributes

  return { values: { originCity, destinationCity }, fields: [{ ...dateField, default: view.attributes[registered.field] }] as const }
}

export function isRetry(operation: Widget.Operation | undefined) {
  return followup(operation)?.kind === "retry"
}

export type Attempt = "search" | "reschedule" | "retry"

export function simulate(input: Input, attempt?: Attempt): Results {
  if (attempt && input.dateOfTravel === "2026-12-04") return { ...input, flights: [] }

  if (attempt && input.dateOfTravel === "2026-12-08" && attempt !== "retry") throw new Error("Flight search failed")

  return {
    ...input,
    flights: [
      { number: "CA 1741", departure: "08:20", arrival: "11:10", duration: "2h 50m", fare: input.dateOfTravel === "2026-12-06" ? 570 : 560 },
      { number: "MU 5495", departure: "14:10", arrival: "17:05", duration: "2h 55m", fare: 620 },
    ],
  }
}

type TargetRegistry = Readonly<Record<typeof definition.target, (input: Input, attempt?: Attempt) => unknown>>

const targets: TargetRegistry = { "local://flight-search": simulate }
const lightningTypes = { c__flightResults: Results }

export function run(
  input: unknown,
  { attempt, registry = targets }: { attempt?: Attempt; registry?: TargetRegistry } = {},
) {
  const query = Schema.decodeUnknownSync(Input)(input)
  const target = registry[definition.target]
  const output = definition.outputs.results
  const results = Schema.decodeUnknownSync(lightningTypes[output.complex_data_type_name])(target(query, attempt))
  const projections = ActionOutput.project(definition.outputs, { results })
  const bound = bind(projections.user)
  return {
    user: bound.view,
    model: projections.model,
    tool: ActionOutput.result(projections, Object.hasOwn(projections.user, "results") ? widget : undefined),
  }
}

const decodeResults = Schema.decodeUnknownResult(Results)
const decodeView = Schema.decodeUnknownResult(View)
const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()

export function bind(
  outputs: Schema.JsonObject,
  attributes: Readonly<Record<string, string>> = override.attributes,
): ActionOutput.Binding<View> {
  if (!Object.hasOwn(outputs, "results")) return { path: "$.outputs.results" }

  const results = decodeResults(outputs.results)
  if (results._tag === "Failure") {
    const path = formatIssues(results.failure.issue).issues[0]?.path
    return {
      rejectedOutput: "results",
      path: "$.outputs.results" + (path?.length ? "." + path.map(String).join(".") : ""),
    }
  }

  const bound = Object.fromEntries(
    Object.entries({ ...override.attributes, ...attributes }).map(([name, expression]) =>
      [name, readBinding(expression, { $attrs: results.success })],
    ),
  )
  const decoded = decodeView({ definition: widget, attributes: bound })
  if (decoded._tag === "Success") return { view: decoded.success }
  const path = formatIssues(decoded.failure.issue).issues[0]?.path
  return { path: "$" + (path?.length ? "." + path.map(String).join(".") : ".attributes") }
}

export function readBinding(expression: string, scope: Readonly<Record<string, unknown>>): unknown {
  const path = /^\{!([$\w]+(?:\.\w+)+)\}$/.exec(expression)?.[1]
  return path?.split(".").reduce<unknown>((value, key) => {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined
    // SAFETY: the JSON binding reads one checked own property, including reactive store properties.
    return (value as Readonly<Record<string, unknown>>)[key]
  }, scope)
}

export function projectLegacyMcp(structured: Schema.JsonObject, action: ActionConfig) {
  const results = decodeResults(structured.results)
  if (results._tag === "Failure") {
    return { error: { stage: "actionSchema", path: "$.structuredContent.results", outputs: {} } } as const
  }

  const projections = ActionOutput.project(
    { ...definition.outputs, ...action.outputs },
    { ...structured, results: results.success },
  )
  const binding = bind({ results: results.success }, action.attributes)
  if (!binding.view) {
    return { error: { stage: "widget", path: binding.path ?? "$.attributes", outputs: projections.user } } as const
  }

  const visible = Object.hasOwn(projections.user, "results")
  const value = {
    output: projections.model,
    ...ActionOutput.result(
      {
        model: projections.model,
        user: visible ? { ...projections.user, results: binding.view.attributes } : projections.user,
      },
      visible ? widget : undefined,
    ),
  }
  return { value } as const
}
