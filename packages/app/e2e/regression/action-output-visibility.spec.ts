import { expect, test } from "@playwright/test"
import type { SessionMessageInfo } from "@opencode/client/promise"
import { ActionOutput, CustomerReviews, FlightAction } from "@opencode/flight-action"
import { Schema } from "effect"
import loanDate from "../../../../examples/loan-input-card/uiWidgets/loanDate/loanDate.json" with { type: "json" }
import { assistantMessage, chooseUserMessageAction, directory, inboxDelivered, inboxEnqueued, openUserMessageMenu, partUpdated, sessionID, setupTimeline, toolPart, userID, userMessage, userText, type EventPayload } from "../utils/timeline"

test("recovers a failed presentation in place and restores it on reload", async ({ page }) => {
  const source = { sessionID, messageID: "msg_input_card", callID: "lookup" }

  const card = (name: string, label: string, value: string) => ({
    name,
    resultId: "result_" + name,
    view: {
      id: name,
      label,
      format: "a2ui",
      version: "1.0",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      attributes: { value },
      body: [{ id: "root", component: "Text", text: { "@path": "/value" } }],
    },
  })

  const items = card("items", "Loan items", "Ceramics")
  const fees = card("fees", "Loan fees", "480 CNY")

  const result: SessionMessageInfo = {
    id: "msg_saved_presentations",
    type: "system",
    text: "",
    time: { created: 1700000001000 },
    metadata: { actionInteraction: {
      kind: "result", source, card: { ...source, messageID: "msg_saved_presentations", callID: "submitted" },
      revision: "lookup", attemptID: "submitted", status: "completed",
      output: { outputs: {}, presentations: [
        { name: items.name, resultId: items.resultId, diagnostic: { stage: "renderer", path: "widgets.items.bindings.value" } },
        fees,
      ] },
    } },
  }

  let restored = false
  const recoveries: Schema.Json[] = []

  await setupTimeline(page, {
    sessionMessages: [userMessage(), result],
    flags: { action_ui: true },
    actionPresentation(method, body) {
      if (method === "recover") {
        recoveries.push(body)
        restored = true
      }

      return restored ? items.view : null
    },
    actionFollowup: () => ({ revision: "submitted", status: "completed", operations: [] }),
  })
  const row = page.locator("#message-msg_saved_presentations")
  const cards = row.getByRole("region", { name: /Loan (items|fees)/ })

  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toContainText("480 CNY")
  await expect(row.getByRole("status")).toContainText("items · widgets.items.bindings.value")
  await row.getByRole("button", { name: "Retry display" }).click()
  await expect(cards).toHaveCount(2)
  await expect(cards.first()).toContainText("Ceramics")
  await expect(cards.last()).toContainText("480 CNY")
  await page.reload()
  await expect(cards).toHaveCount(2)
  await expect(cards.first()).toContainText("Ceramics")
  await expect(cards.last()).toContainText("480 CNY")
  expect(recoveries).toEqual([{ input: {
    card: { sessionID, messageID: "msg_saved_presentations", callID: "submitted" },
    resultId: items.resultId,
  } }])
})

