import { expect } from "bun:test"
import type { Catalog, Definition } from "@opencode/plugin/action"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Flag } from "@opencode/core/flag"
import { Form } from "@opencode/core/form"
import { Mcp } from "@opencode/core/mcp/index"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { Tool } from "@opencode/core/tool"
import { ActionFollowupRuntime } from "@opencode/core/tool/action-followup"
import { ActionInputCardRuntime } from "@opencode/core/tool/action-input-card"
import { ActionResult } from "@opencode/core/tool/action-result"
import { ActionFollowup } from "@opencode/schema/action-followup"
import { ActionInputCard } from "@opencode/schema/action-input-card"
import { ActionInteraction } from "@opencode/schema/action-interaction"
import { ActionPresentation } from "@opencode/schema/action-presentation"
import { ActionConfirmation } from "@opencode/schema/form"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Provider } from "@opencode/schema/provider"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Fiber, Layer, Ref, Schema, Stream } from "effect"
import { emptyMcp } from "../fixture/mcp"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const mcpCalls: Array<Parameters<Mcp.Interface["callTool"]>[0]> = []
const mcp = Layer.succeed(Mcp.Service, Mcp.Service.of({
  ...emptyMcp,
  callTool: (input) => Effect.gen(function* () {
    mcpCalls.push(input)
    if (input.args?.date === "2027-03-13") {
      if (mcpCalls.filter((call) => call.sessionID === input.sessionID && call.args?.date === "2027-03-13").length === 1)
        return { isError: true, content: [] }
      return { isError: false, structured: { receipt: "Queried" }, content: [] }
    }
    return yield* new Mcp.ToolCallError({
      server: Mcp.ServerName.make(input.server),
      tool: input.name,
      message: "The connection closed before an outcome was received.",
    })
  }),
}))

const it = testEffect(
  makePluginTestLayer(undefined, undefined, [
    SessionExecution.node.replace(SessionExecution.noopLayer),
    Permission.node.replace(Permission.node),
    Mcp.node.replace(mcp),
  ]).pipe(
    Layer.provide(Layer.succeed(Flag.Overrides, "action_ui")),
  ),
)

