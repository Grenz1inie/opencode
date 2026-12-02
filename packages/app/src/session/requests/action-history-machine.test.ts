import { expect, test } from "bun:test"
import { latestInput, transitionReplayEditor } from "./action-history-machine"

test("restores the latest submitted fields for the same card and revision, including older prompts", () => {
  const source = { sessionID: "session", messageID: "message", callID: "card" }
  const info = { kind: "submit", source, revision: "v1", attemptID: "first" } as const
  const legacy = { id: "first", info, text: 'Original request\n\nInputs: {"reference":"EX-17","date":"2027-03-12"}' }
  const saved = { id: "next", info: { ...info, submitted: { date: "2027-03-13" } }, text: "submitted" }
  expect(latestInput([legacy], source, "v1", ["date"])).toEqual({ id: "first", values: { date: "2027-03-12" } })
  expect(latestInput([legacy, saved, { ...legacy, info: { ...info, revision: "v2" } },
    { ...legacy, info: { ...info, source: { ...source, callID: "another" } } }], source, "v1", ["date"]))
    .toEqual({ id: "next", values: saved.info.submitted })
  expect(latestInput([{ ...legacy, text: "older unstructured message" }], source, "v1", ["date"])).toBeUndefined()
})

test("a late open response cannot close a later form request", () => {
  const first = new AbortController()
  const second = new AbortController()
  const opening = transitionReplayEditor({ type: "initial" }, { type: "open", controller: first })
  expect(transitionReplayEditor(opening, { type: "open", controller: second })).toBe(opening)
  const closed = transitionReplayEditor(opening, { type: "close" })
  const next = transitionReplayEditor(closed, { type: "open", controller: second })
  expect(transitionReplayEditor(next, { type: "opened", controller: first })).toBe(next)
  expect(transitionReplayEditor(next, { type: "opened", controller: second })).toEqual({ type: "closed" })
})