test("limits Action details, invalid Widget fallback, and replay to the user projection", async ({ page }) => {
  const name = FlightAction.definition.name
  const trip = { originCity: "杭州", destinationCity: "成都", dateOfTravel: "2026-12-05" }
  const results = { ...FlightAction.simulate(trip), originCity: "BOTH_4A" }

  const policies = {
    results: { is_displayable: true, filter_from_agent: false },
    notice: { is_displayable: true, filter_from_agent: true },
    model: { is_displayable: false, filter_from_agent: false },
    hidden: { is_displayable: false, filter_from_agent: true },
    defaulted: {},
  }

  const values = {
    results,
    notice: { detail: "USER_4B" },
    model: { detail: "MODEL_4C" },
    hidden: "NEITHER_4D",
    defaulted: "DEFAULT_4E",
  }

  const good = ActionOutput.result(ActionOutput.project(policies, values), FlightAction.widget)

  const broken = ActionOutput.result(
    ActionOutput.project(policies, { notice: values.notice, model: values.model }),
    FlightAction.widget,
  )

  const invalid = ActionOutput.result(
    ActionOutput.project(policies, {
      ...values,
      results: { ...results, flights: [{ ...results.flights[0], fare: "REJECTED_4H" }] },
    }),
    FlightAction.widget,
  )

  const empty = ActionOutput.result(ActionOutput.project({ model: {} }, { model: "EMPTY_MODEL_4F" }), FlightAction.widget)

  const part = (id: string, output: typeof good) =>
    toolPart(id, name, "completed", trip, { output: output.content, metadata: output.metadata })

  await setupTimeline(page, {
    messages: [
      userMessage(),
      assistantMessage([
        part("prt_visibility", good),
        part("prt_broken_widget", broken),
        part("prt_rejected_output", invalid),
        part("prt_empty_ui", empty),
        toolPart("prt_failed_action", name, "error", trip, { error: "RAW_FAILURE_4G" }),
      ]),
    ],
  })
  const healthy = page.locator('[data-timeline-part-id="prt_visibility"]')
  const fallback = page.locator('[data-timeline-part-id="prt_broken_widget"]')

  const assertHidden = async () => {
    for (const marker of ["MODEL_4C", "NEITHER_4D", "DEFAULT_4E", "EMPTY_MODEL_4F", "RAW_FAILURE_4G", "REJECTED_4H"]) {
      await expect(page.getByText(marker, { exact: false })).toHaveCount(0)
    }
  }

  await expect(healthy.getByRole("region", { name: "Flight results" })).toContainText("BOTH_4A")
  await healthy.getByText("Output details", { exact: true }).click()
  await expect(healthy.locator("pre")).toBeVisible()
  await expect(healthy.locator("pre")).toHaveText(JSON.stringify({ results, notice: values.notice }, null, 2))
  await expect(fallback).toContainText(FlightAction.widget + " · $.outputs.results")
  await expect(fallback.locator("pre")).toContainText("USER_4B")
  const rejected = page.locator('[data-timeline-part-id="prt_rejected_output"]')
  await expect(rejected).toContainText(FlightAction.widget + " · $.outputs.results.flights.0.fare")
  await expect(rejected.locator("pre")).toContainText("USER_4B")
  await expect(rejected.locator("pre")).not.toContainText("REJECTED_4H")
  await expect(page.locator('[data-timeline-part-id="prt_empty_ui"]')).toHaveText("Action completed")
  await expect(page.locator('[data-timeline-part-id="prt_failed_action"]')).toHaveText("Action failed or was cancelled")
  await assertHidden()

  await page.reload()
  await expect(healthy.getByRole("region", { name: "Flight results" })).toContainText("BOTH_4A")
  await healthy.getByText("Output details", { exact: true }).click()
  await expect(healthy.locator("pre")).toContainText("USER_4B")
  await assertHidden()
})

test("renders original Pronto reviews and shows diagnostics for invalid direct outputs", async ({ page }) => {
  const reviews = CustomerReviews.sample(false)

  const invalid = (outputs: Parameters<typeof ActionOutput.result>[0]["user"]) =>
    ActionOutput.result({ user: outputs, model: {} }, CustomerReviews.widget)

  const part = (key: string, output: ReturnType<typeof CustomerReviews.run>) =>
    toolPart("prt_reviews_" + key, CustomerReviews.name, "completed", {}, {
      output: output.content,
      metadata: output.metadata,
    })

  await setupTimeline(page, {
    viewport: { width: 390, height: 844 },
    messages: [
      userMessage(),
      assistantMessage([
        part("sample", CustomerReviews.run({})),
        part("empty", CustomerReviews.run({ empty: true })),
        part("missing", invalid({ reviews: { reviewCount: reviews.reviewCount, averageRating: reviews.averageRating } })),
        part(
          "wrong_type",
          invalid({
            reviews: { ...reviews, items: [{ ...reviews.items[0], rating: "REJECTED_RATING" }] },
            notice: "VALID_REVIEW_NOTICE",
          }),
        ),
      ]),
    ],
  })

  const output = (key: string) => page.locator(`[data-timeline-part-id="prt_reviews_${key}"]`)
  const sample = output("sample").getByRole("region", { name: "Customer reviews" })
  await expect(sample.getByRole("heading", { name: "Customer Reviews", exact: true })).toBeVisible()
  await expect(sample).toContainText("Average: 4.5/5 (2 reviews)")
  const rows = sample.getByRole("article")
  await expect(rows).toHaveCount(2)

  for (const [index, item] of reviews.items.entries()) {
    const row = rows.nth(index)
    await expect(row.getByRole("heading", { name: item.customerName })).toBeVisible()
    await expect(row.getByRole("img", { name: "Rating" })).toBeVisible()

    for (const text of [item.orderDate, `${item.rating}/5`, item.comments]) {
      await expect(row.getByText(text, { exact: true })).toBeVisible()
    }
  }

  const empty = output("empty").getByRole("region", { name: "Customer reviews" })
  await expect(empty.getByRole("heading", { name: "Customer Reviews", exact: true })).toBeVisible()
  await expect(empty).toContainText("Average: 0/5 (0 reviews)")
  await expect(empty.getByRole("article")).toHaveCount(0)
  await expect(output("missing")).toContainText(CustomerReviews.widget + " · $.outputs.reviews.items")
  await expect(output("missing").locator("pre")).toHaveCount(0)

  const badRating = output("wrong_type")
  await expect(badRating).toContainText(CustomerReviews.widget + " · $.outputs.reviews.items.0.rating")
  await expect(badRating.locator("pre")).toContainText("VALID_REVIEW_NOTICE")
  await expect(badRating).not.toContainText("REJECTED_RATING")
})

