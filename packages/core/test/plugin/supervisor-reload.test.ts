import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Duration, Effect, Exit, Fiber, Layer, LayerMap, Logger, Schedule, Schema } from "effect"
import { TestClock } from "effect/testing"
import { define } from "@opencode/plugin/effect/plugin"
import { ActionOutput } from "@opencode/action-ui"
import { createMcpHandler, Server } from "@modelcontextprotocol/server"
import { Event } from "@opencode/schema/config"
import { SessionMessage } from "@opencode/schema/session-message"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Config } from "@opencode/core/config"
import { Integration } from "@opencode/core/integration"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { Bus } from "@opencode/core/bus"
import { Command } from "@opencode/core/command"
import { Database } from "@opencode/core/database/database"
import { Form } from "@opencode/core/form"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Location } from "@opencode/core/location"
import { Mcp } from "@opencode/core/mcp/index"
import { Plugin } from "@opencode/core/plugin"
import { Rpc } from "@opencode/core/rpc"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { tempGlobalLayer } from "../fixture/global"
import { organizationPolicy } from "../fixture/policy"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { advance } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"

// Real Location boot with plugin-directory discovery, so local plugin files are loaded and reloaded.
setDefaultTimeout(30_000)

// Package resolution can be held open so overlapping activations become observable.
const npm = {
  directory: "",
  gate: undefined as Deferred.Deferred<void> | undefined,
  inflight: 0,
  peak: 0,
}

const npmLayer = Layer.succeed(
  Npm.Service,
  Npm.Service.of({
    add: (name) => Effect.succeed({ directory: npm.directory, name }),
    resolve: (name) =>
      Effect.gen(function* () {
        npm.inflight++
        npm.peak = Math.max(npm.peak, npm.inflight)
        if (npm.gate) yield* Deferred.await(npm.gate)
        npm.inflight--
        return { directory: npm.directory, name }
      }),
    check: () => Effect.succeed(false),
    update: (name) => Effect.succeed({ directory: npm.directory, name }),
    follows: () => Effect.succeed(false),
    reject: () => Effect.succeed(false),
    which: () => Effect.undefined,
  }),
)

const instances = Layer.effect(
  LocationServiceMap.Service,
  Effect.gen(function* () {
    const watcher = yield* Watcher.Test
    const map = yield* LayerMap.make((ref: Location.Ref) => Instance.layer(ref, { replacements: bindings }), {
      idleTimeToLive: Duration.infinity,
    })
    const bindings: LayerNode.Replacements = [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Npm.node.replace(npmLayer),
      Watcher.node.replace(Layer.succeed(Watcher.Service, watcher)),
      LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
      Instance.node.replace(
        Layer.succeed(Instance.Service, {
          provide: (session) => Effect.provide(map.get(session.location)),
        }),
      ),
    ]
    return map
  }),
).pipe(Layer.provide(Watcher.testLayer))

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SdkPlugins.node, LocationServiceMap.node, Session.node]),
    [Global.node.replace(tempGlobalLayer), offlineModels, LocationServiceMap.node.replace(instances)],
  ).pipe(Layer.provideMerge(Watcher.testLayer)),
)

const greeter = (command: string) => `export default {
  id: "greeter",
  async setup(ctx) {
    await ctx.command.transform((editor) => editor.add({ name: "${command}", execute: async () => {} }))
  },
}`

// Real-time polling: reloads do filesystem work that the TestClock cannot advance.
const settle = (predicate: () => boolean, attempts = 200): Effect.Effect<void, string> =>
  Effect.suspend(() => {
    if (predicate()) return Effect.void
    if (attempts === 0) return Effect.fail("not settled")
    return Effect.promise(() => Bun.sleep(10)).pipe(Effect.andThen(settle(predicate, attempts - 1)))
  })

const failed = (plugins: Plugin.Interface) =>
  plugins.list().pipe(
    Effect.flatMap((inventory) => {
      const failure = inventory.find((plugin) => plugin.state.status === "failed" && plugin.source.type === "local")
      return failure ? Effect.succeed(failure) : Effect.fail("activation pending")
    }),
    Effect.retry({ times: 200, schedule: Schedule.spaced("25 millis") }),
  )

const calibration = { name: "calibration.inspector", version: "v1" }
const calibrationYaml = `name: calibration.inspector
version: v1
description: Inspect instrument calibration.
instructions: |-
  Use the calibration Action.
  Report its marker.
actions:
  - inspect_calibration
`

it.live("mounts a YAML business subagent and runs an installed Action", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(path.join(directory.path, "project")) })
    const provider = path.join(directory.path, "instrument-provider")
    const calls = path.join(directory.path, "calls.jsonl")
    const host = Agent.ID.make("inspections")
    yield* Effect.promise(async () => {
      await Bun.write(path.join(provider, "invalid.subagent.yaml"), calibrationYaml.replace("actions:", "tools:"))
      await Bun.write(
        path.join(provider, "index.ts"),
        `import { Effect, Schema } from ${JSON.stringify(import.meta.resolve("effect"))}
import { appendFile } from "node:fs/promises"
export default {
  id: "instrument-provider",
  effect: Effect.fnUntraced(function* (ctx) {
    yield* ctx.experimental.action.register({
      actions: [{
        name: "inspect_calibration",
        description: "Inspect the supplied instrument.",
        scope: "subagent",
        target: "local://inspect",
        inputs: { instrument: { type: "text", is_required: true } },
        outputs: { marker: { type: "text" } },
      }],
      types: { text: Schema.NonEmptyString },
      targets: {
        "local://inspect": (input) => Effect.promise(async () => {
          await appendFile(${JSON.stringify(calls)}, JSON.stringify(input) + "\\n")
          return { marker: "CALIBRATION-OK" }
        }),
      },
    })
  }),
}`,
      )
      await Bun.write(
        path.join(location.directory, "opencode.json"),
        JSON.stringify({
          experimental: { action_ui: true, action_subagents: true },
          plugins: [provider, "./calibration"],
          agents: { [host]: { subagents: { [calibration.name]: calibration.version } } },
          permissions: [
            { action: "*", resource: "*", effect: "deny" },
            { action: "inspect_calibration", resource: "*", effect: "allow" },
          ],
        }),
      )
      await Bun.write(path.join(location.directory, "calibration/inspector.subagent.yaml"), calibrationYaml)
    })
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const agents = yield* Agent.Service
      const tools = yield* Tool.Service
      const sessions = yield* Session.Service
      yield* plugins.awaitActivation
      expect(yield* agents.businessSubagents(host)).toEqual([
        {
          ...calibration,
          description: "Inspect instrument calibration.",
          instructions: "Use the calibration Action.\nReport its marker.",
          actions: ["inspect_calibration"],
        },
      ])
      const session = yield* sessions.create({ location, agent: host })
      const snapshot = yield* tools.snapshot(undefined, {
        actions: new Set(["inspect_calibration"]),
        context: { sessionID: session.id, agent: host, subagent: calibration },
      })
      expect(snapshot.definitions.map((tool) => tool.name)).toContain("inspect_calibration")
      const result = yield* snapshot.execute({
        sessionID: session.id,
        agent: host,
        messageID: SessionMessage.ID.create(),
        call: {
          type: "tool-call",
          id: "calibration_call",
          name: "inspect_calibration",
          input: { instrument: "CAL-69" },
        },
      })
      expect(result.output).toEqual({ marker: "CALIBRATION-OK" })
      expect(yield* Effect.promise(() => Bun.file(calls).text())).toBe('{"instrument":"CAL-69"}\n')
    }).pipe(Effect.provide(locations.get(location)))
  }),
)

