export * as ActionExamples from "./action-examples.js"

import { ToolFailure } from "@opencode/ai/effect"
import { CaseAction, CustomerReviews } from "@opencode/flight-action"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Config } from "../../config.js"
import { ConfigEntryObserver } from "../../config/plugin/entry-observer.js"
import { Flag } from "../../flag.js"
import { Form } from "../../form.js"
import { Permission } from "../../permission.js"

export const Plugin = {
  id: "opencode.tool.action-examples",
  effect: Effect.fn("ActionExamples.Plugin")(function* (ctx: Context) {
    const config = yield* Config.Service
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, ctx.tool.reload())
    const flags = yield* Flag.Service
    const permission = yield* Permission.Service
    const forms = yield* Form.Service
    yield* ctx.tool
      .transform((editor) => {
        if (!flags.resolve(loaded.entries).flight_action.enabled) return
        editor.add({
          name: CaseAction.action.name,
          options: { codemode: false },
          description: "Open the simulated support case form. Prefill known case details and omit unknown values.",
          input: CaseAction.Draft,
          execute: (draft, context) =>
            Effect.gen(function* () {
              const plan = CaseAction.prepare(draft)
              if (plan.kind === "unavailable") return yield* Effect.fail(new ToolFailure({ message: plan.message }))

              const state = yield* forms
                .ask({
                  sessionID: context.sessionID,
                  title: CaseAction.action.title,
                  fields: plan.fields,
                  metadata: {
                    kind: "action",
                    action: CaseAction.action.name,
                    ...(plan.kind === "registered" ? { editor: plan.editor } : {}),
                    tool: { messageID: context.messageID, id: context.id },
                  },
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: error.message, error })))
              if (state.status === "cancelled") return yield* Effect.die(new Form.CancelledError({ action: "case submission" }))

              const input = yield* Effect.try({
                try: () => CaseAction.fromAnswer(state.answer),
                catch: (error) => new ToolFailure({ message: "Invalid support case details", error }),
              })
              yield* permission.assert({
                action: CaseAction.action.name,
                resources: ["*"],
                save: ["*"],
                ...Permission.invocation(context),
              }).pipe(Effect.mapError((error) => new ToolFailure({ message: "Permission denied: submit_case", error })))

              yield* Effect.logDebug("Simulated case target invoked", { callID: context.id })
              return CaseAction.run(input)
            }),
        })
        editor.add({
          name: CustomerReviews.name,
          options: { codemode: false },
          description: "Show sample customer reviews. Set empty to true if the user asks for an empty review list.",
          input: CustomerReviews.Input,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: CustomerReviews.name,
                resources: ["*"],
                save: ["*"],
                ...Permission.invocation(context),
              }).pipe(Effect.mapError((error) => new ToolFailure({ message: "Permission denied: get_customer_reviews", error })))
              return CustomerReviews.run(input)
            }),
        })
      })
      .pipe(Effect.orDie)
  }),
}
