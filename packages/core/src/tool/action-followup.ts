export * as ActionFollowupRuntime from "./action-followup.js"

import { ActionOutput } from "@opencode/flight-action"
import type { Context } from "@opencode/plugin/effect/plugin"
import { ActionFollowup } from "@opencode/schema/action-followup"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Option, Result, Schema } from "effect"
import { Form } from "../form.js"
import { KV } from "../kv.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import { Tool } from "../tool.js"

const Saved = Schema.Struct({
  ...ActionFollowup.Snapshot.fields,
  source: Schema.String,
  input: Schema.JsonObject,
})
type Saved = typeof Saved.Type
const readSaved = Schema.decodeUnknownOption(Saved)
const encodeOutput = Schema.encodeSync(Schema.toCodecJson(ActionOutput.Presentation))
const readDiagnostic = Schema.decodeUnknownOption(ActionOutput.Diagnostic)
const readSessionID = Schema.decodeUnknownOption(SessionID)
const readMessageID = Schema.decodeUnknownOption(SessionMessage.ID)

type Registration = {
  readonly source: string
  readonly operations: Readonly<Record<string, ActionFollowup.Operation>>
}
type Attempt = {
  readonly card: ActionFollowup.Card
  readonly operation: ActionFollowup.Operation
  readonly check: Effect.Effect<void, Tool.Error>
}

// The effective Tool registration remains the authority for dispatch. These entries carry only its Action data.
const registrations = new WeakMap<Tool.Info["execute"], Registration>()
const attempts = new WeakMap<Tool.Context, Attempt>()
export const attach = (execute: Tool.Info["execute"], value: Registration) => registrations.set(execute, value)
export const attempt = (context: Tool.Context) => attempts.get(context)

function key(card: ActionFollowup.Card) {
  return "opencode.action-followup:" + JSON.stringify([card.sessionID, card.messageID, card.callID])
}

function operationAllowed(status: Saved["status"], operation: ActionFollowup.Operation) {
  return status === (operation.kind === "edit" ? "completed" : "failed")
}

function visible(saved: Saved, installed: Registration): ActionFollowup.Result {
  return {
    revision: saved.revision,
    status: saved.status,
    ...(saved.output && { output: saved.output }),
    ...(saved.diagnostic && { diagnostic: saved.diagnostic }),
    operations: Object.entries(installed.operations).flatMap(([id, operation]) =>
      operationAllowed(saved.status, operation) ? [{ id, label: operation.label }] : [],
    ),
  }
}

type ActionResult = ReturnType<typeof ActionOutput.result> & { output: Schema.JsonObject }

export const track = Effect.fn("ActionFollowup.track")(function* (
  storage: KV.Interface,
  source: string,
  context: Tool.Context,
  input: Schema.JsonObject,
  execute: Effect.Effect<ActionResult, Tool.Error>,
) {
  const card = attempt(context)?.card ?? {
    sessionID: context.sessionID,
    messageID: context.messageID,
    callID: context.id,
  }
  const address = key(card)
  const revision = { revision: context.id, source, input: structuredClone(input) }

  // Claim this version before entering the target. A retried delivery cannot reuse the previous version.
  yield* storage.set(address, { ...revision, status: "running" })
  const result = yield* execute.pipe(Effect.result)

  if (Result.isFailure(result)) {
    const failure = result.failure
    const diagnostic = Option.getOrUndefined(readDiagnostic(failure.metadata?.actionDiagnostic))

    yield* storage.set(address, { ...revision, status: "failed", ...(diagnostic && { diagnostic }) })
    return yield* new Tool.Error({
      message: failure.message,
      error: failure.error,
      metadata: { ...failure.metadata, actionFollowup: true },
    })
  }

  yield* storage.set(address, {
    ...revision,
    status: "completed",
    output: encodeOutput(result.success.metadata.actionOutput),
    ...(result.success.metadata.actionDiagnostic && { diagnostic: result.success.metadata.actionDiagnostic }),
  })
  return {
    ...result.success,
    metadata: { ...result.success.metadata, actionFollowup: true },
  }
})

