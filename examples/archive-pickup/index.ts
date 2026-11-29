import type { Catalog, Editor, Target } from "@opencode/plugin/action"
import { Plugin } from "@opencode/plugin/effect"
import { Rpc } from "@opencode/schema/rpc"
import { Effect, Schema } from "effect"

const actionName = "schedule_archive_pickup"
const activeTarget = "archive-local-a"
const widgetName = "archive/pickup-receipt"

const collectionDesk = Schema.Struct({
  branch: Schema.NonEmptyString,
  desk: Schema.NonEmptyString,
})

const receipt = Schema.Struct({
  reference: Schema.NonEmptyString,
  pickupDate: Schema.NonEmptyString,
  collectionDesk,
  marker: Schema.Literals(["ARCHIVE-A", "ARCHIVE-B"]),
})

const deskEditor = {
  definition: "archive/collection-desk-editor",
  title: "Archive collection desk",
  fields: [
    { path: ["branch"], type: "lightning__textType", title: "Archive branch", required: true },
    { path: ["desk"], type: "lightning__textType", title: "Collection desk", required: true },
  ],
} satisfies Editor

const Call = Schema.Struct({
  action: Schema.String,
  target: Schema.String,
  sessionID: Schema.String,
  callID: Schema.String,
  input: Schema.JsonObject,
})
type Call = typeof Call.Type

const Trace = Rpc.define({
  id: "example.archive-pickup",
  methods: {
    trace: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Array(Call)),
    },
  },
  events: {},
})

export default Plugin.define({
  id: "example.archive-pickup",
  effect: Effect.fnUntraced(function* (context) {
    const calls: Call[] = []

    const reserve = (target: string, marker: "ARCHIVE-A" | "ARCHIVE-B"): Target =>
      (input, invocation) =>
        Effect.sync(() => {
          calls.push({ action: actionName, target, sessionID: invocation.sessionID, callID: invocation.id, input })
          return { receipt: { ...input, marker } }
        })

    yield* context.experimental.action.register({
      actions: [{
        name: actionName,
        description:
          "Schedule a simulated archive pickup. Use the archive reference, pickup date, archive branch and collection desk supplied by the user. Omit unknown details so OpenCode can ask in a form.",
        target: activeTarget,
        renderer: "archive/pickup-renderer",
        inputs: {
          reference: { type: "lightning__textType", is_required: true },
          pickupDate: {
            type: "lightning__dateType",
            title: "Pickup date",
            is_required: true,
            is_user_input: true,
          },
          collectionDesk: { type: "archiveCollectionDesk", is_required: true, is_user_input: true },
        },
        outputs: { receipt: { type: "archivePickupReceipt", is_displayable: true } },
        followups: {
          "change-pickup-date": {
            kind: "edit",
            field: "pickupDate",
            label: "Change pickup date",
            available: (input, { sessionMetadata }) =>
              Effect.succeed(sessionMetadata?.closedPickup !== input.reference),
          },
        },
      }],
      targets: {
        "archive-local-a": reserve("archive-local-a", "ARCHIVE-A"),
        "archive-local-b": reserve("archive-local-b", "ARCHIVE-B"),
      },
      types: { archiveCollectionDesk: collectionDesk, archivePickupReceipt: receipt },
      editors: { archiveCollectionDesk: { lightningDesktopGenAi: deskEditor } },
      renderers: {
        "archive/pickup-renderer": { type: "archivePickupReceipt", widget: widgetName, output: "receipt" },
      },
      widgets: {
        [widgetName]: {
          label: "Archive pickup",
          body: {
            definition: "tile/widget",
            children: [
              { definition: "tile/text", attributes: { variant: "h2", text: "{!$attrs.reference}" } },
              { definition: "tile/text", attributes: { text: "{!$attrs.marker}" } },
              { definition: "tile/text", attributes: { text: "{!$attrs.pickupDate}" } },
              { definition: "tile/text", attributes: { text: "{!$attrs.collectionDesk.branch}" } },
              { definition: "tile/text", attributes: { text: "{!$attrs.collectionDesk.desk}" } },
            ],
          },
        },
      },
    } satisfies Catalog)

    yield* context.rpc.register(Trace, {
      trace: ({ sessionID }) => Effect.succeed(calls.filter((call) => call.sessionID === sessionID)),
    }).pipe(Effect.orDie)
  }),
})
