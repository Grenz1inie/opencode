import { expect, test } from "bun:test"
import { DataContext, MessageProcessor } from "@a2ui/web_core"
import { basicCatalog } from "@a2ui/web_core/catalogs/basic/v1"
import { createRoot } from "solid-js"
import { bindInputFields, createInputCardSubmission } from "./action-input-submit"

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
    submission.restore("first", saved)
    let enabled = false
    const off = bindInputFields(new DataContext(surface, "/"), model, fields, { date: { "@path": "/form/day" } },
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