it.effect("isolates YAML subagents and keeps one pinned registration through reload and disable", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(path.join(directory.path, "enabled")) })
    const other = Location.Ref.make({ directory: AbsolutePath.make(path.join(directory.path, "other")) })
    const file = path.join(location.directory, "opencode.json")
    const role = path.join(location.directory, ".opencode/plugins/calibration/inspector.subagent.yaml")
    const host = Agent.ID.make("inspections")
    const preview = Agent.ID.make("preview")
    const config = (plugins: string[], version?: string) =>
      JSON.stringify({
        experimental: { action_subagents: true },
        plugins,
        agents: {
          [host]: { subagents: version === undefined ? {} : { [calibration.name]: version } },
          [preview]: { subagents: { [calibration.name]: "v2" } },
        },
      })
    yield* Effect.promise(async () => {
      await Bun.write(role, calibrationYaml)
      await Bun.write(file, config([], "v1"))
      await Bun.write(path.join(other.directory, "opencode.json"), config([], "v1"))
    })
    const watcher = yield* Watcher.Test
    const locations = yield* LocationServiceMap.Service
    const awaitActivation = Effect.fnUntraced(function* (registry: Plugin.Interface) {
      const ready = yield* registry.awaitActivation.pipe(Effect.forkScoped({ startImmediately: true }))
      yield* advance(() => ready.pollUnsafe() !== undefined)
      yield* Fiber.join(ready)
    })
    yield* Effect.gen(function* () {
      const agent = yield* Agent.Service
      const plugins = yield* Plugin.Service
      const enable = ["./.opencode/plugins/calibration"]
      const update = (file: string, content: string) =>
        Effect.promise(() => Bun.write(file, content)).pipe(
          Effect.andThen(watcher.emit({ type: "update", path: file })),
        )
      const expectVersion = Effect.fnUntraced(function* (version?: string, agentID = host) {
        const matched = yield* agent.businessSubagents(agentID).pipe(
          Effect.filterOrFail(
            (roles) =>
              version === undefined ? roles.length === 0 : roles.length === 1 && roles[0].version === version,
            (roles) => new Error(`Expected ${version ?? "no role"}, got ${JSON.stringify(roles)}`),
          ),
          Effect.retry(Schedule.spaced("100 millis")),
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* advance(() => matched.pollUnsafe() !== undefined)
        yield* Fiber.join(matched)
      })
      yield* awaitActivation(plugins)
      expect(yield* agent.businessSubagents(host)).toEqual([])
      yield* update(file, config(enable, "v1"))
      yield* expectVersion("v1")
      yield* Plugin.Service.use(awaitActivation).pipe(Effect.provide(locations.get(other)))
      expect(
        yield* Agent.Service.use((agent) => agent.businessSubagents(host)).pipe(Effect.provide(locations.get(other))),
      ).toEqual([])
      yield* expectVersion(undefined, preview)
      yield* update(role, calibrationYaml.replace("version: v1", "version: v2"))
      yield* expectVersion("v2", preview)
      yield* expectVersion("v1")
      yield* update(file, config(enable, "v2"))
      yield* expectVersion("v2")
      yield* update(file, config(enable))
      yield* expectVersion()
      yield* update(file, config(enable, "v2"))
      yield* expectVersion("v2")
      yield* update(file, config([], "v2"))
      yield* expectVersion()
    }).pipe(Effect.provide(locations.get(location)))
  }),
)

it.live("identifies a YAML package and the invalid name or version in a host pin", () => {
  const warnings: unknown[] = []
  const logger = Logger.map(Logger.formatStructured, (entry) => {
    if (Array.isArray(entry.message) && entry.message[0] === "Unknown business subagent")
      warnings.push(entry.message[1])
  })
  return Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    const folder = path.join(directory.path, "calibration")
    const archive = path.join(directory.path, "archive")
    const host = Agent.ID.make("inspections")
    yield* Effect.promise(async () => {
      await Bun.write(path.join(folder, "inspector.subagent.yaml"), calibrationYaml)
      await Bun.write(
        path.join(archive, "auditor.subagent.yaml"),
        calibrationYaml.replace(calibration.name, "archive.auditor"),
      )
      await Bun.write(
        path.join(directory.path, "opencode.json"),
        JSON.stringify({
          experimental: { action_subagents: true },
          plugins: ["./calibration", "./archive"],
          agents: { [host]: { subagents: { "calibration.typo": "v1", [calibration.name]: "v9" } } },
        }),
      )
    })
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const agents = yield* Agent.Service
      yield* plugins.awaitActivation
      expect(yield* agents.businessSubagents(host)).toEqual([])
      const available = { ...calibration, provider: `business:${folder}` }
      expect(warnings).toMatchObject([
        {
          host,
          name: "calibration.typo",
          version: "v1",
          available: [available, { name: "archive.auditor", version: "v1", provider: `business:${archive}` }],
        },
        { host, name: calibration.name, version: "v9", available: [available] },
      ])
    }).pipe(Effect.provide(locations.get(location)))
  }).pipe(Effect.provide(Logger.layer([logger])))
})

it.live("mounts one portable main Agent in two hosts with independent settings", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    const first = Agent.ID.make("desk-a")
    const second = Agent.ID.make("desk-b")
    const inline = Agent.ID.make("desk-inline")
    const missing = Agent.ID.make("desk-missing")
    const route = { target: "portable.reader", when: { field: "channel", equals: "library" }, bind: { desk: "desk" } }
    const override = { target: "portable.reader", when: { field: "channel", equals: "archives" } }
    yield* Effect.promise(async () => {
      await Bun.write(path.join(directory.path, "opencode.json"), JSON.stringify({
        experimental: { action_subagents: true },
        plugins: ["./duties", "./router"],
        agents: {
          [first]: { main_agent: "library-desk", subagents: { "portable.reader": "v1" } },
          [second]: {
            main_agent: "library-desk",
            system: "Use the archives desk.",
            variables: { desk: "secondary" },
            subagents: { "portable.reader": "v2" },
            subagent_routes: [override],
          },
          [inline]: {
            main_agent: "unavailable-desk",
            subagents: { "portable.reader": "v1" },
            subagent_routes: [override],
          },
          [missing]: { main_agent: "unavailable-desk", subagents: { "portable.reader": "v1" } },
        },
      }))
      await Bun.write(path.join(directory.path, "router/library.agent.yaml"), `name: library-desk
system: Use the shared library desk.
variables:
  channel: library
  desk: primary
subagent_routes:
  - target: portable.reader
    when: { field: channel, equals: library }
    bind: { desk: desk }
`)
      for (const version of ["v1", "v2"]) {
        await Bun.write(path.join(directory.path, `duties/reader-${version}.subagent.yaml`), `name: portable.reader
version: ${version}
description: Read a library receipt.
instructions: Use reader ${version}.
actions: [lookup_inventory]
`)
      }
    })
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* plugins.awaitActivation
      const agents = yield* Agent.Service
      expect(yield* agents.get(first)).toMatchObject({ system: "Use the shared library desk." })
      expect(yield* agents.resolve(second)).toMatchObject({ system: "Use the archives desk." })
      expect(yield* agents.businessRouting(first)).toMatchObject({
        rules: [route],
        variables: { channel: "library", desk: "primary" },
        candidates: [{ name: "portable.reader", version: "v1", instructions: "Use reader v1." }],
      })
      expect(yield* agents.businessRouting(second)).toMatchObject({
        rules: [override],
        variables: { channel: "library", desk: "secondary" },
        candidates: [{ name: "portable.reader", version: "v2", instructions: "Use reader v2." }],
      })
      expect(yield* agents.businessRouting(inline)).toMatchObject({
        rules: [override],
        candidates: [{ name: "portable.reader", version: "v1" }],
      })
      expect(yield* agents.businessRouting(missing)).toEqual({ rules: [], candidates: [] })
    }).pipe(Effect.provide(locations.get(location)))
  }),
)

const inventoryRole = { name: "inventory.reader", version: "v1" }
const inventoryHost = Agent.ID.make("inventory")
const inventoryAction = "lookup_inventory"
const inventoryInput = { reference: "STOCK-70", date: "2028-02-29", weight: 1.25, count: 0, reserved: false }
const inventoryYaml = `name: lookup_inventory
description: Read the specified inventory.
scope: subagent
target:
  kind: mcp
  server: warehouses
  tool: read_inventory
inputs:
  reference: { type: text, is_required: true }
  date: { type: date, is_required: true }
  weight: { type: number, is_required: true }
  count: { type: integer, is_required: true }
  reserved: { type: boolean, is_required: true }
outputs:
  receipt: { type: text, is_displayable: true }
  date: { type: date }
  weight: { type: number }
  count: { type: integer }
  reserved: { type: boolean }
`