const issuedCard = Effect.fnUntraced(function* (
  boundDate?: string,
  laterResult?: string,
  submitMode?: "execute_action" | "resume_agent",
  confirmation?: true,
  remote?: true,
  presentationPlan?: { defaults?: readonly string[]; requested?: readonly string[]; broken?: boolean; analyzeResult?: true },
) {
  const plugins = yield* Plugin.Service
  const host = yield* PluginHost.make(plugins, "date-card-fixture")
  const runtime = yield* PluginHost.make(plugins, ActionInputCardRuntime.Plugin.id)
  yield* ActionInputCardRuntime.Plugin.effect(runtime)
  if (presentationPlan?.broken) {
    const results = yield* PluginHost.make(plugins, ActionResult.Plugin.id)
    yield* ActionResult.Plugin.effect(results)
  }
  if (remote) {
    const followup = yield* PluginHost.make(plugins, ActionFollowupRuntime.Plugin.id)
    yield* ActionFollowupRuntime.Plugin.effect(followup)
  }
  const sessions = yield* Session.Service
  const forms = yield* Form.Service
  const tools = yield* Tool.Service
  const bus = yield* Bus.Service
  const targetCalls: unknown[] = []
  const available = yield* Ref.make(true)
  const name = "find_schedule"
  const template = {
    format: "a2ui",
    version: "1.0",
    catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
    label: "Choose a date",
    body: [
      { id: "root", component: "Column", children: ["reference", "date", "send"] },
      { id: "reference", component: "Text", text: { "@path": "/reference" } },
      {
        id: "date",
        component: "DateTimeInput",
        label: "Departure date",
        value: { "@path": "/date" },
        enableTime: false,
      },
      {
        id: "send",
        component: "Button",
        child: "send-label",
        action: { event: { name: "submit", context: { date: { "@path": "/date" } } } },
      },
      { id: "send-label", component: "Text", text: "Send to model" },
    ],
  } as const
  const receipt = {
    format: template.format,
    version: template.version,
    catalogId: template.catalogId,
    body: [{ id: "root", component: "Text", text: { "@path": "/value" } }],
  } as const
  const catalog = {
    actions: [
      {
        name,
        target: "schedule",
        description: "Look up the requested schedule.",
        available: () => Ref.get(available),
        inputs: {
          reference: { type: "lightning__textType", is_required: true, title: "Request number" },
          internal: { type: "lightning__textType", is_required: true, bind: () => Effect.succeed("host-only") },
          date: { type: "lightning__dateType", is_required: true, is_user_input: true },
          ...(boundDate && { handover: { type: "lightning__dateType", is_required: true, is_user_input: true } }),
        },
        inputCard: {
          widget: "date-card",
          event: "submit",
          ...(submitMode && { submit: submitMode }),
          fields: boundDate ? ["date", "handover"] : ["date"],
          bindings: { reference: "reference" },
        },
        ...(confirmation && { confirmation: { title: "Confirm lookup", message: "Check before lookup." } }),
        ...(remote && { followups: { retry: { kind: "retry", label: "Retry lookup" } } }),
        ...(presentationPlan && !presentationPlan.defaults && { renderer: "fees" }),
        ...(presentationPlan?.defaults && {
          defaultPresentations: presentationPlan.defaults,
          presentations: {
            items: { renderer: "items", description: "Show items" },
            fees: { renderer: "fees", description: "Show fees" },
          },
        }),
        outputs: { receipt: { type: "text", is_displayable: true } },
      },
    ],
    types: { text: Schema.String },
    targets: {
      schedule: remote ? { kind: "mcp", server: "museum", tool: "lookup" } : (input) =>
        Effect.sync(() => {
          targetCalls.push(input)
          return { receipt: "Queried" }
        }),
    },
    widgets: { "date-card": template, items: { ...receipt, label: "Items" }, fees: { ...receipt, label: "Fees" } },
    renderers: {
      items: {
        type: "text", output: "receipt", widget: "items",
        bindings: { value: presentationPlan?.broken ? "receipt.missing" : "receipt" },
      },
      fees: { type: "text", output: "receipt", widget: "fees", bindings: { value: "receipt" } },
    },
  } satisfies Catalog
  const register = (definition: Definition = catalog.actions[0]!, schedule = catalog.targets.schedule,
    repaired = false) => host.experimental.action.register({
      ...catalog,
      actions: [definition],
      targets: { schedule },
      renderers: repaired ? {
        ...catalog.renderers,
        items: { ...catalog.renderers.items, bindings: { value: "receipt" } },
      } : catalog.renderers,
    })
  const active = yield* register()

  const sessionID = (yield* host.session.create()).id
  yield* sessions.setPermissions({
    sessionID,
    permissions: [name, "museum_lookup"].map((action) => ({ action, resource: "*", effect: "allow" })),
  })
  const promptID = SessionMessage.ID.create()
  yield* sessions.prompt({
    sessionID, id: promptID, resume: false,
    text: presentationPlan?.analyzeResult ? "Show fees for EX-17 and explain the amount." : "Show fees for EX-17",
  })
  yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: promptID })
  const agent = Agent.defaultID
  const messageID = SessionMessage.ID.create()
  const callID = "schedule-date-card"
  const input = {
    reference: "EX-17", internal: "saved-private-value",
    ...(boundDate && { handover: boundDate }),
    ...(presentationPlan?.requested && { presentationNames: presentationPlan.requested }),
    ...(presentationPlan?.analyzeResult && { analyzeResult: true }),
  }
  const event = { sessionID, assistantMessageID: messageID }
  yield* bus.publish(SessionEvent.Step.Started, {
    ...event,
    agent,
    model: { id: Model.ID.make("test"), providerID: Provider.ID.make("mock") },
    started: 0,
  })
  yield* bus.publish(SessionEvent.Tool.Input.Started, { ...event, id: callID, name })
  yield* bus.publish(SessionEvent.Tool.Called, { ...event, id: callID, input, executed: false })
  const snapshot = yield* tools.snapshot(undefined, {
    context: {
      sessionID, agent,
      ...(boundDate && { subagent: { name: "loan.fixture", version: "v1", bindings: { handover: boundDate } } }),
    },
    ...(boundDate && { actions: new Set([name]) }),
  })
  const result = yield* Effect.raceFirst(
    bus.subscribe(Form.Event.Created).pipe(
      Stream.filter((entry) => entry.data.form.sessionID === sessionID),
      Stream.runHead,
      Effect.as({ kind: "blocking-form" as const }),
    ),
    snapshot
      .execute({ sessionID, messageID, agent, call: { type: "tool-call", id: callID, name, input } })
      .pipe(Effect.map((result) => ({ kind: "tool-completed" as const, metadata: result.metadata }))),
  )

  expect(result).toMatchObject({
    kind: "tool-completed",
    metadata: {
      actionInputCard: {
        action: name,
        promptID,
        event: { name: "submit", component: "send" },
      },
      actionOutput: { view: { ...template, id: "date-card", attributes: { reference: "EX-17" } } },
    },
  })
  expect(yield* forms.list({ sessionID })).toEqual([])
  expect(targetCalls).toEqual([])
  if (result.kind !== "tool-completed") return yield* Effect.die("The Action opened a blocking form")
  expect(result.metadata?.actionInputCard?.revision).toMatch(/^[0-9a-f]{64}$/)
  yield* bus.publish(SessionEvent.Tool.Success, {
    ...event,
    id: callID,
    executed: false,
    content: [{ type: "text", text: "Input card shown" }],
    metadata: result.metadata,
  })
  if (laterResult) {
    yield* bus.publish(SessionEvent.Tool.Input.Started, { ...event, id: laterResult, name: "other_result" })
    yield* bus.publish(SessionEvent.Tool.Called, { ...event, id: laterResult, input: {}, executed: false })
    yield* bus.publish(SessionEvent.Tool.Success, {
      ...event,
      id: laterResult,
      executed: false,
      content: [{ type: "text", text: "Only the parent keeps this later sibling result." }],
    })
  }

  yield* bus.publish(SessionEvent.Step.Ended, {
    ...event,
    finish: "tool-calls",
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  })
  const message = yield* sessions.message({ sessionID, messageID })
  expect(message?.type === "assistant" && message.content[0]).toMatchObject({
    id: callID,
    state: { status: "completed", metadata: result.metadata },
  })

  const submit = {
    card: { sessionID, messageID, callID },
    revision: String(result.metadata?.actionInputCard?.revision),
    submissionID: SessionMessage.ID.create(),
    version: "1.0",
    action: {
      name: "submit",
      sourceComponentId: "send",
      surfaceId: "one-surface",
      timestamp: "2026-12-02T00:00:00Z",
      context: { date: "2027-03-12" },
    },
  } satisfies ActionInputCard.Submit
  return { bus, forms, host, sessions, submit, targetCalls, register, active, available, definition: catalog.actions[0]!, cardMetadata: result.metadata?.actionInputCard }
})