export const Plugin = {
  id: "opencode.tool.action-followup",
  effect: Effect.fn("ActionFollowup.Plugin")(function* (ctx: Context) {
    const storage = yield* KV.Service
    const sessions = yield* Session.Service
    const tools = yield* Tool.Service
    const permission = yield* Permission.Service
    const active = new Set<string>()

    const load = (card: ActionFollowup.Card) =>
      storage.get(key(card)).pipe(Effect.map((value) => Option.getOrUndefined(readSaved(value))))

    const resolve = Effect.fn("ActionFollowup.resolve")(function* (card: ActionFollowup.Card) {
      const sessionID = Option.getOrUndefined(readSessionID(card.sessionID))
      const messageID = Option.getOrUndefined(readMessageID(card.messageID))

      if (!sessionID || !messageID) return

      const session = Option.getOrUndefined(yield* sessions.get(sessionID).pipe(Effect.option))

      if (
        !session ||
        session.location.directory !== ctx.location.directory ||
        session.location.workspaceID !== ctx.location.workspaceID
      ) return

      const message = yield* sessions.message({ sessionID, messageID })

      if (message?.type !== "assistant") return

      const part = message.content.find((part) => part.type === "tool" && part.id === card.callID)

      if (part?.type !== "tool" || (part.state.status !== "completed" && part.state.status !== "error")) return

      const saved = yield* load(card)
      const tool = (yield* tools.list()).find((entry) => entry.id === part.name)
      const installed = tool && registrations.get(tool.execute)

      if (!saved || !tool || !installed || installed.source !== saved.source) return

      return { saved, tool, installed, sessionID, messageID, agent: session.agent ?? message.agent }
    })

    const publish = (card: ActionFollowup.Card, result: ActionFollowup.Result): Effect.Effect<void> =>
      rpc.events.emit("changed", { card, result }).pipe(
        Effect.catch((error) => Effect.logWarning("Failed to publish revised Action result", { error })),
      )

    const rpc = yield* ctx.rpc.register(ActionFollowup.Definition, {
      get: (card, call) =>
        Effect.gen(function* () {
          const source = yield* resolve(card)

          if (!source) return yield* Effect.fail(call.error("Unavailable", "Action result is unavailable in this session.", null))

          return visible(source.saved, source.installed)
        }),
      run: ({ card, operation: id, revision }, call) => {
        const address = key(card)

        return Effect.acquireUseRelease(
          Effect.sync(() => {
            if (active.has(address)) return false
            active.add(address)
            return true
          }),
          (claimed) =>
            Effect.gen(function* () {
              if (!claimed) return yield* Effect.fail(call.error("Conflict", "An operation on this Action result is already running.", null))

              const source = yield* resolve(card)

              if (!source) return yield* Effect.fail(call.error("Unavailable", "Action result is unavailable in this session.", null))
              if (source.saved.revision !== revision)
                return yield* Effect.fail(call.error("Conflict", "This Action result has a newer revision.", null))

              const operation = Object.hasOwn(source.installed.operations, id) ? source.installed.operations[id] : undefined

              if (!operation || !operationAllowed(source.saved.status, operation))
                return yield* Effect.fail(call.error("InvalidOperation", "This operation is unavailable for the current Action result.", null))

              yield* permission.assertNotDenied({
                sessionID: source.sessionID,
                agent: source.agent,
                action: source.tool.options?.permission ?? source.tool.id,
                resources: ["*"],
                save: ["*"],
                source: { type: "tool", messageID: card.messageID, id: card.callID },
              }).pipe(Effect.mapError((error) => call.error("Rejected", error.message, null)))

              const context: Tool.Context = {
                sessionID: source.sessionID,
                agent: source.agent,
                messageID: source.messageID,
                id: Tool.CallID.make(crypto.randomUUID()),
                progress: () => Effect.void,
              }
              const check = resolve(card).pipe(Effect.flatMap((current) =>
                current && current.tool.execute === source.tool.execute && current.saved.revision === revision &&
                  current.agent === source.agent
                  ? Effect.void
                  : new Tool.Error({ message: "The Action result or its registration changed." }),
              ))
              attempts.set(context, { card, operation, check })

              const execution = yield* source.tool.execute(source.saved.input, context).pipe(
                Effect.as(Result.succeed(true)),
                Effect.catch((failure) => Effect.succeed(Result.fail(failure))),
                Effect.catchDefect((cause) => {
                  if (cause instanceof Form.CancelledError) return Effect.succeed(Result.succeed(false))
                  if (cause instanceof Permission.DeclinedError)
                    return Effect.fail(call.error("Rejected", "Permission to run this Action was declined.", null))
                  return Effect.die(cause)
                }),
              )

              if (Result.isSuccess(execution) && !execution.success) return null

              const latest = yield* load(card)

              if (!latest || latest.revision !== context.id) {
                const message = Result.isFailure(execution) ? execution.failure.message : "The Action result could not be saved."
                return yield* Effect.fail(call.error("Rejected", message, null))
              }

              const result = visible(latest, source.installed)
              yield* publish(card, result)
              return result
            }),
          (claimed) => Effect.sync(() => {
            if (claimed) active.delete(address)
          }),
        )
      },
    }).pipe(Effect.orDie)
  }),
}
