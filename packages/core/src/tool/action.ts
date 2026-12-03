export * as ActionTool from "./action.js"

import { ActionOutput, Widget } from "@opencode/action-ui"
import { InputCard, McpTarget, type Catalog, type Definition, type Renderer } from "@opencode/plugin/action"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { ActionInteraction } from "@opencode/schema/action-interaction"
import { ActionFollowup } from "@opencode/schema/action-followup"
import { ActionConfirmation } from "@opencode/schema/form"
import { Tool } from "@opencode/schema/tool"
import { WidgetResource } from "@opencode/schema/widget-resource"
import { Hash } from "@opencode/util/hash"
import { isRecord } from "@opencode/util/record"
import { Cause, Effect, Exit, Option, Result, Schema, SchemaAST, SchemaIssue, Scope } from "effect"
import { isDeepStrictEqual } from "node:util"
import { ConfigEntryObserver } from "../config/plugin/entry-observer.js"
import type { Bus } from "../bus.js"
import type { Session } from "../session.js"
import { ActionFormSource } from "./action-form-source.js"
import { SessionMessage } from "@opencode/schema/session-message"
import { ActionModelHistory } from "../session/action-model-history.js"
import { ActionInteractionHistory } from "./action-interaction.js"
import { Form } from "../form.js"
import type { KV } from "../kv.js"
import type { Mcp } from "../mcp/index.js"
import { Permission } from "../permission.js"
import type { BusinessWidget } from "../plugin/business-widget.js"
import { captureAction, restoreAction, type ActionCopy, type ActionPublication } from "./action-copy.js"
import { ActionFollowupRuntime } from "./action-followup.js"
import { ActionResult } from "./action-result.js"
import { ActionInput } from "./action-input.js"
import { ActionInputCardRuntime } from "./action-input-card.js"
import { McpTool } from "./mcp.js"
import { runMcpTarget } from "./mcp-action.js"
import { inputJsonSchema, normalizedName } from "./runtime.js"

type ResourceCatalog = Pick<Catalog, "widgets" | "components"> & {
  owner: string
  dynamic?: BusinessWidget.Catalog
}
export type Resources = Set<ResourceCatalog>

type Host = Pick<Context, "tool" | "permission" | "event"> & {
  readonly enabled: Effect.Effect<boolean>
  readonly resources: Resources
  readonly location: ActionFormSource.Source["location"]
  readonly bus: Bus.Interface
  readonly message: Session.Interface["message"]
  readonly messages: Session.Interface["messages"]
  readonly forms: Form.Interface
  readonly mcp: Pick<Mcp.Interface, "callTool">
  readonly owner: string
  readonly publishActions: (
    publication: ActionPublication,
    tools: readonly Tool.Info[],
    active: () => boolean,
  ) => Effect.Effect<unknown, never, Scope.Scope>
  readonly subagentActions: (context: Tool.RequestContext) => Effect.Effect<readonly string[] | undefined>
  readonly storage: KV.Interface
  readonly assertNotDenied: Permission.Interface["assertNotDenied"]
  readonly readSession: Context["session"]["get"]
}

const Confirmation = Schema.Struct({ title: Schema.NonEmptyString, message: Schema.NonEmptyString })
const readMcpTarget = Schema.decodeUnknownOption(McpTarget)
const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()
const decodeView = Schema.decodeUnknownResult(ActionOutput.View)
const decodeComponents = Schema.decodeUnknownResult(WidgetResource.Components)

export const register = Effect.fn("ActionTool.register")(function* (
  catalog: Catalog,
  host: Host,
  dynamic?: BusinessWidget.Catalog,
) {
  const resources: ResourceCatalog = {
    widgets: catalog.widgets,
    components: catalog.components,
    owner: host.owner,
    dynamic,
  }
  const definitions = new Map<string, ActionCopy>()
  const live = new Map<string, Definition>()
  const tools = yield* Effect.forEach(catalog.actions, (definition) =>
    compile(catalog, definition, host, resources).pipe(
      Effect.tap(() => Effect.sync(() => {
        const copy = captureAction(host.owner, definition)
        if (!copy) return
        definitions.set(definition.name, copy)
        live.set(definition.name, definition)
      })),
      Effect.catch((error) =>
        Effect.logWarning("Skipping invalid Action registration", {
          action: definition.name,
          error: error.message,
        }).pipe(Effect.as(undefined)),
      ),
    ),
  )
  const owner = yield* Scope.Scope
  const scope = yield* Scope.fork(owner)
  if (resources.widgets || resources.components || dynamic?.assets.size) {
    yield* Effect.acquireRelease(
      Effect.sync(() => host.resources.add(resources)),
      () => Effect.sync(() => {
        host.resources.delete(resources)
      }),
    ).pipe(Scope.provide(scope))
  }
  const enabled = yield* ConfigEntryObserver.observeValue(host.enabled, host.event, host.tool.reload()).pipe(
    Scope.provide(scope),
  )
  let registered = true
  yield* Scope.addFinalizer(scope, Effect.sync(() => { registered = false }))
  const active = () => registered && enabled.value
  const restored = new WeakMap<ActionCopy, Tool.Info>()
  const matches = (copy: ActionCopy) => isDeepStrictEqual(definitions.get(copy.definition.name), copy)
  yield* host.publishActions({
    provider: host.owner,
    definitions,
    provides: (target) => active() && Object.hasOwn(catalog.targets, target),
    matches,
    restore: Effect.fnUntraced(function* (copy) {
      const cached = restored.get(copy)
      if (cached) return cached
      const name = copy.definition.name
      const current = matches(copy) ? live.get(name) : undefined
      const hooks = catalog.actionHooks && Object.hasOwn(catalog.actionHooks, name) ? catalog.actionHooks[name] : undefined
      const definition = yield* Effect.fromResult(restoreAction(copy, current, hooks))
      const tool = yield* compile(catalog, definition, host, resources, active, live.get(name))
      restored.set(copy, tool)
      return tool
    }),
  }, tools.filter((tool) => tool !== undefined), active).pipe(Scope.provide(scope))

  return { dispose: Scope.close(scope, Exit.void) }
})

