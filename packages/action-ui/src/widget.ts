export * as Widget from "./widget.js"

import type { WidgetResource } from "@opencode/schema/widget-resource"
import { Option, Schema } from "effect"

export type Node = WidgetResource.Node

export type Rendered = {
  definition: Node["definition"]
  renderer: WidgetResource.ComponentRenderer
  id?: string
  attributes: Readonly<Record<string, string>>
  text?: string
  clicks?: readonly Click[]
  followup?: string
  repeated: boolean
  children: readonly Rendered[]
}

type Scope = Readonly<Record<string, unknown>>
const pathToken = /^\$\w+(?:\.\w+)+$/
const operand = /^('(?:[^']|'')*'|\$\w+(?:\.\w+)+)\s*/
const builtIns: WidgetResource.Components = {
  "tile/widget": { renderer: "widget", attributes: {} },
  "tile/column": { renderer: "column", attributes: { gap: {} } },
  "tile/row": { renderer: "row", attributes: { gap: {}, justify: {}, align: {} } },
  "tile/text": { renderer: "text", attributes: { text: {}, variant: {}, color: {}, weight: {} } },
  "tile/icon": { renderer: "icon", attributes: { name: {}, alt: {}, size: {}, color: {} } },
  "tile/separator": { renderer: "separator", attributes: { orientation: {} } },
  "tile/button": {
    renderer: "button",
    attributes: { label: {}, variant: {}, iconName: {} },
    click: true,
  },
}

export type Operation = { widget: string; node: string; definition: string }

const Click = Schema.Struct({
  definition: Schema.String,
  attributes: Schema.JsonObject,
})
type Click = typeof Click.Type
const decodeActions = Schema.decodeUnknownOption(Schema.Struct({ click: Schema.Array(Click) }))

export function operation(widget: string, node: Rendered): Operation | undefined {
  const click = node.clicks?.length === 1 ? node.clicks[0] : undefined
  if (node.renderer !== "button" || !node.id || !click) return
  return { widget, node: node.id, definition: click.definition }
}

export class BindingError extends Error {
  constructor(readonly resource: string, readonly path: string, reason: string, readonly action?: string) {
    super(`${resource} · ${path}: ${reason}`)
  }
}

export function bind(expression: string, scope: Scope) {
  const source = /^\{!([\s\S]+)\}$/.exec(expression)?.[1]?.trim()
  if (!source) throw new Error("Unsupported binding expression")
  if (pathToken.test(source)) return readPath(source, scope)

  // HXL string concatenation accepts literals and paths. Values are never reparsed as expressions.
  const parts: string[] = []
  let remaining = source
  while (remaining) {
    const match = operand.exec(remaining)
    const token = match?.[1]
    if (!match || !token) break

    const value = token.startsWith("'") ? token.slice(1, -1).replaceAll("''", "'") : readPath(token, scope)
    if (!isScalar(value)) throw new Error("Expected a scalar value")
    parts.push(String(value))
    remaining = remaining.slice(match[0].length)
    if (!remaining) return parts.join("")
    if (!remaining.startsWith("&")) break
    remaining = remaining.slice(1).trimStart()
  }
  throw new Error("Unsupported binding expression")
}

function readPath(source: string, scope: Scope) {
  const path = source.split(".")
  const root = path[0]!
  if (!Object.hasOwn(scope, root)) throw new Error("Unknown binding scope")
  return path.slice(1).reduce<unknown>((value, key) => {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined
    // SAFETY: the key was checked on the JSON payload or Solid store proxy.
    return (value as Scope)[key]
  }, scope[root])
}

function isScalar(value: unknown) {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
}

export function render(resource: string, node: Node, attributes: Scope, components: WidgetResource.Components = {}): Rendered {
  const elements = expand(resource, prepare(resource, node, "$", components), { $attrs: attributes })
  return elements[0] ?? { definition: "tile/widget", renderer: "widget", attributes: {}, repeated: false, children: [] }
}

export function selectComponents(node: Node, components: WidgetResource.Components): WidgetResource.Components {
  const selected = new Map<string, WidgetResource.Component>()
  function visit(node: Node) {
    const name = node.definition
    const component = customComponent(name, components)
    if (component) selected.set(name, component)
    node.children?.forEach(visit)
  }
  visit(node)
  return Object.fromEntries(selected)
}

function customComponent(name: string, components: WidgetResource.Components) {
  if (!Object.hasOwn(builtIns, name) && Object.hasOwn(components, name)) return components[name]
}

type Prepared = {
  node: Node
  path: string
  component: WidgetResource.Component
  attributes: Rendered["attributes"]
  clicks?: readonly Click[]
  followup?: string
  children: readonly Prepared[]
}

