import { createHash } from "node:crypto"
import { isRecord } from "@opencode/util/record"
import { expect, type Locator } from "@playwright/test"
import type { Schema } from "effect"

type Receipt = { route: string; date: string; flight: string; times: string; fare: number; reference: string }

export function receiptSha256(value: Schema.Json) {
  const canonical = JSON.stringify(value, (_key, item: Schema.Json) => {
    if (!isRecord(item)) return item

    return Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right, "en")))
  })

  return createHash("sha256").update(canonical).digest("hex")
}

export async function receiptEvidence(surface: Locator, receipt: Receipt) {
  const route = surface.getByText(receipt.route, { exact: true })
  const itinerary = surface.getByText(`${receipt.date} · ${receipt.flight} · ${receipt.times}`, { exact: true })
  const fare = surface.getByText(`票价 ¥${receipt.fare}`, { exact: true })
  const reference = surface.getByText(`预订号 ${receipt.reference}`, { exact: true })

  await expect(route).toBeVisible()
  await expect(itinerary).toBeVisible()
  await expect(fare).toBeVisible()
  await expect(reference).toBeVisible()

  const [date, flight, times] = (await itinerary.innerText()).split(" · ")

  const fields = {
    route: await route.innerText(),
    date,
    flight,
    times,
    fare: Number((await fare.innerText()).replace("票价 ¥", "")),
    reference: (await reference.innerText()).replace("预订号 ", ""),
  }

  expect(fields).toEqual(receipt)

  const actual = await surface.evaluate((element) => {
    // SAFETY: The visible A2UI receipt above is backed by this initialized SDK surface.
    const { surface } = element as HTMLElement & {
      surface: {
        componentsModel: { getAll(): Map<string, { componentTree: Schema.Json }> }
        defaultCatalog: { id: string }
        dataModel: { get(path: "/"): Schema.Json }
        protocolVersion: string | undefined
      }
    }

    return {
      template: {
        format: "a2ui",
        version: surface.protocolVersion ?? null,
        catalogId: surface.defaultCatalog.id,
        body: Array.from(surface.componentsModel.getAll().values(), (component) => component.componentTree),
      },
      data: surface.dataModel.get("/"),
    }
  })

  expect(actual.data).toEqual(receipt)

  return {
    templateSha256: receiptSha256(actual.template),
    dataSha256: receiptSha256(actual.data),
    catalogId: actual.template.catalogId,
    protocolVersion: actual.template.version,
    fields,
  }
}