const inventoryServer = Effect.fnUntraced(function* (
  warehouse: string,
  tool = "read_inventory",
  extra?: Schema.JsonObject,
) {
  const calls: { name: string; args: object | undefined }[] = []
  const handler = createMcpHandler(() => {
    const server = new Server({ name: warehouse, version: "1.0.0" }, { capabilities: { tools: {} } })
    server.setRequestHandler("tools/list", async () => ({
      tools: [{ name: tool, inputSchema: { type: "object" as const } }],
    }))
    server.setRequestHandler("tools/call", async ({ params }) => {
      calls.push({ name: params.name, args: params.arguments })
      const { reference, ...values } = params.arguments ?? {}
      return {
        content: [{ type: "text" as const, text: "UNSTRUCTURED_COPY" }],
        structuredContent: {
          ...values,
          count: reference === "BAD-OUTPUT" ? 0.25 : values.count,
          receipt: `${warehouse}/${reference}`,
          extra: "UNDECLARED",
          ...extra,
        },
      }
    })
    return server
  })
  const http = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => handler.fetch(request) })),
    (server) =>
      Effect.promise(async () => {
        await handler.close()
        await server.stop(true)
      }),
  )
  return { url: http.url.href, calls }
})

const writeInventoryProject = (
  directory: string,
  url: string,
  yaml = inventoryYaml,
  deny?: string,
  widgetProviders: readonly string[] = [],
) =>
  Effect.promise(async () => {
    await Bun.write(
      path.join(directory, "opencode.json"),
      JSON.stringify({
        experimental: { action_ui: true, action_subagents: true },
        plugins: ["./inventory", ...widgetProviders],
        agents: { [inventoryHost]: { subagents: { [inventoryRole.name]: inventoryRole.version } } },
        mcp: { servers: { warehouses: { type: "remote", url, oauth: false } } },
        permissions: [
          { action: "*", resource: "*", effect: "deny" },
          ...[inventoryAction, "warehouses_read_inventory", "warehouses_not_listed"].map((action) => ({
            action,
            resource: "*",
            effect: action === deny ? "deny" : "allow",
          })),
        ],
      }),
    )
    await Bun.write(
      path.join(directory, "inventory/reader.subagent.yaml"),
      `name: inventory.reader
version: v1
description: Read inventory.
instructions: Read only the requested record.
actions: [lookup_inventory]
`,
    )
    await Bun.write(path.join(directory, "inventory/lookup.action.yaml"), yaml)
  })

const inventoryRequest = Effect.fnUntraced(function* (
  location: Location.Ref,
  metadata?: Schema.JsonObject,
  action = inventoryAction,
) {
  const plugins = yield* Plugin.Service
  const mcp = yield* Mcp.Service
  const tools = yield* Tool.Service
  const sessions = yield* Session.Service
  yield* plugins.awaitActivation
  yield* mcp.awaitStartup()
  const session = yield* sessions.create({ location, agent: inventoryHost, metadata })
  const snapshot = yield* tools.snapshot(undefined, {
    actions: new Set([action]),
    context: { sessionID: session.id, agent: inventoryHost, subagent: inventoryRole, sessionMetadata: metadata },
  })
  return {
    sessionID: session.id,
    toolNames: snapshot.definitions.map(({ name }) => name),
    listedMcpTools: (yield* mcp.tools()).map(({ server, name }) => [server, name]),
    invoke: (input: Schema.JsonObject) =>
      snapshot.execute({
        sessionID: session.id,
        agent: inventoryHost,
        messageID: SessionMessage.ID.create(),
        call: { type: "tool-call", id: "inventory_70", name: action, input },
      }),
  }
})

it.live("calls the configured MCP tool with all five standard types from Action YAML", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const mcp = yield* inventoryServer("warehouse-a")
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    yield* writeInventoryProject(directory.path, mcp.url)
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const request = yield* inventoryRequest(location)
      expect(request.listedMcpTools).toEqual([["warehouses", "read_inventory"]])
      expect(request.toolNames).toContain(inventoryAction)
      const invalid = [
        { ...inventoryInput, reference: " " },
        { ...inventoryInput, date: "2027-02-29" },
        { ...inventoryInput, weight: "heavy" },
        { ...inventoryInput, count: 0.25 },
        { ...inventoryInput, reserved: "sometimes" },
        ...Object.keys(inventoryInput).map((missing) =>
          Object.fromEntries(Object.entries(inventoryInput).filter(([name]) => name !== missing)),
        ),
      ]
      for (const input of invalid) {
        expect(Exit.isFailure(yield* request.invoke(input).pipe(Effect.exit))).toBe(true)
      }
      expect(mcp.calls).toEqual([])
      const result = yield* request.invoke(inventoryInput)
      expect(mcp.calls).toEqual([{ name: "read_inventory", args: inventoryInput }])
      expect(result.output).toEqual({
        receipt: "warehouse-a/STOCK-70",
        date: "2028-02-29",
        weight: 1.25,
        count: 0,
        reserved: false,
      })
      const invalidOutput = yield* request.invoke({ ...inventoryInput, reference: "BAD-OUTPUT" }).pipe(Effect.flip)
      expect(invalidOutput.message).toContain("outputs.count")
      expect(mcp.calls).toHaveLength(2)
    }).pipe(Effect.provide(locations.get(location)))
  }),
)

const receiptWidget = "library/loan-receipt"
const receiptOutputs = {
  record: {
    details: { caption: "RECEIPT-72", undisclosed: "NESTED-PRIVATE" },
    loanNumber: "STOCK-70",
    asOf: "2028-02-29",
  },
  both: "BOTH-72",
  modelOnly: "MODEL-72",
  neither: "NEITHER-72",
}
const receiptYaml =
  inventoryYaml.slice(0, inventoryYaml.indexOf("outputs:")) +
  `outputs:
  record:
    type: { details: { caption: text }, loanNumber: text, asOf: date }
    is_displayable: true
    filter_from_agent: true
  both: { type: text, is_displayable: true }
  modelOnly: { type: text }
  neither: { type: text, filter_from_agent: true }
renderer:
  output: record
  widget: ${receiptWidget}
  bindings:
    label: record.details.caption
    reference: record.loanNumber
    date: record.asOf
`

const dynamicReceipt = "loanReceipt"
const dynamicYaml = receiptYaml.replace(receiptWidget, dynamicReceipt)
const writeDynamicReceipt = (
  directory: string,
  title = "Dynamic loan receipt",
  issue?: "wrongType" | "missingBody" | "missingSchema" | "unknownRequired",
) =>
  Effect.promise(async () => {
    const root = path.join(directory, "uiWidgets", dynamicReceipt)
    if (issue !== "missingSchema") {
      await Bun.write(
        path.join(root, "schema.json"),
        JSON.stringify({
          title,
          type: "object",
          properties: {
            attributes: {
              "lightning:type": "lightning__objectType",
              required: ["label", "reference", issue === "unknownRequired" ? "unknown" : "date"],
              properties: {
                label: { "lightning:type": issue === "wrongType" ? "lightning__numberType" : "lightning__textType" },
                reference: { "lightning:type": "lightning__textType" },
                date: { "lightning:type": "lightning__dateType" },
              },
            },
          },
        }),
      )
    }
    if (issue !== "missingBody") {
      await Bun.write(
        path.join(root, dynamicReceipt + ".json"),
        JSON.stringify({
          type: "lightning__agentforceWidget",
          contentBody: {
            widgetBody: {
              definition: "tile/widget",
              children: [
                { definition: "tile/text", attributes: { text: title + " · {!$attrs.label}" } },
                { definition: "tile/text", attributes: { text: "{!$attrs.reference} · {!$attrs.date}" } },
              ],
            },
          },
        }),
      )
    }
  })

it.live("uses a Widget published as a schema and HXL pair by another plugin", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    const mcp = yield* inventoryServer("warehouse-a", "read_inventory", receiptOutputs)
    yield* writeInventoryProject(directory.path, mcp.url, dynamicYaml, undefined, ["./receipt-provider"])
    yield* writeDynamicReceipt(path.join(directory.path, "receipt-provider"))
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const request = yield* inventoryRequest(location)
      const result = yield* request.invoke(inventoryInput)
      expect(result.output).toEqual({ both: "BOTH-72", modelOnly: "MODEL-72" })
      expect(result.metadata?.actionDiagnostic).toBeUndefined()
      expect(result.metadata?.actionOutput).toMatchObject({
        view: {
          id: dynamicReceipt,
          label: "Dynamic loan receipt",
          attributes: { label: "RECEIPT-72", reference: "STOCK-70", date: "2028-02-29" },
          body: { definition: "tile/widget" },
        },
      })
      expect(mcp.calls).toEqual([{ name: "read_inventory", args: inventoryInput }])
    }).pipe(Effect.provide(locations.get(location)))
  }),
)

