import { expect, test } from "bun:test"
import { DataContext, MessageProcessor } from "@a2ui/web_core"
import { basicCatalog } from "@a2ui/web_core/catalogs/basic/v1"
import { createRoot } from "solid-js"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionID } from "@opencode/schema/session-id"
import { WidgetResource } from "@opencode/schema/widget-resource"
import { Schema } from "effect"
import { bindInputFields, createInputCardSubmission } from "./action-input-submit"

test("keeps a template's SDK checks when decoding its submit button", () => {
  const checks = [{ condition: { "@path": "/allowed" }, message: "Choose an available day" }]

  const template = Schema.decodeUnknownSync(WidgetResource.A2uiTemplate)({
    format: "a2ui", version: "1.0", catalogId: basicCatalog.id,
    body: [{ id: "root", component: "Button", child: "label", "@checks": checks, action: { event: { name: "submit" } } },
      { id: "label", component: "Text", text: "Submit" }],
  })

  expect(template.body[0]).toMatchObject({ "@checks": checks })
})

test("restores an aliased SDK binding and enables only a changed nonempty value", () => {
  createRoot((dispose) => {
    const processor = new MessageProcessor([basicCatalog])
    processor.processMessages([{ version: "1.0", createSurface: {
      surfaceId: "date", catalogId: basicCatalog.id, dataModel: { reference: "EX-17" },
      components: [{ component: "Text", id: "root", text: "date" }],
    } }])
    const surface = processor.getSurface("date")!
    const model = surface.dataModel
    const submission = createInputCardSubmission(() => "failed")
    const fields = ["date"]
    const saved = { date: "2027-03-12" }
    submission.restore("first", saved, fields, {})
    let enabled = false

    const off = bindInputFields(new DataContext(surface, "/"), fields, { date: { "@path": "/form/day" } },
      saved, (key, value) => { enabled = submission.enabled({ [key]: value ?? null }, fields) })

    expect(model.get("/form/day")).toBe(saved.date)
    expect(enabled).toBe(false)
    model.set("/form/day", "2027-03-13")
    expect(enabled).toBe(true)
    model.set("/form/day", "")
    expect(enabled).toBe(false)
    model.set("/form/day", saved.date)
    expect(enabled).toBe(false)
    expect(model.get("/reference")).toBe("EX-17")
    off()
    processor.dispose()
    dispose()
  })
})

test("a receipt during a pending submit preserves the draft and compares fields in declaration order", async () => {
  await createRoot(async (dispose) => {
    const submission = createInputCardSubmission(() => "failed")
    const fields = ["date", "desk"]
    const original = { desk: "A", date: "2027-03-12" }
    expect(submission.restore("first", original, fields, {})).toBe(true)
    expect(submission.enabled({ date: original.date, desk: "A" }, fields)).toBe(false)
    const context = { date: "2027-03-13", desk: "A" }
    const draft = { ...context, date: "2027-03-14" }
    const received = Promise.withResolvers<SessionMessage.ID>()
    const acknowledged = Promise.withResolvers<{ messageID: SessionMessage.ID }>()

    const finished = submission.send({
      card: { sessionID: SessionID.create(), messageID: SessionMessage.ID.create(), callID: "card" },
      revision: "v1", version: "1.0", action: {
        name: "submit", surfaceId: "s", sourceComponentId: "b", timestamp: "", context,
      },
    }, ({ submissionID }) => {
      received.resolve(submissionID)

      return acknowledged.promise
    }, fields)

    const id = await received.promise
    expect(submission.restore(id, context, fields, draft)).toBe(false)
    expect(submission.enabled(draft, fields)).toBe(false)
    acknowledged.resolve({ messageID: id })
    await finished
    expect(submission.enabled(draft, fields)).toBe(true)
    expect(submission.enabled(context, fields)).toBe(false)
    expect(submission.restore("other", original, fields, draft)).toBe(false)
    dispose()
  })
})
