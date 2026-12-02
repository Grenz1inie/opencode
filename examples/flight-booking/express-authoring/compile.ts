import { ExpressFormat, SkillGenerator, validatePayload } from "@a2ui/agent"
import { ExpressionParser } from "@a2ui/web_core/expressions"
import path from "node:path"
import { Schema } from "../../../packages/core/node_modules/effect/dist/index.js"
import { BusinessWidget } from "../../../packages/core/src/plugin/business-widget"
import { WidgetResource } from "../../../packages/schema/src/widget-resource"
import { catalog } from "./catalog"

const format = new ExpressFormat([catalog], { version: "v1.0", allowedMessages: ["createSurface"] })
const decodeTemplate = Schema.decodeUnknownSync(WidgetResource.A2uiTemplate, { onExcessProperty: "error" })
const expressions = new ExpressionParser()

export function compileWidget(source: string, contract: string) {
  const checked = BusinessWidget.decodeContract(contract)
  if (checked._tag === "Failure") throw new Error(`schema.json: ${checked.failure.issue}`)
  const messages = format.createParser().compile(source, true)
  validatePayload([catalog], messages)
  const message = messages[0]
  if (messages.length !== 1 || !message || !("createSurface" in message) || !("components" in message.createSurface)) {
    throw new Error("A Widget must create exactly one v1.0 surface")
  }
  const surface = message.createSurface
  if (surface.dataModel !== undefined) throw new Error("Put sample data in the preview file")
  const widget = decodeTemplate({
    format: "a2ui",
    version: message.version,
    catalogId: surface.catalogId,
    body: surface.components,
  })
  const fields = checked.success.properties.attributes
  for (const component of widget.body) {
    if (component.component === "DateTimeInput") {
      validateBinding(component.value["@path"], fields, `${component.id}.value`)
      continue
    }
    if (component.component === "Button" && "event" in component.action) {
      for (const [name, value] of Object.entries(component.action.event.context ?? {})) {
        if (value && typeof value === "object" && "@path" in value && typeof value["@path"] === "string")
          validateBinding(value["@path"], fields, `${component.id}.action.event.context.${name}`)
      }
    }
    if (component.component !== "Text" || typeof component.text === "string") continue
    if ("@path" in component.text) {
      validateBinding(component.text["@path"], fields, `${component.id}.text`)
      continue
    }
    validateFormatString(component.text.args.value, fields, `${component.id}.text.args.value`)
  }
  return widget
}

function validateFormatString(value: string, fields: BusinessWidget.Field, location: string) {
  for (const expression of expressions.parse(value)) validateExpression(expression, fields, location)
}

function validateExpression(
  expression: ReturnType<ExpressionParser["parseExpression"]>,
  fields: BusinessWidget.Field,
  location: string,
) {
  if (!expression || typeof expression !== "object") return
  if ("path" in expression && typeof expression.path === "string") validateBinding(expression.path, fields, location)
  if (!("call" in expression)) return
  for (const [name, argument] of Object.entries(expression.args ?? {})) {
    // The renderer parses each formatString value as its own template.
    if (expression.call === "formatString" && name === "value" && typeof argument === "string") {
      validateFormatString(argument, fields, location)
      continue
    }
    validateExpression(argument, fields, location)
  }
}

function validateBinding(binding: string, fields: BusinessWidget.Field, location: string) {
  let field: BusinessWidget.Field | undefined = fields
  const segments = binding.split("/").filter(Boolean)
  for (const segment of segments) {
    const key = segment.replace(/~1/g, "/").replace(/~0/g, "~")
    if (field?.["lightning:type"] === "lightning__objectType" && Object.hasOwn(field.properties ?? {}, key)) {
      field = field.properties?.[key]
      continue
    }
    field = field?.["lightning:type"] === "lightning__listType" && /^(0|[1-9]\d*)$/.test(key) ? field.items : undefined
    if (!field) break
  }
  if (!field || !segments.length) throw new Error(`${location}: undeclared public field ${binding}`)
}

export async function publishWidget(source: string, directory: string) {
  const widget = compileWidget(
    await Bun.file(source).text(),
    await Bun.file(path.join(directory, "schema.json")).text(),
  )
  const output = path.join(directory, `${path.basename(directory)}.json`)
  await Bun.write(output, JSON.stringify(widget, null, 2) + "\n")
  return output
}

if (import.meta.main) {
  const [source, directory] = Bun.argv.slice(2)
  if (source === "--skill") {
    const skill = new SkillGenerator(format).generateSkill({ name: "opencode-a2ui-author" })
    console.log(skill.toMarkdown())
  } else {
    if (!source || !directory) throw new Error("Usage: bun compile.ts <source.express> <uiWidgets/name>")
    await publishWidget(source, directory).then(console.log, (error: Error) => {
      console.error(`${source}: ${error.message}`)
      process.exitCode = 1
    })
  }
}
