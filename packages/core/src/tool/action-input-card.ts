export * as ActionInputCardRuntime from "./action-input-card.js"

import { ActionOutput } from "@opencode/action-ui"
import type { ActionContext } from "@opencode/plugin/action"
import type { Context } from "@opencode/plugin/effect/plugin"
import { ActionInputCard } from "@opencode/schema/action-input-card"
import type { Location } from "@opencode/schema/location"
import { Effect, Fiber, Option, Schema, Scope } from "effect"
import { Bus } from "../bus.js"
import { Form } from "../form.js"
import { KV } from "../kv.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import { SessionMessage } from "@opencode/schema/session-message"
import { ActionInteraction } from "@opencode/schema/action-interaction"
import { ActionInteractionHistory } from "./action-interaction.js"
import { Tool } from "../tool.js"

type Registration = {
  readonly owner: string
  readonly definition?: string
  readonly authorize: (request: ActionContext) => Effect.Effect<void, Tool.Error>
  readonly widget: string
  readonly event: string
  readonly fields: Readonly<Record<string, string | undefined>>
  readonly knownLabels: Readonly<Record<string, string>>
  readonly normalize: (input: Schema.JsonObject) => Effect.Effect<Schema.JsonObject, Tool.Error>
}

const registrations = new WeakMap<Tool.Info["execute"], Registration>()
export const attach = (execute: Tool.Info["execute"], registration: Registration) =>
  registrations.set(execute, registration)

const Snapshot = Schema.Struct({
  known: Schema.JsonObject,
  bindings: Schema.JsonObject,
  presentationNames: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  analyzeResult: Schema.optionalKey(Schema.Literal(true)),
})
const readSnapshot = Schema.decodeUnknownOption(Snapshot)
const readInteraction = Schema.decodeUnknownOption(ActionInteraction.Info)
const address = (id: string) => "opencode.action-input-card:" + id
export const save = (storage: KV.Interface, id: string, snapshot: typeof Snapshot.Type) =>
  storage.set(address(id), snapshot)

const readCard = Schema.decodeUnknownOption(ActionOutput.InputCard)
const readView = Schema.decodeUnknownOption(ActionOutput.Presentation)
const readResult = Schema.decodeUnknownOption(ActionOutput.Reference)
const readValues = Schema.decodeUnknownOption(Schema.JsonObject)

const sameLocation = (source: Location.Ref, current: Location.Ref) =>
  source.directory === current.directory && source.workspaceID === current.workspaceID