it.live("completes the tool with a registered input card instead of opening a form", () =>
  issuedCard().pipe(Effect.tap(({ cardMetadata }) => Effect.sync(() => {
    expect(cardMetadata?.fields).toEqual(["date"])
  })), Effect.asVoid),
)

for (const mode of ["execute_action", "resume_agent"] as const) {
  it.live(`saves the registered ${mode} mode on the issued card`, () =>
    issuedCard(undefined, undefined, mode).pipe(Effect.tap(({ cardMetadata }) => Effect.sync(() => {
      expect(cardMetadata?.submit).toBe(mode)
    })), Effect.asVoid),
  )
}

it.live("admits one user prompt from the old card across concurrent and delivered retries", () =>
  Effect.gen(function* () {
    const { bus, host, sessions, submit, targetCalls } = yield* issuedCard()
    const sessionID = submit.card.sessionID
    const otherPrompt = SessionMessage.ID.create()
    yield* sessions.prompt({ sessionID, id: otherPrompt, text: "Talk about EX-99", resume: false })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: otherPrompt })

    const client = host.rpc(ActionInputCard.Definition)
    const recorded = { messageID: submit.submissionID }
    expect(yield* Effect.all([client.submit(submit), client.submit(submit)], { concurrency: 2 })).toEqual([
      recorded,
      recorded,
    ])
    expect(yield* sessions.inbox(sessionID)).toMatchObject([{ delivery: "steer" }])
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: submit.submissionID })
    expect(yield* client.submit(submit)).toEqual(recorded)
    expect(yield* sessions.inbox(sessionID)).toEqual([])
    const message = yield* sessions.message({ sessionID, messageID: submit.submissionID })
    expect(message).toMatchObject({
      type: "user",
      metadata: { actionInteraction: { kind: "submit", source: submit.card, revision: submit.revision } },
    })
    if (message?.type !== "user") return yield* Effect.die("A card submission must be a user prompt")
    expect(message.text).toContain("EX-17")
    expect(message.text).toContain("Show fees")
    expect(message.text).toContain("2027-03-12")
    expect(message.text).not.toContain("EX-99")
    expect(message.text).not.toContain("saved-private-value")
    expect(targetCalls).toEqual([])
  }),
)

