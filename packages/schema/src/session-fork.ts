export * as SessionFork from "./session-fork.js"

import { Schema } from "effect"
import { optional } from "./schema.js"
import { SessionMessage } from "./session-message.js"

export const Boundary = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("before"),
    messageID: SessionMessage.ID,
    beforeTool: Schema.String.pipe(optional),
  }),
  Schema.Struct({
    type: Schema.Literal("through"),
    messageID: SessionMessage.ID,
    throughTool: Schema.String.pipe(optional),
  }),
]).annotate({ identifier: "Session.ForkBoundary" })
export type Boundary = typeof Boundary.Type