export const Plugin: {
  readonly id: string
  readonly effect: (ctx: Context) => Effect.Effect<void, never, Session.Service | Tool.Service | Bus.Service | KV.Service | Permission.Service | Scope.Scope>
} = {
  id: "opencode.tool.action-input-card",
  effect: Effect.fn("ActionInputCardRuntime.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const bus = yield* Bus.Service
    const tools = yield* Tool.Service
    const storage = yield* KV.Service
    const permission = yield* Permission.Service
    const scope = yield* Scope.Scope
    const unavailableMessage = "This input card is unavailable in this session."
    const changedMessage = "This Action has changed. Start a new request to continue."
    const conditionMessage = "This Action's availability condition is not satisfied."
    const findCard = Effect.fnUntraced(function* (card: ActionInputCard.Submit["card"]) {
      const session = yield* sessions.get(card.sessionID).pipe(Effect.orElseSucceed(() => undefined))
      if (!session || !sameLocation(session.location, ctx.location)) return

      const message = yield* sessions.message({
        sessionID: session.id, messageID: card.messageID, before: session.revert?.messageID,
      })
      if (message?.type !== "assistant") return
      const part = message.content.find((part) => part.type === "tool" && part.id === card.callID)
      if (part?.type !== "tool" || part.state.status !== "completed") return

      const source = Option.getOrUndefined(readCard(part.state.metadata?.actionInputCard))
      const view = Option.getOrUndefined(readView(part.state.metadata?.actionOutput))?.view
      if (source && sameLocation(source.location, session.location) && view?.format === "a2ui")
        return { session, message, part: { ...part, state: part.state }, source, view }
    })

    yield* ctx.rpc
      .register(ActionInputCard.Definition, {
        submit: (input, call) =>
          Effect.gen(function* () {
            const unavailable = () => call.error("Unavailable", unavailableMessage, null)
            const invalidAnswer = (message: string) => call.error("InvalidAnswer", message, null)
            const resolved = yield* findCard(input.card)
            if (!resolved) return yield* Effect.fail(unavailable())

            const { session, message, part, source, view } = resolved
            const sessionID = session.id
            if (source.revision !== input.revision)
              return yield* Effect.fail(
                call.error("Unavailable", "This input card revision does not match its saved template.", null),
              )
            if (input.action.name !== source.event.name || input.action.sourceComponentId !== source.event.component)
              return yield* Effect.fail(unavailable())

            const dispatch = source.submit === "execute_action" ? source.dispatch : undefined
            if (dispatch) {
              const previous = yield* sessions.message({ sessionID, messageID: input.submissionID })
              if (previous) {
                const prior = Option.getOrUndefined(readInteraction(previous.metadata?.actionInteraction))
                if (prior?.direct && prior.kind === "submit" && prior.source.messageID === input.card.messageID &&
                    prior.source.callID === input.card.callID && prior.revision === source.revision)
                  return { messageID: input.submissionID }
                return yield* Effect.fail(call.error("Conflict", "This submission ID is already in use.", null))
              }
            }
            const snapshot = dispatch
              ? Option.getOrUndefined(readSnapshot(yield* storage.get(address(dispatch.id))))
              : undefined
            if (dispatch && (!snapshot || (session.agent && session.agent !== message.agent)))
              return yield* Effect.fail(unavailable())

            const request = {
              sessionID,
              agent: message.agent,
              sessionMetadata: session.metadata,
              ...(source.subagent && { subagent: {
                ...source.subagent,
                ...(snapshot && { bindings: snapshot.bindings }),
              } }),
            }
            const tool = yield* tools.findAction(part.name, request)
            if (dispatch && !tool)
              return yield* Effect.fail(call.error("Unavailable", "This Action has no active registration.", null))
            const registration = tool && registrations.get(tool.execute)
            if (
              !tool || !registration ||
              registration.owner !== source.provider ||
              registration.widget !== view.id ||
              registration.event !== source.event.name ||
              source.fields.some((field) => !Object.hasOwn(registration.fields, field))
            )
              return yield* Effect.fail(unavailable())
            if (dispatch && (registration.definition !== dispatch.definition || tool.options?.actionInvocation !== undefined))
              return yield* Effect.fail(call.error("Unavailable", changedMessage, null))
            if (tool.available && !(yield* tool.available(request)))
              return yield* Effect.fail(dispatch ? call.error("Unavailable", conditionMessage, null) : unavailable())

            const original = yield* sessions.message({ sessionID, messageID: source.promptID, before: session.revert?.messageID })
            if (original?.type !== "user") return yield* Effect.fail(unavailable())
            const submitted = input.action.context
            const missing = source.fields.find((field) => !Object.hasOwn(submitted, field))
            if (missing !== undefined)
              return yield* Effect.fail(invalidAnswer(`Enter a value for ${registration.fields[missing] ?? missing}.`))
            if (Object.keys(submitted).some((field) => !source.fields.includes(field)))
              return yield* Effect.fail(invalidAnswer("The submission includes a field this card does not accept."))

            const stored = Option.getOrUndefined(readValues(part.state.input))
            if (!stored) return yield* Effect.fail(unavailable())
            const known = snapshot?.known ?? Object.fromEntries(
              Object.entries(stored).filter(([name]) => !source.boundFields?.includes(name)),
            )
            const values = yield* registration
              .normalize({ ...known, ...submitted })
              .pipe(Effect.mapError((error) => invalidAnswer(error.message)))
            const details = source.fields.map((field) => {
              const value = values[field]
              const text = typeof value === "string" ? value : JSON.stringify(value)

              return registration.fields[field] ? `${registration.fields[field]}: ${text}` : text
            })

            const interaction = {
              kind: "submit",
              source: input.card,
              revision: source.revision,
              attemptID: input.submissionID,
              label: view.label,
              known: view.attributes,
              knownLabels: registration.knownLabels,
              submitted: Object.fromEntries(source.fields.map((field) => [field, values[field]!])),
              details,
            } satisfies ActionInteraction.Info
            const admissionError = (error: { readonly _tag: string }) =>
              error._tag === "Session.PromptConflictError"
                ? call.error("Conflict", "This submission ID is already in use.", null)
                : unavailable()
            if (dispatch) {
              const check = Effect.gen(function* () {
                const latest = yield* findCard(input.card)
                if (!latest || (latest.session.agent && latest.session.agent !== request.agent))
                  return yield* new Tool.Error({ message: unavailableMessage })
                const current = { ...request, sessionMetadata: latest.session.metadata }
                const effective = yield* tools.findAction(part.name, current)
                if (effective?.execute !== tool.execute)
                  return yield* new Tool.Error({ message: changedMessage })
                if (effective.available && !(yield* effective.available(current)))
                  return yield* new Tool.Error({ message: conditionMessage })
                yield* registration.authorize(current)
                yield* Effect.forEach(
                  new Set([tool.options?.permission ?? tool.id, ...(tool.options?.actionPermissions ?? [])]),
                  (action) => permission.assertNotDenied({
                    ...current, action, resources: ["*"], save: ["*"],
                    source: { type: "tool", messageID: message.id, id: part.id },
                  }),
                  { discard: true },
                ).pipe(Effect.mapError((error) => new Tool.Error({ message: error.message, error })))
              })
              const rejected = (error: Tool.Error) => call.error("Unavailable", error.message, null)
              yield* check.pipe(Effect.mapError(rejected))
              const context: Tool.Context = {
                ...request,
                messageID: SessionMessage.ID.create(),
                id: Tool.CallID.make(input.submissionID),
                actionSource: "input-card",
                progress: () => Effect.void,
              }
              const link = { source: input.card, revision: source.revision, attemptID: input.submissionID }
              const confirmation = [...Object.entries(view.attributes ?? {}).map(([name, value]) =>
                `${registration.knownLabels[name] || name}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
              ), ...details]
              ActionInteractionHistory.link(context, link, {
                check,
                confirmation,
                ...(snapshot?.presentationNames && { presentationNames: snapshot.presentationNames }),
                ...(snapshot?.analyzeResult && { analyzeResult: true }),
              })
              yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
                const admitted = yield* sessions.admitAction({
                  sessionID, id: input.submissionID, interaction: { ...interaction, direct: true },
                }).pipe(Effect.mapError(admissionError))
                if (!admitted) return

                // A lost browser connection must not cancel an accepted Action or cause it to be sent again.
                const execution = yield* tools.executeRegistered(tool, values, context).pipe(
                  Effect.tap((result) => {
                    if (result.metadata?.actionAnalysis !== true) return Effect.void

                    const reference = Option.getOrUndefined(readResult(result.metadata.actionResult))
                    if (!reference) return Effect.void

                    return sessions.synthetic({
                      sessionID,
                      text: `Continue the requested analysis using saved Action result ${reference.id}. Use only its model-visible data and explain if it is insufficient. Do not query again or place an order.\n\nOriginal user request:\n${original.text}`,
                      description: "Analyze the saved Action result",
                      metadata: { actionAnalysis: true },
                    }).pipe(Effect.mapError((error) => new Tool.Error({ message: error.message })))
                  }),
                  Effect.asVoid,
                  Effect.tapError((error) => Effect.gen(function* () {
                    // Checks can also fail before Action execution reaches its outcome recorder.
                    if (yield* sessions.message({ sessionID, messageID: context.messageID })) return
                    yield* ActionInteractionHistory.append(bus, {
                      ...link, kind: "result", status: error.metadata?.actionOutcome === "unconfirmed" ? "unconfirmed" : "failed",
                    }, context.messageID)
                  })),
                  Effect.mapError(rejected),
                  Effect.catchDefect((cause) => {
                    if (cause instanceof Form.CancelledError) return Effect.void
                    if (cause instanceof Permission.DeclinedError) return Effect.fail(call.error("Unavailable", cause.message, null))
                    return Effect.die(cause)
                  }),
                  restore,
                  Effect.forkIn(scope, { startImmediately: true }),
                )
                yield* restore(Fiber.join(execution))
              }))
              return { messageID: input.submissionID }
            }

            const text = [
              `Continue the original request below using the submitted inputs for ${source.action}.`,
              original.text,
              `Inputs: ${JSON.stringify(values)}`,
            ].join("\n\n")
            yield* sessions.prompt({ sessionID, id: input.submissionID, text }, undefined, interaction)
              .pipe(Effect.mapError(admissionError))

            return { messageID: input.submissionID }
          }),
        fork: (input, call) =>
          Effect.gen(function* () {
            const unavailable = () => call.error("Unavailable", unavailableMessage, null)
            const resolved = yield* findCard(input.card)
            if (!resolved || !resolved.message.time.completed || resolved.source.revision !== input.revision)
              return yield* Effect.fail(unavailable())

            const child = yield* sessions.fork({
              sessionID: resolved.session.id, through: resolved.message.id, throughTool: input.card.callID,
            })
              .pipe(Effect.mapError(unavailable))
            return { sessionID: child.id }
          }),
      })
      .pipe(Effect.orDie)
  }),
}
