export * as ActionFollowupRuntime from "./action-followup.js"

import { ActionOutput } from "@opencode/action-ui"
import type { ActionContext, FollowupCondition } from "@opencode/plugin/action"
import type { Context } from "@opencode/plugin/effect/plugin"
import { ActionInteraction } from "@opencode/schema/action-interaction"
import { ActionFollowup } from "@opencode/schema/action-followup"
import type { Rpc } from "@opencode/schema/rpc"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Option, Result, Schema } from "effect"
import { Bus } from "../bus.js"
import { ActionInteractionHistory } from "./action-interaction.js"
import { Form } from "../form.js"
import { Agent } from "@opencode/schema/agent"
import { KV } from "../kv.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import { Tool } from "../tool.js"
import { normalizedName } from "./runtime.js"

const Saved = Schema.Struct({
  ...ActionFollowup.Snapshot.fields,
  source: Schema.String,
  tool: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Agent.ID),
  input: Schema.JsonObject,
  operations: Schema.Record(Schema.String, Schema.String),
  subagent: Schema.optionalKey(Agent.BusinessSubagentSelection),
})
type Saved = typeof Saved.Type
const readSaved = Schema.decodeUnknownOption(Saved)
const readInputCard = Schema.decodeUnknownOption(ActionOutput.InputCard)
const encodeOutput = Schema.encodeSync(Schema.toCodecJson(ActionOutput.Presentation))
const readDiagnostic = Schema.decodeUnknownOption(ActionOutput.Diagnostic)
const readSessionID = Schema.decodeUnknownOption(SessionID)
const readMessageID = Schema.decodeUnknownOption(SessionMessage.ID)

type Registration = {
  readonly tool: string
  readonly owner: string
  readonly authorize: (request: ActionContext, tool: Tool.Info) => Effect.Effect<void, Tool.Error>
  readonly source: string
  readonly inputCardDefinition?: string
  readonly permissions: readonly string[]
  readonly operations: Readonly<Record<string, ActionFollowup.Operation>>
  readonly conditions: ReadonlyMap<string, FollowupCondition>
  readonly encode: (input: Schema.JsonObject) => Effect.Effect<Schema.JsonObject, Tool.Error>
}
type Attempt = {
  readonly card: ActionFollowup.Card
  readonly revision: string
  readonly previous: Schema.Json
  readonly operation: ActionFollowup.Operation
  readonly input: Schema.JsonObject
  readonly confirmation?: readonly string[]
  readonly check: Effect.Effect<void, Tool.Error>
}

// The effective Tool registration remains the authority for dispatch. These entries carry only its Action data.
const registrations = new WeakMap<Tool.Info["execute"], Registration>()
const attempts = new WeakMap<Tool.Context, Attempt>()
export const attach = (execute: Tool.Info["execute"], value: Registration) => registrations.set(execute, value)
export const registrationFor = (tool: Tool.Info) => registrations.get(tool.execute)
export const attempt = (context: Tool.Context) => attempts.get(context)

function key(card: ActionFollowup.Card) {
  return "opencode.action-followup:" + JSON.stringify([card.sessionID, card.messageID, card.callID])
}

function semantics(operation: ActionFollowup.Operation) {
  if (operation.kind === "invoke") return JSON.stringify([
    "invoke", operation.action, Object.keys(operation.inputs).sort().map((name) => [name, operation.inputs[name]]),
    ...(operation.record ? [Object.entries(operation.record.confirmation)] : []),
  ])
  return operation.kind === "edit" ? "edit:" + operation.field : "retry"
}

function operationAllowed(saved: Saved, id: string, operation: ActionFollowup.Operation) {
  return saved.operations[id] === semantics(operation) && saved.status === (operation.kind === "retry" ? "failed" : "completed")
}

const readPresentation = Schema.decodeUnknownOption(ActionOutput.Presentation)
const readFunction = Schema.decodeUnknownOption(ActionFollowup.FunctionCall)

