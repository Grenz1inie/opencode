import { expect, test } from "bun:test"

test("the receipt preview serves the browser distribution's A2UI notices", async () => {
  const server = Bun.spawn([process.execPath, "run", "receipt-preview/serve.ts", "0"], {
    cwd: import.meta.dir,
    windowsHide: true,
    stdout: "pipe",
  })
  try {
    const { value } = await server.stdout.getReader().read()
    const url = new URL("/third-party-a2ui-licenses.txt", new TextDecoder().decode(value).trim())
    const response = await fetch(url, { headers: { connection: "close" } })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/plain")
    const notices = await response.text()
    expect(notices).toContain("@a2ui/lit")
    const browserNotices = Bun.file(new URL("../../packages/app/public/third-party-a2ui-licenses.txt", import.meta.url))
    expect(notices).toBe(await browserNotices.text())
  } finally {
    server.kill()
    await server.exited
  }
})