function prepare(resource: string, node: Node, path: string, components: WidgetResource.Components): Prepared {
  const component = Object.hasOwn(builtIns, node.definition)
    ? builtIns[node.definition]
    : customComponent(node.definition, components)
  if (!component) throw new BindingError(resource, path + ".definition", "Unregistered component")

  const attributes = Object.fromEntries(Object.entries(node.attributes ?? {}).flatMap(([key, value]) => {
    if (key === "actions") return []
    const attribute = path + ".attributes." + key
    if (!Object.hasOwn(component.attributes, key)) throw new BindingError(resource, attribute, "Unsupported attribute")
    if (value === undefined) return []
    if (typeof value !== "string") throw new BindingError(resource, attribute, "Expected a string")
    return [[key, value]]
  }))
  for (const [key, rule] of Object.entries(component.attributes)) {
    if (rule.required && !Object.hasOwn(attributes, key))
      throw new BindingError(resource, path + ".attributes." + key, "Missing required attribute")
  }

  const interaction = prepareClicks(resource, path, node.attributes?.actions, component)
  const children = (node.children ?? []).map((child, index) => prepare(resource, child, `${path}.children[${index}]`, components))
  return { node, path, component, attributes, ...interaction, children }
}

function prepareClicks(resource: string, path: string, value: unknown, component: WidgetResource.Component) {
  if (value === undefined) return
  const attribute = path + ".attributes.actions"
  const allowed = component.click
  if (!allowed) throw new BindingError(resource, attribute, "Unsupported interaction")
  const clicks = Option.getOrUndefined(decodeActions(value))?.click
  if (!clicks) throw new BindingError(resource, attribute, "Invalid click interaction")
  const unsupported = allowed === true ? -1 : clicks.findIndex((click) => !allowed.includes(click.definition))
  if (unsupported >= 0)
    throw new BindingError(resource, `${attribute}.click[${unsupported}].definition`, "Unsupported interaction", clicks[unsupported]?.definition)
  const followup = clicks.find((click) => click.definition === "action/followup")
  if (!followup) return { clicks }

  const operation = followup.attributes.operation
  if (component.renderer !== "button" || clicks.length !== 1 || typeof operation !== "string" ||
    !operation.trim() || Object.keys(followup.attributes).length !== 1)
    throw new BindingError(resource, attribute + ".click", "Expected a single follow-up operation", followup.definition)
  return { followup: operation }
}

function expand(resource: string, { node, path, component, attributes, clicks, followup, children }: Prepared, scope: Scope): Rendered[] {
  const scopes = node.meta?.forEach === undefined
    ? [scope]
    : (() => {
        const list = resolve(resource, path + ".meta.forEach", node.meta.forEach, scope)
        if (!Array.isArray(list)) throw new BindingError(resource, path + ".meta.forEach", "Expected a list")
        return list.map((value: unknown) => ({ ...scope, [node.meta?.forItem ?? "$Item"]: value }))
      })()
  return scopes.flatMap((current) => {
    if (node.meta?.if !== undefined) {
      const test = resolve(resource, path + ".meta.if", node.meta.if, current)
      if (test === false || test == null) return []
      if (test !== true) throw new BindingError(resource, path + ".meta.if", "Expected a boolean")
    }
    const bound = Object.fromEntries(Object.entries(attributes).map(([key, source]) => {
      const attribute = path + ".attributes." + key
      const value = interpolate(resource, attribute, source, current)
      const values = component.attributes[key]?.values
      if (values && !values.includes(value)) throw new BindingError(resource, attribute, "Unsupported attribute value")
      return [key, value]
    }))
    return [{
      definition: node.definition,
      renderer: component.renderer,
      ...(node.id ? { id: node.id } : {}),
      attributes: bound,
      text: bound.text,
      ...(followup && { followup: interpolate(resource, path + ".attributes.actions.click[0].attributes.operation", followup, current) }),
      ...(clicks && { clicks: clicks.map((click, index) => ({
        definition: click.definition,
        attributes: Object.fromEntries(Object.entries(click.attributes).map(([key, value]) => [
          key,
          typeof value === "string"
            ? interpolate(resource, `${path}.attributes.actions.click[${index}].attributes.${key}`, value, current)
            : value,
        ])),
      })) }),
      repeated: node.meta?.forEach !== undefined,
      children: children.flatMap((child) => expand(resource, child, current)),
    }]
  })
}

function resolve(resource: string, path: string, expression: string, scope: Scope) {
  try {
    return bind(expression, scope)
  } catch (error) {
    throw new BindingError(resource, path, error instanceof Error ? error.message : "Invalid binding")
  }
}

function interpolate(resource: string, path: string, input: string, scope: Scope) {
  const replaced = input.replace(/\{![^}]+\}/g, (token) => {
    const value = resolve(resource, path, token, scope)
    if (!isScalar(value)) {
      throw new BindingError(resource, path, "Expected a scalar value")
    }
    return String(value)
  })
  if (input.replace(/\{![^}]+\}/g, "").includes("{!")) {
    throw new BindingError(resource, path, "Unclosed binding")
  }
  return replaced
}