type Invoke = Extract<ActionFollowup.Operation, { kind: "invoke" }>
type Selection = { input: Schema.JsonObject; confirmation?: readonly string[] }
type Rejection = Rpc.ErrorName<typeof ActionFollowup.Definition.methods.run>

function savedPresentation(saved: Saved) {
  return saved.diagnostic ? undefined : Option.getOrUndefined(readPresentation(saved.output))
}

function collectionRecords(presentation: ActionOutput.Presentation | undefined) {
  const view = presentation?.view
  return view?.format === "a2ui" ? view.records : undefined
}

function mappedValues(source: Schema.JsonObject, paths: Readonly<Record<string, string>>) {
  const values: [string, Schema.Json][] = []
  for (const [name, path] of Object.entries(paths)) {
    let value: Schema.Json | undefined = source
    for (const key of path.split(".")) {
      if (!key || !value || typeof value !== "object" || !Object.hasOwn(value, key)) return
      if (Array.isArray(value)) {
        if (!/^(0|[1-9]\d*)$/.test(key)) return
        value = value[Number(key)]
      } else {
        value = (value as Schema.JsonObject)[key]
      }
    }
    if (value === undefined) return
    values.push([name, value])
  }
  return Object.fromEntries(values)
}

function selectedRecord(attributes: Schema.JsonObject, inputs: Invoke["inputs"], fields: Invoke["inputs"]) {
  const input = mappedValues(attributes, inputs)
  const confirmation = mappedValues(attributes, fields)
  if (!input || !confirmation) return
  return {
    input,
    confirmation: Object.entries(confirmation).map(([label, value]) =>
      `${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
    ),
  }
}

function selectedInput(saved: Saved, operation: Invoke, recordID: string | undefined): Selection | undefined {
  const presentation = savedPresentation(saved)
  if (!presentation) return
  if (operation.record) {
    const record = collectionRecords(presentation)?.find(({ id }) => id === recordID)
    return record && selectedRecord(record.attributes, operation.inputs, operation.record.confirmation)
  }
  if (recordID !== undefined) return
  const input = mappedValues(presentation.outputs, operation.inputs)
  return input && { input }
}

function recordChoices(saved: Saved, operation: Invoke) {
  const fields = operation.record?.confirmation
  if (!fields) return
  return (collectionRecords(savedPresentation(saved)) ?? []).flatMap(({ id, attributes }) =>
    selectedRecord(attributes, operation.inputs, fields) ? [id] : [],
  )
}

function visible(saved: Saved, operations: ActionFollowup.Result["operations"]): ActionFollowup.Result {
  return {
    revision: saved.revision,
    status: saved.status,
    ...(saved.output && { output: saved.output }),
    ...(saved.diagnostic && { diagnostic: saved.diagnostic }),
    operations,
  }
}

type ActionResult = ReturnType<typeof ActionOutput.result> & { output: Schema.JsonObject }

export const track = Effect.fn("ActionFollowup.track")(function* (
  storage: KV.Interface,
  registration: Registration,
  context: Tool.Context,
  input: Schema.JsonObject,
  execute: Effect.Effect<ActionResult, Tool.Error>,
  record: (
    status: "completed" | "failed" | "unconfirmed",
    result: ActionResult | undefined,
    commit: Effect.Effect<void>,
  ) => Effect.Effect<SessionMessage.ID | void>,
) {
  const followup = attempt(context)
  const card = followup?.card ?? {
    sessionID: context.sessionID,
    messageID: context.messageID,
    callID: context.id,
  }
  const address = key(card)
  const revision = {
    revision: context.id,
    source: registration.source,
    tool: registration.tool,
    agent: context.agent,
    input: structuredClone(input),
    operations: Object.fromEntries(Object.entries(registration.operations).map(([id, op]) => [id, semantics(op)])),
    ...(context.subagent && { subagent: context.subagent }),
  }

  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      // Claim this version before entering the target. A retried delivery cannot reuse the previous version.
      const running = { ...revision, status: "running" }
      if (followup) {
        if (!(yield* storage.replace(address, followup.previous, running)))
          return yield* new Tool.Error({ message: "This Action result has changed.", metadata: { actionFollowupReason: "conflict" } })
      } else yield* storage.set(address, running)
      const result = yield* restore(execute.pipe(Effect.result)).pipe(
        Effect.onError(() => record("unconfirmed", undefined, storage.set(address, { ...revision, status: "unconfirmed" }))),
      )

      if (Result.isFailure(result)) {
        const failure = result.failure
        const diagnostic = Option.getOrUndefined(readDiagnostic(failure.metadata?.actionDiagnostic))

        const status = failure.metadata?.actionOutcome === "unconfirmed" ? "unconfirmed" : "failed"
        yield* record(status, undefined, storage.set(address, { ...revision, status, ...(diagnostic && { diagnostic }) }))
        return yield* new Tool.Error({
          message: failure.message,
          error: failure.error,
          metadata: { ...failure.metadata, actionFollowup: true },
        })
      }
      const recorded = yield* record("completed", result.success, storage.set(address, {
        ...revision,
        status: "completed",
        output: encodeOutput(result.success.metadata.actionOutput),
        ...(result.success.metadata.actionDiagnostic && { diagnostic: result.success.metadata.actionDiagnostic }),
      }))
      return {
        ...result.success,
        metadata: { ...result.success.metadata, actionFollowup: true, ...(recorded && { actionHistory: true }) },
      }
    }),
  )
})

export const Plugin = {
  id: "opencode.tool.action-followup",
  effect: Effect.fn("ActionFollowup.Plugin")(function* (ctx: Context) {
    const bus = yield* Bus.Service
    const storage = yield* KV.Service
    const sessions = yield* Session.Service
    const tools = yield* Tool.Service
    const permission = yield* Permission.Service
    const active = new Set<string>()

    const load = (card: ActionFollowup.Card) =>
      storage.get(key(card)).pipe(Effect.map((value) => Option.getOrUndefined(readSaved(value))))

    const readCard = Effect.fn("ActionFollowup.readCard")(function* (card: ActionFollowup.Card) {
      const sessionID = Option.getOrUndefined(readSessionID(card.sessionID))
      const messageID = Option.getOrUndefined(readMessageID(card.messageID))

      if (!sessionID || !messageID) return

      const session = Option.getOrUndefined(yield* sessions.get(sessionID).pipe(Effect.option))

      if (
        !session ||
        session.location.directory !== ctx.location.directory ||
        session.location.workspaceID !== ctx.location.workspaceID
      ) return

      const message = yield* sessions.message({ sessionID, messageID, before: session.revert?.messageID })

      const part = message?.type === "assistant"
        ? message.content.find((part) => part.type === "tool" && part.id === card.callID)
        : undefined
      const result = message?.type === "system"
        ? Option.getOrUndefined(Schema.decodeUnknownOption(ActionInteraction.Info)(message.metadata?.actionInteraction))
        : undefined
      const standalone = result?.kind === "result" && result.card?.sessionID === card.sessionID &&
        result.card.messageID === messageID && result.card.callID === card.callID
      if (!standalone && (part?.type !== "tool" || (part.state.status !== "completed" && part.state.status !== "error"))) return

      const previous = yield* storage.get(key(card))
      const saved = Option.getOrUndefined(readSaved(previous))
      if (previous === undefined || !saved) return

      const agent = message?.type === "assistant" ? message.agent : saved.agent
      const name = part?.type === "tool" ? part.name : saved.tool
      if (!agent || !name) return
      // A standalone input-card outcome links to the frozen declaration on its original tool part.
      const originalID = standalone && result.source.sessionID === card.sessionID && result.source.messageID !== messageID
        ? Option.getOrUndefined(readMessageID(result.source.messageID))
        : undefined
      const original = originalID && (yield* sessions.message({ sessionID, messageID: originalID, before: session.revert?.messageID }))
      const origin = original && original.type === "assistant"
        ? original.content.find((part) => part.type === "tool" && part.id === result?.source.callID)
        : undefined
      const inputCard = origin?.type === "tool" && origin.state.status === "completed"
        ? Option.getOrUndefined(readInputCard(origin.state.metadata?.actionInputCard))
        : undefined
      return {
        saved,
        inputCardDefinition: inputCard?.dispatch?.definition,
        previous,
        currentAgent: session.agent ?? agent,
        name,
        messageID,
        request: {
          sessionID,
          agent: saved.subagent ? agent : session.agent ?? agent,
          sessionMetadata: session.metadata,
          ...(saved.subagent && { subagent: saved.subagent }),
        },
      }
    })

    type CardSource = NonNullable<Effect.Success<ReturnType<typeof readCard>>>
    const resolve = Effect.fn("ActionFollowup.resolve")(function* (source: CardSource | undefined) {
      if (!source) return

      const tool = yield* tools.findAction(source.name, source.request)
      const installed = tool && registrations.get(tool.execute)

      if (!tool || !installed || installed.source !== source.saved.source ||
          (source.inputCardDefinition && source.inputCardDefinition !== installed.inputCardDefinition)) return

      return { ...source, tool, installed }
    })

    type Source = NonNullable<Effect.Success<ReturnType<typeof resolve>>>
    const assertAccess = (source: Source, card: ActionFollowup.Card) =>
      Effect.forEach(
        new Set([source.tool.options?.permission ?? source.tool.id, ...source.installed.permissions]),
        (action) => permission.assertNotDenied({
          ...source.request,
          action,
          resources: ["*"],
          save: ["*"],
          source: { type: "tool", messageID: card.messageID, id: card.callID },
        }),
        { discard: true },
      ).pipe(Effect.mapError((error) => new Tool.Error({ message: error.message, error })))
    const assertCondition = (source: Source, id: string) => {
      const condition = source.installed.conditions.get(id)
      if (!condition) return Effect.void
      return Effect.suspend(() => condition(structuredClone(source.saved.input), source.request)).pipe(Effect.flatMap((allowed) => allowed
        ? Effect.void
        : new Tool.Error({
            message: "This operation is not currently available for the saved input.",
            metadata: { actionFollowupReason: "condition" },
          })))
    }
    const rejection = (failure: Tool.Error) => {
      if (failure.metadata?.actionFollowupReason === "conflict") return "Conflict"
      if (failure.error instanceof Permission.BlockedError || failure.error instanceof Permission.CorrectedError)
        return "PermissionDenied"
      return failure.metadata?.actionFollowupReason === "condition" ? "ConditionFailed" : "Rejected"
    }

    const dispatch = Effect.fn("ActionFollowup.dispatch")(function* (
      source: Source,
      card: ActionFollowup.Card,
      operation: ActionFollowup.Operation,
      recordID?: string,
    ) {
      const originalInput = yield* source.installed.encode(source.saved.input)
      if (operation.kind !== "invoke") return { tool: source.tool, input: originalInput, confirmation: undefined }
      yield* source.installed.authorize(source.request, source.tool)
      const selected = selectedInput(source.saved, operation, recordID)
      const unavailable = () => new Tool.Error({ message: "This saved selection has no available Widget Action." })
      if (!selected || source.currentAgent !== source.request.agent) return yield* unavailable()
      const tool = yield* tools.findAction(normalizedName({ name: operation.action }), source.request)
      const installed = tool && registrations.get(tool.execute)
      if (!tool || !installed || tool.name !== operation.action || tool.options?.actionInvocation !== "widget" ||
        installed.owner !== source.installed.owner) return yield* unavailable()
      const bindings = source.request.subagent?.bindings ?? {}
      if (Object.keys(selected.input).some((key) => !tool.options?.actionInputs?.includes(key) || Object.hasOwn(bindings, key)))
        return yield* unavailable()
      yield* installed.authorize(source.request, tool)
      yield* assertAccess({ ...source, tool, installed }, card)
      return { tool, ...selected }
    })

    const eligible = (check: Effect.Effect<boolean, Tool.Error>) =>
      check.pipe(Effect.orElseSucceed(() => false), Effect.catchDefect(() => Effect.succeed(false)))
    const readOperations = Effect.fn("ActionFollowup.readOperations")(function* (card: ActionFollowup.Card, original: CardSource) {
      const source = yield* resolve(original)
      if (!source) return []

      const candidates = Object.entries(source.installed.operations).filter(([id, operation]) =>
        operationAllowed(source.saved, id, operation),
      )
      if (!candidates.length) return []
      const available = Effect.suspend(() => source.tool.available?.(source.request) ?? Effect.succeed(true))
      const allowed = assertAccess(source, card).pipe(Effect.andThen(available))
      if (!(yield* eligible(allowed))) return []

      const operations = yield* Effect.forEach(candidates, ([id, operation]) => Effect.gen(function* () {
        const recordIDs = operation.kind === "invoke" ? recordChoices(source.saved, operation) : undefined
        if (recordIDs?.length === 0) return
        const allowed = yield* eligible(assertCondition(source, id).pipe(
          Effect.andThen(dispatch(source, card, operation, recordIDs?.[0])),
          Effect.as(true),
        ))
        if (allowed) return { id, label: operation.label, ...(recordIDs && { recordIDs }) }
      }))
      return operations.filter((operation) => operation !== undefined)
    })
    const readResult = Effect.fn("ActionFollowup.readResult")(function* (card: ActionFollowup.Card, original: CardSource) {
      const saved = original.saved
      if (saved.status === "running")
        return visible(active.has(key(card)) ? saved : { ...saved, status: "unconfirmed" }, [])
      if (saved.status === "unconfirmed") return visible(saved, [])

      // Return the saved card within the client's read deadline even if a plugin condition stalls.
      const runtime = yield* Effect.context()
      const operations = yield* Effect.callback<ActionFollowup.Result["operations"]>((resume) => {
        const interrupt = Effect.runCallbackWith(runtime)(readOperations(card, original), { onExit: resume })
        return Effect.sync(interrupt)
      }).pipe(
        Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed([]) }),
      )
      return visible(saved, operations)
    })

    const publish = (card: ActionFollowup.Card, result: ActionFollowup.Result): Effect.Effect<void> =>
      rpc.events.emit("changed", { card, result }).pipe(
        Effect.catch((error) => Effect.logWarning("Failed to publish revised Action result", { error })),
      )

    const failure = (type: Rejection, message: string) => ({ type, message })
    const toRejection = (error: Tool.Error) => failure(rejection(error), error.message)
    const run = ({ card, operation: id, revision }: ActionFollowup.Run, recordID?: string) => {
      const address = key(card)

      return Effect.acquireUseRelease(
        Effect.sync(() => {
          if (active.has(address)) return false
          active.add(address)
          return true
        }),
        (claimed) =>
          Effect.gen(function* () {
            if (!claimed) return yield* Effect.fail(failure("Conflict", "An operation on this Action result is already running."))

            const original = yield* readCard(card)
            if (original && original.saved.revision !== revision)
              return yield* Effect.fail(failure("Conflict", "This Action result has a newer revision."))
            const source = yield* resolve(original)
            if (!source) return yield* Effect.fail(failure("Unavailable", "Action result is unavailable in this session."))

            const operation = Object.hasOwn(source.installed.operations, id) ? source.installed.operations[id] : undefined

            if (!operation || !operationAllowed(source.saved, id, operation) || (recordID !== undefined && operation.kind !== "invoke"))
              return yield* Effect.fail(failure("InvalidOperation", "This operation is unavailable for the current Action result."))

            yield* assertAccess(source, card).pipe(Effect.mapError(toRejection))
            yield* assertCondition(source, id).pipe(Effect.mapError(toRejection))
            const selected = yield* dispatch(source, card, operation, recordID).pipe(Effect.mapError(toRejection))

            const context: Tool.Context = {
              sessionID: source.request.sessionID,
              agent: source.request.agent,
              ...(source.request.subagent && { subagent: source.request.subagent }),
              messageID: source.messageID,
              id: Tool.CallID.make(crypto.randomUUID()),
              progress: () => Effect.void,
              ...(operation.kind === "retry" && source.inputCardDefinition && { actionSource: "input-card" as const }),
            }
            const check = Effect.gen(function* () {
              const current = yield* resolve(yield* readCard(card))
              if (!current || current.tool.execute !== source.tool.execute || current.saved.revision !== revision ||
                current.request.agent !== source.request.agent)
                return yield* new Tool.Error({ message: "The Action result or its registration changed." })
              yield* assertAccess(current, card)
              yield* assertCondition(current, id)
              if (operation.kind === "invoke" &&
                (yield* dispatch(current, card, operation, recordID)).tool.execute !== selected.tool.execute)
                return yield* new Tool.Error({ message: "The selected Widget Action registration changed." })
            })
            attempts.set(context, {
              card, revision, previous: source.previous, operation,
              input: operation.kind === "invoke" ? selected.input : source.saved.input,
              ...(selected.confirmation && { confirmation: selected.confirmation }),
              check,
            })

            if (operation.kind !== "edit") yield* ActionInteractionHistory.append(bus, {
              kind: operation.kind === "invoke" ? "select" : "retry",
              source: card, revision, attemptID: context.id, label: operation.label,
              ...(selected.confirmation && { details: selected.confirmation }),
            })
            const execution = yield* tools.executeRegistered(selected.tool, selected.input, context).pipe(
              Effect.as(Result.succeed(true)),
              Effect.catch((error) => Effect.succeed(Result.fail(error))),
              Effect.catchDefect((cause) => {
                if (cause instanceof Form.CancelledError) return Effect.succeed(Result.succeed(false))
                if (cause instanceof Permission.DeclinedError)
                  return Effect.fail(failure("PermissionDenied", "Permission to run this Action was declined."))
                return Effect.die(cause)
              }),
              Effect.onError(() => load(card).pipe(
                Effect.flatMap((latest) => latest?.revision === context.id
                  ? publish(card, visible(latest, []))
                  : Effect.void),
              )),
            )

            const latest = yield* readCard(card)

            if (!latest || latest.saved.revision !== context.id) {
              if (Result.isFailure(execution)) return yield* Effect.fail(toRejection(execution.failure))
              if (!execution.success) return null
              return yield* Effect.fail(failure("Rejected", "The Action result could not be saved."))
            }

            // Notify other clients of the saved revision before asking plugins for current operations.
            yield* publish(card, visible(latest.saved, []))
            return yield* readResult(card, latest)
          }),
        (claimed) => Effect.sync(() => {
          if (claimed) active.delete(address)
        }),
      )
    }

    const rpc = yield* ctx.rpc.register(ActionFollowup.Definition, {
      get: (card, call) =>
        Effect.gen(function* () {
          const source = yield* readCard(card)

          if (!source) return yield* Effect.fail(call.error("Unavailable", "Action result is unavailable in this session.", null))

          return yield* readResult(card, source)
        }),
      run: (input, call) => run(input).pipe(
        Effect.mapError((error) => call.error(error.type, error.message, null)),
      ),
      callAgentFunction: ({ card, revision, recordID, callAgentFunction }) => {
        const functionCallId = callAgentFunction.functionCallId
        const call = Option.getOrUndefined(readFunction(callAgentFunction.callFunction))
        const respond = (response: ActionFollowup.FunctionResponse["agentFunctionResponse"]): ActionFollowup.FunctionResponse =>
          ({ version: "1.0", agentFunctionResponse: response })

        if (!call) return Effect.succeed(respond({
          functionCallId, error: { code: "InvalidOperation", message: "This Action function is unavailable." },
        }))

        return run({ card, revision, operation: call.args.operation }, recordID).pipe(Effect.match({
          onSuccess: (value) => respond({ functionCallId, value }),
          onFailure: (error) => respond({ functionCallId, error: { code: error.type, message: error.message } }),
        }))
      },
    }).pipe(Effect.orDie)
  }),
}