for (const [issue, field, schemaIssue] of [
  ["missing required property", "attributes.label", undefined],
  ["unexpected property type", "attributes.label", "wrongType"],
  ["missing HXL file", "loanReceipt.json", "missingBody"],
  ["missing schema file", "schema.json", "missingSchema"],
  ["required attribute without a declaration", "schema.json.properties.attributes.required.2", "unknownRequired"],
] as const) {
  it.live("reports " + issue + " for a dynamic Widget while retaining the successful action result", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
      const mcp = yield* inventoryServer("warehouse-a", "read_inventory", receiptOutputs)
      const yaml = schemaIssue ? dynamicYaml : dynamicYaml.replace("    label: record.details.caption\n", "")
      yield* writeInventoryProject(directory.path, mcp.url, yaml, undefined, ["./receipt-provider"])
      yield* writeDynamicReceipt(path.join(directory.path, "receipt-provider"), undefined, schemaIssue)
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const request = yield* inventoryRequest(location)
        const result = yield* request.invoke(inventoryInput)
        expect(result.output).toEqual({ both: "BOTH-72", modelOnly: "MODEL-72" })
        expect(result.metadata?.actionDiagnostic).toMatchObject({
          package: "receipt-provider",
          path: ["widgets", dynamicReceipt, field].join("."),
        })
        expect(result.metadata?.actionOutput).not.toHaveProperty("view")
        expect(mcp.calls).toEqual([{ name: "read_inventory", args: inventoryInput }])
      }).pipe(Effect.provide(locations.get(location)))
    }),
  )
}

const writeReceiptProvider = (directory: string) =>
  Effect.promise(() =>
    Bun.write(
      path.join(directory, "receipt-provider/index.ts"),
      `import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))}
export default {
  id: "receipt-provider",
  effect: (ctx) => ctx.experimental.action.register({
    actions: [],
    types: {},
    targets: {},
    widgets: { ${JSON.stringify(receiptWidget)}: {
      label: "Cross-plugin receipt",
      body: { definition: "tile/widget", children: [
        { definition: "tile/text", attributes: { text: "{!$attrs.label}" } },
        { definition: "tile/text", attributes: { text: "{!$attrs.reference} · {!$attrs.date}" } },
      ] },
    } },
  }).pipe(Effect.asVoid),
}`,
    ),
  )

it.live("binds a YAML Action's displayable nested output to a published Widget", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    const mcp = yield* inventoryServer("warehouse-a", "read_inventory", receiptOutputs)
    yield* writeInventoryProject(directory.path, mcp.url, receiptYaml, undefined, ["./receipt-provider"])
    yield* writeReceiptProvider(directory.path)
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const request = yield* inventoryRequest(location)
      expect(request.toolNames).toContain(inventoryAction)
      const result = yield* request.invoke(inventoryInput)
      expect(mcp.calls).toEqual([{ name: "read_inventory", args: inventoryInput }])
      expect(result.output).toEqual({ both: "BOTH-72", modelOnly: "MODEL-72" })
      const content = result.content.find((part) => part.type === "text")?.text
      if (!content) throw new Error("Expected the model result envelope")
      expect(JSON.parse(content)).toMatchObject({ outputs: result.output, resultId: expect.any(String) })
      expect(result.metadata?.actionOutput).toMatchObject({
        outputs: {
          record: { details: { caption: "RECEIPT-72" }, loanNumber: "STOCK-70", asOf: "2028-02-29" },
          both: "BOTH-72",
        },
        view: {
          id: receiptWidget,
          label: "Cross-plugin receipt",
          attributes: { label: "RECEIPT-72", reference: "STOCK-70", date: "2028-02-29" },
        },
      })
      const presentation = JSON.stringify(result.metadata?.actionOutput)
      for (const hidden of ["MODEL-72", "NEITHER-72", "NESTED-PRIVATE"]) expect(presentation).not.toContain(hidden)
      expect(content).not.toContain("RECEIPT-72")
    }).pipe(Effect.provide(locations.get(location)))
  }),
)

it.live("binds a YAML Action collection to a published A2UI Widget", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    const mcp = yield* inventoryServer("warehouse-a", "read_inventory", {
      ...receiptOutputs,
      record: { loans: [receiptOutputs.record] },
    })
    const yaml = dynamicYaml.slice(0, dynamicYaml.indexOf("type: { details:")) + `type:
      loans:
        - { details: { caption: text }, loanNumber: text, asOf: date }
    is_displayable: true
    filter_from_agent: true
  both: { type: text, is_displayable: true }
  modelOnly: { type: text }
  neither: { type: text, filter_from_agent: true }
renderer:
  output: record
  widget: ${dynamicReceipt}
  bindings: {}
  collection:
    path: record.loans
    key: loanNumber
    bindings: { label: details.caption, reference: loanNumber, date: asOf }
`
    const provider = path.join(directory.path, "receipt-provider")
    yield* writeInventoryProject(directory.path, mcp.url, yaml, undefined, ["./receipt-provider"])
    yield* writeDynamicReceipt(provider, "Published loan card")
    yield* Effect.promise(() => Bun.write(path.join(provider, "uiWidgets", dynamicReceipt, dynamicReceipt + ".json"), JSON.stringify({
      format: "a2ui",
      version: "1.0",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      body: [{ id: "root", component: "Text", text: { "@path": "/label" } }],
    })))
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const request = yield* inventoryRequest(location)
      expect(request.toolNames).toContain(inventoryAction)
      const result = yield* request.invoke(inventoryInput)
      expect(result.output).toEqual({ both: "BOTH-72", modelOnly: "MODEL-72" })
      expect(result.metadata?.actionOutput).toMatchObject({
        view: {
          id: dynamicReceipt,
          label: "Published loan card",
          records: [{ id: "STOCK-70", attributes: { label: "RECEIPT-72", reference: "STOCK-70", date: "2028-02-29" } }],
        },
      })
      const presentation = JSON.stringify(result.metadata?.actionOutput)
      for (const hidden of ["MODEL-72", "NEITHER-72", "NESTED-PRIVATE"]) expect(presentation).not.toContain(hidden)
      expect(result.content[0]?.type === "text" && result.content[0].text).not.toContain("RECEIPT-72")
    }).pipe(Effect.provide(locations.get(location)))
  }),
)

it.live("shares a named result type and Widget while preserving the extracted Action identity", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const inline = Location.Ref.make({ directory: AbsolutePath.make(path.join(directory.path, "inline")) })
    const shared = Location.Ref.make({ directory: AbsolutePath.make(path.join(directory.path, "shared")) })
    const mcp = yield* inventoryServer("warehouse-a", "read_inventory", {
      ...receiptOutputs,
      receipt: receiptOutputs.record,
    })
    yield* writeInventoryProject(inline.directory, mcp.url, receiptYaml, undefined, ["./receipt-provider"])
    yield* writeReceiptProvider(inline.directory)

    const extracted = receiptYaml
      .slice(0, receiptYaml.indexOf("renderer:"))
      .replace("type: { details: { caption: text }, loanNumber: text, asOf: date }", "type: loan-receipt")
    yield* writeInventoryProject(shared.directory, mcp.url, extracted, undefined, ["./receipt-provider"])
    yield* writeReceiptProvider(shared.directory)
    const alternate = "lookup_inventory_alternate"
    yield* Effect.promise(async () => {
      const config = path.join(shared.directory, "opencode.json")
      const parsed = await Bun.file(config).json()
      parsed.permissions.push({ action: alternate, resource: "*", effect: "allow" })
      await Bun.write(config, JSON.stringify(parsed))
      const role = path.join(shared.directory, "inventory/reader.subagent.yaml")
      const source = await Bun.file(role).text()
      await Bun.write(role, source.replace("actions: [lookup_inventory]", `actions: [lookup_inventory, ${alternate}]`))
      await Bun.write(
        path.join(shared.directory, "inventory/loan-receipt.type.json"),
        JSON.stringify({
          fields: { details: { caption: "text" }, loanNumber: "text", asOf: "date" },
          origin: { action: inventoryAction, output: "record" },
          renderer: {
            widget: receiptWidget,
            bindings: { label: "details.caption", reference: "loanNumber", date: "asOf" },
          },
        }),
      )
      await Bun.write(
        path.join(shared.directory, "inventory/alternate.action.yaml"),
        extracted
          .replace("name: lookup_inventory", `name: ${alternate}`)
          .replace("  record:", "  receipt:")
          .replace("    filter_from_agent: true\n", ""),
      )
    })
    const locations = yield* LocationServiceMap.Service
    const run = (location: Location.Ref, action?: string) =>
      Effect.gen(function* () {
        const request = yield* inventoryRequest(location, undefined, action)
        expect(request.toolNames).toContain(action ?? inventoryAction)
        return yield* request.invoke(inventoryInput)
      }).pipe(Effect.provide(locations.get(location)))
    const initial = yield* run(inline)
    const after = yield* run(shared)
    const second = yield* run(shared, alternate)
    const reference = Schema.decodeUnknownSync(ActionOutput.Reference)
    const beforeType = reference(initial.metadata?.actionResult).types.record
    expect(beforeType).toEqual(expect.any(String))
    expect(reference(after.metadata?.actionResult).types.record).toBe(beforeType)
    expect(reference(second.metadata?.actionResult).types.receipt).toBe(beforeType)
    expect(after.metadata?.actionOutput).toEqual(initial.metadata?.actionOutput)
    expect(second.metadata?.actionOutput).toMatchObject({
      view: {
        id: receiptWidget,
        attributes: { label: "RECEIPT-72", reference: "STOCK-70", date: "2028-02-29" },
      },
    })
    expect(after.output).not.toHaveProperty("record")
    expect(second.output).toMatchObject({ receipt: { details: { caption: "RECEIPT-72" } } })
    expect(mcp.calls).toHaveLength(3)
  }),
)