const compile = Effect.fnUntraced(function* (
  catalog: Catalog,
  definition: Definition,
  host: Host,
  resources: ResourceCatalog,
  active?: () => boolean,
  recoveryDefinition = definition,
) {
  const declared = Object.hasOwn(catalog.targets, definition.target) ? catalog.targets[definition.target] : undefined
  const target = typeof declared === "function" ? declared : Option.getOrUndefined(readMcpTarget(declared))
  if (!target) return yield* new Tool.Error({ message: `Unknown or invalid target "${definition.target}" at target` })
  const callback = definition.available
  if (callback !== undefined && typeof callback !== "function")
    return yield* new Tool.Error({ message: `Invalid availability condition for "${definition.name}" at available` })
  const when = definition.availableWhen
  const available = when === undefined
    ? callback
    : (context: Tool.RequestContext) => {
        const metadata = context.sessionMetadata
        if (!metadata || !Object.hasOwn(metadata, when.field) || metadata[when.field] !== when.equals)
          return Effect.succeed(false)
        return callback?.(context) ?? Effect.succeed(true)
      }
  const confirmation = definition.confirmation === undefined
    ? undefined
    : yield* Schema.decodeUnknownEffect(Confirmation)(definition.confirmation).pipe(
        Effect.mapError((error) => new Tool.Error({ message: `Invalid confirmation for "${definition.name}": ${error.message}` })),
      )

  const inputCard = definition.inputCard === undefined
    ? undefined
    : yield* Schema.decodeUnknownEffect(InputCard)(definition.inputCard).pipe(
        Effect.mapError((error) => new Tool.Error({ message: `Invalid input card for "${definition.name}": ${error.message}` })),
      )
  for (const name of inputCard?.fields ?? []) {
    const field = Object.hasOwn(definition.inputs, name) ? definition.inputs[name] : undefined
    if (!field?.is_required || !field.is_user_input || field.bind)
      return yield* new Tool.Error({ message: `Input card field "${name}" must be a required, user-editable Action input` })
  }
  const cardFields = inputCard && new Set(inputCard.fields)
  if (definition.invocation === "widget" && !confirmation)
    return yield* new Tool.Error({ message: `Widget Action "${definition.name}" requires confirmation` })
  if (definition.presentations && (definition.renderer !== undefined || definition.widget !== undefined))
    return yield* new Tool.Error({ message: `Action "${definition.name}" cannot combine presentations with a default renderer or Widget` })

  const presentationNames = Object.keys(definition.presentations ?? {})
  const fixedPresentations = inputCard
    ? inputCard.submit === "execute_action"
    : definition.defaultPresentations !== undefined
  const configured = definition.defaultPresentations
  if (configured !== undefined) {
    if (!Array.isArray(configured) || !configured.length)
      return yield* new Tool.Error({ message: `Action "${definition.name}" requires a nonempty list at defaultPresentations` })

    const invalid = configured.findIndex((name) => !presentationNames.includes(name))
    if (invalid !== -1)
      return yield* new Tool.Error({ message: `Action "${definition.name}" has an undeclared name at defaultPresentations[${invalid}]` })
  }
  if (fixedPresentations && presentationNames.length > 1 && !configured)
    return yield* new Tool.Error({ message: `Action "${definition.name}" requires defaultPresentations for multiple automatic presentations` })

  const defaultPresentations = definition.defaultPresentations ??
    (fixedPresentations && presentationNames.length === 1 ? presentationNames : undefined)
  const selectable = fixedPresentations && presentationNames.length > 0 ? presentationNames : undefined
  if (selectable && Object.hasOwn(definition.inputs, "presentationNames"))
    return yield* new Tool.Error({ message: `Action "${definition.name}" reserves inputs.presentationNames for display selection` })

  const readNames = selectable && Schema.decodeUnknownResult(Schema.NonEmptyArray(Schema.Literals(selectable)))
  const analysis = !!(selectable || (definition.renderer &&
      (inputCard?.submit === "execute_action" || catalog.renderers?.[definition.renderer]?.collection)))
    && !Object.hasOwn(definition.inputs, "analyzeResult")
  const input = yield* Effect.fromResult(ActionInput.compile(catalog, definition, host.forms, {
    ...(selectable && { presentationNames: selectable }),
    analyzeResult: analysis,
  }))
  const inputCardDefinition = inputCard?.submit === "execute_action" ? (() => {
    const schema = structuredClone(inputJsonSchema(input.schema))
    // Analysis is an optional model instruction. The submitted fields keep their existing fingerprint.
    if (analysis && isRecord(schema) && isRecord(schema.properties)) delete schema.properties.analyzeResult

    return Hash.sha256(JSON.stringify([
      captureAction(host.owner, definition),
      schema,
      typeof target === "function" ? target.toString() : target,
    ]))
  })() : undefined
  const output = yield* outputFields(catalog, definition.outputs)
  const modelOutput = Schema.Struct(
    Object.fromEntries(Object.entries(output.fields).flatMap(([name, type]) =>
      definition.outputs[name]?.filter_from_agent === true ? [] : [[name, Schema.toType(type)] as const],
    )),
  )
  const action = normalizedName(definition)
  const mcpTool = typeof target === "function" ? undefined : McpTool.name(target.server, target.tool)
  const permissions = mcpTool ? [...new Set([action, mcpTool])] : [action]
  const operations = yield* Schema.decodeUnknownEffect(ActionFollowup.Operations)(definition.followups ?? {}).pipe(
    Effect.mapError((error) => new Tool.Error({ message: `Invalid follow-up operations for "${definition.name}": ${error.message}` })),
  )
  const editFields = new Set(Object.values(operations).flatMap((operation) => operation.kind === "edit" ? [operation.field] : []))
  const edits = new Map(yield* Effect.forEach(editFields, (field) =>
    Effect.fromResult(ActionInput.compileEdit(catalog, definition, field, host.forms)).pipe(
      Effect.map((edit) => [field, edit] as const),
    ),
  ))
  const conditions = new Map(
    Object.keys(operations).flatMap((id) => {
      const condition = definition.followups?.[id]?.available
      return condition === undefined ? [] : [[id, condition] as const]
    }),
  )
  for (const [id, condition] of conditions)
    if (typeof condition !== "function") return yield* new Tool.Error({ message: `Invalid condition at followups.${id}.available` })
  const registration = Object.keys(operations).length || definition.invocation === "widget"
    ? {
        tool: action,
        owner: host.owner,
        ...(inputCardDefinition && { inputCardDefinition }),
        authorize: Effect.fnUntraced(function* (request: Tool.RequestContext, effective: Tool.Info) {
          yield* requireScope(request)
          yield* requireAvailable(request)
          if (effective.available && effective.available !== discover && !(yield* effective.available(request)))
            return yield* new Tool.Error({ message: `Action "${definition.name}" is not currently available` })
        }),
        source: JSON.stringify([
          host.owner, action, definition.target,
          ...(typeof target === "function" ? [] : [target.server, target.tool, target.adapter]),
        ]),
        operations,
        conditions,
        permissions,
        encode: (saved: Schema.JsonObject) => input.validate(saved).pipe(Effect.flatMap(input.encode)),
      }
    : undefined
  const targetFailure = () => new Tool.Error({
    message: `Action "${definition.name}" failed at target`,
    metadata: { actionDiagnostic: { stage: "actionResult", path: "target" } },
  })
  const invalidOutputs = (path: string) => new Tool.Error({
    message: `Action "${definition.name}" returned invalid outputs at ${path}`,
    metadata: { actionDiagnostic: { stage: "actionSchema", path } },
  })

  const requireAvailable = (context: Tool.RequestContext) =>
    available
      ? available(context).pipe(Effect.flatMap((allowed) =>
          allowed ? Effect.void : new Tool.Error({
            message: `Action "${definition.name}" is not currently available`,
            metadata: { actionFollowupReason: "condition" },
          }),
        ))
      : Effect.void
  const currentRequest = (request: Tool.RequestContext) => host.readSession({ sessionID: request.sessionID }).pipe(
    Effect.map((session) => ({ ...request, sessionMetadata: session.metadata })),
    Effect.mapError((error) => new Tool.Error({ message: `Cannot load the session for Action "${definition.name}"`, error })),
  )
  const requiresMount = definition.scope === "subagent" || active !== undefined
  const inScope = (request: Tool.RequestContext) =>
    active && !active()
      ? Effect.succeed(false)
      : request.businessHost
        ? Effect.succeed(!requiresMount)
        : host.subagentActions(request).pipe(Effect.map((actions) => actions?.includes(definition.name) ?? !requiresMount))
  const discover = requiresMount
    ? (request: Tool.RequestContext) =>
        inScope(request).pipe(Effect.flatMap((allowed) => (allowed && available ? available(request) : Effect.succeed(allowed))))
    : available
  const requireScope = (request: Tool.RequestContext) =>
    inScope(request).pipe(
      Effect.flatMap((allowed) =>
        allowed ? Effect.void : new Tool.Error({ message: `Action "${definition.name}" is outside the host's subagent scope` }),
      ),
    )

  const bindPresentation = (name: string, outputs: Schema.JsonObject, source = definition) => {
    const declared = source.presentations
    const choice = declared && Object.hasOwn(declared, name) ? declared[name] : undefined
    return choice ? bindView(resolveView(catalog, source, host.resources, resources, choice.renderer), outputs) : {}
  }

  const execute = (arguments_: Schema.JsonObject, context: Tool.Context) =>
    Effect.gen(function* () {
      if (definition.invocation === "rule" && context.actionSource !== "rule")
        return yield* new Tool.Error({ message: `Action "${definition.name}" can only run from a host entry rule` })
      const request = {
        sessionID: context.sessionID,
        agent: context.agent,
        ...(context.subagent && { subagent: context.subagent }),
        ...(context.businessHost && { businessHost: context.businessHost }),
      }
      const direct = context.actionSource === "input-card"
      const followup = ActionFollowupRuntime.attempt(context)
      const invoke = followup?.operation.kind === "invoke"
      if (definition.invocation === "widget" && !invoke)
        return yield* new Tool.Error({ message: `Action "${definition.name}" requires a saved Widget selection` })
      if (requiresMount) yield* requireScope(request)
      if (available) yield* currentRequest(request).pipe(Effect.flatMap(requireAvailable))
      const replay = ActionInteractionHistory.original(context)
      const requested = readNames && Object.hasOwn(arguments_, "presentationNames")
        ? readNames(arguments_.presentationNames)
        : undefined
      if (requested && Result.isFailure(requested))
        return yield* new Tool.Error({ message: "Choose declared presentationNames in display order. Clarify ambiguous requests before running the Action." })
      const selected = replay?.dispatch.presentationNames ?? requested?.success ?? defaultPresentations
      const chosen = selectable && selected ? [...new Set(selected)] : undefined
      const analyzeResult = analysis && (replay?.dispatch.analyzeResult === true || arguments_.analyzeResult === true)
      const ruleResult = context.actionSource === "rule" && chosen
        ? { ...context, messageID: SessionMessage.ID.create() }
        : undefined
      const rawInput = requested || (analysis && Object.hasOwn(arguments_, "analyzeResult"))
        ? Object.fromEntries(Object.entries(arguments_).filter(([key]) =>
            !(requested && key === "presentationNames") && !(analysis && key === "analyzeResult"),
          ))
        : arguments_
      const invoker = followup ? { ...context, id: Tool.CallID.make(followup.card.callID) } :
        direct && replay ? {
          ...context,
          messageID: SessionMessage.ID.make(replay.origin.source.messageID),
          id: Tool.CallID.make(replay.origin.source.callID),
        } : context
      const card = followup?.card ?? { sessionID: context.sessionID, messageID: context.messageID, callID: context.id }
      const origin = replay?.origin ?? {
        source: card,
        revision: followup?.revision ?? context.id,
        attemptID: context.id,
      }
      const persisted = followup || replay ? Effect.succeed(true) : host.message({
        sessionID: context.sessionID, messageID: context.messageID,
      }).pipe(Effect.map((message) => message?.type === "assistant" && message.content.some(
        (part) => part.type === "tool" && part.id === context.id,
      )))
      let prompted = false
      let reusableSource: ActionFormSource.Source | undefined
      const ask: ActionInput.Ask = Effect.fnUntraced(function* (request, known = {}) {
        if (!(yield* persisted)) return yield* host.forms.ask(request)
        prompted = true
        const reusable = registration && !confirmation && definition.invocation === undefined && !followup && !replay &&
          request.fields.every((field) => editFields.has(field.key.split(".")[0]!))
        return yield* ActionInteractionHistory.ask(host.forms, host.bus, origin, request, known, reusable
          ? (form) => {
            const source = {
              sessionID: context.sessionID, formID: form.id, location: host.location, action: definition.name, agent: context.agent,
              ...(context.subagent && { subagent: context.subagent }), registration: registration.source,
              messageID: context.messageID, callID: context.id, form: { title: form.title, fields: form.fields, known },
              draft: Object.fromEntries(Object.entries(rawInput).filter(([name]) =>
                Object.hasOwn(definition.inputs, name) && !definition.inputs[name]?.bind &&
                !Object.hasOwn(context.subagent?.bindings ?? {}, name),
              )),
            }
            // Host bindings are resolved after the form and permission waits.
            if (!input.bind) return ActionFormSource.capture(host.storage, source)
            reusableSource = source
            return Effect.void
          }
          : undefined)
      })
      const requests = permissions.map((action) => ({ action, resources: ["*"], save: ["*"], ...Permission.invocation(invoker) }))
      const assertNotDenied = Effect.forEach(requests, host.assertNotDenied, { discard: true }).pipe(
        Effect.mapError((error) => new Tool.Error({ message: error.message, error })),
      )
      if (context.actionSource === "rule") yield* assertNotDenied
      const prepared = yield* Effect.gen(function* () {
        if (!followup || followup.operation.kind === "invoke") {
          const fields = !followup && !replay && context.actionSource === undefined && !context.automation
            ? cardFields
            : undefined
          return yield* input.prepare(rawInput, invoker, direct
            ? () => Effect.fail(new Form.InvalidFormError({ message: "The saved input is incomplete for this Action." }))
            : ask, fields)
        }

        const original = yield* input.validate(followup.input)

        if (followup.operation.kind === "retry") return { kind: "ready" as const, values: original }
        if (Object.hasOwn(context.subagent?.bindings ?? {}, followup.operation.field)) {
          return yield* new Tool.Error({ message: `Action input "${followup.operation.field}" is bound by the host` })
        }

        const edit = edits.get(followup.operation.field)

        if (!edit) return yield* new Tool.Error({ message: "The Action input is no longer editable." })

        return { kind: "ready" as const, values: yield* edit(original, invoker, followup.operation.label, ask) }
      })
      if (prepared.kind === "card" && inputCard) {
        yield* assertNotDenied
        const resolved = resolveWidget({ widget: inputCard.widget }, host.resources, resources)
        const view = resolved.view
        if (view?.format !== "a2ui")
          return yield* new Tool.Error({ message: `Missing A2UI input Widget "${inputCard.widget}"` })
        const submit = view.body.find((node) =>
          node.component === "Button" && "event" in node.action && node.action.event.name === inputCard.event,
        )
        if (!submit)
          return yield* new Tool.Error({ message: `Input Widget "${inputCard.widget}" has no "${inputCard.event}" button` })
        const publicValues = Object.fromEntries(Object.entries(prepared.values).filter(
          ([name]) => !Object.hasOwn(context.subagent?.bindings ?? {}, name),
        ))
        const boundWidget = bindView({ ...resolved, bindings: inputCard.bindings ?? {} }, publicValues)
        if (!boundWidget.view)
          return yield* new Tool.Error({ message: `Invalid input Widget binding at ${boundWidget.diagnostic?.path ?? inputCard.widget}` })
        const [prompt] = yield* host.messages({
          sessionID: context.sessionID, type: "user", order: "asc", limit: 1,
          cursor: { id: context.messageID, direction: "previous" },
        }).pipe(Effect.mapError((error) => new Tool.Error({ message: error.message, error })))
        if (!prompt)
          return yield* new Tool.Error({ message: "Cannot find the user message for this input card" })

        const subagent = context.subagent
        const boundFields = Object.keys(subagent?.bindings ?? {})
        const dispatch = inputCardDefinition && { id: crypto.randomUUID(), definition: inputCardDefinition }
        if (dispatch) yield* ActionInputCardRuntime.save(host.storage, dispatch.id, {
          known: yield* input.encode(publicValues),
          bindings: subagent?.bindings ?? {},
          ...(chosen && { presentationNames: chosen }),
          ...(analyzeResult && { analyzeResult: true }),
        })
        return {
          content: "An input card was shown. The user can supply the missing inputs in the card.",
          output: null,
          metadata: {
            actionOutput: { outputs: {}, view: boundWidget.view },
            actionInputCard: {
              action: definition.name, provider: host.owner, promptID: prompt.id,
              location: {
                directory: host.location.directory,
                ...(host.location.workspaceID !== undefined && { workspaceID: host.location.workspaceID }),
              },
              ...(inputCard.submit && { submit: inputCard.submit }),
              ...(dispatch && { dispatch }),
              fields: prepared.fields, event: { name: inputCard.event, component: submit.id },
              ...(subagent && { subagent: { name: subagent.name, version: subagent.version } }),
              ...(boundFields.length > 0 && { boundFields }),
              revision: Hash.sha256(JSON.stringify(view)),
            } satisfies ActionOutput.InputCard & Schema.JsonObject,
          },
        }
      }
      const values = prepared.values
      if (replay && !direct && input.bind && !replay.dispatch.bound)
        return yield* new Tool.Error({ message: "The original form's host bindings are unavailable." })
      const bind = (!replay || direct) && (!followup || invoke) ? input.bind : undefined
      let bound: Schema.JsonObject | undefined = replay?.dispatch.bound
      if (input.collects || followup || confirmation) {
        const current = available || (confirmation && bind) ? yield* currentRequest(request) : request
        yield* requireAvailable(current)
        yield* assertNotDenied
        yield* requireScope(request)
        // Keep the inputs that this confirmation authorizes, even if session metadata later changes.
        if (confirmation && bind) bound = yield* bind(current)
      }
      if (confirmation) {
        if (!followup) yield* context.progress({ actionOutput: { outputs: {} } })
        const state = yield* ask({
          sessionID: context.sessionID,
          title: confirmation.title,
          metadata: {
            ...ActionInput.formMetadata(definition.name, invoker),
            operation: ActionConfirmation.operation,
            message: invoke ? [
              confirmation.message,
              followup.operation.label,
              ...(followup.confirmation ?? Object.entries(followup.input).map(([name, value]) =>
                `${definition.inputs[name]?.title ?? name}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
              )),
            ].join("\n") : [confirmation.message, ...(replay?.dispatch.confirmation ?? [])].join("\n"),
          },
          fields: [{ key: ActionConfirmation.field, type: "boolean", title: confirmation.title, required: true }],
        }).pipe(Effect.mapError((error) => new Tool.Error({ message: error.message })))
        if (state.status !== "answered" || state.answer[ActionConfirmation.field] !== true)
          return yield* Effect.die(new Form.CancelledError({ action: `confirmation for "${definition.name}"` }))
        if (available) yield* currentRequest(request).pipe(Effect.flatMap(requireAvailable))
        yield* requireScope(request)
      }
      yield* Effect.forEach(requests, host.permission.assert, { discard: true })
      const current = available || (bind && !confirmation) ? yield* currentRequest(request) : request
      yield* requireAvailable(current)
      if (bind && !confirmation) bound = yield* bind(current)
      // A decision made in an open permission prompt cannot override a subsequent deny rule.
      yield* assertNotDenied
      yield* requireScope(request)
      if (followup) yield* followup.check

      const deferredResult = context.subagent && !followup && context.actionSource === undefined
      const targetContext: Tool.Context = {
        ...context,
        // Progress can survive in failed tool parts. Publish the running state without target data.
        progress: () => context.progress(deferredResult ? {} : { actionOutput: { outputs: {} } }),
      }
      const merged = bound ? { ...values, ...bound } : values
      const targetInput = replay && bound ? yield* input.validate(merged) : merged
      if (replay) yield* replay.dispatch.check
      const perform = Effect.gen(function* () {
        if (reusableSource && bound) yield* ActionFormSource.capture(host.storage, { ...reusableSource, bound })
        const presentation = resolveView(catalog, definition, host.resources, resources)
        const raw = yield* typeof target === "function"
          ? Effect.suspend(() => target(targetInput, targetContext)).pipe(
              Effect.mapError(targetFailure),
              Effect.catchDefect((cause) =>
                Effect.die(cause instanceof Form.CancelledError || cause instanceof Permission.DeclinedError
                  ? cause
                  : targetFailure()),
              ),
            )
          : runMcpTarget(host.mcp, target, targetInput, targetContext, confirmation !== undefined).pipe(
              Effect.tapError((error) =>
                Effect.logWarning("MCP Action failed", {
                  provider: host.owner,
                  action: definition.name,
                  field: "target",
                  error: error.message,
                }),
              ),
            )
        const value = yield* Schema.decodeUnknownEffect(output)(raw).pipe(
          Effect.mapError(({ issue }) => invalidOutputs(outputIssuePath(output.ast, firstIssuePath(issue)))),
          Effect.catchDefect(() => Effect.die(invalidOutputs("outputs"))),
        )
        const projections = ActionOutput.project(definition.outputs, value)
        if (definition.presentations) {
          const id = ActionResult.referenceID(ruleResult ?? context)
          const choices = Object.entries(definition.presentations).map(([name, { description }]) => {
            const bound = bindPresentation(name, projections.user)
            const resultId = ActionResult.presentationID(id, name)
            return { name, resultId, description, bound }
          })
          const available = choices.flatMap(({ resultId, description, bound }) =>
            bound.view && bound.renderer ? [{ resultId, description, view: bound.view, renderer: bound.renderer }] : [],
          )
          const displayed = chosen
            ? chosen.flatMap<ActionOutput.NamedPresentation>((name) => {
                const choice = choices.find((choice) => choice.name === name)
                if (!choice) return []
                const { resultId, bound } = choice
                if (bound.view && bound.renderer) return [{ name, resultId, view: bound.view }]
                const diagnostic: ActionOutput.Diagnostic = bound.diagnostic ?? { stage: "renderer", path: `presentations.${name}` }
                return [{ name, resultId, diagnostic }]
              })
            : undefined
          const result = ActionOutput.result(projections)
          return {
            content: JSON.stringify({
              outputs: projections.model,
              presentations: available.map(({ resultId, description }) => ({ resultId, description })),
            }),
            output: projections.model,
            metadata: {
              ...result.metadata,
              ...(displayed && {
                actionOutput: { ...result.metadata.actionOutput, presentations: displayed },
              }),
              ...(analyzeResult && { actionAnalysis: true }),
              actionResult: {
                id,
                types: Object.fromEntries(Object.keys(projections.user).map((name) => [name, definition.outputs[name].type])),
                presentations: Object.fromEntries(available.map(({ resultId, view, renderer }) => [resultId, { view, renderer }])),
                ...(displayed && { automatic: true as const }),
                ...(displayed?.some((item) => "diagnostic" in item) && {
                  recovery: {
                    action: definition.name, provider: host.owner, agent: context.agent,
                    ...(context.subagent && { subagent: { name: context.subagent.name, version: context.subagent.version } }),
                  },
                }),
              },
            },
          }
        }
        const boundView = bindView(presentation, projections.user)
        const result = ActionOutput.result(projections, boundView.view, boundView.diagnostic)
        const automatic = presentation.collection !== undefined
        if (!deferredResult && !automatic && !analyzeResult) return { ...result, output: projections.model }

        const id = ActionResult.referenceID(context)
        return {
          content: JSON.stringify({ resultId: id, outputs: projections.model }),
          output: projections.model,
          metadata: {
            ...result.metadata,
            ...(analyzeResult && { actionAnalysis: true }),
            actionResult: {
              id,
              types: Object.fromEntries(Object.keys(projections.user).map((name) => [name, definition.outputs[name].type])),
              ...(boundView.renderer && { renderer: boundView.renderer }),
              ...(automatic && { automatic: true }),
            },
          },
        }
      })

      const record = (
        status: NonNullable<ActionInteraction.Info["status"]>,
        result?: Effect.Success<typeof perform>,
        commit = Effect.void,
      ) => Effect.gen(function* () {
        const output = result?.metadata.actionOutput
        if (!prompted && !followup && !replay && !ruleResult && (output?.view?.format !== "a2ui" ||
          (deferredResult && !ActionOutput.automaticallyDisplayed(result?.metadata)) || !(yield* persisted))) {
          return yield* commit
        }
        const messageID = ruleResult?.messageID ?? (replay ? context.messageID : SessionMessage.ID.create())
        const resultCard = ruleResult ? { ...card, messageID } : card
        const model = result?.output
        return yield* ActionInteractionHistory.append(host.bus, {
          ...origin, kind: "result", status, card: resultCard,
          ...(output && { output: Schema.encodeSync(Schema.toCodecJson(ActionOutput.Presentation))(output) }),
        }, messageID, () => Effect.gen(function* () {
          yield* commit
          if (!result) return
          if (replay || ruleResult) yield* ActionResult.saveReplay(host.storage, ruleResult ?? context, result.metadata)
          if (!followup && !replay) return
          if ((model && Object.keys(model).length) || (replay && "actionResult" in result.metadata))
            yield* ActionModelHistory.save(host.storage, context.sessionID, messageID, undefined, [
              { type: "text", text: replay ? result.content : JSON.stringify(model) },
            ])
        }))
      })
      if (registration) return yield* ActionFollowupRuntime.track(host.storage, registration, context, targetInput, perform, record)
      return yield* perform.pipe(
        Effect.flatMap((result) => record("completed", result).pipe(
          Effect.map((id) => id ? { ...result, metadata: { ...result.metadata, actionHistory: true } } : result),
        )),
        Effect.tapError((error) => record(error.metadata?.actionOutcome === "unconfirmed" ? "unconfirmed" : "failed")),
        Effect.onError((cause) => Cause.hasInterrupts(cause) || Cause.hasDies(cause) ? record("unconfirmed") : Effect.void),
      )
    })

  if (registration) ActionFollowupRuntime.attach(execute, registration)
  if (selectable) ActionResult.attachRecovery(execute, {
    provider: host.owner,
    // Repair presentation with the publisher's current binding while the Action keeps its adopted definition.
    bind: (name, outputs) => bindPresentation(name, outputs, recoveryDefinition).view,
  })
  if (inputCard && input.normalizeSubmission) {
    ActionInputCardRuntime.attach(execute, {
      owner: host.owner,
      ...(inputCardDefinition && { definition: inputCardDefinition }),
      authorize: (request) => requireScope(request),
      widget: inputCard.widget,
      event: inputCard.event,
      fields: Object.fromEntries(inputCard.fields.map((field) => [field, definition.inputs[field]?.title])),
      knownLabels: Object.fromEntries(Object.entries(inputCard.bindings ?? {}).map(([attribute, path]) =>
        [attribute, definition.inputs[path.split(".")[0]!]?.title ?? ""],
      )),
      normalize: input.normalizeSubmission,
    })
  }

  return {
    name: definition.name,
    ...(discover && { available: discover }),
    description: (input.collects
      ? definition.description + (inputCard
        ? "\nPass only known values. Omit unknown inputs so OpenCode can collect eligible required values in an input card."
        : "\nPass only known values. Omit unknown inputs so OpenCode can collect eligible required values in a form.")
      : definition.description) + (selectable
        ? "\nFor an explicit presentation preference, pass presentationNames in the user's order. Omit it for default displays. Clarify ambiguous preferences before calling. Names: " +
          selectable.map((name) => `${name}: ${definition.presentations?.[name]?.description}`).join("; ")
        : "") + (analysis
        ? "\nSet analyzeResult to true only when the user explicitly asks to compare, recommend, or explain after seeing this result. Otherwise omit it."
        : ""),
    options: {
      codemode: false,
      action: true as const,
      actionInvocation: definition.invocation,
      actionPermissions: permissions,
      ...(mcpTool && { actionMcpTarget: mcpTool }),
      actionInputs: Object.entries(definition.inputs).flatMap(([name, input]) => input.bind ? [] : [name]),
    },
    input: input.schema,
    output: inputCard ? Schema.Union([modelOutput, Schema.Null]) : modelOutput,
    execute,
  }
})

function firstIssuePath(issue: SchemaIssue.Issue) {
  return (formatIssues(issue).issues[0]?.path ?? []).map((segment) =>
    typeof segment === "object" ? segment.key : segment,
  )
}

function declaredMember(ast: SchemaAST.AST, key: PropertyKey): SchemaAST.AST | undefined {
  if (SchemaAST.isObjects(ast)) return ast.propertySignatures.find((field) => field.name === key)?.type
  if (SchemaAST.isArrays(ast) && typeof key === "number") return ast.elements[key] ?? ast.rest[0]
  if (SchemaAST.isSuspend(ast)) return declaredMember(ast.thunk(), key)
  if (SchemaAST.isUnion(ast)) {
    for (const member of ast.types) {
      const field = declaredMember(member, key)
      if (field) return field
    }
  }
}

function outputIssuePath(ast: SchemaAST.AST, segments: readonly PropertyKey[]) {
  let path = "outputs"
  for (const segment of segments) {
    const member = declaredMember(ast, segment) ?? declaredMember(SchemaAST.toEncoded(ast), segment)
    // Keys from a returned record can themselves be output data.
    if (!member) break
    path += typeof segment === "number" ? `[${segment}]` : "." + String(segment)
    ast = member
  }
  return path
}

type WidgetReference = {
  widget: string | undefined
  output?: string
  type?: string
  bindings?: Readonly<Record<string, string>>
  collection?: Renderer["collection"]
}

function resolveRenderer(catalog: Catalog, definition: Definition, id: string | undefined): Result.Result<WidgetReference, ActionOutput.Diagnostic> {
  if (id === undefined) return Result.succeed({ widget: definition.widget })

  const path = `renderers.${id}`
  const renderer = catalog.renderers && Object.hasOwn(catalog.renderers, id) ? catalog.renderers[id] : undefined
  if (!renderer) return Result.fail({ stage: "renderer", path })

  const output = renderer.output
  const fields = output === undefined ? Object.values(definition.outputs)
    : typeof output === "string" && Object.hasOwn(definition.outputs, output) ? [definition.outputs[output]]
    : []
  if (!fields.some((field) => field?.is_displayable === true && field.type === renderer.type))
    return Result.fail({ stage: "renderer", path: path + (output === undefined ? ".type" : ".output") })
  if (typeof renderer.widget !== "string" || !renderer.widget)
    return Result.fail({ stage: "renderer", path: path + ".widget" })

  return Result.succeed({
    widget: renderer.widget,
    type: renderer.type,
    ...(output !== undefined && { output }),
    ...(renderer.bindings !== undefined && { bindings: renderer.bindings }),
    ...(renderer.collection !== undefined && { collection: renderer.collection }),
  })
}

type ResolvedView = {
  view?: ActionOutput.View
  diagnostic?: ActionOutput.Diagnostic
  renderer?: ActionOutput.RendererReference
  bindings?: Readonly<Record<string, string>>
  collection?: Renderer["collection"]
  contract?: { package: string; validate: (attributes: Schema.JsonObject) => readonly PropertyKey[] | undefined }
}

function resolveView(catalog: Catalog, definition: Definition, resources: Resources, local: ResourceCatalog, rendererID = definition.renderer): ResolvedView {
  const reference = resolveRenderer(catalog, definition, rendererID)
  return Result.isFailure(reference) ? { diagnostic: reference.failure } : resolveWidget(reference.success, resources, local)
}

function resolveWidget(reference: WidgetReference, resources: Resources, local: ResourceCatalog): ResolvedView {
  const { widget, output, type, bindings, collection } = reference
  if (widget === undefined) return {}
  const renderer = type === undefined ? undefined : { widget, type, ...(output !== undefined && { output }) }
  const active = Array.from(resources)
  const owns = (entry: ResourceCatalog) => entry.dynamic?.assets.has(widget) || Object.hasOwn(entry.widgets ?? {}, widget)
  const owner = resources.has(local) && owns(local)
    ? local
    : active.findLast((entry) => entry.owner === local.owner && entry.dynamic?.assets.has(widget)) ?? active.findLast(owns)
  const asset = owner?.dynamic?.assets.get(widget)
  const packageName = owner ? owner.dynamic?.package : local.dynamic?.package
  const failure = (...fields: PropertyKey[]): ResolvedView => ({
    ...(collection && { collection }),
    diagnostic: {
      stage: "widget",
      path: ["widgets", widget, ...fields].map(String).join("."),
      ...(packageName !== undefined && { package: packageName }),
    },
  })
  if (asset && "field" in asset) return failure(asset.field)
  const resource = asset?.resource ?? owner?.widgets?.[widget]
  if (!owner || !resource) return failure()

  const decoded = decodeView({
    id: widget,
    label: resource.label,
    body: resource.body,
    ...(resource.format === "a2ui" && { format: resource.format, version: resource.version, catalogId: resource.catalogId }),
    ...(output !== undefined && { output }),
  })
  if (Result.isFailure(decoded)) return failure(...firstIssuePath(decoded.failure.issue))
  const presentation = {
    ...(renderer && { renderer }),
    ...(bindings !== undefined && { bindings }),
    ...(collection && { collection }),
    ...(asset && packageName !== undefined && { contract: { package: packageName, validate: asset.invalidAttribute } }),
  }
  if (decoded.success.format === "a2ui") return { view: decoded.success, ...presentation }
  if (collection) return failure("format")

  const componentsByName = Object.fromEntries(
    [...active, owner].flatMap(({ components }) => Object.entries(components ?? {})),
  )
  const selected = Widget.selectComponents(decoded.success.body, componentsByName)
  if (Object.keys(selected).length === 0) return { view: decoded.success, ...presentation }

  // A saved result must be renderable after its producing plugin is unloaded.
  const components = decodeComponents(selected)
  return Result.isSuccess(components)
    ? { view: { ...decoded.success, components: components.success }, ...presentation }
    : failure("components", ...firstIssuePath(components.failure.issue))
}

const jsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject => isRecord(value)

function bindingValue(source: Schema.Json, path: string) {
  return path.split(".").reduce<Schema.Json | undefined>(
    (data, key) => key && jsonObject(data) && Object.hasOwn(data, key) ? data[key] : undefined,
    source,
  )
}

function mappedAttributes(bindings: Readonly<Record<string, string>>, source: Schema.Json) {
  const mapped: Array<[string, Schema.Json]> = []
  for (const [attribute, path] of Object.entries(bindings)) {
    const value = bindingValue(source, path)
    if (value === undefined) return Result.fail(attribute)
    mapped.push([attribute, value])
  }
  return Result.succeed(Object.fromEntries(mapped))
}

function bindView(presentation: ResolvedView, outputs: Schema.JsonObject): ResolvedView {
  const { view, bindings, collection, renderer, contract } = presentation
  if (!view || (view.format !== "a2ui" && bindings === undefined && !contract)) return presentation

  const failure = (stage: "renderer" | "widget", ...fields: PropertyKey[]): ResolvedView => ({
    diagnostic: {
      stage,
      path: ["widgets", view.id, ...fields].map(String).join("."),
      ...(contract && { package: contract.package }),
    },
  })
  if (view.format === "a2ui" && collection) {
    const items = bindingValue(outputs, collection.path)
    if (!Array.isArray(items)) return failure("renderer", "collection", "path")
    const common = mappedAttributes(bindings ?? {}, outputs)
    if (Result.isFailure(common)) return failure("renderer", "bindings", common.failure)
    const keys = new Set<string>()
    const records = []
    for (const item of items) {
      const id = bindingValue(item, collection.key)
      if (typeof id !== "string" || !id || keys.has(id)) return failure("renderer", "collection", "key")
      keys.add(id)
      const mapped = mappedAttributes(collection.bindings, item)
      if (Result.isFailure(mapped)) return failure("renderer", "collection", "bindings", mapped.failure)
      const attributes = { ...common.success, ...mapped.success }
      const invalid = contract?.validate(attributes)
      if (invalid) return failure("widget", "attributes", ...invalid)
      records.push({ id, attributes })
    }
    return { view: { ...view, records }, renderer }
  }
  let attributes =
    view.output === undefined ? outputs : Object.hasOwn(outputs, view.output) ? outputs[view.output] : undefined
  if (bindings !== undefined) {
    const mapped = mappedAttributes(bindings, outputs)
    if (Result.isFailure(mapped)) return failure("renderer", "bindings", mapped.failure)
    attributes = mapped.success
  }
  if (!jsonObject(attributes)) return failure("widget", "attributes")
  const invalid = contract?.validate(attributes)
  if (invalid) return failure("widget", "attributes", ...invalid)
  return { view: { ...view, attributes }, renderer }
}

const outputFields = Effect.fnUntraced(function* (catalog: Catalog, entries: Definition["outputs"]) {
  const resolved = yield* Effect.forEach(Object.entries(entries), ([name, field]) => {
    const type = Object.hasOwn(catalog.types, field.type) ? catalog.types[field.type] : undefined
    return Schema.isSchema(type)
      ? Effect.succeed([name, type] as const)
      : Effect.fail(new Tool.Error({ message: `Unknown type "${field.type}" at outputs.${name}.type` }))
  })
  return Schema.Struct(Object.fromEntries(resolved))
})
