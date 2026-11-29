export * as FlightActionTool from "./flight-action.js"

import { ActionOutput } from "@opencode/action-ui"
import { ToolFailure } from "@opencode/ai/effect"
import { CaseAction, CustomerReviews, FlightAction } from "@opencode/flight-action"
import { FlightReschedule } from "@opencode/schema/flight-reschedule"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionID } from "@opencode/schema/session-id"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema } from "effect"
import { Form } from "../../form.js"
import { Config } from "../../config.js"
import { ConfigEntryObserver } from "../../config/plugin/entry-observer.js"
import { Flag } from "../../flag.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { Tool } from "../../tool.js"

const readSessionID = Schema.decodeUnknownOption(SessionID)
const readMessageID = Schema.decodeUnknownOption(SessionMessage.ID)
const readView = Schema.decodeUnknownOption(FlightAction.View)
const readRevision = Schema.decodeUnknownOption(FlightReschedule.Result)
const readPresentation = Schema.decodeUnknownOption(ActionOutput.Presentation)
const readResults = Schema.decodeUnknownOption(FlightAction.Results)
const readFailure = Schema.decodeUnknownOption(FlightAction.Input)
const readFlightInput = Schema.decodeUnknownEffect(FlightAction.Input)
// Associate the partial-input schema with this registration so an overriding tool keeps its own requirements.
const flightQuery = FlightAction.Input.mapFields((fields) =>
  Object.fromEntries(Object.entries(fields).map(([key, field]) => [
    key,
    FlightAction.formable(key) ? Schema.optionalKey(field) : field,
  ])),
)

function firstOutputs(metadata: Schema.JsonObject | undefined) {
  if (metadata && Object.hasOwn(metadata, "actionOutput")) {
    const presentation = Option.getOrUndefined(readPresentation(metadata.actionOutput))
    return presentation?.widget === FlightAction.widget && !presentation.view ? presentation.outputs : undefined
  }

  const legacy = Option.getOrUndefined(readView(metadata?.flightAction))
  return legacy ? { results: legacy.attributes } : undefined
}

function cardKey(card: FlightReschedule.Card) {
  return "flight-date:" + JSON.stringify([card.sessionID, card.messageID, card.callID])
}

