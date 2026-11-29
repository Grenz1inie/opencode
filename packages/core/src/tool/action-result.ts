export * as ActionResult from "./action-result.js"

import type { Tool } from "@opencode/schema/tool"

export const referenceID = (context: Pick<Tool.Context, "messageID" | "id">) =>
  "result_" + Buffer.from(JSON.stringify([context.messageID, context.id]), "utf8").toString("base64url")