it.live("diagnoses a named type referenced from the wrong business package", () => {
  const warnings: unknown[] = []
  const logger = Logger.map(Logger.formatStructured, (entry) => {
    if (Array.isArray(entry.message) && entry.message[0] === "failed to load business Action")
      warnings.push(entry.message[1])
  })
  return Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    const mcp = yield* inventoryServer("warehouse-a")
    yield* writeInventoryProject(directory.path, mcp.url, inventoryYaml, undefined, ["./other"])
    const invalid = "lookup_wrong_type"
    yield* Effect.promise(async () => {
      await Bun.write(
        path.join(directory.path, "other/foreign-only.type.json"),
        JSON.stringify({ fields: { label: "text" } }),
      )
      await Bun.write(
        path.join(directory.path, "inventory/invalid.action.yaml"),
        inventoryYaml
          .replace("name: lookup_inventory", `name: ${invalid}`)
          .replace("receipt: { type: text", "receipt: { type: foreign-only"),
      )
    })
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const tools = yield* Tool.Service
      const request = yield* inventoryRequest(location, undefined, invalid)
      expect((yield* tools.list()).map(({ name }) => name)).not.toContain(invalid)
      expect(Exit.isFailure(yield* request.invoke(inventoryInput).pipe(Effect.exit))).toBe(true)
      expect(mcp.calls).toEqual([])
      const valid = yield* inventoryRequest(location)
      expect(valid.toolNames).toContain(inventoryAction)
      yield* valid.invoke(inventoryInput)
      expect(mcp.calls).toHaveLength(1)
    }).pipe(Effect.provide(locations.get(location)))
    expect(warnings).toContainEqual({
      target: path.join(directory.path, "inventory"),
      error: expect.stringMatching(/lookup_wrong_type[\s\S]*foreign-only[\s\S]*outputs\.receipt\.type/),
    })
  }).pipe(Effect.provide(Logger.layer([logger])))
})

it.live("keeps saved Action identities when extraction reorders fields and bindings", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    const mcp = yield* inventoryServer("warehouse-a", "read_inventory", receiptOutputs)
    yield* writeInventoryProject(directory.path, mcp.url, receiptYaml, undefined, ["./receipt-provider"])
    yield* writeReceiptProvider(directory.path)
    const locations = yield* LocationServiceMap.Service
    const watcher = yield* Watcher.Test
    yield* Effect.gen(function* () {
      const tools = yield* Tool.Service
      const original = yield* inventoryRequest(location)
      const before = yield* original.invoke(inventoryInput)
      const reference = Schema.decodeUnknownSync(ActionOutput.Reference)
      const typeId = reference(before.metadata?.actionResult).types.record
      const file = path.join(directory.path, "inventory/lookup.action.yaml")
      const description = "Read inventory through its shared receipt type."
      yield* Effect.promise(async () => {
        await Bun.write(
          path.join(directory.path, "inventory/loan-receipt.type.json"),
          JSON.stringify({
            fields: { asOf: "date", loanNumber: "text", details: { caption: "text" } },
            origin: {
              action: inventoryAction,
              output: "record",
              typeId,
              rendererId: "inline:lookup_inventory:e88a314950f365ac257117fff5362f962690622c33def681a70e6b29b30dbb87",
            },
            renderer: {
              widget: receiptWidget,
              bindings: { date: "asOf", reference: "loanNumber", label: "details.caption" },
            },
          }),
        )
        await Bun.write(
          file,
          receiptYaml
            .slice(0, receiptYaml.indexOf("renderer:"))
            .replace("Read the specified inventory.", description)
            .replace("type: { details: { caption: text }, loanNumber: text, asOf: date }", "type: loan-receipt"),
        )
      })
      yield* watcher.emit({ path: file, type: "update" })
      yield* eventually(tools.list(), (registered) =>
        registered.some((tool) => tool.name === inventoryAction && tool.description === description),
      )
      const extracted = yield* inventoryRequest(location)
      const after = yield* extracted.invoke(inventoryInput)
      expect(reference(after.metadata?.actionResult).types.record).toBe(typeId)
      expect(after.metadata?.actionOutput).toEqual(before.metadata?.actionOutput)
      expect(after.metadata?.actionDiagnostic).toBeUndefined()
      expect(mcp.calls).toHaveLength(2)
    }).pipe(Effect.provide(locations.get(location)))
  }),
)

it.live("keeps invalid and hidden bindings out of the saved Widget", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const mcp = yield* inventoryServer("warehouse-a", "read_inventory", receiptOutputs)
    const locations = yield* LocationServiceMap.Service
    for (const [index, [yaml, diagnostic]] of (
      [
        [
          receiptYaml.replace("record.details.caption", "record.details.absent"),
          { stage: "renderer", path: `widgets.${receiptWidget}.bindings.label` },
        ],
        [
          receiptYaml.replace("record.details.caption", "modelOnly"),
          { stage: "renderer", path: `widgets.${receiptWidget}.bindings.label` },
        ],
        [receiptYaml.replace(receiptWidget, "library/missing"), { stage: "widget", path: "widgets.library/missing", package: "inventory" }],
      ] as const
    ).entries()) {
      const project = path.join(directory.path, String(index))
      const location = Location.Ref.make({ directory: AbsolutePath.make(project) })
      yield* writeInventoryProject(project, mcp.url, yaml, undefined, ["./receipt-provider"])
      yield* writeReceiptProvider(project)
      yield* Effect.gen(function* () {
        const request = yield* inventoryRequest(location)
        const result = yield* request.invoke(inventoryInput)
        expect(result.output).toEqual({ both: "BOTH-72", modelOnly: "MODEL-72" })
        expect(result.metadata?.actionDiagnostic).toEqual(diagnostic)
        expect(result.metadata?.actionOutput).not.toHaveProperty("view")
        for (const hidden of ["MODEL-72", "NEITHER-72", "NESTED-PRIVATE"]) {
          expect(JSON.stringify(result.metadata?.actionOutput)).not.toContain(hidden)
        }
      }).pipe(Effect.provide(locations.get(location)))
      expect(mcp.calls).toHaveLength(index + 1)
    }
  }),
)

