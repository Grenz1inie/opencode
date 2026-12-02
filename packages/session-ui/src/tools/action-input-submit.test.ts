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

test("reopening an accepted card deliberately allows a new attempt", () => {
  const id = SessionMessage.ID.create()
  const first = { type: "start", attempt: { id, context: '{"date":"2027-03-12"}' } } as const

  const second = {
    type: "start", attempt: { id: SessionMessage.ID.create(), context: '{"date":"2027-03-13"}' },
  } as const

  const pending = transition({ type: "idle" }, first)
  const submitted = transition(pending, { type: "accepted", id })

  expect(transition(pending, { type: "reopen" })).toBe(pending)
  expect(transition(submitted, second)).toBe(submitted)

  const reopened = transition(submitted, { type: "reopen" })

  expect(transition(reopened, second)).toEqual({ type: "pending", attempt: second.attempt })
})