test("keeps a valid empty Pronto MCP card distinct from failed Invocable results", async ({ page }) => {
  const mcpTool = "pronto_getCustomerReviews"
  const success = CustomerReviews.run({ empty: true })

  const failure = (id: string, stage: ActionOutput.Diagnostic["stage"], path: string) =>
    toolPart(id, mcpTool, "error", {}, {
      error: "Private server response",
      metadata: { actionDiagnostic: { stage, path }, actionOutput: { outputs: {} } },
    })

  await setupTimeline(page, {
    messages: [userMessage(), assistantMessage([
      toolPart("prt_reviews_mcp_empty", mcpTool, "completed", {}, { output: success.content, metadata: success.metadata }),
      failure("prt_reviews_mcp_failed", "actionResult", "$.structuredContent.outputValues.isSuccess"),
      failure("prt_reviews_mcp_invalid", "actionSchema", "$.structuredContent.outputValues.reviews"),
    ])],
  })

  const card = page.getByRole("region", { name: "Customer reviews" })
  await expect(card).toHaveCount(1)
  await expect(card.getByRole("heading", { name: "Customer Reviews" })).toBeVisible()
  await expect(card).toContainText("Average: 0/5 (0 reviews)")
  await expect(card.getByRole("article")).toHaveCount(0)
  await expect(page.getByRole("alert").filter({ hasText: "The Action reported a failure" }))
    .toContainText("$.structuredContent.outputValues.isSuccess")
  await expect(page.getByRole("alert").filter({ hasText: "did not match the Action output contract" }))
    .toContainText("$.structuredContent.outputValues.reviews")
  await expect(page.getByText("Private server response")).toHaveCount(0)
})

test("renders an extension's declarative Action result using existing tiles", async ({ page }) => {
  const output = {
    outputs: { receipt: { reference: "SAMPLE-22" } },
    view: {
      id: "sample/result",
      label: "Sample result",
      body: {
        definition: "tile/widget",
        children: [{ definition: "tile/text", attributes: { text: "Sample {!$attrs.receipt.reference}", variant: "h2" } }],
      },
    },
  }

  await setupTimeline(page, {
    messages: [
      userMessage(),
      assistantMessage([
        toolPart("prt_extension_action", "read_sample_reference", "completed", {}, {
          output: "MODEL_ONLY_FIXTURE",
          metadata: { actionOutput: output },
        }),
      ]),
    ],
  })
  const card = page.getByRole("region", { name: "Sample result", exact: true })
  await expect(card).toHaveCount(1)
  await expect(card.getByRole("heading", { name: "Sample SAMPLE-22", exact: true })).toBeVisible()
  await expect(page.getByText("MODEL_ONLY_FIXTURE")).toHaveCount(0)
})