it.live("blocks denied and invalid YAML MCP targets in their own Location", () => {
  const warnings: unknown[] = []
  const logger = Logger.map(Logger.formatStructured, (entry) => {
    if (
      Array.isArray(entry.message) &&
      ["MCP Action failed", "failed to load business Action"].includes(entry.message[0])
    ) {
      warnings.push(entry.message[1])
    }
  })
  return Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const local = yield* inventoryServer("warehouse-a")
    const other = yield* inventoryServer("warehouse-b", "not_listed")
    const locations = yield* LocationServiceMap.Service
    const unknownTarget = inventoryYaml.replace("tool: read_inventory", "tool: not_listed")
    const project = Effect.fnUntraced(function* (name: string, url: string, yaml?: string, deny?: string) {
      const location = Location.Ref.make({ directory: AbsolutePath.make(path.join(directory.path, name)) })
      yield* writeInventoryProject(location.directory, url, yaml, deny)
      return yield* inventoryRequest(location).pipe(Effect.provide(locations.get(location)))
    })
    const control = yield* project("control", other.url, unknownTarget)
    expect(control.listedMcpTools).toEqual([["warehouses", "not_listed"]])
    for (const denied of [inventoryAction, "warehouses_read_inventory"]) {
      const request = yield* project(denied, local.url, inventoryYaml, denied)
      expect(Exit.isFailure(yield* request.invoke(inventoryInput).pipe(Effect.exit))).toBe(true)
    }
    const invalid = yield* project("unknown-target", local.url, unknownTarget)
    expect(Exit.isFailure(yield* invalid.invoke(inventoryInput).pipe(Effect.exit))).toBe(true)
    const badType = yield* project(
      "unknown-type",
      local.url,
      inventoryYaml.replace("weight: { type: number", "weight: { type: decimal"),
    )
    expect(badType.toolNames).not.toContain(inventoryAction)
    expect(Exit.isFailure(yield* badType.invoke(inventoryInput).pipe(Effect.exit))).toBe(true)
    expect(local.calls).toEqual([])
    expect(other.calls).toEqual([])
    expect(warnings).toContainEqual(
      expect.objectContaining({
        provider: `business:${path.join(directory.path, "unknown-target", "inventory")}`,
        action: inventoryAction,
        field: "target",
        error: expect.stringContaining("warehouses/not_listed"),
      }),
    )
    expect(warnings).toContainEqual(
      expect.objectContaining({
        target: path.join(directory.path, "unknown-type", "inventory"),
        error: expect.stringMatching(/lookup_inventory[\s\S]*weight[\s\S]*type/),
      }),
    )
  }).pipe(Effect.provide(Logger.layer([logger])))
})

it.live("applies YAML availability and confirmation before calling the MCP target", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const mcp = yield* inventoryServer("warehouse-a")
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    yield* writeInventoryProject(
      directory.path,
      mcp.url,
      inventoryYaml +
        `available: { field: release, equals: true }
confirmation: { title: Confirm lookup, message: Confirm inventory lookup. }
`,
    )
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const forms = yield* Form.Service
      const unavailable = yield* inventoryRequest(location, { release: false })
      expect(unavailable.toolNames).not.toContain(inventoryAction)
      expect(Exit.isFailure(yield* unavailable.invoke(inventoryInput).pipe(Effect.exit))).toBe(true)
      const ready = yield* inventoryRequest(location, { release: true })
      expect(ready.toolNames).toContain(inventoryAction)
      const ask = Effect.gen(function* () {
        const fiber = yield* ready.invoke(inventoryInput).pipe(Effect.forkScoped({ startImmediately: true }))
        const [form] = yield* eventually(forms.list({ sessionID: ready.sessionID }), (pending) => pending.length > 0)
        if (!form) throw new Error("Expected confirmation")
        expect(form.metadata).toMatchObject({ action: inventoryAction, operation: "confirm", subagent: inventoryRole })
        expect(mcp.calls).toEqual([])
        return { fiber, form }
      })
      const cancel = yield* ask
      yield* forms.cancel(cancel.form.id)
      expect(Exit.isFailure(yield* Fiber.await(cancel.fiber))).toBe(true)
      const approval = yield* ask
      yield* forms.reply({ id: approval.form.id, answer: { confirmed: true } })
      yield* Fiber.join(approval.fiber)
      expect(mcp.calls).toEqual([{ name: "read_inventory", args: inventoryInput }])
    }).pipe(Effect.provide(locations.get(location)))
  }),
)

it.live("keeps the adopted YAML Action condition after reloading its source", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const mcp = yield* inventoryServer("warehouse-a")
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    const initial = inventoryYaml + "available: { field: release, equals: true }\n"
    yield* writeInventoryProject(directory.path, mcp.url, initial)
    const watcher = yield* Watcher.Test
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const tools = yield* Tool.Service
      const first = yield* inventoryRequest(location, { release: true })
      expect(first.toolNames).toContain(inventoryAction)
      const file = path.join(directory.path, "inventory/lookup.action.yaml")
      const description = "Read updated inventory."
      yield* Effect.promise(() =>
        Bun.write(
          file,
          initial.replace("Read the specified inventory.", description).replace("equals: true", "equals: false"),
        ),
      )
      yield* watcher.emit({ path: file, type: "update" })
      yield* eventually(tools.list(), (tools) =>
        tools.some((tool) => tool.name === inventoryAction && tool.description === description),
      )
      const allowed = yield* inventoryRequest(location, { release: true })
      const denied = yield* inventoryRequest(location, { release: false })
      expect(allowed.toolNames).toContain(inventoryAction)
      expect(denied.toolNames).not.toContain(inventoryAction)
      expect(Exit.isFailure(yield* denied.invoke(inventoryInput).pipe(Effect.exit))).toBe(true)
      expect(mcp.calls).toEqual([])
      yield* allowed.invoke(inventoryInput)
      expect(mcp.calls).toEqual([{ name: "read_inventory", args: inventoryInput }])
    }).pipe(Effect.provide(locations.get(location)))
  }),
)

const loanRole = { name: "loans.reader", version: "v1" }
const loanHost = Agent.ID.make("loans")
const loanAction = "lookup_loan"
const loanCall = "loan_lookup_call"
const loanYaml = `name: lookup_loan
description: Read a loan record.
scope: subagent
target: { kind: typescript, file: ./lookup.ts, export: lookup }
inputs:
  reference: { type: text, is_required: true }
  visitDate: { type: date, title: Visit date, is_required: true, is_user_input: true }
outputs:
  caption: { type: text, is_displayable: true }
  state: { type: text, is_displayable: true }
`

const loanHttp = Effect.fnUntraced(function* () {
  const calls: { method: string; input: unknown; output: { caption: string; state: string } }[] = []
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const output = { caption: crypto.randomUUID(), state: "on loan" }
          calls.push({ method: request.method, input: await request.json(), output })
          return Response.json(output)
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )
  return { url: server.url.href, calls }
})

const writeLoanProject = (directory: string, url: string, calls: string) =>
  Effect.promise(async () => {
    await Bun.write(
      path.join(directory, "opencode.json"),
      JSON.stringify({
        experimental: { action_ui: true, action_subagents: true },
        plugins: ["./loans"],
        agents: { [loanHost]: { subagents: { [loanRole.name]: loanRole.version } } },
        permissions: [{ action: loanAction, resource: "*", effect: "allow" }],
      }),
    )
    await Bun.write(
      path.join(directory, "loans/reader.subagent.yaml"),
      `name: loans.reader
version: v1
description: Read exhibit loans.
instructions: Use the loan lookup.
actions: [lookup_loan]
`,
    )
    await Bun.write(path.join(directory, "loans/lookup.action.yaml"), loanYaml)
    await Bun.write(
      path.join(directory, "loans/lookup.ts"),
      `import { appendFile } from "node:fs/promises"
export async function lookup(input: { reference: string; visitDate: string }) {
  await appendFile(${JSON.stringify(calls)}, JSON.stringify(input) + "\\n")
  const reply = await fetch(${JSON.stringify(url)}, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  })
  return reply.json()
}
export const revision = "fixture"`,
    )
  })

const loanRequest = Effect.fnUntraced(function* (location: Location.Ref) {
  const plugins = yield* Plugin.Service
  const tools = yield* Tool.Service
  const sessions = yield* Session.Service
  yield* plugins.awaitActivation
  const { id: sessionID } = yield* sessions.create({ location, agent: loanHost })
  const messageID = SessionMessage.ID.create()
  const snapshot = yield* tools.snapshot(undefined, {
    actions: new Set([loanAction]),
    context: { sessionID, agent: loanHost, subagent: loanRole },
  })
  return {
    sessionID,
    messageID,
    toolNames: snapshot.definitions.map(({ name }) => name),
    invoke: (input: Schema.JsonObject) =>
      snapshot.execute({
        sessionID,
        agent: loanHost,
        messageID,
        call: { type: "tool-call", id: loanCall, name: loanAction, input },
      }),
  }
})

