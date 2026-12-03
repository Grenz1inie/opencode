export * as ActionInput from "./action-input.js"

import { LightningEditor } from "@opencode/flight-action"
import type { ActionContext, Catalog, Definition, InputField, StandardInputType } from "@opencode/plugin/action"
import { Option } from "@opencode/schema/form"
import { Tool } from "@opencode/schema/tool"
import { isRecord } from "@opencode/util/record"
import type { StandardSchemaV1 } from "@standard-schema/spec"
import { Deferred, Effect, Result, Schema, SchemaIssue } from "effect"
import { Form } from "../form.js"
import { inputJsonSchema } from "./runtime.js"

const channel = "lightningDesktopGenAi"
export const standardTypes = {
  lightning__textType: LightningEditor.NonblankText,
  lightning__dateType: LightningEditor.CalendarDate,
  lightning__numberType: Schema.Finite,
  lightning__integerType: Schema.Int,
  lightning__booleanType: Schema.Boolean,
} satisfies Record<StandardInputType, Schema.Codec<Schema.Json, Schema.Json>>

const standardType = (name: string): name is StandardInputType => Object.hasOwn(standardTypes, name)
const own = <T>(value: Readonly<Record<string, T>> | undefined, key: string) =>
  value && Object.hasOwn(value, key) ? value[key] : undefined

export function formMetadata(action: string, context: Tool.Context): Form.Info["metadata"] {
  const subagent = context.subagent
  return {
    kind: "action",
    action,
    tool: { messageID: context.messageID, id: context.id },
    ...(subagent && { agent: context.agent, subagent: { name: subagent.name, version: subagent.version } }),
  }
}

type ControlField = Exclude<Form.Field, { type: "external" }>
type Control = { readonly path: readonly string[]; readonly field: ControlField }
type Collector = {
  readonly controls: readonly Control[]
  readonly editor?: { readonly channel: string; readonly definition: string; readonly title: string }
}
type InputCodec = Schema.Codec<Schema.Json, Schema.Json>
type Entry = {
  readonly name: string
  readonly codec: InputCodec
  readonly required: boolean
  readonly collection?: Collector
}
export type Ask = (input: Form.CreateInput, known?: Schema.JsonObject) => ReturnType<Form.Interface["ask"]>
type Prepared =
  | { readonly kind: "ready"; readonly values: Schema.JsonObject }
  | { readonly kind: "card"; readonly values: Schema.JsonObject; readonly fields: readonly [string, ...string[]] }
type Compiled = {
  readonly schema:
    | Schema.Codec<Schema.JsonObject, Schema.JsonObject>
    | StandardSchemaV1<Schema.JsonObject, Schema.JsonObject>
  readonly collects: boolean
  readonly prepare: (
    input: Schema.JsonObject,
    context: Tool.Context,
    ask?: Ask,
    cardFields?: ReadonlySet<string>,
  ) => Effect.Effect<Prepared, Tool.Error>
  readonly validate: (input: Schema.JsonObject) => Effect.Effect<Schema.JsonObject, Tool.Error>
  readonly encode: (input: Schema.JsonObject) => Effect.Effect<Schema.JsonObject, Tool.Error>
  readonly normalizeSubmission?: (input: Schema.JsonObject) => Effect.Effect<Schema.JsonObject, Tool.Error>
  readonly bind?: (context: ActionContext) => Effect.Effect<Schema.JsonObject, Tool.Error>
}

const fieldLayout = {
  path: Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/^[^.]+$/))),
  title: Schema.NonEmptyString,
  required: Schema.optionalKey(Schema.Boolean),
}

const choiceOption = Option.mapFields((fields) => ({
  ...fields,
  value: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
}))

