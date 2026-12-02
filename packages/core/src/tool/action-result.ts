export * as ActionResult from "./action-result.js"

import { ActionOutput, Widget } from "@opencode/action-ui"
import type { Context } from "@opencode/plugin/effect/plugin"
import { ActionInteraction } from "@opencode/schema/action-interaction"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { Hash } from "@opencode/util/hash"
import { Effect, Option, Schema } from "effect"
import { z } from "zod"
import { KV } from "../kv.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import type { SessionSchema } from "../session/schema.js"

const prefix = "result_"
const shortReference = /^result_[0-9a-f]{16}$/
const presentationReference = /^(result_[0-9a-f]{16})_[0-9a-f]{8}$/
const decodeLegacyID = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Tuple([SessionMessage.ID, Tool.CallID])))
const decodeReference = Schema.decodeUnknownOption(ActionOutput.Reference)
const decodePresentation = Schema.decodeUnknownOption(ActionOutput.Presentation)
const decodeDiagnostic = Schema.decodeUnknownOption(ActionOutput.Diagnostic)
const ReplayReference = Schema.Struct({
  messageID: SessionMessage.ID, callID: Tool.CallID, reference: ActionOutput.Reference,
  diagnostic: Schema.optionalKey(ActionOutput.Diagnostic),
})
const decodeReplay = Schema.decodeUnknownOption(ReplayReference)
const encodeReplay = Schema.encodeSync(Schema.toCodecJson(ReplayReference))
const decodeInteraction = Schema.decodeUnknownOption(ActionInteraction.Info)
const replayKey = (sessionID: string, id: string) => "opencode.action-result:" + JSON.stringify([sessionID, id])

// A direct resubmission creates a system result and has no assistant tool part.
export function saveReplay(storage: KV.Interface, context: Tool.Context, metadata: Readonly<Record<string, unknown>>) {
  const reference = Option.getOrUndefined(decodeReference(metadata.actionResult))
  if (!reference) return Effect.void
  const diagnostic = Option.getOrUndefined(decodeDiagnostic(metadata.actionDiagnostic))
  return storage.set(replayKey(context.sessionID, reference.id), encodeReplay({
    messageID: context.messageID, callID: context.id, reference, ...(diagnostic && { diagnostic }),
  }))
}

function resultMetadata(message: SessionMessage.Info | undefined, callID: string, replay?: typeof ReplayReference.Type) {
  if (message?.type === "assistant") {
    const part = message.content.find((part) => part.type === "tool" && part.id === callID)
    if (part?.type === "tool" && part.state.status === "completed") return part.state.metadata
  }
  if (message?.type !== "system" || !replay) return
  const recorded = Option.getOrUndefined(decodeInteraction(message.metadata?.actionInteraction))
  if (recorded?.kind !== "result" || recorded.status !== "completed" || recorded.card?.messageID !== message.id ||
    recorded.card.callID !== callID) return
  return {
    actionOutput: recorded.output, actionResult: replay.reference,
    actionDiagnostic: replay.diagnostic, actionFollowup: true,
  }
}

export const referenceID = ({
  sessionID,
  messageID,
  id,
}: Pick<Tool.Context, "sessionID" | "messageID"> & { readonly id: string }) =>
  prefix + Hash.sha256(JSON.stringify([sessionID, messageID, id])).slice(0, 16)

export const presentationID = (id: string, name: string) => id + "_" + Hash.sha256(name).slice(0, 8)

const name = "show_action_result"
const businessRequest = (context: Tool.RequestContext) => !!(context.subagent || context.businessHost)
const unavailable = () => new Tool.Error({ message: "This Action result is unavailable for display in this session." })
const displayFailure = (diagnostic: ActionOutput.Diagnostic, outputs: Schema.JsonObject) => new Tool.Error({
  message: `Cannot display the saved Action result at ${diagnostic.package ? diagnostic.package + " / " : ""}${diagnostic.path}.`,
  metadata: { actionDiagnostic: diagnostic, actionOutput: { outputs } },
})