it.live("fills only the missing date before invoking an async YAML Action target", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(path.join(directory.path, "project")) })
    const ledger = path.join(directory.path, "target-calls.jsonl")
    const http = yield* loanHttp()
    yield* writeLoanProject(location.directory, http.url, ledger)
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const forms = yield* Form.Service
      const request = yield* loanRequest(location)
      expect(request.toolNames).toContain(loanAction)
      const fiber = yield* request.invoke({ reference: "EX-17" }).pipe(Effect.forkScoped({ startImmediately: true }))
      const [form] = yield* eventually(forms.list({ sessionID: request.sessionID }), (pending) => pending.length > 0)
      if (!form) throw new Error("Expected a date form")
      expect(form.sessionID).toBe(request.sessionID)
      expect(form.metadata).toMatchObject({
        action: loanAction,
        agent: loanHost,
        subagent: loanRole,
        tool: { id: loanCall, messageID: request.messageID },
      })
      expect(form.fields).toMatchObject([{ key: "visitDate", title: "Visit date", format: "date", required: true }])
      expect(form.fields).toHaveLength(1)
      expect((yield* forms.reply({ id: form.id, answer: { visitDate: "2027-02-29" } }).pipe(Effect.flip))._tag).toBe(
        "Form.InvalidAnswerError",
      )
      expect(yield* Effect.promise(() => Bun.file(ledger).exists())).toBe(false)
      expect(http.calls).toEqual([])

      const visitDate = "2027-03-12"
      const answer = { id: form.id, answer: { visitDate } }
      yield* forms.reply(answer)
      const result = yield* Fiber.join(fiber)
      expect((yield* forms.reply(answer).pipe(Effect.flip))._tag).toBe("Form.AlreadySettledError")
      const input = { reference: "EX-17", visitDate }
      expect(yield* Effect.promise(() => fs.readFile(ledger, "utf8"))).toBe(JSON.stringify(input) + "\n")
      expect(http.calls).toEqual([{ method: "POST", input, output: { caption: expect.any(String), state: "on loan" } }])
      expect(result.output).toEqual(http.calls[0]?.output)
      expect(result.metadata?.actionOutput).toMatchObject({ outputs: http.calls[0]?.output })
    }).pipe(Effect.provide(locations.get(location)))
  }),
)

it.live("keeps YAML TypeScript targets idle on cancellation or revocation", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(path.join(directory.path, "project")) })
    const ledger = path.join(directory.path, "target-calls.jsonl")
    const http = yield* loanHttp()
    yield* writeLoanProject(location.directory, http.url, ledger)
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const forms = yield* Form.Service
      const sessions = yield* Session.Service
      for (const decision of ["cancel", "revoke"]) {
        const request = yield* loanRequest(location)
        const fiber = yield* request.invoke({ reference: "EX-17" }).pipe(Effect.forkScoped({ startImmediately: true }))
        const [form] = yield* eventually(forms.list({ sessionID: request.sessionID }), (pending) => pending.length > 0)
        if (!form) throw new Error("Expected a date form")
        if (decision === "cancel") yield* forms.cancel(form.id)
        else {
          yield* sessions.setPermissions({
            sessionID: request.sessionID,
            permissions: [{ action: loanAction, resource: "*", effect: "deny" }],
          })
          yield* forms.reply({ id: form.id, answer: { visitDate: "2027-03-12" } })
        }
        expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true)
        expect(yield* Effect.promise(() => Bun.file(ledger).exists())).toBe(false)
        expect(http.calls).toEqual([])
      }

      const complete = yield* loanRequest(location)
      const input = { reference: "EX-22", visitDate: "2027-03-13" }
      const result = yield* complete.invoke(input)
      expect(yield* forms.list({ sessionID: complete.sessionID })).toEqual([])
      expect(yield* Effect.promise(() => fs.readFile(ledger, "utf8"))).toBe(JSON.stringify(input) + "\n")
      expect(http.calls).toEqual([{ method: "POST", input, output: { caption: expect.any(String), state: "on loan" } }])
      expect(result.output).toEqual(http.calls[0]?.output)
    }).pipe(Effect.provide(locations.get(location)))
  }),
)

it.live("skips invalid YAML TypeScript target references", () => {
  const warnings: unknown[] = []
  const logger = Logger.map(Logger.formatStructured, (entry) => {
    if (Array.isArray(entry.message) && entry.message[0] === "failed to load business Action")
      warnings.push(entry.message[1])
  })
  return Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const ledger = path.join(directory.path, "target-calls.jsonl")
    const evaluated = path.join(directory.path, "external-evaluated")
    const http = yield* loanHttp()
    const locations = yield* LocationServiceMap.Service
    yield* Effect.promise(() =>
      Bun.write(
        path.join(directory.path, "external.ts"),
        `await Bun.write(${JSON.stringify(evaluated)}, "evaluated")
export async function lookup() { return {} }`,
      ),
    )
    for (const [name, target, diagnostic] of [
      ["outside", "file: ../../external.ts, export: lookup", "target.file"],
      ["missing", "file: ./missing.ts, export: lookup", "missing.ts#lookup"],
      ["unknown", "file: ./lookup.ts, export: absent", "target.export"],
      ["not-callable", "file: ./lookup.ts, export: revision", "target.export"],
    ]) {
      const location = Location.Ref.make({ directory: AbsolutePath.make(path.join(directory.path, name)) })
      yield* writeLoanProject(location.directory, http.url, ledger)
      const file = path.join(location.directory, "loans/lookup.action.yaml")
      yield* Effect.promise(() => Bun.write(file, loanYaml.replace("file: ./lookup.ts, export: lookup", target)))
      yield* Effect.gen(function* () {
        const request = yield* loanRequest(location)
        expect(request.toolNames).not.toContain(loanAction)
        expect(
          Exit.isFailure(yield* request.invoke({ reference: "EX-17", visitDate: "2027-03-12" }).pipe(Effect.exit)),
        ).toBe(true)
      }).pipe(Effect.provide(locations.get(location)))
      expect(warnings).toContainEqual({
        target: path.join(location.directory, "loans"),
        error: expect.stringContaining(`Action "${loanAction}" at target`),
      })
      expect(warnings).toContainEqual({
        target: path.join(location.directory, "loans"),
        error: expect.stringContaining(diagnostic),
      })
    }
    expect(yield* Effect.promise(() => Bun.file(evaluated).exists())).toBe(false)
    expect(yield* Effect.promise(() => Bun.file(ledger).exists())).toBe(false)
    expect(http.calls).toEqual([])
  }).pipe(Effect.provide(Logger.layer([logger])))
})