it.live("executes the saved Action once using the original inputs and current host bindings", () =>
  Effect.gen(function* () {
    const { bus, host, sessions, submit, targetCalls } = yield* issuedCard(undefined, undefined, "execute_action")
    const sessionID = submit.card.sessionID
    const otherPrompt = SessionMessage.ID.create()
    yield* sessions.prompt({ sessionID, id: otherPrompt, text: "Talk about EX-99", resume: false })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: otherPrompt })
    const client = host.rpc(ActionInputCard.Definition)
    const accepted = { messageID: submit.submissionID }
    expect(yield* Effect.all([client.submit(submit), client.submit(submit)], { concurrency: 2 })).toEqual([
      accepted, accepted,
    ])
    expect(yield* client.submit(submit)).toEqual(accepted)
    expect(targetCalls).toEqual([{ reference: "EX-17", date: "2027-03-12", internal: "host-only" }])
    expect(yield* sessions.inbox(sessionID)).toEqual([])
    expect(yield* sessions.message({ sessionID, messageID: submit.submissionID })).toMatchObject({
      type: "user",
      metadata: { actionInteraction: { kind: "submit", source: submit.card, submitted: { date: "2027-03-12" } } },
    })
    expect((yield* sessions.messages({ sessionID }))).toContainEqual(expect.objectContaining({
      type: "system",
      metadata: { actionInteraction: expect.objectContaining({
        kind: "result", status: "completed", attemptID: submit.submissionID, source: submit.card,
        output: { outputs: { receipt: "Queried" } },
      }) },
    }))
  }),
)

it.live("displays the default presentations in order after submitting a saved card", () =>
  Effect.gen(function* () {
    const { host, sessions, submit, targetCalls } = yield* issuedCard(
      undefined, undefined, "execute_action", undefined, undefined, { defaults: ["fees", "items", "fees"] },
    )

    yield* host.rpc(ActionInputCard.Definition).submit(submit)
    const messages = yield* sessions.messages({ sessionID: submit.card.sessionID })
    const read = Schema.decodeUnknownResult(ActionInteraction.Info)
    const result = messages.map((message) => read(message.metadata?.actionInteraction))
      .find((entry) => entry._tag === "Success" && entry.success.kind === "result")

    expect(result).toMatchObject({ success: {
      attemptID: submit.submissionID, source: submit.card, status: "completed",
      output: { presentations: [
        { name: "fees", resultId: expect.any(String), view: { label: "Fees", attributes: { value: "Queried" } } },
        { name: "items", resultId: expect.any(String), view: { label: "Items", attributes: { value: "Queried" } } },
      ] },
    } })
    expect(targetCalls).toEqual([{ reference: "EX-17", date: "2027-03-12", internal: "host-only" }])
  }),
)

it.live("keeps the first presentation order when changing the date on the original card", () =>
  Effect.gen(function* () {
    const { bus, host, sessions, submit, targetCalls } = yield* issuedCard(
      undefined, undefined, "execute_action", undefined, undefined,
      { defaults: ["fees", "items"], requested: ["items", "fees", "items"] },
    )
    const sessionID = submit.card.sessionID
    const client = host.rpc(ActionInputCard.Definition)
    yield* client.submit(submit)

    const later = SessionMessage.ID.create()
    yield* sessions.prompt({ sessionID, id: later, text: "Talk about EX-99", resume: false })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: later })
    yield* client.submit({
      ...submit,
      submissionID: SessionMessage.ID.create(),
      action: { ...submit.action, context: { date: "2027-03-13" } },
    })

    const results = (yield* sessions.messages({ sessionID, order: "asc" }))
      .filter((message) => message.type === "system")
      .map((message) => Schema.decodeUnknownSync(ActionInteraction.Info)(message.metadata?.actionInteraction))
    const read = Schema.decodeUnknownSync(Schema.Struct({ presentations: Schema.Array(
      Schema.Struct({ name: Schema.String, resultId: Schema.String }),
    ) }))
    const first = read(results[0]?.output).presentations
    const updated = read(results[1]?.output).presentations

    expect(results.map(({ source }) => source)).toEqual([submit.card, submit.card])
    expect(first.map(({ name }) => name)).toEqual(["items", "fees"])
    expect(updated.map(({ name }) => name)).toEqual(["items", "fees"])
    expect(updated[0]?.resultId).not.toBe(first[0]?.resultId)
    expect(targetCalls).toEqual([
      { reference: "EX-17", date: "2027-03-12", internal: "host-only" },
      { reference: "EX-17", date: "2027-03-13", internal: "host-only" },
    ])
  }),
)

it.live("keeps the successful card and records which selected presentation failed to bind", () =>
  Effect.gen(function* () {
    const { host, sessions, submit, targetCalls } = yield* issuedCard(
      undefined, undefined, "execute_action", undefined, undefined,
      { defaults: ["fees", "items"], broken: true },
    )

    yield* host.rpc(ActionInputCard.Definition).submit(submit)
    const messages = yield* sessions.messages({ sessionID: submit.card.sessionID })
    const result = messages.find((message) => message.type === "system")

    expect(result?.metadata?.actionInteraction).toMatchObject({
      status: "completed",
      output: { presentations: [
        { name: "fees", view: { label: "Fees", attributes: { value: "Queried" } } },
        { name: "items", resultId: expect.any(String), diagnostic: { path: "widgets.items.bindings.value" } },
      ] },
    })
    expect(targetCalls).toHaveLength(1)
  }),
)

