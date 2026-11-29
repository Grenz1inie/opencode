import { ActionOutput } from "@opencode/action-ui"
import { ToolFailure } from "@opencode/ai/effect"
import { CustomerReviews, FlightAction } from "@opencode/flight-action"
import type { McpTarget } from "@opencode/plugin/action"
import type { ActionConfig } from "@opencode/schema/mcp"
import type { Tool } from "@opencode/schema/tool"
import { Effect, Schema } from "effect"
import type { Mcp } from "../mcp/index.js"

const decodeStructured = Schema.decodeUnknownResult(Schema.JsonObject)
const decodeResults = Schema.decodeUnknownResult(FlightAction.Results)

type OutputSchema = NonNullable<Mcp.Tool["outputSchema"]>
type Check = (value: Schema.Json) => boolean
const validators = new WeakMap<OutputSchema, Promise<Check>>()

async function compileValidator(schema: OutputSchema) {
  const { DefaultJsonSchemaValidator } = await import("@modelcontextprotocol/client/_shims")
  const check = new DefaultJsonSchemaValidator().getValidator(schema)
  return (value: Schema.Json) => check(value).valid
}

function validator(schema: OutputSchema) {
  const cached = validators.get(schema)
  if (cached) return cached

  // Each declared schema owns its validator so equal $ids on different tools or revisions cannot collide.
  const compiled = compileValidator(schema)
  validators.set(schema, compiled)
  return compiled
}

export function mcpActionFailure(
  stage: ActionOutput.Diagnostic["stage"],
  path = stage === "call" ? "$" : "$.structuredContent",
  outputs: Schema.JsonObject = {},
) {
  return new ToolFailure({
    message: `MCP Action failed (${stage}: ${path})`,
    metadata: { actionDiagnostic: { stage, path }, actionOutput: { outputs } },
  })
}

const validateOutput = (schema: OutputSchema, value: Schema.Json, path: string) =>
  Effect.tryPromise({
    try: async () => {
      const check = await validator(schema)
      if (!check(value)) throw new Error("Invalid MCP output")
    },
    catch: () => mcpActionFailure("mcpSchema", path),
  })

export const runMcpTarget = Effect.fnUntraced(function* (
  mcp: Pick<Mcp.Interface, "callTool">,
  target: McpTarget,
  args: Schema.JsonObject,
  context: Tool.Context,
) {
  const source = `${target.server}/${target.tool}`
  const prontoInvocable = target.adapter === "pronto-review-invocable"
  const result = yield* mcp.callTool({
    server: target.server, name: target.tool, args, sessionID: context.sessionID, configuredOnly: true,
    ...(prontoInvocable && { prontoInvocable }),
  }).pipe(Effect.mapError(() => mcpActionFailure("call", source)))
  return yield* structuredOutput(result.outputSchema, result, prontoInvocable, source)
})

const structuredOutput = Effect.fnUntraced(function* (
  outputSchema: Mcp.Tool["outputSchema"],
  result: Mcp.ToolResult,
  prontoInvocable: boolean,
  source?: string,
) {
  const pathAtSource = (path: string) => source ? source + " · " + path : path
  const failure = (stage: ActionOutput.Diagnostic["stage"], path: string) => mcpActionFailure(stage, pathAtSource(path))
  // MCP permits a JSON text copy for compatibility. Registered Actions consume only structuredContent.
  if (result.isError) return yield* failure("call", "$")

  // Salesforce sends the registered Pronto action's single envelope in a list.
  const array = prontoInvocable && Array.isArray(result.structured) && result.structured.length === 1
    ? result.structured
    : undefined
  const path = array ? "$.structuredContent[0]" : "$.structuredContent"
  const structured = decodeStructured(array ? array[0] : result.structured)
  if (structured._tag === "Failure") return yield* failure("structured", path)

  const parsed = prontoInvocable ? CustomerReviews.invocable(structured.success, path) : undefined
  if (parsed && "diagnostic" in parsed && parsed.diagnostic.stage === "actionResult")
    return yield* failure(parsed.diagnostic.stage, parsed.diagnostic.path)

  if (outputSchema) {
    // Salesforce publishes an object schema for the single envelope on its legacy path.
    const value = array && outputSchema.type !== "object" ? [structured.success] : structured.success
    yield* validateOutput(outputSchema, value, pathAtSource("$.structuredContent"))
  }

  if (parsed && "diagnostic" in parsed) return yield* failure(parsed.diagnostic.stage, parsed.diagnostic.path)
  const output: Schema.JsonObject = parsed ? { reviews: parsed.reviews } : structured.success
  return output
})

export const projectMcpAction = Effect.fnUntraced(function* (
  action: ActionConfig,
  outputSchema: Mcp.Tool["outputSchema"],
  result: Mcp.ToolResult,
) {
  const structured = yield* structuredOutput(outputSchema, result, action.type === "customerReviews")
  if (action.type === "customerReviews") {
    const projections = ActionOutput.project({ ...CustomerReviews.outputs, ...action.outputs }, structured)
    const widget = Object.hasOwn(projections.user, "reviews") ? CustomerReviews.widget : undefined
    return { output: projections.model, ...ActionOutput.result(projections, widget) }
  }

  const results = decodeResults(structured.results)
  if (results._tag === "Failure") return yield* mcpActionFailure("actionSchema", "$.structuredContent.results")

  const projections = ActionOutput.project(
    { ...FlightAction.definition.outputs, ...action.outputs },
    { ...structured, results: results.success },
  )
  const binding = FlightAction.bind({ results: results.success }, action.attributes)
  if (!binding.view) return yield* mcpActionFailure("widget", binding.path ?? "$.attributes", projections.user)

  const visible = Object.hasOwn(projections.user, "results")
  return {
    output: projections.model,
    ...ActionOutput.result(
      {
        model: projections.model,
        user: visible ? { ...projections.user, results: binding.view.attributes } : projections.user,
      },
      visible ? FlightAction.widget : undefined,
    ),
  }
})
