import { Server, type Tool } from "@modelcontextprotocol/server"
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import { appendFileSync } from "node:fs"
import { empty, markers, reviews } from "./data"

const server = new Server({ name: "branch-review-fixture", version: "1.0.0" }, { capabilities: { tools: {} } })
const inputSchema = {
  type: "object",
  properties: { branch: { type: "string" }, report: { type: "string" } },
  required: ["branch", "report"],
} as const satisfies Tool["inputSchema"]
const outputSchema = {
  type: "object",
  properties: { contract: { const: "reviews-v1" }, reviews: { type: "object" } },
  required: ["contract", "reviews"],
} as const satisfies Tool["outputSchema"]

server.setRequestHandler("tools/list", async () => ({
  tools: [
    { name: "read_reviews", inputSchema, outputSchema },
    { name: "read_without_schema", inputSchema },
    {
      name: "read_invocable", inputSchema,
      outputSchema: { type: "object", required: ["actionName", "outputValues"] },
    },
    { name: "read_audit", inputSchema },
    { name: "decoy", inputSchema },
  ],
}))

server.setRequestHandler("tools/call", async ({ params }) => {
  const args = params.arguments
  const report = args?.report
  const trace = process.env.MCP_REVIEW_TRACE
  if (trace) appendFileSync(trace, JSON.stringify({
    server: process.env.MCP_REVIEW_SERVER, tool: params.name, args, sessionID: params._meta?.["ai.opencode/sessionID"],
  }) + "\n")

  const value = report === "empty" ? empty : reviews
  const rawText = (data: unknown) => [{ type: "text" as const, text: "RAW_MCP_COPY_33 " + JSON.stringify(data) }]
  if (params.name === "read_invocable") {
    const failed = report === "business-error"
    const structuredContent = [{
      ...(failed ? {} : { actionName: "GetCustomerReviewsAction" }),
      isSuccess: true,
      outputValues: {
        isSuccess: !failed,
        reviews: failed ? {
          reviewCount: 1, averageRating: 5,
          items: [{ customerName: "UNVALIDATED_INVOCABLE_33", rating: 5, orderDate: "2026-11-19", comments: "unvalidated" }],
        } : value,
        message: "WRAPPER_ONLY_33",
      },
    }]
    return { content: rawText(structuredContent), structuredContent }
  }

  if (params.name === "read_audit") {
    const structuredContent = markers("MCP")
    return { content: rawText(structuredContent), structuredContent }
  }

  const rejected = report === "invalid-type" ? {
    ...value, items: [{ ...reviews.items[0], rating: "UNVALIDATED_ACTION_TYPE_33" }],
  } : report === "tool-error" ? {
    ...value, items: [{ ...reviews.items[0], customerName: "UNVALIDATED_MCP_ERROR_33" }],
  } : value
  const structuredContent = {
    contract: report === "invalid-schema" ? "wrong-contract" : "reviews-v1",
    reviews: rejected,
    extra: "RAW_MCP_FIELD_33",
  }
  return { content: rawText(structuredContent), structuredContent, ...(report === "tool-error" && { isError: true }) }
})

await server.connect(new StdioServerTransport())