it.live("recovers only the failed presentation using the stored output", () =>
  Effect.gen(function* () {
    const { host, sessions, submit, targetCalls, register } = yield* issuedCard(
      undefined, undefined, "execute_action", undefined, undefined,
      { defaults: ["fees", "items"], broken: true },
    )
    const sessionID = submit.card.sessionID

    yield* host.rpc(ActionInputCard.Definition).submit(submit)
    const history = yield* sessions.messages({ sessionID })
    const row = history.find((entry) => entry.type === "system")
    const result = Schema.decodeUnknownSync(ActionInteraction.Info)(row?.metadata?.actionInteraction)
    const output = Schema.decodeUnknownSync(Schema.Struct({ presentations: Schema.Array(
      Schema.Struct({ name: Schema.String, resultId: Schema.String }),
    ) }))(result.output)
    const [fees, items] = output.presentations
    if (!result.card || !fees || !items) return yield* Effect.die("Expected both saved presentations")

    const client = host.rpc(ActionPresentation.Definition)
    const failed = { card: result.card, resultId: items.resultId }
    expect(yield* client.get(failed)).toBeNull()
    expect(yield* client.recover(failed)).toBeNull()

    yield* register(undefined, undefined, true)
    const recovered = yield* client.recover(failed)

    expect(recovered).toMatchObject({ label: "Items", attributes: { value: "Queried" } })
    expect(yield* client.get(failed)).toEqual(recovered)
    expect(yield* client.recover(failed)).toEqual(recovered)
    expect(yield* client.recover({ ...failed, resultId: fees.resultId }).pipe(Effect.flip)).toMatchObject({ type: "Unavailable" })
    expect(yield* sessions.messages({ sessionID })).toEqual(history)
    expect(targetCalls).toHaveLength(1)
  }),
)

it.live("requests analysis once after a direct input card supplies the missing date", () =>
  Effect.gen(function* () {
    const { host, sessions, submit, targetCalls } = yield* issuedCard(
      undefined, undefined, "execute_action", undefined, undefined,
      { defaults: ["fees", "items"], analyzeResult: true },
    )
    const sessionID = submit.card.sessionID
    expect(yield* sessions.inbox(sessionID)).toEqual([])

    const client = host.rpc(ActionInputCard.Definition)
    yield* client.submit(submit)
    yield* client.submit(submit)
    const revised = {
      ...submit,
      submissionID: SessionMessage.ID.create(),
      action: { ...submit.action, context: { date: "2027-03-13" } },
    }
    yield* client.submit(revised)
    yield* client.submit(revised)

    const history = yield* sessions.messages({ sessionID, order: "asc" })
    const read = Schema.decodeUnknownSync(ActionInteraction.Info)
    const results = history.filter(({ type }) => type === "system").map((row) => read(row.metadata?.actionInteraction))
    const references = results.map((result) =>
      Schema.decodeUnknownSync(Schema.Struct({ presentations: Schema.NonEmptyArray(
        Schema.Struct({ resultId: Schema.String }),
      ) }))(result.output).presentations[0].resultId.split("_").slice(0, 2).join("_"),
    )
    const inbox = yield* sessions.inbox(sessionID)
    expect(references).toHaveLength(2)
    expect(new Set(references).size).toBe(2)
    expect(inbox).toEqual(references.map((resultId) => expect.objectContaining({
      type: "synthetic",
      payload: expect.objectContaining({
        text: expect.stringContaining(resultId),
        metadata: { actionAnalysis: true },
      }),
    })))
    for (const item of inbox)
      if (item.type === "synthetic") expect(item.payload.text).toContain("Show fees for EX-17 and explain the amount.")
    expect(targetCalls).toEqual([
      { reference: "EX-17", date: "2027-03-12", internal: "host-only" },
      { reference: "EX-17", date: "2027-03-13", internal: "host-only" },
    ])
    expect(history.filter((message) => message.type === "user")).toHaveLength(3)
  }),
)