test("renders saved automatic A2UI records in order and restores them on reload", async ({ page }) => {
  const part = (batch: string, labels: readonly string[], result = batch) => {
    const records = labels.map((caption) => ({ id: caption, attributes: { caption } }))

    return toolPart(`prt_collection_${batch}`, `read_${batch}`, "completed", {}, {
      output: "MODEL-ONLY-QUOTE",
      metadata: {
        actionResult: { id: `result_${result}`, types: { quotes: "quotes" }, automatic: true },
        actionOutput: {
          outputs: { quotes: [...labels] },
          view: {
            id: "sample/quote",
            label: "Quote",
            format: "a2ui",
            version: "1.0",
            catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
            records,
            body: [{ id: "root", component: "Text", text: { "@path": "/caption" } }],
          },
        },
      },
    })
  }

  const original = ["QUOTE-3", "QUOTE-1", "QUOTE-2"]

  const timeline = await setupTimeline(page, {
    flags: { action_ui: true },
    messages: [
      userMessage(),
      assistantMessage([part("empty", []), part("quotes", original), part("partner", ["PARTNER-8"])]),
    ],
  })

  const cards = page.getByRole("region", { name: "Quote", exact: true })
  const ordered = [...original, "PARTNER-8"]

  await expect(cards).toHaveText(ordered)
  await expect(page.locator('[data-timeline-part-id="prt_collection_empty"]').getByRole("status")).toHaveText("No list items")
  await expect(page.getByText("MODEL-ONLY-QUOTE", { exact: true })).toHaveCount(0)

  const removed = cards.and(page.locator('[data-record-id="QUOTE-1"]'))

  const surface = await removed.locator("a2ui-surface").evaluateHandle((element) => {
    // SAFETY: The A2UI element has already rendered the record and exposes its initialized Surface.
    return (element as HTMLElement & {
      surface: { disposed: boolean; dataModel: { set(path: string, value: string): void } }
    }).surface
  })

  await surface.evaluate((value) => value.dataModel.set("/caption", "UPDATED QUOTE"))
  await expect(cards).toHaveText(["QUOTE-3", "UPDATED QUOTE", "QUOTE-2", "PARTNER-8"])

  const replacement = (labels: readonly string[], delivery: string) =>
    partUpdated(part(delivery, labels, "quotes")).flatMap<EventPayload>((event) => {
      if (event.type === "session.tool.called")
        return [{ ...event, data: { ...event.data, id: "prt_collection_quotes" } }]

      if (event.type === "session.tool.success")
        return [{ ...event, data: { ...event.data, id: "prt_collection_quotes" } }]

      return []
    })

  await timeline.send(replacement(original, "duplicate").filter((event) => event.type === "session.tool.success"))
  await expect(cards).toHaveText(["QUOTE-3", "UPDATED QUOTE", "QUOTE-2", "PARTNER-8"])

  await timeline.send(replacement(["QUOTE-3", "QUOTE-2"], "revision"))
  await expect(removed).toHaveCount(0)
  expect(await surface.evaluate((value) => value.disposed)).toBe(true)
  await surface.evaluate((value) => value.dataModel.set("/caption", "STALE QUOTE"))
  await surface.dispose()
  await expect(cards).toHaveText(["QUOTE-3", "QUOTE-2", "PARTNER-8"])

  await page.reload()
  await expect(cards).toHaveText(ordered)
})

function savedCard(key: string, caption: string, extra: Record<string, string> = {}) {
  const widget = `sample/${key}`

  return {
    id: `result_${key}`,
    types: { summary: "sample.summary" },
    renderer: { type: "sample.summary", widget, output: "summary" },
    origin: { messageID: "msg_source", callID: "prt_source", followup: false },
    result: {
      outputs: { summary: { caption }, ...extra },
      view: {
        id: widget,
        label: `Sample ${key}`,
        format: "a2ui",
        version: "1.0",
        catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
        attributes: { caption },
        body: [{ id: "root", component: "Text", text: { "@path": "/caption" } }],
      },
    },
  }
}

for (const order of [["overview", "status"], ["status", "overview"], ["status"]] as const) {
  test(`renders the selected A2UI batch in order ${order.join(" then ")}`, async ({ page }, info) => {
    const captions = { overview: "OVERVIEW-22", status: "STATUS-77" }
    const chosen = order.map((key) => ({ ...savedCard(key, captions[key]), choice: true }))
    const expected = order.map((key) => captions[key])

    await setupTimeline(page, {
      flags: { action_ui: true },
      locale: "zh",
      messages: [userMessage(), assistantMessage([toolPart("prt_show_batch", "show_action_result", "completed", {
        resultIds: chosen.map((selection) => selection.id),
      }, { metadata: { actionResultSelections: chosen } })])],
    })

    const part = page.locator('[data-timeline-part-id="prt_show_batch"]')
    const cards = part.getByRole("region", { name: /^Sample / })
    await expect(cards).toHaveText(expected)
    await expect(part.locator("details, pre")).toHaveCount(0)
    await expect(part).not.toContainText("Output details")
    await part.screenshot({ path: info.outputPath("selected-cards.png") })

    if (order[0] !== "overview") return
    const overview = part.getByRole("region", { name: "Sample overview", exact: true })

    await overview.locator("a2ui-surface").evaluate((element) => {
      // SAFETY: The A2UI element rendered the caption above and exposes its initialized DataModel.
      const surface = (element as HTMLElement & {
        surface: { dataModel: { set(path: string, value: string): void } }
      }).surface

      surface.dataModel.set("/caption", "OVERVIEW-23")
    })
    await expect(cards).toHaveText(["OVERVIEW-23", "STATUS-77"])
    await page.reload()
    await expect(cards).toHaveText(expected)
  })
}

