import { writeFile } from "node:fs/promises"
import type { JsonValue, SessionMessageInfo } from "@opencode/client/promise"
import { ActionFollowup } from "@opencode/schema/action-followup"
import { expect, test } from "@playwright/test"
import { Schema } from "effect"
import publishedOffer from "../../../../examples/flight-booking/extension/uiWidgets/flightOffer/flightOffer.json" with { type: "json" }
import publishedReceipt from "../../../../examples/flight-booking/extension/uiWidgets/flightReceipt/flightReceipt.json" with { type: "json" }
import receipt from "../../../../examples/flight-booking/receipt-preview/receipt.json" with { type: "json" }
import { receiptEvidence, receiptSha256 } from "../utils/receipt-evidence"
import { a2uiReceipt, assistantMessage, directory, partUpdated, session, sessionID, setupTimeline, toolPart, userMessage } from "../utils/timeline"

const savedFlights = [
  { number: "CA 1741", departure: "08:20", arrival: "11:10", duration: "2h 50m", fare: 560 },
  { number: "MU 5495", departure: "14:10", arrival: "17:05", duration: "2h 55m", fare: 620 },
]

function savedResult(trip: { originCity: string; destinationCity: string; dateOfTravel: string }, flights: typeof savedFlights) {
  return {
    output: "model-only marker",
    metadata: { actionOutput: { widget: "@widget/c/flightResults", outputs: { results: { ...trip, flights } } } },
  }
}