it.live("continues explicit analysis for a single renderer and leaves a fixed submission idle", () =>
  Effect.gen(function* () {
    for (const analyzeResult of [true, undefined] as const) {
      const { host, sessions, submit, targetCalls } = yield* issuedCard(
        undefined, undefined, "execute_action", undefined, undefined, { analyzeResult },
      )
      const sessionID = submit.card.sessionID
      const client = host.rpc(ActionInputCard.Definition)
      yield* client.submit(submit)
      yield* client.submit(submit)

      const row = (yield* sessions.messages({ sessionID })).find((entry) => entry.type === "system")
      const result = Schema.decodeUnknownSync(ActionInteraction.Info)(row?.metadata?.actionInteraction)
      expect(result.output).toMatchObject({ view: { label: "Fees", attributes: { value: "Queried" } } })
      if (!row || !result.card) return yield* Effect.die("Expected a saved single-renderer result")

      const inbox = yield* sessions.inbox(sessionID)
      const resultId = ActionResult.referenceID({ sessionID, messageID: row.id, id: result.card.callID })
      expect(inbox).toEqual(analyzeResult ? [expect.objectContaining({
        type: "synthetic",
        payload: expect.objectContaining({
          text: expect.stringContaining(resultId),
          metadata: { actionAnalysis: true },
        }),
      })] : [])
      const [continuation] = inbox
      if (continuation?.type === "synthetic") expect(continuation.payload.text).toContain("Show fees for EX-17 and explain the amount.")
      expect(targetCalls).toEqual([{ reference: "EX-17", date: "2027-03-12", internal: "host-only" }])
    }
  }),
)

it.live("keeps an unconfirmed direct MCP submission out of the retry path", () =>
  Effect.gen(function* () {
    const { host, sessions, submit } = yield* issuedCard(undefined, undefined, "execute_action", undefined, true)
    const sessionID = submit.card.sessionID
    const rpc = host.rpc(ActionInputCard.Definition)
    yield* rpc.submit(submit).pipe(Effect.flip)
    expect(yield* rpc.submit(submit)).toEqual({ messageID: submit.submissionID })
    const latest = (yield* sessions.messages({ sessionID }))[0]
    expect(latest).toMatchObject({
      type: "system",
      metadata: { actionInteraction: { kind: "result", status: "unconfirmed", attemptID: submit.submissionID } },
    })
    const followup = host.rpc(ActionFollowup.Definition)
    const card = { sessionID, messageID: latest!.id, callID: submit.submissionID }
    expect(yield* followup.get(card)).toMatchObject({ status: "unconfirmed", operations: [] })
    expect(yield* followup.run({ card, revision: submit.submissionID, operation: "retry" }).pipe(Effect.flip))
      .toMatchObject({ type: "InvalidOperation" })
    expect(mcpCalls.filter((input) => input.sessionID === sessionID)).toMatchObject([
      { args: { reference: "EX-17", date: "2027-03-12", internal: "host-only" } },
    ])
  }),
)

it.live("rejects retrying a known failure under an incompatible same-name Action", () =>
  Effect.gen(function* () {
    const { host, sessions, submit, register, definition } = yield* issuedCard(undefined, undefined, "execute_action", undefined, true)
    const rpc = host.rpc(ActionInputCard.Definition)
    const sessionID = submit.card.sessionID
    const action = { ...submit.action, context: { date: "2027-03-13" } }
    yield* rpc.submit({ ...submit, action }).pipe(Effect.flip)
    const latest = (yield* sessions.messages({ sessionID }))[0]
    expect(latest).toMatchObject({
      type: "system",
      metadata: { actionInteraction: { kind: "result", status: "failed", attemptID: submit.submissionID } },
    })
    const followup = host.rpc(ActionFollowup.Definition)
    const card = { sessionID, messageID: latest!.id, callID: submit.submissionID }
    expect(yield* followup.get(card)).toMatchObject({ status: "failed", operations: [{ id: "retry" }] })

    const change = yield* register({ ...definition, inputCard: { ...definition.inputCard!, submit: "resume_agent" } })
    expect(yield* rpc.submit({ ...submit, action, submissionID: SessionMessage.ID.create() }).pipe(Effect.flip))
      .toMatchObject({ type: "Unavailable" })
    expect(yield* followup.get(card)).toMatchObject({ status: "failed", operations: [] })
    const retry = { card, revision: submit.submissionID, operation: "retry" }
    expect(yield* followup.run(retry).pipe(Effect.flip)).toMatchObject({ type: "Unavailable" })
    expect(mcpCalls.filter((input) => input.sessionID === sessionID)).toHaveLength(1)

    yield* change.dispose
    expect(yield* followup.run(retry)).toMatchObject({ status: "completed", output: { outputs: { receipt: "Queried" } } })
    expect(yield* followup.run(retry).pipe(Effect.flip)).toMatchObject({ type: "Conflict" })
    expect(mcpCalls.filter((input) => input.sessionID === sessionID).map((input) => input.args)).toEqual([
      { reference: "EX-17", date: "2027-03-13", internal: "host-only" },
      { reference: "EX-17", date: "2027-03-13", internal: "host-only" },
    ])
  }),
)

