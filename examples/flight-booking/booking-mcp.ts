import { Server, type Tool } from "@modelcontextprotocol/server"
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import { appendFileSync } from "node:fs"

const text = { type: "string", minLength: 1 } as const
const date = { ...text, format: "date" }
const fare = { type: "integer" } as const

function object(properties: NonNullable<Tool["inputSchema"]["properties"]>) {
  return { type: "object" as const, properties, required: Object.keys(properties), additionalProperties: false }
}

const leg = { flight: text, times: text, fare }
const offer = object({ offerId: text, ...leg })
const trip = { route: text, date }
const tools: Tool[] = [
  {
    name: "search",
    description: "Search the simulated morning and afternoon flights for one route and date.",
    inputSchema: object({ origin: text, destination: text, date }),
    outputSchema: object({ offers: object({ ...trip, first: offer, second: offer }) }),
  },
  {
    name: "book",
    description: "Reserve one previously quoted offer and return its simulated receipt.",
    inputSchema: object({ offerId: text }),
    outputSchema: object({ receipt: object({ reference: text, ...trip, ...leg }) }),
  },
]

type Itinerary = { route: string; date: string; flight: string; times: string; fare: number }
const quotes = new Map<string, { itinerary: Itinerary; reference?: string }>()
const failedSearches = new Set<string>()
const error = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] })

function quote(route: string, date: string, flight: string, times: string, fare: number) {
  const offerId = crypto.randomUUID()
  quotes.set(offerId, { itinerary: { route, date, flight, times, fare } })
  return { offerId, flight, times, fare }
}

const server = new Server({ name: "ticketdesk", version: "1.0.0" }, { capabilities: { tools: {} } })
server.setRequestHandler("tools/list", async () => ({ tools }))
server.setRequestHandler("tools/call", async ({ params }) => {
  const args = params.arguments ?? {}
  if (process.env.FLIGHT_MCP_CALL_LOG) {
    appendFileSync(process.env.FLIGHT_MCP_CALL_LOG, JSON.stringify({ at: new Date().toISOString(), tool: params.name, args }) + "\n")
  }
  if (params.name === "search") {
    const { origin, destination, date } = args
    if (typeof origin !== "string" || !origin.trim() || typeof destination !== "string" || !destination.trim())
      return error("请填写出发地和目的地。")
    if (origin.trim().toLowerCase() === destination.trim().toLowerCase()) return error("出发地和目的地相同。")
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      new Date(date + "T00:00:00Z").toJSON()?.slice(0, 10) !== date) return error("出发日期无效。")
    const route = origin.trim() + " → " + destination.trim()
    const key = JSON.stringify([route, date])
    if (date === process.env.FLIGHT_FAIL_ONCE_DATE && !failedSearches.has(key)) {
      failedSearches.add(key)
      return error("模拟查询暂时失败，请重试。")
    }
    const offers = {
      route, date,
      first: quote(route, date, "FB101", "08:10–10:25", 680),
      second: quote(route, date, "FB205", "15:30–17:55", 920),
    }
    return { structuredContent: { offers }, content: [] }
  }
  if (params.name !== "book") return error("未知工具。")
  const saved = typeof args.offerId === "string" && quotes.get(args.offerId)
  if (!saved) return error("报价已失效，请重新查询。")
  saved.reference ??= "SIM-" + crypto.randomUUID()
  return { structuredContent: { receipt: { reference: saved.reference, ...saved.itinerary } }, content: [] }
})
await server.connect(new StdioServerTransport())
