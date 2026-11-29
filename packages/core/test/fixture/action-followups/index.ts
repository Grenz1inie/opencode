import type { Catalog, Definition } from "@opencode/plugin/action"
import { Plugin } from "@opencode/plugin/effect"
import { Rpc } from "@opencode/schema/rpc"
import { Tool } from "@opencode/schema/tool"
import { Effect, Schema, Scope } from "effect"

const actionName = "schedule_depot_visit"
const target = "fixture://depot-schedule"
const text = { type: "lightning__textType", is_required: true }
const receipt = Schema.Struct({
  reference: Schema.String,
  depot: Schema.String,
  visitDate: Schema.String,
})
const view = {
  label: "Depot schedule",
  body: {
    definition: "tile/widget",
    children: [
      { definition: "tile/text", attributes: { text: "{!$attrs.receipt.reference}", variant: "h2" } },
      { definition: "tile/text", attributes: { text: "{!$attrs.receipt.depot}" } },
      { definition: "tile/text", attributes: { text: "{!$attrs.receipt.visitDate}" } },
    ],
  },
}

const Entry = Schema.Struct({
  target: Schema.String,
  input: Schema.JsonObject,
  callID: Schema.String,
  sessionID: Schema.String,
})
type Entry = typeof Entry.Type

const Fixture = Rpc.define({
  id: "fixture.action-followup",
  methods: {
    trace: { input: Schema.toStandardSchemaV1(Schema.Null), output: Schema.toStandardSchemaV1(Schema.Array(Entry)) },
    rename: {
      input: Schema.toStandardSchemaV1(Schema.Struct({
        edit: Schema.NonEmptyString,
        retry: Schema.NonEmptyString,
        field: Schema.optionalKey(Schema.Literals(["visitDate", "depot"])),
      })),
      output: Schema.toStandardSchemaV1(Schema.Null),
    },
  },
  events: {},
})

export default Plugin.define({
  id: "fixture.action-followup",
  effect: Effect.fnUntraced(function* (context) {
    const scope = yield* Scope.Scope
    const entries: Entry[] = []
    const firstFailure = new Set<string>()
    const register = (labels: { edit: string; retry: string; field?: "visitDate" | "depot" }) => {
      const action = {
        name: actionName,
        description: "Schedule an inspection visit for the specified depot, reference and day.",
        available: ({ sessionMetadata }) => Effect.succeed(sessionMetadata?.pauseDepotVisits !== true),
        target,
        widget: "depot/visit",
        inputs: {
          reference: text,
          depot: text,
          visitDate: { type: "lightning__dateType", title: "Visit date", is_required: true },
          tenant: { ...text, bind: () => Effect.succeed("fixture-tenant-32") },
        },
        outputs: { receipt: { type: "receipt", is_displayable: true } },
        followups: {
          "edit-visit-date": {
            kind: "edit",
            label: labels.edit,
            field: labels.field ?? "visitDate",
            available: (input, { sessionMetadata }) =>
              Effect.succeed(sessionMetadata?.closedVisit !== input.reference),
          },
          "retry-visit": { kind: "retry", label: labels.retry },
        },
      } satisfies Definition

      return context.experimental.action.register({
        actions: [action],
        types: { receipt },
        widgets: { "depot/visit": view },
        targets: {
          [target]: (input, invocation) =>
            Effect.gen(function* () {
              entries.push({ target, input, callID: invocation.id, sessionID: invocation.sessionID })
              const failure = invocation.sessionID + "/" + input.reference

              if (input.reference === "RETRY-32" && !firstFailure.has(failure)) {
                firstFailure.add(failure)

                return yield* new Tool.Error({ message: "Fixture target fails on the first attempt." })
              }

              if (input.visitDate === "2026-12-20")
                return yield* Effect.die(new Error("Fixture target could not confirm the outcome."))

              return { receipt: { reference: input.reference, depot: input.depot, visitDate: input.visitDate } }
            }),
        },
      } satisfies Catalog).pipe(Scope.provide(scope))
    }

    let installed = yield* register({ edit: "Change visit date", retry: "Retry depot visit" })

    yield* context.rpc.register(Fixture, {
      trace: () => Effect.succeed(entries),
      rename: (labels) => Effect.gen(function* () {
        const previous = installed
        installed = yield* register(labels)
        yield* previous.dispose

        return null
      }),
    }).pipe(Effect.orDie)
  }),
})
