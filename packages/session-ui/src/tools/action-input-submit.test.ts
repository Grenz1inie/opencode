import { expect, test } from "bun:test"
import { SessionMessage } from "@opencode/schema/session-message"
import { transition } from "./action-input-submit"

test("claims a card submission until it settles and ignores later clicks", () => {
  const id = SessionMessage.ID.create()
  const click = { type: "start", attempt: { id, context: "{}" } } as const
  const pending = transition({ type: "idle" }, click)

  expect(pending.type).toBe("pending")
  expect(transition(pending, click)).toBe(pending)
  expect(transition(pending, { type: "accepted", id: SessionMessage.ID.create() })).toBe(pending)

  const submitted = transition(pending, { type: "accepted", id })
  expect(submitted.type).toBe("submitted")
  expect(transition(submitted, click)).toBe(submitted)
})

test("keeps a failed attempt available for retry and ignores completion after cleanup", () => {
  const id = SessionMessage.ID.create()
  const start = { type: "start", attempt: { id, context: "{}" } } as const
  const pending = transition({ type: "idle" }, start)
  const rejected = transition(pending, { type: "failed", id, message: "Enter a date." })

  expect(rejected).toEqual({ type: "failed", attempt: start.attempt, message: "Enter a date." })
  expect(transition(rejected, start)).toEqual(pending)

  const disposed = transition(pending, { type: "dispose" })
  expect(transition(disposed, { type: "accepted", id })).toBe(disposed)
})