it.live("explains why a saved direct card cannot execute under changed availability or registration", () =>
  Effect.gen(function* () {
    const { host, sessions, submit, register, active, available, definition } = yield* issuedCard(
      undefined, undefined, "execute_action", undefined, true,
    )
    const sessionID = submit.card.sessionID
    const rpc = host.rpc(ActionInputCard.Definition)
    const before = yield* sessions.messages({ sessionID })

    yield* Ref.set(available, false)
    expect(yield* rpc.submit(submit).pipe(Effect.flip)).toMatchObject({
      type: "Unavailable", message: "This Action's availability condition is not satisfied.",
    })
    yield* Ref.set(available, true)

    const field = yield* register({
      ...definition, inputs: { ...definition.inputs, date: { ...definition.inputs.date, type: "lightning__textType" } },
    })
    expect(yield* rpc.submit(submit).pipe(Effect.flip)).toMatchObject({ type: "Unavailable", message: expect.stringContaining("changed") })
    yield* field.dispose
    const target = yield* register(definition, { kind: "mcp", server: "museum", tool: "another_lookup" })
    expect(yield* rpc.submit(submit).pipe(Effect.flip)).toMatchObject({ type: "Unavailable", message: expect.stringContaining("changed") })
    yield* target.dispose

    yield* active.dispose
    expect(yield* rpc.submit(submit).pipe(Effect.flip)).toMatchObject({
      type: "Unavailable", message: "This Action has no active registration.",
    })
    expect(mcpCalls.filter((input) => input.sessionID === sessionID)).toEqual([])
    expect(yield* sessions.messages({ sessionID })).toEqual(before)
  }),
)

it.live("rechecks permission after confirming a direct submission", () =>
  Effect.gen(function* () {
    const { bus, forms, host, sessions, submit, targetCalls } = yield* issuedCard(undefined, undefined, "execute_action", true)
    const sessionID = submit.card.sessionID
    const submission = host.rpc(ActionInputCard.Definition).submit(submit)
    const created = bus.subscribe(Form.Event.Created).pipe(
      Stream.filter((event) => event.data.form.sessionID === sessionID),
      Stream.take(1),
      Stream.runCollect,
    )
    const waiting = yield* created.pipe(Effect.forkChild({ startImmediately: true }))
    const completion = yield* submission.pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
    const [event] = yield* Fiber.join(waiting)
    const form = event!.data.form
    expect(form.metadata?.message).toContain("EX-17")
    expect(form.metadata?.message).toContain("2027-03-12")
    expect(targetCalls).toEqual([])
    yield* sessions.setPermissions({
      sessionID,
      permissions: [{ action: "find_schedule", resource: "*", effect: "deny" }],
    })
    expect((yield* sessions.get(sessionID)).permissions).toEqual([{ action: "find_schedule", resource: "*", effect: "deny" }])
    yield* forms.reply({ id: form.id, answer: { [ActionConfirmation.field]: true } })
    const result = yield* Fiber.join(completion)
    expect(targetCalls).toEqual([])
    expect(result).toMatchObject({ _tag: "Failure" })
    expect((yield* sessions.messages({ sessionID })).find((message) => message.metadata?.actionInteraction &&
      typeof message.metadata.actionInteraction === "object" && "status" in message.metadata.actionInteraction)).toMatchObject({
      type: "system", metadata: { actionInteraction: { kind: "result", status: "failed", attemptID: submit.submissionID } },
    })
  }),
)

it.live("rejects missing and invalid dates, extra source fields, and cards outside their origin", () =>
  Effect.gen(function* () {
    const { host, sessions, submit, targetCalls } = yield* issuedCard()
    const client = host.rpc(ActionInputCard.Definition)
    const invalidAnswers: Schema.JsonObject[] = [{}, { date: "2027-02-30" }, { date: "2027-03-12", reference: "EX-99" }]
    for (const context of invalidAnswers) {
      const result = yield* client.submit({ ...submit, action: { ...submit.action, context } }).pipe(Effect.flip)
      expect(result).toMatchObject({ type: "InvalidAnswer" })
    }
    const foreign = yield* host.session.create()
    for (const request of [
      { ...submit, revision: "changed" },
      { ...submit, card: { ...submit.card, sessionID: foreign.id } },
      { ...submit, action: { ...submit.action, sourceComponentId: "other-component" } },
    ]) {
      expect(yield* client.submit(request).pipe(Effect.flip)).toMatchObject({ type: "Unavailable" })
    }
    expect(yield* sessions.inbox(submit.card.sessionID)).toEqual([])
    expect(yield* sessions.inbox(foreign.id)).toEqual([])
    expect(targetCalls).toEqual([])
  }),
)

