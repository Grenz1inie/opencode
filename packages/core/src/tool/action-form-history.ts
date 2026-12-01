export * as ActionFormRuntime from "./action-form-history.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ActionFormHistory } from "@opencode/schema/action-form-history"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Option, Schema } from "effect"
import { Bus } from "../bus.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { Form } from "../form.js"
import { KV } from "../kv.js"
import { Session } from "../session.js"
import { Tool } from "../tool.js"
import { ActionFollowupRuntime } from "./action-followup.js"
import { ActionFormSource } from "./action-form-source.js"
import { ActionInput } from "./action-input.js"
import { ActionInteractionHistory } from "./action-interaction.js"
import { boundInputs, normalizedName } from "./runtime.js"

const unavailable = "This form is unavailable in this session."
const failureState = Schema.decodeUnknownOption(Schema.Struct({
  formID: Form.ID, status: Schema.Literals(["rejected", "unconfirmed"]),
}))

function cardOf(source: ActionFormSource.Source) {
  return { sessionID: source.sessionID, messageID: source.messageID, callID: source.callID }
}

function formOf(source: ActionFormSource.Source, replay = false): Form.Info {
  return {
    id: source.formID, sessionID: source.sessionID, fields: source.form.fields, title: source.form.title,
    metadata: {
      kind: "action", action: source.action, tool: { messageID: source.messageID, id: source.callID },
      ...(source.subagent && { agent: source.agent, subagent: { name: source.subagent.name, version: source.subagent.version } }),
      ...(replay && { replay: true }),
    },
  }
}

