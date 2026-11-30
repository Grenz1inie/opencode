export * as ActionResult from "./action-result.js"

import { ActionOutput, Widget } from "@opencode/action-ui"
import type { Context } from "@opencode/plugin/effect/plugin"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { Effect, Option, Schema } from "effect"
import { Permission } from "../permission.js"
import { Session } from "../session.js"

const prefix = "result_"
const decodeID = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Tuple([SessionMessage.ID, Tool.CallID])))
const decodeReference = Schema.decodeUnknownOption(ActionOutput.Reference)
const decodePresentation = Schema.decodeUnknownOption(ActionOutput.Presentation)
const decodeDiagnostic = Schema.decodeUnknownOption(ActionOutput.Diagnostic)

export const referenceID = (context: Pick<Tool.Context, "messageID" | "id">) =>
  prefix + Buffer.from(JSON.stringify([context.messageID, context.id]), "utf8").toString("base64url")

const name = "show_action_result"
const businessRequest = (context: Tool.RequestContext) => !!(context.subagent || context.businessHost)
const unavailable = () => new Tool.Error({ message: "This Action result is unavailable for display in this session." })
const displayFailure = (diagnostic: ActionOutput.Diagnostic) => new Tool.Error({
  message: `Cannot display the saved Action result at ${diagnostic.package ? diagnostic.package + " / " : ""}${diagnostic.path}.`,
  metadata: { actionDiagnostic: diagnostic },
})

export const Plugin = {
  id: "opencode.tool.action-result",
  effect: Effect.fn("ActionResult.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const permission = yield* Permission.Service

    yield* ctx.tool.transform((editor) => editor.add({
      name,
      description: "Show one saved Action result as a card. Pass only its resultId. For a text-only reply, omit this tool.",
      options: { codemode: false },
      available: (request) => Effect.succeed(businessRequest(request)),
      input: Schema.Struct({ resultId: Schema.NonEmptyString }),
      execute: Effect.fn("ActionResult.show")(function* ({ resultId }, context) {
        if (!businessRequest(context) || !resultId.startsWith(prefix)) return yield* unavailable()
        const source = Option.getOrUndefined(decodeID(Buffer.from(resultId.slice(prefix.length), "base64url").toString("utf8")))
        if (!source) return yield* unavailable()
        const [messageID, callID] = source

        yield* permission.assertNotDenied({ action: name, resources: ["*"], save: [], ...Permission.invocation(context) })
          .pipe(Effect.mapError((error) => new Tool.Error({ message: error.message, error })))
        const session = Option.getOrUndefined(yield* sessions.get(context.sessionID).pipe(Effect.option))
        if (
          !session ||
          session.location.directory !== ctx.location.directory ||
          session.location.workspaceID !== ctx.location.workspaceID
        ) return yield* unavailable()

        const message = yield* sessions.message({ sessionID: context.sessionID, messageID, before: session.revert?.messageID })
        if (message?.type !== "assistant") return yield* unavailable()
        const part = message.content.find((part) => part.type === "tool" && part.id === callID)
        if (part?.type !== "tool" || part.state.status !== "completed") return yield* unavailable()
        const metadata = part.state.metadata
        const reference = Option.getOrUndefined(decodeReference(metadata?.actionResult))
        const result = Option.getOrUndefined(decodePresentation(metadata?.actionOutput))
        if (!reference || reference.id !== resultId || !result) return yield* unavailable()
        if (metadata?.actionDiagnostic) {
          const diagnostic = Option.getOrUndefined(decodeDiagnostic(metadata.actionDiagnostic))
          return yield* (diagnostic ? displayFailure(diagnostic) : unavailable())
        }

        const selection = {
          ...reference,
          result,
          origin: { messageID, callID, followup: metadata?.actionFollowup === true },
        }
        const presentation = ActionOutput.selectedPresentation(selection)
        if (!presentation) return yield* unavailable()
        const view = presentation.view
        if (view?.attributes) {
          try {
            Widget.render(view.id, view.body, view.attributes, view.components)
          } catch (error) {
            if (!(error instanceof Widget.BindingError)) throw error
            return yield* displayFailure({ stage: "widget", path: `widgets.${error.resource}${error.path.slice(1)}` })
          }
        }
        return { content: "Selected the saved result for display.", metadata: { actionResultSelection: selection } }
      }),
    }))
  }),
}