const parseEditor = Schema.decodeUnknownResult(
  Schema.Struct({
    definition: Schema.NonEmptyString,
    title: Schema.NonEmptyString,
    fields: Schema.NonEmptyArray(
      Schema.Union([
        Schema.Struct({ ...fieldLayout, type: Schema.Literals(Object.keys(standardTypes).filter(standardType)) }),
        Schema.Struct({
          ...fieldLayout,
          type: Schema.Literals(["select", "multiselect"]),
          options: Schema.NonEmptyArray(choiceOption),
        }),
      ]),
    ),
  }),
)

function collect(catalog: Catalog, name: string, input: InputField): Result.Result<Collector, Tool.Error> {
  if (standardType(input.type))
    return Result.succeed({
      controls: [{ path: [name], field: controlField(name, input.type, input.title ?? name, input.is_required === true) }],
    })
  const registered = own(own(catalog.editors, input.type), channel)
  if (registered === undefined)
    return Result.fail(
      new Tool.Error({ message: `No input Editor for "${input.type}" on "${channel}" at inputs.${name}` }),
    )

  const parsed = parseEditor(registered)
  if (Result.isFailure(parsed))
    return Result.fail(
      new Tool.Error({ message: `Invalid Editor for "${input.type}" at inputs.${name}: ${parsed.failure.message}` }),
    )
  const { definition, title, fields } = parsed.success
  const duplicate = fields.find((field) =>
    "options" in field && new Set(field.options.map((option) => option.value)).size !== field.options.length,
  )
  if (duplicate)
    return Result.fail(new Tool.Error({
      message: `Duplicate Editor option value at inputs.${[name, ...duplicate.path].join(".")}`,
    }))

  return Result.succeed({
    editor: { channel, definition, title },
    controls: fields.map((field) => {
      const path = [name, ...field.path]
      const key = path.join(".")
      const required = field.required === true
      if ("options" in field) {
        const type = field.type === "select" ? "string" : "multiselect"
        return { path, field: { key, type, title: field.title, required, options: field.options } }
      }
      return { path, field: controlField(key, field.type, field.title, required) }
    }),
  })
}

function controlField(key: string, type: StandardInputType, title: string, required: boolean): ControlField {
  if (type === "lightning__booleanType") return { key, type: "boolean", title, required }
  if (type === "lightning__numberType") return { key, type: "number", title, required }
  if (type === "lightning__integerType") return { key, type: "integer", title, required }
  return LightningEditor.standardField(key, type, title, required)
}

const stringArray = Schema.is(Schema.Array(Schema.String))

function acceptsChoice(field: ControlField, value: Schema.Json | undefined) {
  if (field.type !== "multiselect" && !(field.type === "string" && field.options)) return true
  if (value === undefined) return !field.required
  if (typeof value !== "string" && (!stringArray(value) || new Set(value).size !== value.length)) return false
  return Form.validateAnswer([field], { [field.key]: value }) === undefined
}

function prefill(field: ControlField, value: Schema.Json | undefined): ControlField {
  if (field.type === "boolean") return typeof value === "boolean" ? { ...field, default: value } : field
  if (field.type === "number" || field.type === "integer") {
    const valid = field.type === "number" ? Number.isFinite(value) : Number.isInteger(value)
    return typeof value === "number" && valid ? { ...field, default: value } : field
  }
  if (field.type === "multiselect") {
    if (!Array.isArray(value)) return field
    const selected = value.filter((item): item is string =>
      typeof item === "string" && field.options.some((option) => option.value === item),
    )
    return { ...field, default: [...new Set(selected)] }
  }
  if (typeof value !== "string" || !acceptsChoice(field, value)) return field
  if (field.format === "date" && !Schema.is(LightningEditor.CalendarDate)(value)) return field
  if (field.pattern && !Schema.is(LightningEditor.NonblankText)(value)) return field
  return { ...field, default: value }
}

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()
const draftSchema = Schema.toStandardSchemaV1(Schema.JsonObject)["~standard"]
const paths = (issue: SchemaIssue.Issue) =>
  formatIssues(issue).issues.map(({ path }) =>
    (path ?? []).map((segment) => (typeof segment === "object" ? segment.key : segment)),
  )