export const Plugin = {
  id: "opencode.tool.action-form-history",
  effect: Effect.fn("ActionFormRuntime.Plugin")(function* (ctx: Context) {
    const bus = yield* Bus.Service
    const sessions = yield* Session.Service
    const storage = yield* KV.Service
    const tools = yield* Tool.Service
    const submissions = KeyedMutex.makeUnsafe<string>()

    const read = Effect.fnUntraced(function* ({ sessionID, formID }: Pick<ActionFormSource.Source, "sessionID" | "formID">) {
      const source = yield* ActionFormSource.read(storage, sessionID, formID)
      if (!source || source.location.directory !== ctx.location.directory || source.location.workspaceID !== ctx.location.workspaceID) return
      const session = Option.getOrUndefined(yield* sessions.get(sessionID).pipe(Effect.option))
      if (!session || session.location.directory !== ctx.location.directory || session.location.workspaceID !== ctx.location.workspaceID) return
      const message = yield* sessions.message({ sessionID, messageID: source.messageID, before: session.revert?.messageID })
      if (message) return { session, source }
    })

    const resolve = Effect.fnUntraced(function* (state: Effect.Success<ReturnType<typeof read>>, values: Schema.JsonObject) {
      if (!state) return
      const { source, session } = state
      const request = {
        sessionID: source.sessionID, agent: source.subagent ? source.agent : session.agent ?? source.agent,
        sessionMetadata: session.metadata, ...(source.subagent && { subagent: source.subagent }),
      }
      const tool = yield* tools.findAction(normalizedName({ name: source.action }), request)
      const registration = tool && ActionFollowupRuntime.registrationFor(tool)
      if (!tool || !registration || registration.source !== source.registration || tool.options?.actionInvocation) return
      yield* registration.authorize(request, tool)
      const targetInput = { ...values, ...Object.fromEntries(boundInputs(tool, request)), ...source.bound }
      for (const field of new Set(source.form.fields.map((field) => field.key.split(".")[0]))) {
        const edits = Object.entries(registration.operations).filter(([, operation]) => operation.kind === "edit" && operation.field === field)
        const allowed = yield* Effect.findFirst(edits, ([id]) => {
          const condition = registration.conditions.get(id)
          return condition ? condition(targetInput, request) : Effect.succeed(true)
        })
        if (Option.isNone(allowed)) return
      }
      return { tool, agent: request.agent }
    })

    yield* ctx.rpc.register(ActionFormHistory.Definition, {
      open: (input, call) => Effect.gen(function* () {
        const state = yield* read(input)
        if (!state) return yield* Effect.fail(call.error("Unavailable", unavailable, null))
        const { source } = state
        if (!input.fork) return { sessionID: source.sessionID, formID: source.formID, form: source.form }

        // Keep the assistant's lead-in and recreate the unanswered form with child-owned IDs.
        const child = yield* sessions.fork({ sessionID: source.sessionID, before: source.messageID, beforeTool: source.callID }).pipe(
          Effect.mapError(() => call.error("Unavailable", unavailable, null)),
        )
        const fork = { ...source, sessionID: child.id, formID: Form.ID.create(), messageID: SessionMessage.ID.create(), callID: crypto.randomUUID() }
        yield* ActionFormSource.capture(storage, fork)
        yield* ActionInteractionHistory.append(bus, {
          kind: "form", source: cardOf(fork), revision: fork.callID, attemptID: fork.callID,
          form: formOf(fork, true), known: fork.form.known, reusable: true,
        }, fork.messageID)
        return { sessionID: child.id, formID: fork.formID, form: fork.form }
      }),
      submit: (input, call) => {
        const address = "opencode.action-form-submit:" + JSON.stringify([input.sessionID, input.submissionID])
        const failure = (status: "rejected" | "unconfirmed") => status === "rejected"
          ? call.error("Rejected", "The Action could not complete this submission.", null)
          : call.error("Conflict", "The outcome of this submission is unconfirmed.", null)
        return Effect.gen(function* () {
          const state = yield* read(input)
          if (!state) return yield* Effect.fail(call.error("Unavailable", unavailable, null))
          const { source } = state
          const accepted = { sessionID: source.sessionID, formID: source.formID, submissionID: input.submissionID }
          const prior = yield* storage.get(address)
          if (prior !== undefined) {
            if (prior === source.formID) return accepted
            const last = Option.getOrUndefined(failureState(prior))
            if (last?.formID === source.formID) return yield* Effect.fail(failure(last.status))
            return yield* Effect.fail(call.error("Conflict", "This submission has already been claimed.", null))
          }
          const invalid = Form.validateAnswer(source.form.fields, input.answer)
          if (invalid) return yield* Effect.fail(call.error("InvalidAnswer", invalid, null))
          const values = source.form.fields.reduce((draft, field) =>
            ActionInput.write(draft, field.key.split("."), input.answer[field.key]), source.draft)
          const selected = yield* resolve(state, values).pipe(Effect.mapError(() => call.error("Unavailable", unavailable, null)))
          if (!selected) return yield* Effect.fail(call.error("Unavailable", unavailable, null))
          const context: Tool.Context = {
            sessionID: source.sessionID, messageID: SessionMessage.ID.create(), id: Tool.CallID.make(crypto.randomUUID()),
            agent: selected.agent, ...(source.subagent && { subagent: source.subagent }), progress: () => Effect.void,
          }
          const origin = { source: cardOf(source), revision: source.callID, attemptID: context.id }
          ActionInteractionHistory.link(context, origin, {
            bound: source.bound,
            check: Effect.gen(function* () {
              const current = yield* resolve(yield* read(input), values)
              if (!current || current.tool.execute !== selected.tool.execute || current.agent !== selected.agent)
                return yield* new Tool.Error({ message: unavailable })
            }),
          })
          // A lost response or interrupted process must never dispatch this submission a second time.
          yield* storage.set(address, { formID: source.formID })
          yield* ActionInteractionHistory.append(bus, {
            ...origin, kind: "submit", form: formOf(source), known: source.form.known, answer: input.answer,
          })
          yield* tools.executeRegistered(selected.tool, values, context).pipe(
            Effect.catch((error) => {
              const status = error.metadata?.actionOutcome === "unconfirmed" ? "unconfirmed" : "rejected"
              return storage.set(address, { formID: source.formID, status }).pipe(Effect.andThen(Effect.fail(failure(status))))
            }),
          )
          yield* storage.set(address, source.formID)
          return accepted
        }).pipe(submissions.withLock(address))
      },
    }).pipe(Effect.orDie)
  }),
}
