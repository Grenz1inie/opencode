import type { FormInfo, PermissionRequest, SessionInfo } from "@opencode/client/promise"
import type { Data } from "@opencode/client/solid"
import { actionResultSelections, isStoredActionResult } from "@opencode/session-ui/context"
import { Option, Schema } from "effect"

const readActionFormTool = Schema.decodeUnknownOption(Schema.Struct({
  messageID: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
}))

const readHistoryForm = Schema.decodeUnknownOption(Schema.Struct({
  kind: Schema.Literal("form"),
  form: Schema.Struct({ id: Schema.String }),
}))

export function actionFormAnchor(session: Pick<Data["session"], "get" | "message">, form: FormInfo) {
  if (form.metadata?.kind !== "action") return

  const history = session.message.list(form.sessionID).find((message) =>
    message.type === "system" && message.metadata?.actionInteraction &&
    Option.getOrUndefined(readHistoryForm(message.metadata.actionInteraction))?.form.id === form.id)
  if (history) return { messageID: history.id }

  const tool = Option.getOrUndefined(readActionFormTool(form.metadata.tool))

  if (!tool) return

  const source = session.message.get(form.sessionID, tool.messageID)
  const revert = session.get(form.sessionID)?.revert?.messageID
  const visible = (id: string) => !revert || id < revert

  if (source?.type === "assistant" && visible(source.id)) {
    const part = source.content.find((part) => part.type === "tool" && part.id === tool.id)

    if (part?.type === "tool" && (part.state.status !== "completed" || !isStoredActionResult(part.state.metadata)))
      return { messageID: tool.messageID, callID: tool.id }
  }

  // Several selections may refer to one stored result. Use its latest visible selection.
  for (const message of session.message.list(form.sessionID).toReversed()) {
    if (message.type !== "assistant" || !visible(message.id)) continue

    const selected = message.content.findLast((part) => {
      if (part.type !== "tool" || part.state.status !== "completed" || isStoredActionResult(part.state.metadata))
        return false

      return actionResultSelections(part.state.metadata).some(({ origin }) =>
        origin.followup && origin.messageID === tool.messageID && origin.callID === tool.id,
      )
    })

    if (selected?.type === "tool") return { messageID: message.id, callID: selected.id }
  }
}

function sessionTreeRequest<T>(
  session: SessionInfo[],
  request: Record<string, T[] | undefined> | ((sessionID: string) => T[] | undefined),
  sessionID?: string,
  include: (item: T) => boolean = () => true,
) {
  const ids = sessionTreeIDs(session, sessionID)

  if (!ids.length) return
  const list = (id: string) => (request instanceof Function ? request(id) : request[id])
  const id = ids.find((id) => list(id)?.some(include))

  if (!id) return

  return list(id)?.find(include)
}

export function sessionTreeIDs(session: SessionInfo[], sessionID?: string) {
  if (!sessionID) return []

  const map = session.reduce((acc, item) => {
    if (!item.parentID) return acc
    const list = acc.get(item.parentID)

    if (list) list.push(item.id)

    if (!list) acc.set(item.parentID, [item.id])

    return acc
  }, new Map<string, string[]>())

  const seen = new Set([sessionID])
  const ids = [sessionID]

  for (const id of ids) {
    const list = map.get(id)

    if (!list) continue

    for (const child of list) {
      if (seen.has(child)) continue
      seen.add(child)
      ids.push(child)
    }
  }

  return ids
}

// Only a running Session can hold a pending permission or form, and events keep loaded requests current, so idle
// subagents are never read. One that still has cached requests is read too, so a reconnect clears requests answered
// while the client was offline.
export function sessionMayHoldRequests(data: Data, sessionID: string) {
  return (
    data.session.status(sessionID) === "running" ||
    !!data.session.permission.list(sessionID)?.length ||
    !!data.session.form.list(sessionID)?.length
  )
}

export function sessionPermissionRequest(
  session: SessionInfo[],
  request: Record<string, PermissionRequest[] | undefined> | ((sessionID: string) => PermissionRequest[] | undefined),
  sessionID?: string,
  include?: (item: PermissionRequest) => boolean,
) {
  return sessionTreeRequest(session, request, sessionID, include)
}

export function sessionFormRequest(
  session: SessionInfo[],
  request: Record<string, FormInfo[] | undefined> | ((sessionID: string) => FormInfo[] | undefined),
  sessionID?: string,
) {
  return sessionTreeRequest(
    session,
    request,
    sessionID,
    (item) =>
      item.metadata?.kind === "question" ||
      item.metadata?.kind === "websearch.provider" ||
      item.metadata?.kind === "mcp-elicitation",
  )
}

export function sessionActionFormRequest(
  session: SessionInfo[],
  request: (sessionID: string) => FormInfo[] | undefined,
  sessionID: string | undefined,
  hasAnchor: (form: FormInfo) => boolean,
) {
  return sessionTreeRequest(session, request, sessionID, (item) =>
    item.metadata?.kind === "action" && (item.sessionID !== sessionID || !hasAnchor(item)),
  )
}