test("keeps only additional public outputs in legacy selected card details", async ({ page }) => {
  const extra = { notice: "PUBLIC-NOTICE" }
  const only = savedCard("overview", "OVERVIEW-22")
  const more = savedCard("status", "STATUS-77", extra)

  await setupTimeline(page, {
    flags: { action_ui: true },
    messages: [userMessage(), assistantMessage([only, more].map((selection) =>
      toolPart("prt_" + selection.id, "show_action_result", "completed", { resultId: selection.id }, {
        output: "MODEL-ONLY",
        metadata: { actionResultSelection: selection },
      }),
    ))],
  })
  const overview = page.locator('[data-timeline-part-id="prt_result_overview"]')
  const status = page.locator('[data-timeline-part-id="prt_result_status"]')
  await expect(overview.getByRole("region", { name: "Sample overview" })).toHaveText("OVERVIEW-22")
  await expect(status.getByRole("region", { name: "Sample status" })).toHaveText("STATUS-77")
  await status.getByText("Output details", { exact: true }).click()
  await expect(status.locator("pre")).toBeVisible()
  await expect(status.locator("pre")).toHaveText(JSON.stringify(extra, null, 2))
  await expect(overview.locator("details, pre")).toHaveCount(0)
})

test("keeps an extension Action's empty result, rendered fallback, and execution failure distinct on replay", async ({
  page,
}) => {
  const name = "inspect_archive_batch"
  const hidden = "MODEL_ONLY_ARCHIVE"

  const part = (key: string) => page.locator(`[data-timeline-part-id="prt_archive_${key}"]`)
  const view = {
    id: "archive/detail",
    label: "Archive detail",
    body: { definition: "tile/text", attributes: { text: 42 } },
  }

  await setupTimeline(page, {
    messages: [userMessage(), assistantMessage([
      toolPart("prt_archive_empty", name, "completed", {}, {
        metadata: { actionOutput: { outputs: { entries: [], total: 0 } } },
      }),
      toolPart("prt_archive_fallback", name, "completed", {}, {
        output: hidden,
        metadata: { actionOutput: { outputs: { entries: ["ARCHIVE_FALLBACK"] }, view } },
      }),
      toolPart("prt_archive_renderer", name, "completed", {}, {
        output: hidden,
        metadata: {
          actionOutput: { outputs: { entries: ["ARCHIVE_RENDERER"] } },
          actionDiagnostic: { stage: "renderer", path: "renderers.archive/missing" },
        },
      }),
      toolPart("prt_archive_failure", name, "error", {}, {
        error: hidden,
        metadata: { actionDiagnostic: { stage: "actionResult", path: "target" } },
      }),
      toolPart("prt_archive_selection", "show_action_result", "error", { resultIds: ["result_archive"] }, {
        error: hidden,
        metadata: {
          actionDiagnostic: { stage: "renderer", path: "renderers.archive/missing" },
          actionOutput: { outputs: { notice: "PUBLIC-ARCHIVE" } },
        },
      }),
    ])],
  })

  async function assertResults() {
    await expect(part("empty").getByRole("status")).toHaveText("No list items")
    await expect(part("fallback").getByRole("status"))
      .toHaveText("Widget output could not be displayed (archive/detail · $.attributes.text).")
    await expect(part("fallback").locator("pre")).toHaveText(JSON.stringify({ entries: ["ARCHIVE_FALLBACK"] }, null, 2))
    await expect(part("renderer").getByRole("status"))
      .toHaveText("The Action renderer could not be loaded (renderers.archive/missing).")
    await expect(part("renderer").locator("pre")).toHaveText(JSON.stringify({ entries: ["ARCHIVE_RENDERER"] }, null, 2))
    await expect(part("failure").getByRole("alert")).toHaveText("The Action reported a failure (target).")
    await expect(part("failure").locator("pre")).toHaveCount(0)
    await expect(part("selection").getByRole("alert"))
      .toHaveText("The Action renderer could not be loaded (renderers.archive/missing).")
    await expect(part("selection").locator("pre")).toBeVisible()
    await expect(part("selection").locator("pre")).toHaveText(JSON.stringify({ notice: "PUBLIC-ARCHIVE" }, null, 2))
    await expect(page.getByText(hidden, { exact: false })).toHaveCount(0)
  }

  await assertResults()
  await page.reload()
  await assertResults()
})

