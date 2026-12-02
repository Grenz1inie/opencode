import { Server } from "@modelcontextprotocol/server"
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import { appendFileSync } from "node:fs"

function calendarDate(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false
  const day = new Date(value + "T00:00:00Z")
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value
}

const server = new Server({ name: "museum", version: "1" }, { capabilities: { tools: {} } })
server.setRequestHandler("tools/list", async () => ({ tools: [{
  name: "search",
  description: "查询指定日期的借展藏品与费用",
  inputSchema: {
    type: "object", required: ["reference", "date"],
    properties: { reference: { type: "string" }, date: { type: "string", format: "date" } },
  },
}] }))
server.setRequestHandler("tools/call", async ({ params }) => {
  const args = params.arguments
  const ok = params.name === "search" && args?.reference === "EX-17" && calendarDate(args.date)
  if (process.env.LOAN_MCP_CALL_LOG) {
    appendFileSync(process.env.LOAN_MCP_CALL_LOG, JSON.stringify({
      tool: params.name, args, status: ok ? "ok" : "error",
    }) + "\n")
  }
  if (!ok) return { isError: true, content: [{ type: "text", text: "未知借展申请或日期" }] }
  return { content: [], structuredContent: {
    loan: {
      reference: args.reference, date: args.date,
      names: "鎏金铜镜 / 青瓷执壶 / 竹刻笔筒", fees: "1700 元",
    },
    status: "查询成功",
  } }
})
await server.connect(new StdioServerTransport())
