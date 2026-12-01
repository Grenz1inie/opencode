export * as BusinessWidget from "./business-widget.js"

import type { StandardInputType } from "@opencode/plugin/action"
import { WidgetResource } from "@opencode/schema/widget-resource"
import { Hash } from "@opencode/util/hash"
import { Effect, Result, Schema, SchemaIssue } from "effect"
import path from "node:path"
import { ActionInput } from "../tool/action-input.js"

type ObjectField = {
  readonly "lightning:type": "lightning__objectType"
  readonly properties?: Readonly<Record<string, Field>>
  readonly required?: readonly string[]
}
export type Field =
  | { readonly "lightning:type": StandardInputType }
  | ObjectField
  | { readonly "lightning:type": "lightning__listType"; readonly items?: Field }

const ObjectField: Schema.Codec<ObjectField> = Schema.Struct({
  "lightning:type": Schema.Literal("lightning__objectType"),
  properties: Schema.optionalKey(
    Schema.Record(
      Schema.NonEmptyString,
      Schema.suspend(() => Field),
    ),
  ),
  required: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
}).check(
  Schema.makeFilter(({ required, properties }) => {
    const index = required?.findIndex((name) => !Object.hasOwn(properties ?? {}, name)) ?? -1
    if (index >= 0) return { path: ["required", index], issue: "Expected a declared Widget attribute" }
  }),
)
const Field: Schema.Codec<Field> = Schema.Union([
  Schema.Struct({
    "lightning:type": Schema.Literals([
      "lightning__textType",
      "lightning__dateType",
      "lightning__numberType",
      "lightning__integerType",
      "lightning__booleanType",
    ]),
  }),
  ObjectField,
  Schema.Struct({
    "lightning:type": Schema.Literal("lightning__listType"),
    items: Schema.optionalKey(Schema.suspend(() => Field)),
  }),
])
export const decodeContract = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      title: Schema.optionalKey(Schema.NonEmptyString),
      type: Schema.Literal("object"),
      properties: Schema.Struct({ attributes: ObjectField }),
    }),
  ),
)
const decodeCompositionJSON = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))
const decodeA2uiComposition = Schema.decodeUnknownResult(WidgetResource.A2uiTemplate)
const decodeHxlComposition = Schema.decodeUnknownResult(Schema.Struct({
  type: Schema.Literal("lightning__agentforceWidget"),
  contentBody: Schema.Struct({ widgetBody: WidgetResource.Node }),
}))
const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()

const scalars = { ...ActionInput.standardTypes, lightning__textType: Schema.String }

function compile(field: Field): Schema.Codec<Schema.Json> {
  switch (field["lightning:type"]) {
    case "lightning__objectType": {
      if (!field.properties) return Schema.JsonObject
      const required = new Set(field.required)
      return Schema.Struct(
        Object.fromEntries(
          Object.entries(field.properties).map(([name, child]) => {
            const schema = compile(child)
            return [name, required.has(name) ? schema : Schema.optionalKey(schema)]
          }),
        ),
      )
    }
    case "lightning__listType":
      return Schema.Array(field.items ? compile(field.items) : Schema.Json)
    default:
      return scalars[field["lightning:type"]]
  }
}

export type Asset =
  | {
      readonly resource: WidgetResource.Definition
      readonly invalidAttribute: (attributes: Schema.JsonObject) => readonly PropertyKey[] | undefined
    }
  | { readonly field: string }

export type Catalog = {
  readonly package: string
  readonly assets: ReadonlyMap<string, Asset>
}

const read = (file: string) =>
  Effect.tryPromise(() => Bun.file(file).text()).pipe(Effect.orElseSucceed(() => undefined))
const issuePath = (issue: SchemaIssue.Issue) =>
  (formatIssues(issue).issues[0]?.path ?? []).map((segment) => (typeof segment === "object" ? segment.key : segment))

export const load = Effect.fnUntraced(function* (directory: string) {
  const name = path.basename(directory)
  const invalid = (file: string, fields: readonly PropertyKey[] = []) => {
    const field = [file, ...fields].map(String).join(".")
    return { name, asset: { field }, revision: field }
  }

  const contract = yield* read(path.join(directory, "schema.json"))
  if (contract === undefined) return invalid("schema.json")
  const checked = decodeContract(contract)
  if (Result.isFailure(checked)) return invalid("schema.json", issuePath(checked.failure.issue))

  const file = name + ".json"
  const composition = yield* read(path.join(directory, file))
  if (composition === undefined) return invalid(file)
  const parsed = decodeCompositionJSON(composition)
  if (Result.isFailure(parsed)) return invalid(file, issuePath(parsed.failure.issue))
  const value = parsed.success
  const decoded = typeof value === "object" && value !== null && "format" in value && value.format === "a2ui"
    ? decodeA2uiComposition(value)
    : decodeHxlComposition(value)
  if (decoded._tag === "Failure") return invalid(file, issuePath(decoded.failure.issue))

  const validate = Schema.decodeUnknownResult(compile(checked.success.properties.attributes), {
    onExcessProperty: "error",
  })
  const label = checked.success.title ?? name
  const asset: Asset = {
    resource: "format" in decoded.success
      ? { label, ...decoded.success }
      : { label, body: decoded.success.contentBody.widgetBody },
    invalidAttribute: (attributes) => {
      const result = validate(attributes)
      if (Result.isFailure(result)) return issuePath(result.failure.issue)
    },
  }
  return { name, asset, revision: Hash.sha256(JSON.stringify([contract, composition])) }
})
