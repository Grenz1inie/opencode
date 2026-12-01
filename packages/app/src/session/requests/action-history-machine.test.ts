import { expect, test } from "bun:test"
import { transitionReplayEditor } from "./action-history-machine"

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