const diagnostic = (path: readonly PropertyKey[]) =>
  new Tool.Error({ message: `Invalid Action input: ${path.map(String).join(".") || "input"}` })

function applyAnswers(
  draft: Schema.JsonObject,
  controls: readonly Control[],
  answer: Form.Answer,
): Effect.Effect<Schema.JsonObject, string> {
  const invalid = controls.find(({ field }) => !acceptsChoice(field, own(answer, field.key)))
  if (invalid) return Effect.fail(diagnostic(invalid.path).message)
  return Effect.succeed(controls.reduce((input, { field, path }) => write(input, path, own(answer, field.key)), draft))
}

function inputCodec(catalog: Catalog, name: string) {
  const declared = own(catalog.types, name)

  return Schema.isSchema(declared) ? declared : standardType(name) ? standardTypes[name] : undefined
}

export function compileEdit(catalog: Catalog, definition: Definition, name: string, forms: Form.Interface) {
  const field = own(definition.inputs, name)
  const codec = field && inputCodec(catalog, field.type)

  if (!field || field.bind || !codec)
    return Result.fail(new Tool.Error({ message: `Cannot edit inputs.${name} for Action "${definition.name}"` }))

  const collection = collect(catalog, name, field)

  if (Result.isFailure(collection)) return Result.fail(collection.failure)

  const controls = collection.success.controls
  const invalid = Form.validateFields(controls.map(({ field }) => field))

  if (invalid) return Result.fail(new Tool.Error({ message: invalid }))

  return Result.succeed(Effect.fnUntraced(function* (values: Schema.JsonObject, context: Tool.Context, title: string, ask: Ask = forms.ask) {
    const value = own(values, name)
    const encoded = value === undefined ? undefined : yield* Schema.encodeEffect(codec)(value).pipe(
      Effect.mapError(() => diagnostic([name])),
    )
    const draft = encoded === undefined ? {} : { [name]: encoded }
    const [first, ...rest] = controls.map(({ path, field }) => prefill(field, read(draft, path)))

    if (!first) return yield* diagnostic([name])

    const valueSchema = Schema.Struct({ [name]: field.is_required ? codec : Schema.optionalKey(codec) })
    const accepted = yield* Deferred.make<Schema.JsonObject>()
    const answer = yield* ask({
      sessionID: context.sessionID,
      title,
      fields: [first, ...rest],
      metadata: {
        ...formMetadata(definition.name, context),
        ...(collection.success.editor && { editor: collection.success.editor }),
      },
      validate: (reply) =>
        applyAnswers(draft, controls, reply).pipe(
          Effect.flatMap((input) => Schema.decodeUnknownEffect(valueSchema)(input).pipe(
            Effect.mapError((error) => diagnostic(paths(error.issue)[0] ?? []).message),
          )),
          Effect.map((value) => Deferred.succeed(accepted, value).pipe(Effect.asVoid)),
        ),
    }).pipe(Effect.mapError((error) => new Tool.Error({ message: error.message })))

    if (answer.status === "cancelled") return yield* Effect.die(new Form.CancelledError({ action: definition.name }))

    const edited = yield* Deferred.await(accepted)
    return write(values, [name], own(edited, name))
  }))
}