it.live("accepts only the missing field on a card with a host-bound input", () =>
  Effect.gen(function* () {
    const boundDate = "2027-03-19"
    const { bus, host, sessions, submit, cardMetadata } = yield* issuedCard(boundDate)
    const client = host.rpc(ActionInputCard.Definition)
    const sessionID = submit.card.sessionID

    expect(yield* client.submit(submit)).toEqual({ messageID: submit.submissionID })
    expect(cardMetadata?.fields).toEqual(["date"])

    const extra = { date: "2027-03-12", handover: "2027-03-22" }
    expect(yield* client.submit({
      ...submit,
      submissionID: SessionMessage.ID.create(),
      action: { ...submit.action, context: extra },
    }).pipe(Effect.flip)).toMatchObject({ type: "InvalidAnswer" })

    expect(yield* sessions.inbox(sessionID)).toHaveLength(1)
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: submit.submissionID })
    const message = yield* sessions.message({ sessionID, messageID: submit.submissionID })

    expect(message).toMatchObject({
      type: "user",
      metadata: { actionInteraction: {
        known: { reference: "EX-17" }, knownLabels: { reference: "Request number" },
        submitted: { date: "2027-03-12" }, details: ["2027-03-12"],
      } },
    })
    expect(JSON.stringify(message)).not.toContain(boundDate)
    expect(JSON.stringify(message)).not.toContain("handover")
  }),
)

it.live("keeps deliberate submissions separate and lets a fork submit its copied card", () =>
  Effect.gen(function* () {
    const laterResult = "later-result"
    const { bus, host, sessions, submit } = yield* issuedCard(undefined, laterResult)
    const client = host.rpc(ActionInputCard.Definition)
    const parentID = submit.card.sessionID
    const second = {
      ...submit,
      submissionID: SessionMessage.ID.create(),
      action: { ...submit.action, context: { date: "2027-03-13" } },
    }
    for (const input of [submit, second]) {
      expect(yield* client.submit(input)).toEqual({ messageID: input.submissionID })
      yield* bus.publish(SessionEvent.InboxDelivered, { sessionID: parentID, inboxID: input.submissionID })
    }
    expect(yield* client.submit(second)).toEqual({ messageID: second.submissionID })
    expect(yield* sessions.inbox(parentID)).toEqual([])

    const parentHistory = yield* sessions.messages({ sessionID: parentID, order: "asc" })
    expect(parentHistory.find((message) => message.type === "assistant")?.content.map((part) => part.type === "tool" ? part.id : part.type)).toEqual([
      submit.card.callID, laterResult,
    ])

    const forked = yield* client.fork({ card: submit.card, revision: submit.revision })
    const child = yield* sessions.get(forked.sessionID)
    const history = yield* sessions.messages({ sessionID: child.id, order: "asc" })

    expect(child.fork).toEqual({
      sessionID: parentID,
      boundary: { type: "through", messageID: submit.card.messageID, throughTool: submit.card.callID },
    })
    expect(history.map((message) => message.type)).toEqual(["user", "assistant"])

    const original = history[0]
    const card = history[1]
    if (original?.type !== "user" || card?.type !== "assistant")
      return yield* Effect.die("The fork did not copy the source prompt and card")

    expect(card.content.map((part) => part.type === "tool" ? part.id : part.type)).toEqual([submit.card.callID])

    const third = {
      ...second,
      card: { ...submit.card, sessionID: child.id, messageID: card.id },
      submissionID: SessionMessage.ID.create(),
      action: { ...submit.action, context: { date: "2027-03-14" } },
    }
    expect(yield* client.submit(third)).toEqual({ messageID: third.submissionID })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID: child.id, inboxID: third.submissionID })

    expect(card.content.find((part) => part.type === "tool")?.state).toMatchObject({
      metadata: { actionInputCard: { promptID: original.id, revision: submit.revision } },
    })
    expect(yield* sessions.message({ sessionID: child.id, messageID: third.submissionID })).toMatchObject({
      type: "user",
      metadata: { actionInteraction: { source: third.card, known: { reference: "EX-17" }, details: ["2027-03-14"] } },
    })
    expect(yield* sessions.messages({ sessionID: parentID, order: "asc" })).toEqual(parentHistory)
  }),
)