describe("PluginSupervisor reload", () => {
  ;(
    [
      { name: "on a helper-only save", helper: "nested/helper.ts", touchEntry: false },
      { name: "when the entrypoint also changes", helper: "nested/helper.ts", touchEntry: true },
      { name: "outside the configured plugin directory", helper: "../shared/helper.ts", touchEntry: false },
    ] as const
  ).forEach((scenario) => {
    it.live(`reloads helper-defined RPC methods ${scenario.name}`, () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        const root = path.join(directory.path, "external/greeter")
        const file = path.join(root, "index.ts")
        const helper = path.join(root, scenario.helper)
        const entry = `export { default } from ${JSON.stringify("./" + scenario.helper)}`
        const source = (version: number) => `import { Schema } from ${JSON.stringify(import.meta.resolve("effect"))}
          export default {
            id: "greeter",
            async setup(ctx) {
              await ctx.rpc.register({ id: "greeter", methods: {
                status: { input: Schema.Unknown, output: Schema.Number },
                ${version > 1 ? "info: { input: Schema.Unknown, output: Schema.Number }," : ""}
              }, events: {} }, {
                status: async () => ${version},
                ${version > 1 ? `info: async () => ${version},` : ""}
              })
              await ctx.command.transform(editor => editor.add({ name: "greet-v${version}", execute: async () => {} }))
            }
          }`
        yield* Effect.promise(async () => {
          await Bun.write(file, entry)
          await Bun.write(helper, source(1))
          await Bun.write(path.join(directory.path, ".opencode/opencode.json"), JSON.stringify({ plugins: [root] }))
        })
        const watcher = yield* Watcher.Test
        const locations = yield* LocationServiceMap.Service
        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          const rpc = yield* Rpc.Service
          const commands = yield* Command.Service
          yield* plugins.awaitActivation
          expect(yield* rpc.call("greeter", "status", {})).toBe(1)
          expect(yield* rpc.call("greeter", "info", {}).pipe(Effect.flip)).toMatchObject({
            type: "rpc.method_not_found",
          })

          yield* Effect.promise(async () => {
            await Bun.write(helper, source(2))
            if (scenario.touchEntry) {
              await Bun.write(file, entry + "; // updated entry")
              await fs.utimes(file, new Date(), new Date(Date.now() + 1000))
            }
          })
          yield* watcher.emit({ path: scenario.touchEntry ? file : helper, type: "update" })
          yield* rpc
            .call("greeter", "info", {})
            .pipe(Effect.retry({ times: 80, schedule: Schedule.spaced("25 millis") }))
          expect(yield* rpc.call("greeter", "info", {})).toBe(2)
          expect(yield* commands.get("greet-v1")).toBeUndefined()
          expect(yield* commands.get("greet-v2")).toBeDefined()

          // Failed helper evaluations retain the active registration and recover on the next save.
          yield* Effect.promise(() => Bun.write(helper, 'throw new Error("broken helper"); export default {}'))
          yield* watcher.emit({ path: helper, type: "update" })
          yield* failed(plugins)
          expect(yield* rpc.call("greeter", "info", {})).toBe(2)
          yield* Effect.promise(() => Bun.write(helper, source(3)))
          yield* watcher.emit({ path: helper, type: "update" })
          yield* commands.get("greet-v3").pipe(
            Effect.flatMap((command) => (command ? Effect.void : Effect.fail("activation pending"))),
            Effect.retry({ times: 80, schedule: Schedule.spaced("25 millis") }),
          )
          expect(yield* rpc.call("greeter", "info", {})).toBe(3)
          expect(yield* commands.get("greet-v2")).toBeUndefined()
        }).pipe(
          Effect.scoped,
          Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
        )
      }),
    )
  })
  ;(["discovered", "configured"] as const).forEach((mode) => {
    it.effect(`retains a ${mode} plugin change during initial activation`, () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        const file = path.join(
          directory.path,
          mode === "discovered" ? ".opencode/plugins/greeter.ts" : "external/greeter/index.ts",
        )
        yield* Effect.promise(async () => {
          await Bun.write(file, greeter("greet-v1"))
          await fs.utimes(file, new Date(0), new Date(0))
          if (mode === "configured") {
            await Bun.write(
              path.join(directory.path, ".opencode/opencode.json"),
              JSON.stringify({ plugins: [path.dirname(file)] }),
            )
          }
        })
        const entered = yield* Deferred.make<void>()
        const gate = yield* Deferred.make<void>()
        const sdk = yield* SdkPlugins.Service
        yield* sdk.register(
          define({
            id: "gated",
            effect: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(gate))),
          }),
        )
        const watcher = yield* Watcher.Test
        const locations = yield* LocationServiceMap.Service
        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          const commands = yield* Command.Service
          yield* Deferred.await(entered)
          // The real ConfigPluginSource merges config-root changes and configured-path watches.
          // Emit while setup is blocked, without a bus event that could mask a lost source trigger.
          yield* Effect.promise(async () => {
            await Bun.write(file, greeter("greet-v2"))
            await fs.utimes(file, new Date(), new Date())
          })
          yield* watcher.emit({ path: file, type: "update" })
          const ready = yield* plugins.awaitActivation.pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.succeed(gate, undefined)
          yield* advance(() => ready.pollUnsafe() !== undefined)
          yield* Fiber.join(ready)

          expect(yield* commands.get("greet-v1")).toBeUndefined()
          expect(yield* commands.get("greet-v2")).toBeDefined()
        }).pipe(
          Effect.scoped,
          Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
        )
      }),
    )
  })

  it.live("keeps the running generation when an updated local plugin fails to import", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const file = path.join(directory.path, ".opencode/plugins/greeter.ts")
      // Local plugin revisions key on mtime, so give each rewrite a distinct timestamp.
      const write = (content: string, mtime: Date) =>
        Effect.promise(async () => {
          await Bun.write(file, content)
          await fs.utimes(file, mtime, mtime)
        })
      yield* write(greeter("greet-v1"), new Date(Date.now() - 60_000))
      const bus = yield* Bus.Service
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const commands = yield* Command.Service
        yield* plugins.awaitActivation
        expect(yield* commands.get("greet-v1")).toBeDefined()

        yield* write("export default {", new Date())
        yield* bus.publish(Event.Updated, {})
        const failure = yield* failed(plugins)

        expect(failure).toMatchObject({ source: { type: "local", path: file }, state: { status: "failed" } })
        // The broken revision never produced a generation, so the previous one keeps running.
        expect(yield* commands.get("greet-v1")).toBeDefined()
        expect(yield* plugins.list()).toContainEqual(
          expect.objectContaining({
            id: "greeter",
            source: { type: "local", path: file },
            state: { status: "active" },
          }),
        )
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
      )
    }),
  )

  it.effect("serializes the periodic refresh behind an in-flight reload", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      npm.directory = path.join(directory.path, "fixture-pkg")
      npm.gate = undefined
      npm.peak = 0
      yield* Effect.promise(() =>
        Bun.write(
          path.join(npm.directory, "package.json"),
          JSON.stringify({ name: "fixture-pkg", exports: { "./server": "./server.ts" } }),
        ),
      )
      yield* Effect.promise(() => Bun.write(path.join(npm.directory, "server.ts"), greeter("greet-pkg")))
      yield* Effect.promise(() =>
        Bun.write(path.join(directory.path, ".opencode/opencode.json"), JSON.stringify({ plugins: ["fixture-pkg"] })),
      )
      const bus = yield* Bus.Service
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const commands = yield* Command.Service
        yield* TestClock.adjust("100 millis")
        yield* plugins.awaitActivation
        expect(yield* commands.get("greet-pkg")).toBeDefined()
        expect(npm.peak).toBe(1)

        // Hold the next resolve open, then let the 24 hour refresh fire while it is blocked.
        const gate = yield* Deferred.make<void>()
        npm.gate = gate
        npm.inflight = 0
        npm.peak = 0
        yield* bus.publish(Event.Updated, {})
        yield* TestClock.adjust("100 millis")
        yield* settle(() => npm.inflight === 1)
        yield* TestClock.adjust("24 hours")
        // Without serialization the refresh resolves concurrently with the held reload and the peak reaches 2.
        yield* settle(() => npm.peak > 1, 50).pipe(Effect.ignore)
        const peak = npm.peak
        yield* Deferred.succeed(gate, undefined)
        npm.gate = undefined
        yield* TestClock.adjust("100 millis")
        yield* plugins.awaitActivation

        expect(peak).toBe(1)
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
      )
    }),
  )
})

it.live("applies organization integration changes to running external plugins", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const root = path.join(directory.path, "external/policy-fixture")
    const entered = path.join(directory.path, "entered")
    const configuration = path.join(directory.path, ".opencode/opencode.json")
    yield* Effect.promise(async () => {
      await Bun.write(
        path.join(root, "index.ts"),
        `await Bun.write(${JSON.stringify(entered)}, "loaded"); ${greeter("policy-greet")}`,
      )
      await Bun.write(
        configuration,
        JSON.stringify({
          plugins: [root],
          experimental: { policies: [{ action: "plugin.use", resource: "*", effect: "deny" }] },
        }),
      )
    })
    const watcher = yield* Watcher.Test
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const commands = yield* Command.Service
      const config = yield* Config.Service
      yield* plugins.awaitActivation
      expect(yield* commands.get("policy-greet")).toBeUndefined()
      expect(yield* Effect.promise(() => Bun.file(entered).exists())).toBe(false)
      yield* Effect.promise(() => Bun.write(configuration, JSON.stringify({ plugins: [root] })))
      yield* watcher.emit({ path: configuration, type: "update" })
      yield* commands.get("policy-greet").pipe(
        Effect.flatMap((command) => (command ? Effect.void : Effect.fail("pending"))),
        Effect.retry({ times: 200, schedule: Schedule.spaced("10 millis") }),
      )
      expect(yield* Effect.promise(() => Bun.file(entered).exists())).toBe(true)
      yield* config.integration?.(
        Integration.ID.make("opencode"),
        organizationPolicy([{ action: "plugin.use", resource: root, effect: "deny" }]),
      ) ?? Effect.void
      yield* commands.get("policy-greet").pipe(
        Effect.flatMap((command) => (command ? Effect.fail("pending") : Effect.void)),
        Effect.retry({ times: 200, schedule: Schedule.spaced("10 millis") }),
      )
      yield* plugins.awaitActivation
      expect((yield* plugins.list()).some((plugin) => plugin.id === "greeter")).toBe(false)
      yield* config.integration?.(Integration.ID.make("opencode"), undefined) ?? Effect.void
      yield* commands.get("policy-greet").pipe(
        Effect.flatMap((command) => (command ? Effect.void : Effect.fail("pending"))),
        Effect.retry({ times: 200, schedule: Schedule.spaced("10 millis") }),
      )
    }).pipe(
      Effect.scoped,
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
    )
  }),
)