export function compile(
  catalog: Catalog,
  definition: Definition,
  forms: Form.Interface,
  hostInput?: { presentationNames?: readonly string[]; analyzeResult?: boolean },
): Result.Result<Compiled, Tool.Error> {
  const entries: Entry[] = []
  const bindings: Array<Entry & { readonly read: NonNullable<InputField["bind"]> }> = []
  for (const [name, input] of Object.entries(definition.inputs)) {
    const codec = inputCodec(catalog, input.type)
    if (!codec) return Result.fail(new Tool.Error({ message: `Unknown type "${input.type}" at inputs.${name}` }))
    const required = input.is_required === true
    if (input.bind !== undefined) {
      if (typeof input.bind !== "function")
        return Result.fail(new Tool.Error({ message: `Invalid binding at inputs.${name}.bind` }))
      bindings.push({ name, codec, required, read: input.bind })
      continue
    }
    if (!required || input.is_user_input !== true || definition.invocation === "widget") {
      entries.push({ name, codec, required })
      continue
    }
    const collection = collect(catalog, name, input)
    if (Result.isFailure(collection)) return Result.fail(collection.failure)
    entries.push({ name, codec, required, collection: collection.success })
  }
  const controls = entries.flatMap(({ collection }) => collection?.controls ?? [])
  const decodeCanonical = Schema.decodeUnknownEffect(Schema.Struct(Object.fromEntries(
    [...entries, ...bindings].map(({ name, codec, required }) => [
      name, required ? Schema.toType(codec) : Schema.optionalKey(Schema.toType(codec)),
    ]),
  )))
  const validate = (input: Schema.JsonObject) => decodeCanonical(input).pipe(
    Effect.mapError((error) => diagnostic(paths(error.issue)[0] ?? [])),
  )
  const bind = bindings.length
    ? Effect.fnUntraced(function* (context: ActionContext) {
        const values = yield* Effect.forEach(bindings, ({ name, codec, required, read }) =>
          Effect.gen(function* () {
            const value = yield* read(context)
            if (value === undefined) {
              if (required) return yield* diagnostic([name])
              return
            }
            const decoded = yield* Schema.decodeUnknownEffect(codec)(value).pipe(
              Effect.mapError((error) => diagnostic([name, ...(paths(error.issue)[0] ?? [])])),
            )
            return [name, decoded] as const
          }),
        )
        return Object.fromEntries(values.filter((entry) => entry !== undefined))
      })
    : undefined
  const fields = Object.fromEntries(
    entries.map(({ name, codec, required, collection }) => [
      name,
      required && !collection ? codec : Schema.optionalKey(codec),
    ]),
  )
  if (hostInput?.presentationNames)
    fields.presentationNames = Schema.optionalKey(Schema.NonEmptyArray(Schema.Literals(hostInput.presentationNames)))
  if (hostInput?.analyzeResult) fields.analyzeResult = Schema.optionalKey(Schema.Boolean)

  const advertised = Schema.Struct(fields)
  const publicKeys = new Set(entries.map(({ name }) => name))
  const encode = (input: Schema.JsonObject) =>
    Schema.encodeEffect(advertised)(Object.fromEntries(Object.entries(input).filter(([name]) => publicKeys.has(name)))).pipe(
      Effect.mapError((error) => diagnostic(paths(error.issue)[0] ?? [])),
    )
  if (!controls.length) {
    return Result.succeed({
      schema: advertised,
      collects: false,
      validate,
      encode,
      prepare: (input: Schema.JsonObject) =>
        Effect.succeed({
          kind: "ready",
          values: bind ? Object.fromEntries(Object.entries(input).filter(([name]) => publicKeys.has(name))) : input,
        }),
      ...(bind && { bind }),
    })
  }
  const invalid = Form.validateFields(controls.map(({ field }) => field))
  if (invalid) return Result.fail(new Tool.Error({ message: invalid }))

  // The provider sees typed arguments. The executor admits drafts for fields the user can repair.
  const json = inputJsonSchema(advertised)
  for (const { path } of controls) makeOmittable(json, path)
  const schema = { "~standard": { ...draftSchema, jsonSchema: { input: () => json, output: () => json } } }
  const prepare = Effect.fnUntraced(function* (
    draft: Schema.JsonObject,
    context: Tool.Context,
    ask: Ask = forms.ask,
    cardFields?: ReadonlySet<string>,
  ) {
    const known: Array<[string, Schema.Json]> = []
    const pending: Array<{ name: string; codec: InputCodec; collection: Collector; draft?: Schema.JsonObject }> = []
    for (const { name, codec, required, collection } of entries) {
      const value = own(draft, name)
      if (value === undefined && !required) continue
      const decoded =
        value === undefined ? undefined : yield* Schema.decodeUnknownEffect(codec)(value).pipe(Effect.result)
      if (decoded && Result.isSuccess(decoded) &&
          (!collection || collection.controls.every(({ field, path }) => acceptsChoice(field, read(value, path.slice(1)))))) {
        known.push([name, decoded.success])
        continue
      }
      if (!collection || own(context.subagent?.bindings, name) !== undefined) {
        const path = decoded && Result.isFailure(decoded) ? paths(decoded.failure.issue)[0] : undefined
        return yield* diagnostic([name, ...(path ?? [])])
      }
      const partial = collection.editor ? yield* editableDraft(name, value, collection.controls, codec) : undefined
      pending.push({ name, codec, collection, ...(partial && { draft: partial }) })
    }
    const knownValues = Object.fromEntries(known)
    const firstPending = pending[0]
    if (!firstPending) return { kind: "ready", values: knownValues } as const
    if (cardFields && pending.every(({ name }) => cardFields.has(name))) {
      return {
        kind: "card",
        values: knownValues,
        fields: [firstPending.name, ...pending.slice(1).map(({ name }) => name)],
      } as const
    }

    const drafts: Schema.JsonObject = Object.fromEntries(
      pending.flatMap(({ name, draft }) => (draft ? [[name, draft]] : [])),
    )
    const edits = pending.flatMap(({ collection }) => collection.controls)
    const [first, ...rest] = edits.map(({ path, field }) => prefill(field, read(drafts, path)))
    if (!first) return { kind: "ready", values: knownValues } as const

    const editors = pending.flatMap(({ collection }) => (collection.editor ? [collection.editor] : []))
    const decodeEdits = Schema.decodeUnknownEffect(
      Schema.Struct(Object.fromEntries(pending.map(({ name, codec }) => [name, codec]))),
    )
    const accepted = yield* Deferred.make<Schema.JsonObject>()
    yield* context.progress({ actionOutput: { outputs: {} } })
    // A named Editor can describe just part of an object. Freeze only declared control paths.
    const visible = Object.fromEntries(entries.flatMap(({ collection, name }) =>
      own(knownValues, name) === undefined || Object.hasOwn(context.subagent?.bindings ?? {}, name)
        ? []
        : (collection?.controls ?? []).flatMap(({ path, field }) => {
            const value = read(draft, path)
            return value === undefined ? [] : [[field.key, value]]
          }),
    ))
    const state = yield* ask({
      sessionID: context.sessionID,
      title: editors.length === 1 ? (editors[0]?.title ?? definition.name) : definition.name,
      fields: [first, ...rest],
      metadata: {
        ...formMetadata(definition.name, context),
        ...(editors.length > 0 && {
          editor:
            editors.length === 1
              ? { channel: editors[0]?.channel, definition: editors[0]?.definition }
              : editors.map(({ channel, definition }) => ({ channel, definition })),
        }),
      },
      validate: (answer) =>
        applyAnswers(drafts, edits, answer).pipe(
          Effect.flatMap((input) => decodeEdits(input).pipe(
            Effect.mapError((error) => diagnostic(paths(error.issue)[0] ?? []).message),
          )),
          Effect.map((values) => Deferred.succeed(accepted, { ...knownValues, ...values }).pipe(Effect.asVoid)),
        ),
    }, visible).pipe(Effect.mapError((error) => new Tool.Error({ message: error.message })))
    if (state.status === "cancelled") return yield* Effect.die(new Form.CancelledError({ action: definition.name }))
    return { kind: "ready", values: yield* Deferred.await(accepted) } as const
  })
  const transferable = definition.inputCard && Schema.Struct(
    Object.fromEntries(entries.map(({ name, codec }) => [name, Schema.optionalKey(codec)])),
  )
  const normalizeSubmission = transferable && Effect.fnUntraced(function* (values: Schema.JsonObject) {
    const invalid = controls.find(({ field, path }) =>
      path[0] !== undefined && Object.hasOwn(values, path[0]) && !acceptsChoice(field, read(values, path)),
    )
    if (invalid) return yield* diagnostic(invalid.path)
    const decoded = yield* Schema.decodeUnknownEffect(transferable)(values).pipe(
      Effect.mapError((error) => diagnostic(paths(error.issue)[0] ?? [])),
    )
    const encoded = yield* Schema.encodeEffect(transferable)(decoded).pipe(
      Effect.mapError((error) => diagnostic(paths(error.issue)[0] ?? [])),
    )
    return Object.fromEntries(Object.entries(encoded).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, value] as const],
    ))
  })
  return Result.succeed({
    schema, collects: true, prepare, validate, encode,
    ...(bind && { bind }),
    ...(normalizeSubmission && { normalizeSubmission }),
  })
}