export const Plugin = {
  id: "opencode.tool.flight-action",
  effect: Effect.fn("FlightActionTool.Plugin")(function* (ctx: Context) {
    const config = yield* Config.Service
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, ctx.tool.reload())
    const flags = yield* Flag.Service
    const permission = yield* Permission.Service
    const forms = yield* Form.Service
    const sessions = yield* Session.Service
    const tools = yield* Tool.Service
    const name = FlightAction.definition.name
    const enabled = () => flags.resolve(loaded.entries).flight_action.enabled

    const permit = (request: Pick<Permission.AssertInput, "sessionID" | "agent" | "source" | "metadata">) =>
      permission.assert({ ...request, action: name, resources: ["*"], save: ["*"] })

    const execute = Effect.fn("FlightActionTool.execute")(function* (
      input: FlightAction.Input,
      callID: string,
      attempt: FlightAction.Attempt = "search",
    ) {
      yield* Effect.logDebug("Flight search target invoked", { callID, target: FlightAction.definition.target, ...input, attempt })
      return yield* Effect.try({
        try: () => FlightAction.run(input, { attempt }),
        catch: (error) => new ToolFailure({ message: "Flight search failed", error, metadata: { flightFailure: input } }),
      })
    })

    const search = Effect.fnUntraced(function* (input: unknown, context: Tool.Context) {
      const query = yield* readFlightInput(input).pipe(
        Effect.mapError((error) => new ToolFailure({ message: "Invalid flight search input", error })),
      )
      yield* permit(Permission.invocation(context)).pipe(
        Effect.mapError((error) => new ToolFailure({ message: "Permission denied: find_flights", error })),
      )
      return (yield* execute(query, context.id)).tool
    })
    const registeredSearch = () => tools.list().pipe(
      Effect.map((registered) => registered.some((tool) => tool.id === name && tool.execute === search)),
    )

    const askDate = Effect.fn("FlightActionTool.askDate")(function* (
      sessionID: SessionID,
      request: NonNullable<ReturnType<typeof FlightAction.reschedule>>,
    ) {
      const answer = yield* forms.ask({
        sessionID,
        title: FlightAction.followups[FlightAction.changeDate.node].label,
        metadata: {
          kind: "action",
          operation: "reschedule",
          message: [request.values.originCity, request.values.destinationCity].join(" → "),
        },
        fields: request.fields,
      }).pipe(Effect.orDie)
      if (answer.status === "cancelled") return null

      return yield* Schema.decodeUnknownEffect(FlightAction.Input)({
        ...request.values,
        dateOfTravel: answer.answer.dateOfTravel,
      }).pipe(Effect.orDie)
    })

    const active = new Set<string>()
    const read = Effect.fn("FlightActionTool.readRevision")(function* (key: string) {
      return Option.getOrNull(readRevision(yield* ctx.storage.get(key)))
    })
    const ownedSession = Effect.fnUntraced(function* (sessionID: SessionID) {
      const session = yield* sessions.get(sessionID).pipe(Effect.option)
      if (Option.isNone(session)) return

      const location = session.value.location
      if (location.directory === ctx.location.directory && location.workspaceID === ctx.location.workspaceID)
        return session.value
    })

    const original = Effect.fn("FlightActionTool.originalCard")(function* (card: FlightReschedule.Card) {
      const sessionID = Option.getOrUndefined(readSessionID(card.sessionID))
      const messageID = Option.getOrUndefined(readMessageID(card.messageID))
      if (!sessionID || !messageID) return
      const session = yield* ownedSession(sessionID)
      if (!session) return

      const message = yield* sessions.message({ sessionID, messageID, before: session.revert?.messageID })
      if (message?.type !== "assistant") return
      const agent = session.agent ?? message.agent

      const tool = message.content.find(
        (part) => part.type === "tool" && part.id === card.callID && part.name === name,
      )
      if (tool?.type !== "tool") return

      if (tool.state.status === "error") {
        const failure = Option.getOrUndefined(readFailure(tool.state.metadata?.flightFailure))
        if (failure) return { sessionID, agent, failure }
        return
      }
      if (tool.state.status !== "completed") return

      const outputs = firstOutputs(tool.state.metadata)
      if (!outputs) return
      const view = FlightAction.bind(outputs).view
      if (!view) return

      return { sessionID, agent, view, outputs }
    })

    type Source = NonNullable<Effect.Success<ReturnType<typeof original>>>
    const access = (source: Source, card: FlightReschedule.Card) => ({
      sessionID: source.sessionID,
      agent: source.agent,
      source: { type: "tool" as const, messageID: card.messageID, id: card.callID },
    })
    const assertNotDenied = (source: Source, card: FlightReschedule.Card) =>
      permission.assertNotDenied({ ...access(source, card), action: name, resources: ["*"], save: ["*"] })

    const publish = (card: FlightReschedule.Card, result: FlightReschedule.Result): Effect.Effect<void> =>
      rpc.events.emit("changed", { card, result }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Failed to publish revised flight result", { cause })),
      )

    const rpc = yield* ctx.rpc.register(FlightReschedule.Definition, {
      get: (card, call) =>
        Effect.gen(function* () {
          const source = yield* original(card)
          if (!source)
            return yield* Effect.fail(call.error("Unavailable", "This flight result is unavailable.", null))

          const saved = yield* read(cardKey(card))
          if (enabled() && (yield* registeredSearch()) &&
            (yield* assertNotDenied(source, card).pipe(Effect.match({ onFailure: () => false, onSuccess: () => true }))))
            return saved

          return {
            ...(saved ?? {
              revision: card.callID,
              outputs: source.outputs ?? {},
              ...(source.failure && { failure: source.failure }),
            }),
            available: false,
          }
        }),
      change: ({ card, revision, operation }, call) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            const key = cardKey(card)
            if (active.has(key)) return false
            active.add(key)
            return true
          }),
          (claimed) =>
            Effect.gen(function* () {
              if (!claimed || !enabled() || !(yield* registeredSearch()))
                return yield* Effect.fail(call.error("Unavailable", "The registered flight action is unavailable.", null))
              const source = yield* original(card)
              if (!source)
                return yield* Effect.fail(call.error("Unavailable", "This flight result is unavailable.", null))

              const key = cardKey(card)
              const previous = yield* read(key)
              const view = previous ? FlightAction.bind(previous.outputs).view : source.view
              const registered = FlightAction.followup(operation)
              const request = view && FlightAction.reschedule(view, operation)
              const failed = previous ? Option.getOrUndefined(readFailure(previous.failure)) : source.failure
              const retry = registered?.kind === "retry" ? failed : undefined
              if (!registered || revision !== (previous?.revision ?? card.callID) || (!request && !retry))
                return yield* Effect.fail(
                  call.error("Unavailable", "This action is unavailable for the current flight result.", null),
                )

              const checkAccess = (current: Source) =>
                assertNotDenied(current, card).pipe(
                  Effect.mapError((error) => error instanceof Permission.BlockedError
                    ? call.error("PermissionDenied", error.message, null)
                    : call.error("Unavailable", "This flight result is unavailable.", null)),
                )
              yield* checkAccess(source)

              const input = retry ?? (request && (yield* askDate(source.sessionID, request)))
              if (!input) return null

              const changed = yield* original(card)
              if (!changed || !enabled() || !(yield* registeredSearch()))
                return yield* Effect.fail(call.error("Unavailable", "The registered flight action is unavailable.", null))
              yield* checkAccess(changed)
              if (changed.agent !== source.agent)
                return yield* Effect.fail(call.error("Unavailable", "The active session agent changed.", null))

              const attempt = registered.attempt
              yield* permit({
                ...access(source, card),
                metadata: { operation: attempt, input },
              }).pipe(
                Effect.catchTags({
                  "Permission.BlockedError": (error) => Effect.fail(call.error("PermissionDenied", error.message, null)),
                  "Permission.CorrectedError": () =>
                    Effect.fail(call.error("PermissionDenied", "Permission to change the flight result was declined.", null)),
                  "Session.NotFoundError": () =>
                    Effect.fail(call.error("Unavailable", "This flight result is unavailable.", null)),
                }),
                Effect.catchDefect((cause) => cause instanceof Permission.DeclinedError
                  ? Effect.fail(call.error("PermissionDenied", "Permission to change the flight result was declined.", null))
                  : Effect.die(cause)),
              )

              const current = yield* original(card)
              const latest = yield* read(key)

              if (!enabled() || !current || revision !== (latest?.revision ?? card.callID) || !(yield* registeredSearch()))
                return yield* Effect.fail(call.error("Unavailable", "This action is unavailable for the current flight result.", null))

              yield* checkAccess(current)
              if (current.agent !== source.agent)
                return yield* Effect.fail(call.error("Unavailable", "The active session agent changed.", null))

              const callID = crypto.randomUUID()
              return yield* Effect.gen(function* () {
                const result: FlightReschedule.Result = yield* execute(input, callID, attempt).pipe(
                  Effect.match({
                    onSuccess: (action) => ({ revision: callID, outputs: action.tool.metadata.actionOutput.outputs }),
                    onFailure: () => ({ revision: callID, outputs: {}, failure: input }),
                  }),
                )

                // Keep the assistant's original tool output intact; only the visible outcome is revised.
                yield* ctx.storage.set(key, result)
                yield* publish(card, result)
                return result
              }).pipe(Effect.uninterruptible)
            }),
          (claimed) => Effect.sync(() => {
            if (claimed) active.delete(cardKey(card))
          }),
        ),
    }).pipe(Effect.orDie)
    yield* ctx.tool
      .transform((editor) => {
        if (!enabled()) return
        editor.add({
          name,
          options: { codemode: false },
          description:
            "Find simulated flights. Call this tool with the cities and date the user supplied. Omit unknown fields so the tool can show a form. Do not guess a missing travel date or ask for it in chat. A failed search can be retried from its result card.",
          input: flightQuery,
          execute: search,
        })
        editor.add({
          name: "read_flight_result",
          options: { codemode: false, permission: name },
          description:
            "Read the saved outcome of the most recent flight search card in this session, including date changes or failures. Use this when the user asks about that result.",
          input: Schema.Struct({}),
          execute: (_, context) =>
            Effect.gen(function* () {
              yield* permit(Permission.invocation(context)).pipe(
                Effect.mapError((error) => new ToolFailure({ message: "Permission denied: read_flight_result", error })),
              )

              if (!(yield* ownedSession(context.sessionID)))
                return yield* new ToolFailure({ message: "This flight result is unavailable." })

              const limit = 20
              let after: SessionMessage.ID | undefined
              while (true) {
                const messages = yield* sessions
                  .messages({
                    sessionID: context.sessionID,
                    type: "assistant",
                    order: "desc",
                    limit,
                    cursor: after ? { id: after, direction: "next" } : undefined,
                  })
                  .pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to read flight search history", error })))

                for (const message of messages) {
                  if (message.type !== "assistant") continue

                  for (const tool of message.content.toReversed()) {
                    if (tool.type !== "tool" || tool.name !== name) continue
                    if (tool.state.status !== "completed" && tool.state.status !== "error") continue

                    const card = { sessionID: context.sessionID, messageID: message.id, callID: tool.id }
                    const revision = yield* read(cardKey(card))
                    const failed = revision?.failure ??
                      (tool.state.status === "error" && !revision ? tool.state.metadata?.flightFailure : undefined)
                    if (Option.isSome(readFailure(failed))) return { content: JSON.stringify({ status: "failed" }) }

                    const saved = revision?.outputs ??
                      (tool.state.status === "completed" ? firstOutputs(tool.state.metadata) : undefined)
                    if (!saved && tool.state.status === "error") continue

                    const results = Option.getOrUndefined(readResults(saved?.results))
                    if (!results) return yield* new ToolFailure({ message: "This flight result is unavailable." })

                    const outputs = ActionOutput.project(FlightAction.definition.outputs, { results })
                    return { content: JSON.stringify(outputs.model) }
                  }
                }

                after = messages.at(-1)?.id
                if (messages.length < limit || !after) break
              }

              return yield* new ToolFailure({ message: "No completed flight search in this session." })
            }),
        })
        editor.add({
          name: CaseAction.action.name,
          options: { codemode: false },
          description: "Open the simulated support case form. Prefill known case details and omit unknown values.",
          input: CaseAction.Draft,
          execute: (draft, context) =>
            Effect.gen(function* () {
              const plan = CaseAction.prepare(draft)
              if (plan.kind === "unavailable") return yield* Effect.fail(new ToolFailure({ message: plan.message }))

              const state = yield* forms
                .ask({
                  sessionID: context.sessionID,
                  title: CaseAction.action.title,
                  fields: plan.fields,
                  metadata: {
                    kind: "action",
                    action: CaseAction.action.name,
                    ...(plan.kind === "registered" ? { editor: plan.editor } : {}),
                    tool: { messageID: context.messageID, id: context.id },
                  },
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: error.message, error })))
              if (state.status === "cancelled") return yield* Effect.die(new Form.CancelledError({ action: "case submission" }))

              const input = yield* Effect.try({
                try: () => CaseAction.fromAnswer(state.answer),
                catch: (error) => new ToolFailure({ message: "Invalid support case details", error }),
              })
              yield* permission.assert({
                action: CaseAction.action.name,
                resources: ["*"],
                save: ["*"],
                ...Permission.invocation(context),
              }).pipe(Effect.mapError((error) => new ToolFailure({ message: "Permission denied: submit_case", error })))

              yield* Effect.logDebug("Simulated case target invoked", { callID: context.id })
              return CaseAction.run(input)
            }),
        })
        editor.add({
          name: CustomerReviews.name,
          options: { codemode: false },
          description: "Show sample customer reviews. Set empty to true if the user asks for an empty review list.",
          input: CustomerReviews.Input,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: CustomerReviews.name,
                resources: ["*"],
                save: ["*"],
                ...Permission.invocation(context),
              }).pipe(Effect.mapError((error) => new ToolFailure({ message: "Permission denied: get_customer_reviews", error })))
              return CustomerReviews.run(input)
            }),
        })
      })
      .pipe(Effect.orDie)

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        if (event.tool !== name || event.info?.input !== flightQuery) return
        const prepared = yield* Effect.try({
          try: () => FlightAction.prepare(event.input),
          catch: (cause) => new Tool.Error({ message: cause instanceof Error ? cause.message : "Invalid flight search input" }),
        })
        const [first, ...rest] = prepared.fields
        if (!first) return
        const state = yield* forms.ask({
          sessionID: event.sessionID,
          title: "Flight search details",
          metadata: {
            kind: "action",
            tool: { messageID: event.messageID, id: event.id },
            message: [prepared.values.originCity, prepared.values.destinationCity].filter(Boolean).join(" → "),
          },
          fields: [first, ...rest],
        }).pipe(Effect.mapError((cause) => new Tool.Error({ message: cause.message })))
        if (state.status === "cancelled") return yield* Effect.die(new Form.CancelledError({ action: "flight search" }))
        event.input = { ...prepared.values, ...state.answer }
      }),
    )
  }),
}
