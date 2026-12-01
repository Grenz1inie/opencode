import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { chromium, expect } from "@playwright/test"
import { receiptEvidence } from "./receipt-evidence"

const [address, nativeEvidenceFile, outputDirectory] = Bun.argv.slice(2)

if (!address || !nativeEvidenceFile || !outputDirectory) {
  throw new Error("Pass the preview URL, the OpenCode receipt evidence file, and the output directory.")
}

const preview = new URL(address)

if (preview.protocol !== "http:" || preview.hostname !== "127.0.0.1") {
  throw new Error("Use the local receipt preview address.")
}

type Evidence = {
  rendering: Awaited<ReturnType<typeof receiptEvidence>>
  modelRequests: number
  mcpRequests: number
}

const native: Evidence = await Bun.file(nativeEvidenceFile).json()

const fixture = new URL("../../../../examples/flight-booking/receipt-preview/receipt.json", import.meta.url)

const receipt: Parameters<typeof receiptEvidence>[1] = await Bun.file(fixture).json()

const browser = await chromium.launch({ headless: true })

try {
  const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 800, height: 520 } })
  const requests: { url: string; method: string; type: string }[] = []

  await page.route(/^https?:\/\//, (route) => {
    const request = route.request()
    const type = request.resourceType()
    const url = new URL(request.url())

    requests.push({ url: request.url(), method: request.method(), type })

    return url.origin === preview.origin && request.method() === "GET" && ["document", "script", "stylesheet"].includes(type)
      ? route.continue()
      : route.abort()
  })

  await page.goto(preview.href)

  const surface = page.locator("a2ui-surface")
  const rendering = await receiptEvidence(surface, receipt)

  assert.deepEqual(rendering, native.rendering)
  await expect(page.getByRole("button")).toHaveCount(0)
  await expect(page.getByRole("textbox")).toHaveCount(0)

  await page.reload()
  assert.deepEqual(await receiptEvidence(surface, receipt), rendering)

  const modelRequests = requests.filter(({ url }) => /\/(?:chat\/completions|responses|prompt)(?:[/?]|$)/.test(url)).length
  const mcpRequests = requests.filter(({ url }) => /\/mcp(?:[/?]|$)/.test(url)).length

  assert(requests.length > 0, "Expected actual Chromium requests")
  assert(requests.every(({ url, method, type }) =>
    new URL(url).origin === preview.origin && method === "GET" && ["document", "script", "stylesheet"].includes(type),
  ), "The preview must only request its local static files")
  assert.deepEqual([native.modelRequests, native.mcpRequests, modelRequests, mcpRequests], [0, 0, 0, 0])

  const evidence = { rendering, modelRequests, mcpRequests, requests }

  await mkdir(outputDirectory, { recursive: true })
  await page.screenshot({ path: path.join(outputDirectory, "standalone-receipt.png") })
  await Bun.write(path.join(outputDirectory, "standalone-receipt.json"), JSON.stringify(evidence, null, 2) + "\n")
  console.log(JSON.stringify(evidence, null, 2))
} finally {
  await browser.close()
}