const editableDraft = Effect.fnUntraced(function* (
  name: string,
  value: Schema.Json | undefined,
  controls: readonly Control[],
  codec: InputCodec,
) {
  let draft = record(value)
  const decode = Schema.decodeUnknownEffect(codec)
  const covered = (path: readonly PropertyKey[]) =>
    controls.some((control) =>
      path.every((segment, index) => segment === control.path[index + 1]) ||
      (control.field.type === "multiselect" &&
        control.path.slice(1).every((segment, index) => segment === path[index])),
    )

  while (true) {
    const checked = yield* decode(draft, { errors: "all" }).pipe(Effect.result)
    if (Result.isSuccess(checked)) return draft
    const issues = paths(checked.failure.issue)
    const blocked = issues.find((path) => !covered(path))
    if (blocked) return yield* diagnostic([name, ...blocked])

    // Inspect required fields inside a missing or malformed object before showing its Editor.
    const parent = issues.find(
      (path): path is string[] =>
        path.length > 0 &&
        path.every((segment) => typeof segment === "string") &&
        controls.some(
          (control) =>
            path.length + 1 < control.path.length &&
            path.every((segment, index) => segment === control.path[index + 1]),
        ) &&
        !isJsonObject(read(draft, path)),
    )
    if (!parent) return draft
    draft = write(draft, parent, {})
  }
})

const isJsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject => isRecord(value)
const record = (value: Schema.Json | undefined): Schema.JsonObject => (isJsonObject(value) ? value : {})

function read(value: Schema.Json | undefined, path: readonly string[]) {
  return path.reduce<Schema.Json | undefined>((current, key) => own(record(current), key), value)
}

export function write(
  input: Schema.JsonObject,
  [key, ...rest]: readonly string[],
  value: Schema.Json | undefined,
): Schema.JsonObject {
  if (key === undefined) return input
  if (value === undefined && !Object.hasOwn(input, key)) return input
  const next = rest.length === 0 ? value : write(record(own(input, key)), rest, value)
  return next === undefined
    ? Object.fromEntries(Object.entries(input).filter(([name]) => name !== key))
    : { ...input, [key]: next }
}

function makeOmittable(schema: unknown, path: readonly string[]) {
  if (!isRecord(schema)) return
  for (const keyword of ["allOf", "anyOf", "oneOf"]) {
    const options = schema[keyword]
    if (Array.isArray(options)) options.forEach((option) => makeOmittable(option, path))
  }
  const [key, ...rest] = path
  if (key === undefined || !isRecord(schema.properties) || !Object.hasOwn(schema.properties, key)) return
  if (Array.isArray(schema.required)) schema.required = schema.required.filter((name) => name !== key)
  if (rest.length > 0) makeOmittable(schema.properties[key], rest)
}