for (const recorded of [false, true]) {
  test(recorded ? "restores a selected presentation after its source is recorded in history" : "shows a selected presentation without duplicate output details", async ({ page }) => {
    const source = { sessionID, messageID: "msg_saved_loan", callID: "prt_saved_loan" }
    const widget = "sample/loan-fees"
    const type = "sample-loan"
    const fee = "1700 CNY"
    const items = "UNSELECTED-ITEMS"
    const outputs = { loan: { fee, items } }
    const resultId = "result_fee"

    const history = {
      type: "system" as const, id: "msg_loan_history", text: "", time: { created: 1700000001100 },
      metadata: {
        actionInteraction: {
          kind: "result", source, card: source, revision: source.callID, attemptID: source.callID,
          status: "completed", label: "Saved loan", output: { outputs },
        },
      },
    }

    await setupTimeline(page, {
      flags: { action_ui: true },
      sessionMessages: [
        userMessage(),
        assistantMessage([toolPart(source.callID, "loan_search", "completed", {}, {
          metadata: { actionResult: { id: "result_loan", types: { loan: type } }, actionOutput: { outputs } },
        })], { id: source.messageID }),
        ...(recorded ? [history] : []),
        userMessage(undefined, { id: "msg_choose_loan_fee", created: 1700000001200 }),
        assistantMessage([toolPart("prt_loan_fee", "show_action_result", "completed", { resultId }, {
          metadata: { actionResultSelection: {
            id: resultId,
            choice: true,
            types: { loan: type },
            renderer: { type, widget, output: "loan" },
            origin: { messageID: source.messageID, callID: source.callID, followup: false },
            result: { outputs, view: {
              id: widget, label: "Loan fees", format: "a2ui", version: "1.0",
              catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
              body: [{ id: "root", component: "Text", text: { "@path": "/total" } }],
              attributes: { total: fee },
            } },
          } },
        })], { id: "msg_shown_loan_fee", created: 1700000001300 }),
      ],
    })
    const card = page.getByRole("region", { name: "Loan fees", exact: true })
    const details = page.locator('[data-timeline-part-id="prt_loan_fee"]')

    if (recorded) await expect(page.getByRole("region", { name: "Saved loan", exact: true })).toBeVisible()
    await expect(card).toHaveText(fee)
    await expect(details.locator("details, pre")).toHaveCount(0)
    await expect(details).not.toContainText(items)

    if (recorded) {
      await page.reload()
      await expect(card).toHaveText(fee)
    }
  })
}