export const Plugin = {
  id: "opencode.tool.action-result",
  effect: Effect.fn("ActionResult.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const permission = yield* Permission.Service
    const storage = yield* KV.Service

    yield* ctx.tool.transform((editor) => editor.add({
      name,
      description: "Show saved Action results as cards. Choose the requested result IDs from their descriptions and call this tool once with resultIds in display order. Use the array even for one card. For a text-only reply, omit this tool.",
      options: { codemode: false },
      available: (request) => Effect.succeed(businessRequest(request)),
      input: z.strictObject({
        resultIds: z.array(z.string().min(1)).min(1).optional(),
        resultId: z.string().min(1).optional(),
      }).refine((input) => (input.resultIds !== undefined) !== (input.resultId !== undefined), {
        message: "Provide exactly one of resultIds and resultId.",
      }),
      execute: Effect.fn("ActionResult.show")(function* ({ resultId, resultIds }, context) {
        if (!businessRequest(context)) return yield* unavailable()

        yield* permission.assertNotDenied({ action: name, resources: ["*"], save: [], ...Permission.invocation(context) })
          .pipe(Effect.mapError((error) => new Tool.Error({ message: error.message, error })))
        const session = Option.getOrUndefined(yield* sessions.get(context.sessionID).pipe(Effect.option))
        if (
          !session ||
          session.location.directory !== ctx.location.directory ||
          session.location.workspaceID !== ctx.location.workspaceID
        ) return yield* unavailable()

        if (resultId !== undefined) {
          const selection = yield* select(session, resultId)
          return { content: "Selected the saved result for display.", metadata: { actionResultSelection: selection } }
        }

        const selections = yield* Effect.forEach(new Set(resultIds), (id) => select(session, id))
        return { content: "Selected the saved results for display.", metadata: { actionResultSelections: selections } }
      }),
    }))

    function select(session: SessionSchema.Info, resultId: string) {
      return Effect.gen(function* () {
        if (!resultId.startsWith(prefix)) return yield* unavailable()
        const sourceId = presentationReference.exec(resultId)?.[1] ?? resultId
        const short = shortReference.test(sourceId)
        const legacy = short
          ? undefined
          : Option.getOrUndefined(decodeLegacyID(Buffer.from(resultId.slice(prefix.length), "base64url").toString("utf8")))
        if (!short && !legacy) return yield* unavailable()

        const indexed = short ? yield* sessions.actionResultSource(session.id, sourceId) : legacy
        const replay = !indexed && short
          ? Option.getOrUndefined(decodeReplay(yield* storage.get(replayKey(session.id, sourceId))))
          : undefined
        const source = indexed ?? (replay && [replay.messageID, replay.callID] as const)
        if (!source) return yield* unavailable()
        const [messageID, callID] = source
        const message = yield* sessions.message({ sessionID: session.id, messageID, before: session.revert?.messageID })
        if (short && referenceID({ sessionID: session.id, messageID, id: callID }) !== sourceId)
          return yield* unavailable()
        const metadata = resultMetadata(message, callID, replay)
        const reference = Option.getOrUndefined(decodeReference(metadata?.actionResult))
        const result = Option.getOrUndefined(decodePresentation(metadata?.actionOutput))
        if (!reference || reference.id !== sourceId || !result) return yield* unavailable()
        const candidate = reference.presentations && Object.hasOwn(reference.presentations, resultId)
          ? reference.presentations[resultId]
          : undefined
        if (reference.presentations ? !candidate : resultId !== sourceId) return yield* unavailable()
        if (metadata?.actionDiagnostic) {
          const diagnostic = Option.getOrUndefined(decodeDiagnostic(metadata.actionDiagnostic))
          return yield* (diagnostic ? displayFailure(diagnostic, result.outputs) : unavailable())
        }

        const renderer = candidate?.renderer ?? reference.renderer
        const selection = {
          id: resultId,
          types: reference.types,
          ...(candidate && { choice: true as const }),
          ...(renderer && { renderer }),
          ...(reference.automatic && { automatic: reference.automatic }),
          result: candidate ? { ...result, view: candidate.view } : result,
          origin: { messageID, callID, followup: metadata?.actionFollowup === true },
        }
        const presentation = ActionOutput.selectedPresentation(selection)
        if (!presentation) return yield* unavailable()
        const view = presentation.view
        if (view?.format !== "a2ui" && view?.attributes) {
          try {
            Widget.render(view.id, view.body, view.attributes, view.components)
          } catch (error) {
            if (!(error instanceof Widget.BindingError)) throw error
            return yield* displayFailure(
              { stage: "widget", path: `widgets.${error.resource}${error.path.slice(1)}` },
              result.outputs,
            )
          }
        }
        return selection
      })
    }
  }),
}
