import type { JsonValue } from "@opencode/client/promise"
import { expect, test } from "@playwright/test"
import { a2uiReceipt, assistantMessage, partUpdated, sessionID, setupTimeline, toolPart, userMessage } from "../utils/timeline"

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

test("restores a flight card saved with legacy metadata after reload", async ({ page }) => {
  const trip = { originCity: "杭州", destinationCity: "成都", dateOfTravel: "2026-12-06" }

  await setupTimeline(page, {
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
      ]),
    ],
  })

  const card = page.getByRole("region", { name: "Flight results", exact: true })
  await expect(card).toContainText("杭州 → 成都")
  await page.reload()
  const flight = card.getByRole("article").filter({ hasText: "CA 1741" })
  await expect(flight).toContainText("杭州 → 成都")
  await expect(flight).toContainText("2026-12-06")
  await expect(flight).toContainText("¥570")
  await expect(card.getByRole("button")).toHaveCount(0)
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

test("runs an HXL offer operation and replays its A2UI receipt", async ({ page }) => {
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
  const receipt = a2uiReceipt("SIM-RECEIPT-B")
  await setupTimeline(page, {
    flags: { action_ui: true },
    messages: [userMessage(), assistantMessage([toolPart("prt_selected", "read_result", "completed", {}, {
      metadata: { actionResultSelection: {
        id: "saved", types: { offers: "offer-list" }, renderer: { widget: "offers", type: "offer-list" },
        origin: { messageID: card.messageID, callID: card.callID, followup: true }, result,
      } },
    })])],
    actionFollowup: (method, body) => {
      if (method === "run") runs.push(body)

      return runs.length
        ? { revision: "receipt-1", status: "completed", operations: [], output: receipt }
        : { revision: "updated-offers", status: "completed", operations: [
          { id: "reserve-B", label: "Reserve second" }, { id: "edit", label: "Change date" },
        ], output: result }
    },
  })
  const offers = page.getByRole("region", { name: "Available offers" })
  await expect(offers.getByRole("button", { name: "Choose reserve-A" })).toBeDisabled()
  await expect(page.getByRole("button", { name: "Change date" })).toBeEnabled()
  await expect(page.getByRole("button", { name: "Reserve second" })).toHaveCount(0)
  await offers.getByRole("button", { name: "Choose reserve-B" }).click()
  const saved = page.getByRole("region", { name: "Receipt" })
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
        event: { name: "book-second", context: { offerId: "not the saved offer" } },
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

  await afternoon.press("Enter")
  const pending = slot.getByText("The outcome of this Action could not be confirmed.", { exact: true })
  await expect(pending).toBeVisible()
  await expect(offers).toHaveCount(0)
  await page.reload()
  await expect(pending).toBeVisible()
  await expect(slot.getByText("模拟预订成功", { exact: true })).toHaveCount(0)
  expect(runs).toEqual([{ input: { card, revision: "quoted-2", operation: "book-second" } }])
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