test("reuses the loan date card for consecutive queries and restores the last submission", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const template = Schema.decodeUnknownSync(Schema.JsonObject)(loanDate)
  const callID = "prt_loan_date"

  const tool = assistantMessage([toolPart(callID, "loan_search", "completed", {}, {
    metadata: {
      actionOutput: { outputs: {}, view: { ...template, id: "loanDate", label: "Loan date", attributes: { reference: "EX-17" } } },
      actionInputCard: {
        action: "loan_search", provider: "museum", location: { directory }, promptID: userID,
        fields: ["date"], event: { name: "submitDate", component: "submit" }, revision: "revision",
      },
    },
  })])

  const history: SessionMessageInfo[] = [userMessage(), tool]
  const submissions: string[] = []
  const dates: string[] = []
  const release = Promise.withResolvers<void>()
  const business: string[] = []

  page.on("request", (request) => {
    const path = new URL(request.url()).pathname

    if (request.method() !== "POST" || path === "/api/rpc/opencode.goal/get") return

    if (/^\/api\/(?:rpc\/|(?:experimental\/)?mcp\/|session\/[^/]+\/(?:generate|prompt)$)/.test(path)) business.push(path)
  })

  const timeline = await setupTimeline(page, {
    flags: { action_ui: true },
    pageMessages: (id) => ({ items: id === sessionID ? history : [] }),
    onInputCardSubmit: async (input) => {
      expect(input.card).toEqual({ sessionID, messageID: tool.id, callID })
      const date = Schema.decodeUnknownSync(Schema.String)(input.action.context.date)
      dates.push(date)
      submissions.push(input.submissionID)

      if (dates.length === 1) await release.promise
      const created = 1700000002000 + dates.length * 1000

      const message = {
        ...userMessage([userText("Continue the original request for loan_search.")], { id: input.submissionID, created }),
        metadata: { actionInteraction: {
          kind: "submit", source: input.card, revision: input.revision, attemptID: input.submissionID,
          label: "Loan date", known: { reference: "EX-17" }, knownLabels: { reference: "申请编号" },
          submitted: { date }, details: ["借展日期: " + date],
        } },
      }

      history.push(message, assistantMessage([{ id: "prt_result_" + dates.length, type: "text", text: "Loan fee query result for " + date }], {
        id: "msg_result_" + dates.length, parentID: input.submissionID, created: created + 1,
      }))
      await timeline.send([
        inboxEnqueued({ sessionID, inboxID: message.id, item: {
          type: "user", delivery: "steer", payload: { text: message.text, metadata: message.metadata },
        } }),
        inboxDelivered({ sessionID, inboxID: message.id }),
      ])

      return { messageID: input.submissionID }
    },
  })

  const card = page.getByRole("region", { name: "Loan date" })
  const submit = card.getByRole("button", { name: "查询借展", exact: true })
  const date = card.locator('input[type="date"]')
  await expect(date).toHaveValue("")
  await expect(submit).toBeDisabled()
  await expect(card.getByRole("button")).toHaveCount(1)

  expect(business).toEqual([])
  const first = "2026-12-18"
  const second = "2026-12-21"
  const receipt = (id: string) => page.locator(`#message-${id} [data-slot="user-message-text"]`)
  const expected = (date: string) => new RegExp(`^申请编号[:：]\\s*EX-17\\s*·\\s*借展日期[:：]\\s*${date}$`)
  await date.fill(first)
  await expect(submit).toBeEnabled()
  await submit.dblclick()
  await expect.poll(() => dates.slice()).toEqual([first])
  await expect(submit).toBeDisabled()
  release.resolve()
  await expect(receipt(submissions[0]!)).toHaveText(expected(first))
  await date.fill(second)
  await expect(submit).toBeEnabled()
  await expect(card.getByRole("button")).toHaveCount(1)

  const accepted = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/rpc/opencode.action-input-card/submit" && response.ok(),
  )

  await submit.click()
  await accepted
  await expect(submit).toBeDisabled()
  expect(dates).toEqual([first, second])
  expect(new Set(submissions).size).toBe(2)
  const both = receipt(submissions[0]!).or(receipt(submissions[1]!))
  await expect(both).toHaveText([expected(first), expected(second)])
  await page.reload()
  await expect(date).toHaveValue(second)
  await expect(submit).toBeDisabled()

  await expect(both).toHaveText([expected(first), expected(second)])

  for (const value of dates) {
    await expect(page.getByText("Loan fee query result for " + value, { exact: true })).toBeVisible()
  }

  await card.scrollIntoViewIfNeeded()
  await page.screenshot({ path: info.outputPath("reusable-loan-date.png") })
  await date.fill("2026-12-22")
  await expect(submit).toBeEnabled()
  await date.fill(second)
  await expect(submit).toBeDisabled()
  const parent = page.url()
  const older = page.locator("#message-" + submissions[0])
  const visible = await receipt(submissions[0]!).innerText()
  await chooseUserMessageAction(page, older, "Copy message")
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(visible)

  const fork = page.waitForRequest((request) =>
    request.method() === "POST" && new URL(request.url()).pathname === `/api/session/${sessionID}/fork`,
  )

  await chooseUserMessageAction(page, older, "Fork from here")
  expect((await fork).postDataJSON()).toMatchObject({ before: submissions[0] })
  await expect(page).toHaveURL(new RegExp(`${sessionID}_fork$`))
  await expect(page.locator('[data-component="composer-editor"]')).toHaveText(visible)
  await page.goto(parent)
  await expect(date).toHaveValue(second)
  await expect(both).toHaveText([expected(first), expected(second)])
  expect(business).toEqual(Array(2).fill("/api/rpc/opencode.action-input-card/submit"))
})

