export * as ActionInputCardRuntime from "./action-input-card.js"

import { ActionOutput } from "@opencode/action-ui"
import type { Context } from "@opencode/plugin/effect/plugin"
import { ActionInputCard } from "@opencode/schema/action-input-card"
import type { Location } from "@opencode/schema/location"
import { Effect, Option, Schema, Scope } from "effect"
import { Session } from "../session.js"
import { Tool } from "../tool.js"

type Registration = {
  readonly owner: string
  readonly widget: string
  readonly event: string
  readonly fields: Readonly<Record<string, string | undefined>>
  readonly knownLabels: Readonly<Record<string, string>>
  readonly normalize: (input: Schema.JsonObject) => Effect.Effect<Schema.JsonObject, Tool.Error>
}

const registrations = new WeakMap<Tool.Info["execute"], Registration>()
export const attach = (execute: Tool.Info["execute"], registration: Registration) =>
  registrations.set(execute, registration)

const readCard = Schema.decodeUnknownOption(ActionOutput.InputCard)
const readView = Schema.decodeUnknownOption(ActionOutput.Presentation)
const readValues = Schema.decodeUnknownOption(Schema.JsonObject)

const sameLocation = (source: Location.Ref, current: Location.Ref) =>
  source.directory === current.directory && source.workspaceID === current.workspaceID

export const Plugin: {
  readonly id: string
  readonly effect: (ctx: Context) => Effect.Effect<void, never, Session.Service | Tool.Service | Scope.Scope>
} = {
  id: "opencode.tool.action-input-card",
  effect: Effect.fn("ActionInputCardRuntime.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const tools = yield* Tool.Service
    const unavailableMessage = "This input card is unavailable in this session."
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

            const request = {
              sessionID,
              agent: message.agent,
              sessionMetadata: session.metadata,
              subagent: source.subagent,
            }
            const tool = yield* tools.findAction(part.name, request)
            const registration = tool && registrations.get(tool.execute)
            if (
              !registration ||
              registration.owner !== source.provider ||
              registration.widget !== view.id ||
              registration.event !== source.event.name ||
              source.fields.some((field) => !Object.hasOwn(registration.fields, field))
            )
              return yield* Effect.fail(unavailable())
            if (tool?.available && !(yield* tool.available(request))) return yield* Effect.fail(unavailable())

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
            const known = Object.fromEntries(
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

            const text = [
              `Continue the original request below using the submitted inputs for ${source.action}.`,
              original.text,
              `Inputs: ${JSON.stringify(values)}`,
            ].join("\n\n")
            yield* sessions
              .prompt({ sessionID, id: input.submissionID, text }, undefined, {
                kind: "submit",
                source: input.card,
                revision: source.revision,
                attemptID: input.submissionID,
                label: view.label,
                known: view.attributes,
                knownLabels: registration.knownLabels,
                submitted: Object.fromEntries(source.fields.map((field) => [field, values[field]!])),
                details,
              })
              .pipe(
                Effect.mapError((error) =>
                  error._tag === "Session.PromptConflictError"
                    ? call.error("Conflict", "This submission ID is already in use.", null)
                    : unavailable(),
                ),
              )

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
