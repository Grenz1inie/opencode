import { expect, test } from "bun:test"
import path from "node:path"

test.each([
  ["fees", "loanFees", "费用摘要", "loan.fees"],
  ["items", "loanItems", "可借清单", "loan.names"],
])("publishes the dated %s presentation", async (choice, widget, title, value) => {
  const action = Bun.YAML.parse(await Bun.file(path.join(import.meta.dir, "lookup.action.yaml")).text())
  const fields = ["reference", "date", "value"]

  expect(action).toMatchObject({
    outputs: { loan: { is_displayable: true, filter_from_agent: true } },
    presentations: { [choice]: { widget, output: "loan", bindings: { reference: "loan.reference", date: "loan.date", value } } },
  })

  const directory = path.join(import.meta.dir, "uiWidgets", widget)
  const schema = await Bun.file(path.join(directory, "schema.json")).json()
  expect(schema.title).toBe(title)
  expect(schema.properties.attributes.required).toEqual(expect.arrayContaining(fields))

  const template = await Bun.file(path.join(directory, widget + ".json")).json()
  expect(template).toMatchObject({
    format: "a2ui", version: "1.0",
    body: expect.arrayContaining(fields.map((field) =>
      expect.objectContaining({ component: "Text", text: { "@path": "/" + field } }))),
  })
})