test("renders flight cards from the tool's user projection at 390 pixels", async ({ page }) => {
  const trip = { originCity: "杭州", destinationCity: "成都", dateOfTravel: "2026-12-05" }
  const id = "prt_flight_action"

  const timeline = await setupTimeline(page, {
    flags: { action_ui: true, flight_action: true },
    viewport: { width: 390, height: 844 },
    messages: [userMessage(), assistantMessage([toolPart(id, "find_flights", "running", trip)], { completed: false })],
  })

  await timeline.send(partUpdated(toolPart(id, "find_flights", "completed", trip, savedResult(trip, savedFlights))))
  const group = page.getByRole("region", { name: "Flight results" })
  const cards = group.getByRole("article")
  await expect(cards).toHaveCount(2)
  await expect(cards.first()).toContainText("CA 1741")
  await expect(cards.first()).toContainText("杭州 → 成都")
  await expect(cards.first()).toContainText("2026-12-05")
  await expect(cards.first()).toContainText("08:20 → 11:10")
  await expect(cards.first()).toContainText("2h 50m")
  await expect(cards.first()).toContainText("¥560")
  await expect(cards.last()).toContainText("¥620")
  await expect(group.getByRole("button", { name: "Change date", exact: true })).toHaveCount(0)
  await expect(page.getByText("model-only marker")).toHaveCount(0)
  await expect.poll(() => group.evaluate((node) => node.getBoundingClientRect().right)).toBeLessThanOrEqual(390)
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

test("restores legacy flight cards alongside A2UI and a failed presentation", async ({ page }) => {
  const trip = { originCity: "杭州", destinationCity: "成都", dateOfTravel: "2026-12-06" }
  const source = { messageID: "msg_archived_quote", callID: "prt_archived_quote", followup: true }

  const archived: JsonValue = {
    outputs: { quote: "HXL-ARCHIVED" },
    view: {
      id: "archive/quote",
      label: "Archived HXL quote",
      body: {
        definition: "tile/widget",
        children: [
          { definition: "tile/text", attributes: { text: "{!$attrs.quote}" } },
          { definition: "tile/button", attributes: {
            label: "Change archived date",
            actions: { click: [{ definition: "action/followup", attributes: { operation: "edit" } }] },
          } },
        ],
      },
    },
  }

  const diagnostic = { stage: "widget", path: "widgets.archive/missing" }
  const literal = '{"component":"Text","marker":"PUBLIC-LOOKUP"}'
  let runs = 0

  await setupTimeline(page, {
    flags: { action_ui: true },
    messages: [
      userMessage(),
      assistantMessage([
        toolPart("prt_legacy_flight", "find_flights", "completed", trip, {
          metadata: {
            flightAction: {
              definition: "@widget/c/flightResults",
              attributes: {
                ...trip,
                flights: [{ number: "CA 1741", departure: "08:20", arrival: "11:10", duration: "2h 50m", fare: 570 }],
              },
            },
          },
        }),
        toolPart("prt_archived_selection", "show_action_result", "completed", { resultId: "archived" }, {
          metadata: { actionResultSelection: { id: "archived", types: { quote: "text" }, origin: source, result: archived } },
        }),
        toolPart("prt_current_lookup", "read_lookup", "completed", {}, {
          metadata: {
            actionOutput: {
              outputs: { caption: literal },
              view: {
                id: "current/lookup",
                label: "Current A2UI lookup",
                format: "a2ui",
                version: "1.0",
                catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
                attributes: { caption: literal },
                body: [{ id: "root", component: "Text", text: { "@path": "/caption" } }],
              },
            },
          },
        }),
        toolPart("prt_failed_lookup", "show_action_result", "error", { resultId: "failed" }, {
          error: "PRIVATE-LOOKUP",
          metadata: { actionOutput: { outputs: { caption: literal } }, actionDiagnostic: diagnostic },
        }),
      ]),
    ],
    actionFollowup: (method) => {
      if (method === "run") runs++

      return { revision: source.callID, status: "completed", operations: [{ id: "edit", label: "Change archived date" }], output: archived }
    },
  })

  async function assertReplay() {
    const legacy = page.getByRole("region", { name: "Flight results", exact: true })
    const flight = legacy.getByRole("article").filter({ hasText: "CA 1741" })
    await expect(flight).toContainText("杭州 → 成都")
    await expect(flight).toContainText("2026-12-06")
    await expect(flight).toContainText("¥570")
    await expect(legacy.getByRole("button")).toHaveCount(0)

    const hxl = page.getByRole("region", { name: "Archived HXL quote", exact: true })
    await expect(hxl.getByText("HXL-ARCHIVED", { exact: true })).toBeVisible()
    await expect(hxl.getByRole("button", { name: "Change archived date", exact: true })).toBeEnabled()

    const current = page.getByRole("region", { name: "Current A2UI lookup", exact: true })
    await expect(current.locator("a2ui-surface").getByText(literal, { exact: true })).toBeVisible()
    await expect(page.locator("a2ui-surface")).toHaveCount(1)

    const failed = page.locator('[data-timeline-part-id="prt_failed_lookup"]')
    await expect(failed.getByRole("alert")).toHaveText("Widget output could not be displayed (widgets.archive/missing).")
    await expect(failed.locator("pre")).toHaveText(JSON.stringify({ caption: literal }, null, 2))
    await expect(failed.getByRole("button")).toHaveCount(0)
    await expect(page.getByText("PRIVATE-LOOKUP")).toHaveCount(0)
  }

  await assertReplay()
  await page.reload()
  await assertReplay()
  expect(runs).toBe(0)
})

test("keeps an empty result and a failed query separate from an earlier success", async ({ page }) => {
  const earlier = { originCity: "杭州", destinationCity: "成都", dateOfTravel: "2026-12-05" }
  const empty = { ...earlier, dateOfTravel: "2026-12-04" }
  const failed = { ...earlier, dateOfTravel: "2026-12-08" }
  await setupTimeline(page, {
    flags: { action_ui: true, flight_action: true },
    messages: [userMessage(), assistantMessage([
      toolPart("prt_previous_flight", "find_flights", "completed", earlier, savedResult(earlier, savedFlights)),
      toolPart("prt_empty_flight", "find_flights", "completed", empty, savedResult(empty, [])),
      toolPart("prt_failed_flight", "find_flights", "error", failed, { error: "Flight search failed", metadata: { flightFailure: failed } }),
    ])],
  })

  const previousCard = page.locator('[data-timeline-part-id="prt_previous_flight"]')
  const emptyCard = page.locator('[data-timeline-part-id="prt_empty_flight"]')
  const failure = page.getByRole("region", { name: "Flight search failed" })

  await expect(previousCard.getByRole("article")).toHaveCount(2)
  await expect(previousCard).toContainText("2026-12-05")
  await expect(emptyCard.getByRole("heading", { name: "2026-12-04" })).toBeVisible()
  await expect(emptyCard).toContainText("杭州 → 成都")
  await expect(emptyCard).toContainText("No flights found for this date.")
  await expect(emptyCard.getByRole("article")).toHaveCount(0)
  await expect(failure.getByRole("heading", { name: "2026-12-08" })).toBeVisible()
  await expect(failure).toContainText("杭州 → 成都")
  await expect(failure.getByRole("alert")).toHaveText("Flight search failed")
  await expect(failure.getByRole("button")).toHaveCount(0)
})

test("renders missing input only in the Action tool's message", async ({ page }) => {
  const messageID = "msg_flight_input"
  const callID = "prt_flight_input"

  const form = {
    id: "frm_flight_date",
    sessionID,
    title: "Flight search details",
    metadata: { kind: "action", message: "Hangzhou → Chengdu", tool: { messageID, id: callID } },
    fields: [{ key: "dateOfTravel", type: "string", format: "date", title: "Departure date", required: true }],
  }

  const replies: unknown[] = []

  await setupTimeline(page, {
    flags: { action_ui: true },
    messages: [
      userMessage(),
      assistantMessage([
        toolPart("prt_other_quote", "read_quotes", "completed", {}, {
          metadata: { actionOutput: { outputs: {} } },
        }),
        toolPart(callID, "read_quotes", "running", {}, { metadata: { actionOutput: { outputs: {} } } }),
      ], { id: messageID, completed: false }),
    ],
    forms: () => replies.length ? [] : [form],
    onFormReply: (reply) => {
      replies.push(reply)
    },
  })

  const owned = page.locator('[data-timeline-part-id="prt_flight_input"]')
  const date = owned.getByLabel("Departure date")

  await expect(owned.getByText("Flight search details", { exact: true })).toBeVisible()
  await expect(page.getByLabel("Departure date")).toHaveCount(1)
  await expect(page.locator('[data-component="session-composer-dock"]').getByLabel("Departure date")).toHaveCount(0)
  await expect(owned.locator("input")).toHaveCount(1)
  await expect(date).toHaveAttribute("type", "date")
  await date.fill("2026-12-05")
  await owned.getByRole("button", { name: "Submit" }).click()
  await expect(date).toHaveCount(0)
  expect(replies).toEqual([{ sessionID, formID: form.id, body: { answer: { dateOfTravel: "2026-12-05" } } }])
})

function receiptSnapshot(reference: string) {
  return Schema.decodeUnknownSync(Schema.JsonObject)(a2uiReceipt(reference)) as Record<string, JsonValue>
}

test("keeps the submitted native editor and opens its original route without sending a prompt", async ({ page }) => {
  const messageID = "msg_1100_route"
  const callID = "prt_original_route"
  const formID = "frm_original_route"
  const submissionID = "msg_1200_travel_date"
  const known = { origin: "Hangzhou", destination: "Chengdu" }
  const fields: JsonValue[] = [
      { key: "date", type: "string", format: "date", title: "Departure date", required: true },
      { key: "cabin", type: "string", title: "Cabin", options: [{ value: "Y", label: "Economy" }] },
      { key: "extras", type: "multiselect", title: "Extras", options: [{ value: "bag", label: "Baggage" }] },
  ]
  const form = { id: formID, sessionID, title: "Travel details", fields }
  const answer = { date: "2027-03-12", cabin: "Y", extras: ["bag"] }
  const prompts: unknown[] = []
  const source = { sessionID, messageID, callID }
  const link = { source, attemptID: callID, revision: callID }
  const frozen = { ...link, form, known, reusable: true }
  const formMessage = "msg_1110_date_form"
  const resultMessage = "msg_1250_quote"
  const quote = receiptSnapshot("QUOTE-ORIGINAL")
  const calls: unknown[] = []
  const childID = "ses_forked_route"
  const reopenedID = "frm_refill"
  const readOpen = Schema.decodeUnknownSync(Schema.Struct({ input: Schema.Struct({ sessionID: Schema.String, formID: Schema.String, fork: Schema.Boolean }) }))
  const readSubmit = Schema.decodeUnknownSync(Schema.Struct({ input: Schema.Struct({
    sessionID: Schema.String, formID: Schema.String, submissionID: Schema.NonEmptyString, answer: Schema.JsonObject,
  }) }))
  const parent: SessionMessageInfo[] = [
      userMessage(),
      assistantMessage([toolPart(callID, "search_routes", "completed", {}, {
        metadata: { actionOutput: quote },
      })], { id: messageID }),
      { type: "system", id: formMessage, text: "", time: { created: 1700000001100 },
        metadata: { actionInteraction: { ...frozen, kind: "form" } } },
      { ...userMessage([], { id: submissionID, created: 1700000001200 }),
        metadata: { actionInteraction: { ...frozen, kind: "submit", answer } } },
      { type: "system", id: resultMessage, text: "", time: { created: 1700000001300 },
        metadata: { actionInteraction: { ...link, kind: "result", card: source, status: "completed", output: quote } } },
      { ...userMessage(undefined, { id: "msg_1300_change_route", created: 1700000003000 }), text: "Shanghai to Beijing" },
  ]
  const child: SessionMessageInfo[] = [parent[0]!, {
    id: "msg_forked_form", type: "system", text: "", time: { created: 1700000001100 },
    metadata: { actionInteraction: { ...frozen, kind: "form", source: { ...source, sessionID: childID },
      form: { ...form, sessionID: childID, id: reopenedID, metadata: { kind: "action", replay: true } } } },
  }]
  await setupTimeline(page, {
    flags: { action_ui: true },
    locale: "zh",
    sessions: [session(), session({ id: childID, title: "Forked travel search", fork: { sessionID, boundary: { type: "before", messageID } } })],
    pageMessages: (id) => ({ items: id === childID ? child : parent }),
    actionFormHistory(method, body): Schema.Json {
      if (method === "open") {
        const { input } = readOpen(body)
        calls.push(input)
        return { sessionID: input.fork ? childID : sessionID, formID: reopenedID, form: { title: form.title, fields: form.fields, known } }
      }
      const { input } = readSubmit(body)
      calls.push(input)
      return { sessionID: input.sessionID, formID: input.formID, submissionID: input.submissionID }
    },
    onPrompt: (prompt) => { prompts.push(prompt) },
  })
  await expect(page.getByText("预订号 QUOTE-ORIGINAL", { exact: true })).toHaveCount(1)
  const result = page.locator(`#message-${resultMessage}`)
  await expect(result.getByRole("link", { name: "本次提交" })).toHaveAttribute("href", `#message-${submissionID}`)
  await result.getByRole("link", { name: "本次提交" }).click()
  const filled = page.locator('[data-component="user-message"]').filter({ has: page.getByLabel("Departure date") })
  await expect(filled.getByLabel("Departure date")).toBeDisabled()
  await expect(filled.getByLabel("Departure date")).toHaveValue(answer.date)
  await expect(filled.getByRole("checkbox", { name: "Baggage" })).toBeChecked()
  await expect(filled.getByText("Economy", { exact: true })).toBeVisible()
  await filled.getByRole("link", { name: "来源表单" }).click()
  const original = page.getByRole("region", { name: "Travel details" }).filter({ has: page.getByRole("button", { name: "重新填写" }) })
  await expect(original.getByText("Hangzhou", { exact: true })).toBeVisible()
  await expect(original.getByText("Chengdu", { exact: true })).toBeVisible()
  await expect(original.getByRole("button", { name: "从此表单分叉" })).toBeEnabled()
  await original.getByRole("button", { name: "重新填写" }).click()
  const openForm = page.getByRole("region", { name: "Travel details" }).filter({ has: page.getByRole("button", { name: "提交", exact: true }) })
  await expect(openForm.getByText("Hangzhou", { exact: true })).toBeVisible()
  await expect(openForm.getByText("Chengdu", { exact: true })).toBeVisible()
  await openForm.getByLabel("Departure date").fill("2027-03-13")
  await openForm.getByRole("button", { name: /^Cabin/ }).click()
  await page.getByRole("option", { name: "Economy", exact: true }).click()
  await openForm.getByText("Baggage", { exact: true }).click()
  await expect(openForm.getByRole("checkbox", { name: "Baggage" })).toBeChecked()
  await openForm.getByRole("button", { name: "提交", exact: true }).click()
  await expect(original.getByRole("button", { name: "重新填写" })).toBeEnabled()
  expect(calls).toEqual([
    { sessionID, formID, fork: false },
    { sessionID, formID: reopenedID, submissionID: expect.any(String), answer: { ...answer, date: "2027-03-13" } },
  ])
  await original.getByRole("button", { name: "从此表单分叉" }).click()
  await expect(page).toHaveURL(new RegExp(childID))
  await expect(page.getByRole("heading", { name: "Forked travel search" })).toBeVisible()
  await expect(openForm.getByLabel("Departure date")).toBeEditable()
  await expect(page.getByText("预订号 QUOTE-ORIGINAL", { exact: true })).toHaveCount(0)
  await expect(page.getByText("Shanghai to Beijing", { exact: true })).toHaveCount(0)
  expect(calls).toHaveLength(3)
  expect(calls[2]).toEqual({ sessionID, formID, fork: true })
  await page.reload()
  await expect(openForm.getByText("Hangzhou", { exact: true })).toBeVisible()
  await openForm.getByLabel("Departure date").fill("2027-03-14")
  await openForm.getByRole("button", { name: "提交", exact: true }).click()
  await expect.poll(() => calls.length).toBe(4)
  expect(calls[3]).toEqual({ sessionID: childID, formID: reopenedID, submissionID: expect.any(String), answer: { date: "2027-03-14" } })
  expect(prompts).toEqual([])
})

test("reopens the Chinese booking history with distinct decisions and outcomes", async ({ page }, testInfo) => {
  const source = { sessionID, messageID: "msg_quote", callID: "quote" }
  const quote = receiptSnapshot("SAVED-QUOTE")
  const receipt = receiptSnapshot("SAVED-RECEIPT")
  const choices: { type: "system" | "user"; data: Record<string, JsonValue> }[] = [
    { type: "system", data: { kind: "result", attemptID: "quote", status: "completed", output: quote } },
    { type: "user", data: { kind: "select", attemptID: "second", label: "预订第二班", details: ["FB205"] } },
    { type: "user", data: { kind: "cancel", attemptID: "second" } },
    { type: "user", data: { kind: "select", attemptID: "first", label: "预订第一班", details: ["CA101"] } },
    { type: "user", data: { kind: "confirm", attemptID: "first" } },
    { type: "system", data: { kind: "result", attemptID: "first", status: "completed", output: receipt } },
    { type: "system", data: { kind: "result", attemptID: "change", status: "failed" } },
    { type: "user", data: { kind: "retry", attemptID: "retry-change" } },
    { type: "system", data: { kind: "result", attemptID: "retry-change", status: "unconfirmed" } },
  ]
  const messages = choices.map(({ type, data }, index) => ({
    id: `msg_history_${index}`, type, text: "", time: { created: 1700000001000 + index },
    metadata: { actionInteraction: { source, revision: "quote", ...data } },
  }))
  const writes: unknown[] = []
  await setupTimeline(page, {
    locale: "zh",
    viewport: { width: 1400, height: 1800 },
    flags: { action_ui: true },
    sessionMessages: [userMessage(), ...messages],
    actionFollowup(method, input) {
      if (method !== "get") writes.push(input)
      return null
    },
    onPrompt: (input) => { writes.push(input) },
  })
  await expect(page.getByText("结果待核实", { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.locator('section[aria-label] > details > summary')).toHaveText([
    "办理结果", "预订第二班", "已取消", "预订第一班", "已确认", "办理结果", "办理结果", "已重试", "办理结果",
  ])
  await expect(page.locator("#message-msg_history_2")).toContainText("已取消")
  await expect(page.locator("#message-msg_history_4")).toContainText("已确认")
  const saved = page.locator("#message-msg_history_5")
  await expect(saved.getByText("预订号 SAVED-RECEIPT", { exact: true })).toBeVisible()
  await expect(saved.getByRole("link", { name: "当时的选择" })).toHaveAttribute("href", "#message-msg_history_3")
  await expect(saved.getByRole("link", { name: "来源结果" })).toHaveAttribute("href", "#message-msg_history_0")
  await expect(page.locator("#message-msg_history_6")).toContainText("办理失败")
  await expect(page.locator("#message-msg_history_7")).toContainText("已重试")
  await expect(page.locator("#message-msg_history_8")).toContainText("结果待核实")
  await page.screenshot({ path: testInfo.outputPath("business-history.png") })
  await saved.getByRole("link", { name: "当时的选择" }).click()
  await expect(page.locator("#message-msg_history_3")).toContainText("CA101")
  expect(writes).toEqual([])
})

test("shows copied parent forms and results in a child without contacting their owner", async ({ page }) => {
  const parent = "ses_original_parent"
  const source = { sessionID: parent, messageID: "msg_parent", callID: "prt_offer" }
  const base = { source, revision: source.callID, attemptID: source.callID }
  const form = { id: "frm_parent_date", sessionID: parent, title: "Parent form",
    fields: [{ key: "date", type: "string", format: "date", title: "Departure date" }] }
  const snapshot = receiptSnapshot("PARENT-ONLY")
  const calls: unknown[] = []
  const user = { ...userMessage([], { id: "msg_copy_2" }), metadata: {
    actionInteraction: { ...base, kind: "submit", form, answer: { date: "2027-03-12" } },
  } }
  await setupTimeline(page, {
    flags: { action_ui: true },
    sessions: [session({ id: parent, title: "Parent" }), session({ fork: { sessionID: parent, boundary: { type: "through", messageID: "msg_parent" } } })],
    sessionMessages: [
      userMessage(),
      { id: "msg_copy_1", type: "system", text: "", time: { created: 1700000001000 },
        metadata: { actionInteraction: { ...base, kind: "form", form, reusable: true } } },
      user,
      { id: "msg_copy_3", type: "system", text: "", time: { created: 1700000003000 },
        metadata: { actionInteraction: { ...base, kind: "result", status: "completed", card: source, output: snapshot } } },
    ],
    actionFollowup(method, body) { calls.push({ method, body }); return null },
    actionFormHistory(method, body) { calls.push({ method, body }); return null },
    onPrompt(input) { calls.push(input) },
  })
  await expect(page.getByText("预订号 PARENT-ONLY", { exact: true })).toBeVisible()
  const result = page.locator("#message-msg_copy_3")
  await result.getByRole("link", { name: "Submission" }).click()
  const submitted = page.locator("#message-msg_copy_2")
  await expect(submitted.getByLabel("Departure date")).toHaveValue("2027-03-12")
  await submitted.getByRole("link", { name: "Source form" }).click()
  await expect(page.locator("#message-msg_copy_1").getByLabel("Departure date")).toBeDisabled()
  await expect(page.getByRole("button", { name: "Fill again" })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Fork from this form" })).toHaveCount(0)
  expect(calls).toEqual([])
})

test("requests the declared Action for the selected quote in a reordered collection", async ({ page }) => {
  const card = { sessionID, messageID: "msg_quote_selection", callID: "prt_quote_selection" }
  const labels = ["QUOTE-3", "QUOTE-1", "QUOTE-2"]

  const result = {
    revision: card.callID,
    status: "completed",
    operations: [{ id: "book", label: "Reserve this quote", recordIDs: ["QUOTE-1", "QUOTE-2"] }],
    output: {
      outputs: {},
      view: {
        id: "offers",
        label: "Quote",
        format: "a2ui",
        version: "1.0",
        catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
        records: labels.map((caption) => ({ id: caption, attributes: { caption } })),
        body: [
          { id: "root", component: "Column", children: ["title", "book"] },
          { id: "title", component: "Text", text: { "@path": "/caption" } },
          { id: "book", component: "Button", child: "label", variant: "primary",
            action: { functionCall: { "@call": "runAction", args: { operation: "book" } } },
          },
          { id: "label", component: "Text", text: "Reserve" },
        ],
      },
    },
  }

  const readCall = Schema.decodeUnknownSync(Schema.Struct({ input: ActionFollowup.FunctionRun }))

  await setupTimeline(page, {
    flags: { action_ui: true },
    messages: [userMessage(), assistantMessage([
      toolPart(card.callID, "read_quotes", "completed", {}, {
        metadata: { actionOutput: result.output, actionFollowup: true },
      }),
    ], { id: card.messageID })],
    actionFollowup: (method, body) => {
      if (method === "get") return result

      const id = readCall(body).input.callAgentFunction.functionCallId

      return { version: "1.0", agentFunctionResponse: { functionCallId: id, value: null } }
    },
  })

  const quotes = page.getByRole("region", { name: "Quote", exact: true })
  await expect(quotes).toHaveText(labels.map((label) => new RegExp(label + "\\s*Reserve")))
  await expect(quotes.filter({ hasText: "QUOTE-3" }).getByRole("button", { name: "Reserve" })).toBeDisabled()
  await expect(page.getByRole("button", { name: "Reserve this quote" })).toHaveCount(0)

  const selected = quotes.filter({ hasText: "QUOTE-1" })

  const variant = await selected.locator("a2ui-surface").evaluate((element) => {
    // SAFETY: The mounted SDK Surface has rendered this user's quote and its booking button.
    const view = element as HTMLElement & {
      surface: { componentsModel: { componentsMap: ReadonlyMap<string, { properties: { variant?: string } }> } }
    }

    return view.surface.componentsModel.componentsMap.get("book")?.properties.variant
  })

  expect(variant).toBe("primary")

  const received = page.waitForResponse((response) => response.url().includes("/opencode.action-followup/callAgentFunction"))
  await selected.getByRole("button", { name: "Reserve" }).click()
  const response = await received
  const request = readCall(response.request().postDataJSON())
  const id = request.input.callAgentFunction.functionCallId

  expect(response.request().postDataJSON()).toMatchObject({ input: {
    card, revision: card.callID, recordID: "QUOTE-1", version: "1.0",
    callAgentFunction: { surfaceId: expect.any(String), functionCallId: id,
      callFunction: { "@call": "runAction", args: { operation: "book" } },
    },
  } })
  expect(await response.json()).toEqual({ output: { version: "1.0", agentFunctionResponse: { functionCallId: id, value: null } } })
})

test("confirms a stored offer at its visible selection and replays its receipt", async ({ page }) => {
  const card = { sessionID, messageID: "msg_source", callID: "prt_source" }

  const result = {
    outputs: { offers: [{ operation: "reserve-A" }, { operation: "reserve-B" }] },
    view: {
      id: "offers", label: "Available offers",
      body: {
        definition: "tile/widget",
        children: [{
          definition: "tile/button", meta: { forEach: "{!$attrs.offers}" },
          attributes: {
            label: "Choose {!$Item.operation}",
            actions: { click: [{ definition: "action/followup", attributes: { operation: "{!$Item.operation}" } }] },
          },
        }],
      },
    },
  }

  const runs: unknown[] = []
  const replies: unknown[] = []
  const started = Promise.withResolvers<void>()
  const confirmed = Promise.withResolvers<void>()
  const receipt = a2uiReceipt("SIM-RECEIPT-B")
  const booked = { revision: "receipt-1", status: "completed", operations: [], output: receipt }

  const form = {
    id: "frm_confirm_stored",
    sessionID,
    title: "Confirm stored offer",
    metadata: { kind: "action", operation: "confirm", tool: { messageID: card.messageID, id: card.callID } },
    fields: [{ key: "confirmed", type: "boolean" as const, required: true }],
  }

  const select = (id: string) => toolPart(id, "show_action_result", "completed", { resultId: "saved" }, {
    metadata: { actionResultSelection: {
      id: "saved", types: { offers: "offer-list" }, renderer: { widget: "offers", type: "offer-list" },
      origin: { messageID: card.messageID, callID: card.callID, followup: true }, result,
    } },
  })

  const timeline = await setupTimeline(page, {
    flags: { action_ui: true },
    messages: [userMessage(), assistantMessage([
      toolPart(card.callID, "read_offers", "completed", {}, {
        metadata: { actionResult: { id: "saved", types: { offers: "offer-list" } } },
      }),
      select("prt_earlier_selected"),
      select("prt_selected"),
    ], { id: card.messageID })],
    forms: () => runs.length > 0 && replies.length === 0 ? [form] : [],
    onFormReply: (reply) => {
      replies.push(reply)
      confirmed.resolve()
    },
    actionFollowup: async (method, body) => {
      if (method === "run") {
        runs.push(body)
        started.resolve()
        await confirmed.promise

        return booked
      }

      return replies.length ? booked : { revision: "updated-offers", status: "completed", operations: [
        { id: "reserve-B", label: "Reserve second" }, { id: "edit", label: "Change date" },
      ], output: result }
    },
  })

  const selected = page.locator('[data-timeline-part-id="prt_selected"]')
  const earlier = page.locator('[data-timeline-part-id="prt_earlier_selected"]')
  const offers = selected.getByRole("region", { name: "Available offers" })

  await expect(page.locator('[data-timeline-part-id="prt_source"]')).toHaveCount(0)
  await expect(earlier.getByRole("region", { name: "Available offers" })).toBeVisible()
  await expect(offers.getByRole("button", { name: "Choose reserve-A" })).toBeDisabled()
  await expect(selected.getByRole("button", { name: "Change date" })).toBeEnabled()
  await expect(page.getByRole("button", { name: "Reserve second" })).toHaveCount(0)
  await offers.getByRole("button", { name: "Choose reserve-B" }).click()
  await started.promise
  await timeline.send({
    id: "evt_confirm_stored",
    created: 1700000003000,
    type: "form.created",
    location: { directory },
    data: { form },
  })
  await expect(selected.getByText("Confirm stored offer", { exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "Confirm", exact: true })).toHaveCount(1)
  await expect(page.locator('[data-component="session-composer-dock"]').getByRole("button", { name: "Confirm", exact: true })).toHaveCount(0)
  await selected.getByRole("button", { name: "Confirm", exact: true }).click()
  await expect(selected.getByText("Confirm stored offer", { exact: true })).toHaveCount(0)
  expect(replies).toEqual([{ sessionID, formID: form.id, body: { answer: { confirmed: true } } }])

  const saved = selected.getByRole("region", { name: "Receipt" })
  await expect(saved.getByText("模拟预订成功", { exact: true })).toBeVisible()
  await expect(saved.getByText("杭州 → 成都", { exact: true })).toBeVisible()
  await expect(saved.getByText("2027-03-12 · FB205 · 15:30–17:55", { exact: true })).toBeVisible()
  await expect(saved.getByText("票价 ¥920", { exact: true })).toBeVisible()
  await expect(saved.getByText("预订号 SIM-RECEIPT-B", { exact: true })).toBeVisible()
  await expect(offers).toHaveCount(0)
  await page.reload()
  await expect(saved.getByText("预订号 SIM-RECEIPT-B", { exact: true })).toBeVisible()
  expect(runs).toEqual([{ input: { card, revision: "updated-offers", operation: "reserve-B" } }])
})

test("runs one declared A2UI offer action and shows an unconfirmed result", async ({ page }) => {
  const card = { sessionID, messageID: "msg_offer", callID: "prt_offer" }
  const shown = "prt_show_offer"
  const attributes = { first: "Reserve morning", second: "Reserve afternoon" }
  const outputs = { offers: attributes }

  const view: JsonValue = {
    id: "offers",
    label: "Book a flight",
    format: "a2ui",
    version: "1.0",
    catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
    attributes,
    body: [
      { id: "root", component: "Row", children: ["first", "second"] },
      { id: "first", component: "Button", child: "first_label", action: { event: { name: "book-first" } } },
      { id: "second", component: "Button", child: "second_label", action: {
        event: { name: "book-second", context: { offerId: "not the saved offer", fare: 1, tool: "search" } },
      } },
      { id: "first_label", component: "Text", text: { "@path": "/first" } },
      { id: "second_label", component: "Text", text: { "@path": "/second" } },
    ],
  }

  const runs: unknown[] = []
  await setupTimeline(page, {
    flags: { action_ui: true },
    messages: [userMessage(), assistantMessage([toolPart(shown, "show_action_result", "completed", {}, {
      metadata: { actionResultSelection: {
        id: "saved-offer",
        types: { offers: "offer-list" },
        renderer: { widget: "offers", type: "offer-list" },
        origin: { messageID: card.messageID, callID: card.callID, followup: true },
        result: { outputs, view },
      } },
    })])],
    actionFollowup: (method, body): JsonValue => {
      if (method === "run") runs.push(body)

      return runs.length
        ? { revision: "unconfirmed-2", status: "unconfirmed", operations: [] }
        : { revision: "quoted-2", status: "completed", output: { outputs, view }, operations: [
          { id: "book-second", label: "Reserve afternoon" },
          { id: "change-date", label: "Change the date" },
        ] }
    },
  })

  const slot = page.locator('[data-timeline-part-id="' + shown + '"]')
  const offers = slot.getByRole("region", { name: "Book a flight" }).locator("a2ui-surface")
  const afternoon = offers.getByRole("button", { name: "Reserve afternoon" })
  await expect(afternoon).toBeEnabled()
  await expect(offers.getByRole("button", { name: "Reserve morning" })).toBeDisabled()
  await expect(slot.getByRole("button", { name: "Reserve afternoon" })).toHaveCount(1)
  await expect(slot.getByRole("button", { name: "Change the date" })).toBeEnabled()
  expect(runs).toEqual([])

  const oldButton = await afternoon.elementHandle()

  if (!oldButton) throw new Error("Expected the rendered booking button")

  await afternoon.press("Enter")
  const pending = slot.getByText("The outcome of this Action could not be confirmed.", { exact: true })
  await expect(pending).toBeVisible()
  await expect(offers).toHaveCount(0)
  expect(await oldButton.evaluate((button) => button.isConnected)).toBe(false)
  await oldButton.evaluate((button) => button.dispatchEvent(new MouseEvent("click", { bubbles: true })))
  await oldButton.dispose()
  await page.reload()
  await expect(pending).toBeVisible()
  await expect(slot.getByText("模拟预订成功", { exact: true })).toHaveCount(0)
  expect(runs).toEqual([{ input: { card, revision: "quoted-2", operation: "book-second" } }])
})


test("fills an editable draft from a business A2UI button without sending", async ({ page }) => {
  const question = "Compare this offer with the other results"

  const view: JsonValue = {
    id: "draft-offer",
    label: "Saved offer",
    format: "a2ui",
    version: "1.0",
    catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
    attributes: { question },
    body: [
      { id: "root", component: "Row", children: ["compare"] },
      { id: "compare", component: "Button", child: "label", action: {
        event: { name: "opencode.draftPrompt", context: { text: { "@path": "/question" } } },
      } },
      { id: "label", component: "Text", text: "Ask about this offer" },
    ],
  }

  let sent = 0
  await setupTimeline(page, {
    flags: { action_ui: true },
    messages: [userMessage(), assistantMessage([toolPart("prt_draft_offer", "find_offer", "completed", {}, {
      metadata: { actionOutput: { outputs: {}, view } },
    })])],
    onPrompt: () => {
      sent++
    },
  })

  const editor = page.locator('[data-component="composer-editor"]')
  const users = page.locator('[data-timeline-row="UserMessage"]')
  const ask = page.getByRole("region", { name: "Saved offer" }).getByRole("button", { name: "Ask about this offer" })
  await expect(editor).toBeEditable()
  await expect(users).toHaveCount(1)
  await expect(ask).toBeEnabled()
  await ask.click()
  await expect(editor).toHaveText(question)

  await editor.fill("Compare the two lowest fares")
  await expect(editor).toHaveText("Compare the two lowest fares")
  await editor.fill("")
  await expect(editor).toBeEmpty()
  await expect(users).toHaveCount(1)
  expect(sent).toBe(0)
})

test("uses server-bound A2UI attributes and reports a receipt without them", async ({ page }) => {
  const incomplete = a2uiReceipt("UNBOUND")
  const { attributes: _, ...view } = incomplete.view
  const bound = a2uiReceipt("BOUND")
  await setupTimeline(page, {
    flags: { action_ui: true },
    messages: [userMessage(), assistantMessage([
      toolPart("prt_unbound_receipt", "reserve", "completed", {}, {
        metadata: { actionOutput: { ...incomplete, view } },
      }),
      toolPart("prt_bound_receipt", "reserve", "completed", {}, {
        metadata: { actionOutput: { ...bound, outputs: { receipt: { ...bound.outputs.receipt, reference: "OTHER-OUTPUT" } } } },
      }),
    ])],
  })

  const incompleteCard = page.locator('[data-timeline-part-id="prt_unbound_receipt"]')
  await expect(incompleteCard.getByRole("status")).toContainText("attributes")
  await expect(incompleteCard.locator("a2ui-surface")).toHaveCount(0)
  await expect(page.getByRole("region", { name: "Receipt" }).getByText("预订号 BOUND", { exact: true })).toBeVisible()
})

test("replays the published A2UI receipt without model or MCP dispatch", async ({ page, baseURL }, testInfo) => {
  if (!baseURL) throw new Error("The receipt regression requires the app base URL")

  const appOrigin = new URL(baseURL).origin
  const blockedRequests: string[] = []
  let modelRequests = 0
  let mcpRequests = 0

  await page.context().route("**/*", async (route) => {
    const request = new URL(route.request().url())

    // Mock API routes are handled by setupTimeline. Only local app assets may reach the network.
    if (request.origin === appOrigin && !request.pathname.startsWith("/api/")) return route.continue()

    blockedRequests.push(request.origin + request.pathname)
    await route.abort()
  })

  const partID = "prt_portable_receipt"
  const template = Schema.decodeUnknownSync(Schema.JsonObject)(publishedReceipt)

  const timeline = await setupTimeline(page, {
    flags: { action_ui: true },
    onPrompt: () => {
      modelRequests++
    },
    actionFollowup: () => {
      mcpRequests++

      return null
    },
    messages: [userMessage(), assistantMessage([
      toolPart(partID, "reserve", "completed", {}, {
        metadata: {
          actionOutput: {
            outputs: { receipt },
            view: { ...template, id: "receipt", label: "Receipt", output: "receipt", attributes: receipt },
          },
        },
      }),
    ])],
  })

  const region = page.locator(`[data-timeline-part-id="${partID}"]`).getByRole("region", { name: "Receipt", exact: true })
  const surface = region.locator("a2ui-surface")
  const rendering = await receiptEvidence(surface, receipt)
  expect(rendering.templateSha256).toBe(receiptSha256(template))
  expect(rendering.dataSha256).toBe(receiptSha256(receipt))
  expect(rendering.catalogId).toBe(publishedReceipt.catalogId)
  expect(rendering.protocolVersion).toBe(publishedReceipt.version)
  expect({ modelRequests, mcpRequests, blockedRequests }).toEqual({ modelRequests: 0, mcpRequests: 0, blockedRequests: [] })

  await page.reload()
  await timeline.transport.waitForConnection()
  expect(await receiptEvidence(surface, receipt)).toEqual(rendering)
  await region.screenshot({ path: testInfo.outputPath("opencode-receipt.png") })
  expect({ modelRequests, mcpRequests, blockedRequests }).toEqual({ modelRequests: 0, mcpRequests: 0, blockedRequests: [] })
  await writeFile(testInfo.outputPath("opencode-receipt.json"), JSON.stringify({ rendering, modelRequests, mcpRequests }, null, 2) + "\n")
})

test("keeps a failed date change until the user retries the quote", async ({ page }) => {
  const source = { sessionID, messageID: "msg_offer", callID: "prt_offer" }
  const shown = "prt_retry_offer"
  const initialDate = "2027-03-12"
  const newDate = "2027-03-13"

  const components: JsonValue[] = [
    { id: "root", component: "Column", children: ["date", "morning", "afternoon"] },
    { id: "date", component: "Text", text: { "@path": "/date" } },
    { id: "morning", component: "Button", child: "morning_label", action: { event: { name: "book-first" } } },
    { id: "morning_label", component: "Text", text: "Book FB101" },
    { id: "afternoon", component: "Button", child: "afternoon_label", action: { event: { name: "book-second" } } },
    { id: "afternoon_label", component: "Text", text: "Book FB205" },
  ]

  const quote = (date: string) => ({
    outputs: { offers: { date } },
    view: {
      id: "offers",
      label: "Flight quote",
      format: "a2ui",
      version: "1.0",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      body: components,
      attributes: { date },
    },
  })

  const initial = quote(initialDate)

  const operations = [
    { id: "change-date", label: "Change date" },
    { id: "book-first", label: "Book FB101" },
    { id: "book-second", label: "Book FB205" },
  ]

  const runs: unknown[] = []

  await setupTimeline(page, {
    flags: { action_ui: true },
    messages: [userMessage(), assistantMessage([toolPart(shown, "show_action_result", "completed", {}, {
      metadata: { actionResultSelection: {
        id: "saved-offer",
        types: { offers: "offer-list" },
        renderer: { widget: "offers", type: "offer-list" },
        origin: { messageID: source.messageID, callID: source.callID, followup: true },
        result: initial,
      } },
    })])],
    actionFollowup: (method, body): JsonValue => {
      if (method === "run") runs.push(body)

      if (runs.length === 0) return { revision: source.callID, status: "completed", operations, output: initial }

      if (runs.length === 1) {
        return {
          revision: "changed-date",
          status: "failed",
          operations: [{ id: "retry", label: "Retry search" }],
          diagnostic: { stage: "call", path: "$" },
        }
      }

      return { revision: "retried-date", status: "completed", operations, output: quote(newDate) }
    },
  })

  const slot = page.locator('[data-timeline-part-id="' + shown + '"]')
  const dateChange = slot.getByRole("button", { name: "Change date", exact: true })
  const retry = slot.getByRole("button", { name: "Retry search", exact: true })
  const offers = slot.getByRole("region", { name: "Flight quote" }).locator("a2ui-surface")
  const failure = slot.getByRole("alert").filter({ hasText: "The MCP tool call failed." })

  await expect(offers.getByText(initialDate, { exact: true })).toBeVisible()
  await dateChange.click()
  await expect(failure).toBeVisible()
  await expect(retry).toBeEnabled()
  await expect(offers).toHaveCount(0)

  await page.reload()
  await expect(failure).toBeVisible()
  await expect(retry).toBeEnabled()
  expect(runs).toEqual([{ input: { card: source, revision: source.callID, operation: "change-date" } }])

  await retry.click()
  await expect(offers.getByText(newDate, { exact: true })).toBeVisible()
  await expect(offers.getByText(initialDate, { exact: true })).toHaveCount(0)
  await expect(offers.getByRole("button", { name: "Book FB101", exact: true })).toBeEnabled()
  await expect(offers.getByRole("button", { name: "Book FB205", exact: true })).toBeEnabled()
  await expect(failure).toHaveCount(0)
  await expect(retry).toHaveCount(0)
  expect(runs).toEqual([
    { input: { card: source, revision: source.callID, operation: "change-date" } },
    { input: { card: source, revision: "changed-date", operation: "retry" } },
  ])
})

test("restores the revised flight quote collection before a booking", async ({ page }) => {
  const source = { sessionID, messageID: "msg_revised_source", callID: "call_revised_search" }
  const revision = "attempt_revised_date"
  const order = ["FB312", "FB101", "FB205"]
  const template = Schema.decodeUnknownSync(Schema.JsonObject)(publishedOffer)

  const quote = (date: string, flights: string[]): JsonValue => ({
    outputs: { offers: { date } },
    view: {
      ...template,
      id: "flightOffer",
      label: "Flight quote",
      records: flights.map((flight) => ({
        id: flight,
        attributes: { route: "杭州 → 成都", date, offerId: flight, flight, times: "15:30–17:55", fare: 920 },
      })),
    },
  })

  const original = quote("2027-03-12", ["FB101", "FB205", "FB312"])
  const revised = quote("2027-03-14", order)

  const saved = (id: string, attemptID: string, output: JsonValue, created: number): SessionMessageInfo => ({
    id,
    type: "system",
    text: "",
    time: { created },
    metadata: {
      actionInteraction: { kind: "result", source, card: source, revision: source.callID, attemptID, status: "completed", output },
    },
  })

  const writes: unknown[] = []
  await setupTimeline(page, {
    flags: { action_ui: true },
    sessionMessages: [
      userMessage(),
      saved("msg_old_quote", source.callID, original, 1700000001000),
      saved("msg_revised_quote", revision, revised, 1700000002000),
    ],
    actionFollowup(method, input): Schema.Json {
      if (method !== "get") writes.push(input)

      return {
        revision,
        status: "completed",
        output: revised,
        operations: [
          { id: "edit", label: "Change departure date" },
          { id: "book", label: "Reserve", recordIDs: order },
        ],
      }
    },
    onPrompt(input) { writes.push(input) },
  })

  await expect(page.locator("#message-msg_revised_quote")).toBeVisible()
  await page.reload()
  const active = page.locator("#message-msg_revised_quote")
  await expect(active.getByRole("button", { name: "Change departure date" })).toBeEnabled()
  const activeQuotes = active.getByRole("region", { name: "Flight quote", exact: true })
  await expect(activeQuotes).toHaveCount(3)

  for (const [index, flight] of order.entries()) {
    await expect(activeQuotes.nth(index).getByRole("button", { name: `预订 ${flight}`, exact: true })).toBeEnabled()
    await expect(activeQuotes.nth(index)).toContainText("2027-03-14")
  }

  const previous = page.locator("#message-msg_old_quote")
  await expect(previous.getByRole("region", { name: "Flight quote", exact: true })).toHaveCount(3)
  await expect(previous.getByRole("button", { name: "预订 FB205", exact: true })).toBeDisabled()
  expect(writes).toEqual([])
})

test("replays a receipt alongside an unchanged A2UI offer", async ({ page }) => {
  const selected = { sessionID, messageID: "msg_selected_offer", callID: "call_selected_offer" }
  const neighbor = { sessionID, messageID: "msg_neighbor_offer", callID: "call_neighbor_offer" }
  const firstDate = "2027-03-12"
  const neighborDate = "2027-03-13"

  const template = {
    format: "a2ui",
    version: "1.0",
    catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
  }

  const receiptData: JsonValue = {
    outputs: { receipt: { reference: "SIM-SAVED" } },
    view: {
      ...template,
      id: "receipt",
      label: "Receipt",
      attributes: { reference: "SIM-SAVED" },
      body: [{ id: "root", component: "Text", text: "预订号 SIM-SAVED" }],
    },
  }

  const offer = (date: string) => {
    const view: JsonValue = {
      id: "offers",
      label: "Flight quote",
      ...template,
      attributes: { date },
      body: [
        { id: "root", component: "Column", children: ["date", "book"] },
        { id: "date", component: "Text", text: { "@path": "/date" } },
        { id: "book", component: "Button", child: "label", action: { event: { name: "book-second" } } },
        { id: "label", component: "Text", text: "Book FB205" },
      ],
    }

    return { outputs: { offers: { date } }, view }
  }

  const choose = (id: string, card: ActionFollowup.Card, date: string) =>
    toolPart(id, "show_action_result", "completed", {}, {
      metadata: { actionResultSelection: {
        id: card.callID,
        types: { offers: "offer-list" },
        renderer: { widget: "offers", type: "offer-list" },
        origin: { messageID: card.messageID, callID: card.callID, followup: true },
        result: offer(date),
      } },
    })

  const decode = Schema.decodeUnknownSync(Schema.Struct({ input: ActionFollowup.Card }))
  const runs: unknown[] = []
  const secondUser = "msg_user_neighbor"

  const widgetChunk = /\/action-a2ui-widget(?:-[^/]+\.js|\.tsx)(?:\?|$)/
  const loading = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route(widgetChunk, async (route) => {
    loading.resolve()
    await release.promise
    await route.continue()
  })

  try {
    await setupTimeline(page, {
      flags: { action_ui: true },
      messages: [
        userMessage(),
        assistantMessage([choose("prt_original_result", selected, firstDate)]),
        userMessage(undefined, { id: secondUser, created: 1700000003000 }),
        assistantMessage([choose("prt_neighbor_result", neighbor, neighborDate)], {
          id: "msg_show_neighbor", parentID: secondUser, created: 1700000004000,
        }),
      ],
      actionFollowup: (method, body): JsonValue => {
        if (method === "run") runs.push(body)

        if (decode(body).input.callID === selected.callID) {
          return runs.length
            ? { revision: "saved-booking", status: "completed", operations: [], output: receiptData }
            : {
              revision: selected.callID,
              status: "completed",
              operations: [{ id: "book-from-controls", label: "Confirm first offer" }],
              output: offer(firstDate),
            }
        }

        return {
          revision: neighbor.callID,
          status: "completed",
          operations: [{ id: "book-second", label: "Book FB205" }],
          output: offer(neighborDate),
        }
      },
    })
    await loading.promise
    const first = page.locator('[data-timeline-part-id="prt_original_result"]')
    const second = page.locator('[data-timeline-part-id="prt_neighbor_result"]')
    await expect(first.getByText("Action in progress…", { exact: true })).toBeVisible()
    await expect(second.getByText("Action in progress…", { exact: true })).toBeVisible()
    await first.getByRole("button", { name: "Confirm first offer", exact: true }).click()

    const details = first.locator("details")
    await details.getByText("Output details", { exact: true }).click()
    await expect(details.locator("pre")).toContainText("SIM-SAVED")
  } finally {
    release.resolve()
  }

  const receipt = page.locator('[data-timeline-part-id="prt_original_result"]').getByText("预订号 SIM-SAVED", { exact: true })
  const next = page.locator('[data-timeline-part-id="prt_neighbor_result"]').getByRole("region", { name: "Flight quote" })
  await expect(receipt).toBeVisible()
  await expect(next.getByText(neighborDate, { exact: true })).toBeVisible()
  await expect(next.getByRole("button", { name: "Book FB205", exact: true })).toBeEnabled()

  await page.unroute(widgetChunk)
  await page.reload()
  await expect(receipt).toBeVisible()
  await expect(next.getByText(neighborDate, { exact: true })).toBeVisible()
  await expect(next.getByRole("button", { name: "Book FB205", exact: true })).toBeEnabled()
  expect(runs).toEqual([{ input: { card: selected, revision: selected.callID, operation: "book-from-controls" } }])
})