test("copies and forks a historical date submission from its native message menu", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const original = userMessage([userText("Show the loan fees")])
  const source = assistantMessage()
  const raw = 'Continue the original request below using the submitted inputs for loan_search.\n\nShow the loan fees\n\nInputs: {"reference":"EX-17","date":"2026-12-18"}'

  const submission = {
    ...userMessage([userText(raw)], { id: "msg_1002_submission", created: 1700000002000 }),
    metadata: { actionInteraction: {
      kind: "submit", source: { sessionID, messageID: source.id, callID: "prt_loan_date" },
      revision: "revision", attemptID: "msg_1002_submission", label: "Loan date",
      known: { reference: "EX-17" }, details: ["Date: 2026-12-18"],
    } },
  }

  const later = userMessage([userText("Keep this later message in the parent")], {
    id: "msg_1003_later", created: 1700000003000,
  })

  const booking = {
    ...userMessage([userText("Continue the original request for partner_find_booking.")], { id: "msg_1004_booking", created: 1700000004000 }),
    metadata: { actionInteraction: {
      kind: "submit", source: { sessionID, messageID: source.id, callID: "prt_booking" },
      revision: "booking", attemptID: "msg_1004_booking", label: "Booking lookup",
      known: { reference: "PN-42" }, knownLabels: { reference: "预订号" },
      submitted: { date: "2027-01-12" }, details: ["查询日期: 2027-01-12"],
    } },
  }

  const history = [original, source, submission, later, booking]
  const writes: string[] = []
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname

    // The session header reads its goal through a POST RPC on every navigation.
    if (path === "/api/rpc/opencode.goal/get") return

    if (request.method() !== "GET" && /^\/api\/(?:rpc\/|mcp\/|session\/[^/]+\/(?:fork|prompt|revert|inbox)(?:\/|$))/.test(path))
      writes.push(request.method() + " " + path)
  })
  await setupTimeline(page, {
    flags: { action_ui: true },
    sessionMessages: history,
    pageMessages: (id) => ({ items: id === sessionID ? history : [original, source] }),
  })
  const parent = page.url()
  const row = page.locator("#message-" + submission.id)
  const plain = page.locator("#message-" + later.id)
  const editor = page.locator('[data-component="composer-editor"]')
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText())
  await chooseUserMessageAction(page, plain, "Copy message")
  await expect.poll(clipboard).toBe(later.text)
  const partner = page.locator("#message-" + booking.id)
  const partnerText = partner.locator('[data-slot="user-message-text"]')
  await expect(partnerText).toHaveText(/^预订号[:：]\s*PN-42\s*·\s*查询日期[:：]\s*2027-01-12$/)
  await chooseUserMessageAction(page, partner, "Copy message")
  const shown = await partnerText.innerText()
  await expect.poll(clipboard).toBe(shown)
  await editor.fill("Unsent parent draft")
  await expect(row.locator('[data-slot="user-message-text"]')).toHaveText("Loan date · EX-17 · Date: 2026-12-18")
  await row.screenshot({ path: info.outputPath("date-message.png") })
  const menu = await openUserMessageMenu(page, row)
  await expect(menu.getByRole("menuitem", { name: "Fork from here" })).toBeEnabled()
  await menu.screenshot({ path: info.outputPath("date-menu.png") })
  await page.screenshot({ path: info.outputPath("date-menu-viewport.png"), fullPage: false })
  await menu.getByRole("menuitem", { name: "Copy message" }).click()
  await expect.poll(clipboard).toContain("EX-17")
  const copied = await clipboard()
  expect(copied).toContain("2026-12-18")
  expect(copied).not.toMatch(/Continue the original request|Show the loan fees|Inputs:|loan_search/)
  await expect(row).toContainText(copied)
  await expect(row).not.toContainText("Continue the original request")

  const fork = page.waitForRequest((request) =>
    request.method() === "POST" && new URL(request.url()).pathname === `/api/session/${sessionID}/fork`,
  )

  await chooseUserMessageAction(page, row, "Fork from here")
  expect((await fork).postDataJSON()).toMatchObject({ before: submission.id })
  await expect(page).toHaveURL(new RegExp(`${sessionID}_fork$`))
  await expect(editor).toBeEditable()
  await expect(editor).toHaveText(copied)
  await editor.screenshot({ path: info.outputPath("date-fork-draft.png") })
  await editor.fill("Edited child draft")
  await page.goto(parent)
  await expect(editor).toHaveText("Unsent parent draft")
  await expect(row).toContainText("2026-12-18")
  await expect(plain).toContainText(later.text)
  expect(writes).toEqual([`POST /api/session/${sessionID}/fork`])
})
