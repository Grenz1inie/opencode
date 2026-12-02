import { expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

test("museum.search validates calendar dates and records each received call", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "loan-mcp-"))
  const log = path.join(dir, "calls.jsonl")
  const client = new Client({ name: "loan-test", version: "1" })
  const requests = [
    { reference: "EX-17", date: "2026-12-11" },
    { reference: "EX-17", date: "2027-03-12" },
    { reference: "EX-17", date: "2028-02-29" },
    { reference: "EX-17", date: "2027-02-29" },
    { reference: "EX-17", date: "2026-04-31" },
    { reference: "EX-17", date: "2026-1-12" },
    { reference: "EX-99", date: "2026-12-11" },
    { reference: "EX-17" },
  ]
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ["--no-env-file", "run", "museum-mcp.ts"],
      cwd: import.meta.dir, env: { LOAN_MCP_CALL_LOG: log },
    }))
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["search"])
    const results = []
    for (const [index, args] of requests.entries()) {
      const result = await client.callTool({ name: "search", arguments: args })
      if (index < 3) {
        results.push(result.structuredContent)
      } else {
        expect(result.isError).toBe(true)
      }
    }
    const calls = (await Bun.file(log).text()).trimEnd().split("\n").map((line) => JSON.parse(line))
    expect(calls).toEqual(requests.map((args, index) => ({ tool: "search", args, status: index < 3 ? "ok" : "error" })))
    expect(results).toEqual(requests.slice(0, 3).map(({ reference, date }) => ({
      loan: { reference, date, names: "鎏金铜镜 / 青瓷执壶 / 竹刻笔筒", fees: "1700 元" }, status: "查询成功",
    })))
  } finally {
    await client.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000) // Start a real stdio MCP process on Windows.
