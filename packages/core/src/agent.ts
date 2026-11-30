export * as Agent from "./agent.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Array, Context, Effect, Layer, Option, Schema, Semaphore, type Scope, Types } from "effect"
import { Agent } from "@opencode/schema/agent"
import type { ConfigAgent } from "@opencode/schema/config/agent"
import type { Tool } from "@opencode/schema/tool"
import { Bus } from "./bus.js"
import { KV } from "./kv.js"
import { Location } from "./location.js"
import { State } from "./state.js"
import { ActionCopy, type ActionPublication, type AdoptedAction } from "./tool/action-copy.js"

export const ID = Agent.ID
export type ID = typeof ID.Type
export const Name = Agent.Name
export type Name = Agent.Name
export const defaultID = ID.make("build")

export const Color = Agent.Color

export const Info = Agent.Info
export type Info = Agent.Info
export type BusinessSubagent = Agent.BusinessSubagent
export type BusinessSubagentSelection = Agent.BusinessSubagentSelection

interface BusinessRouting {
  readonly candidates: readonly Agent.BusinessSubagent[]
  readonly rules: readonly ConfigAgent.SubagentRoute[]
  readonly variables?: Schema.JsonObject
}

export { Event } from "@opencode/schema/agent"

export interface Selection {
  readonly id: ID
  readonly info: Info | undefined
}

const Adoption = Schema.Struct({
  provider: Schema.NonEmptyString,
  definition: Agent.BusinessSubagent,
  actions: Schema.optionalKey(Schema.Record(Schema.String, ActionCopy)),
})
type Adoption = typeof Adoption.Type
const decodeAdoption = Schema.decodeUnknownOption(Adoption)

type Mount = {
  readonly definition: Agent.BusinessSubagent
  readonly copies: Readonly<Record<string, ActionCopy>>
  readonly unavailable: readonly string[]
}

type MainAgentConfig = Pick<ConfigAgent.Info, "main_agent" | "system" | "variables">

type MainAgentMount = {
  reference?: string | null
  overrideSystem?: boolean
  variables?: Schema.JsonObject
}

type Data = {
  agents: Map<ID, Types.DeepMutable<Info>>
  mounts: Map<ID, Readonly<Record<string, ConfigAgent.SubagentMount>>>
  routes: Map<ID, readonly ConfigAgent.SubagentRoute[]>
  mainAgentMounts: Map<ID, MainAgentMount>
  mainAgents: Map<string, ConfigAgent.MainAgent>
  subagents: Map<string, Adoption[]>
  actionCatalogs: ActionPublication[]
  default?: ID
}

export type Editor = {
  list: () => readonly Types.DeepMutable<Info>[]
  get: (id: ID) => Types.DeepMutable<Info> | undefined
  default: (id: ID | undefined) => void
  update: (id: ID, fn: (agent: Types.DeepMutable<Info>) => void) => void
  remove: (id: ID) => void
  mountSubagents: (id: ID, pins: Readonly<Record<string, ConfigAgent.SubagentMount>>) => void
  setSubagentRoutes: (id: ID, routes: readonly ConfigAgent.SubagentRoute[]) => void
  configureMainAgent: (id: ID, config: MainAgentConfig) => void
  addMainAgent: (definition: ConfigAgent.MainAgent) => void
  addSubagent: (publication: Adoption) => void
  addActionCatalog: (publication: ActionPublication) => void
}

export interface Interface extends State.Transformable<Editor> {
  readonly get: (id: ID) => Effect.Effect<Info | undefined>
  readonly resolve: (id?: ID | string) => Effect.Effect<Info | undefined>
  readonly select: (id?: ID) => Effect.Effect<Selection>
  readonly list: () => Effect.Effect<Info[]>
  readonly registerSubagent: (
    provider: string,
    definition: Agent.BusinessSubagent,
  ) => Effect.Effect<State.Registration, never, Scope.Scope>
  readonly registerActionCatalog: (publication: ActionPublication) => Effect.Effect<State.Registration, never, Scope.Scope>
  readonly businessActionTools: (request: Tool.RequestContext) => Effect.Effect<ReadonlyMap<string, AdoptedAction | undefined>>
  readonly businessSubagents: (id: ID) => Effect.Effect<readonly Agent.BusinessSubagent[]>
  readonly businessRouting: (id: ID) => Effect.Effect<BusinessRouting | undefined>
  readonly businessSubagent: (id: ID) => Effect.Effect<Agent.BusinessSubagent | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Agent") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const kv = yield* KV.Service
    const location = yield* Location.Service
    const adoptions = new Map<string, Adoption | undefined>()
    const adoptionLock = Semaphore.makeUnsafe(1)
    const selectable = (agent: Info | undefined) =>
      agent && agent.mode !== "subagent" && !agent.hidden ? agent : undefined
    const selectedDefault = (data: Data) => {
      const configured = data.default ? selectable(data.agents.get(data.default)) : undefined
      if (configured) return configured
      const build = selectable(data.agents.get(defaultID))
      if (build) return build
      for (const agent of data.agents.values()) {
        const fallback = selectable(agent)
        if (fallback) return fallback
      }
    }
    const mainAgent = (data: Data, id: ID) => {
      const reference = data.mainAgentMounts.get(id)?.reference
      if (reference) return data.mainAgents.get(reference)
    }
    const effectiveAgent = (data: Data, agent: Info): Info => {
      const system = mainAgent(data, agent.id)?.system
      return system === undefined || data.mainAgentMounts.get(agent.id)?.overrideSystem ? agent : { ...agent, system }
    }
    const list = (data: Data) => {
      const agents = Array.fromIterable(data.agents.values())
      const selected = selectedDefault(data)
      const ordered = selected ? [selected, ...agents.filter((agent) => agent.id !== selected.id)] : agents
      return ordered.map((agent) => effectiveAgent(data, agent))
    }
    const resolveMount = (id: ID, name: string, options?: { adopt: true }) =>
      adoptionLock.withPermit(
        Effect.gen(function* () {
          const key = `opencode.business-subagent-mount:${JSON.stringify([location.directory, location.workspaceID, id, name])}`
          if (!adoptions.has(key)) {
            adoptions.set(key, Option.getOrUndefined(decodeAdoption(yield* kv.get(key))))
          }

          const data = state.get()
          const pins = data.mounts.get(id)
          if (!data.agents.has(id) || !pins || !Object.hasOwn(pins, name)) return
          const mount = pins[name]
          const version = typeof mount === "string" ? mount : mount.version
          const saved = adoptions.get(key)
          const published = data.subagents.get(name) ?? []
          const eligible = saved ? published.filter((entry) => entry.provider === saved.provider) : published

          // A later version keeps the publisher eligible without changing an adopted definition.
          const publishedVersion = eligible.find((entry) => entry.definition.version === version)
          const source = eligible.length > 0 && saved?.definition.version === version ? saved : publishedVersion
          if (!source) return { version, provider: saved?.provider }
          const definition = typeof mount === "string" ? source.definition : { ...source.definition, ...mount }
          const existing = source.actions ?? {}
          const unavailable = publishedVersion ? [] : source.definition.actions.filter((name) => !Object.hasOwn(existing, name))
          if (!options?.adopt) return { version, definition, copies: existing, unavailable }

          // A role that is no longer published cannot adopt a different version's Action under an old reference.
          const names = new Set([...source.definition.actions, ...definition.actions].filter((name) => !unavailable.includes(name)))
          const additions = Array.fromIterable(names).flatMap((name) => {
            if (Object.hasOwn(existing, name)) return []
            const owner = data.actionCatalogs.findLast((catalog) => catalog.definitions.has(name))
            const action = owner?.definitions.get(name)
            return action ? [[name, action] as const] : []
          })
          const adopted = additions.length === 0 ? source : { ...source, actions: { ...existing, ...Object.fromEntries(additions) } }
          // Only a reconciled registration can become an adopted copy.
          if (adopted !== saved) {
            yield* kv.set(key, adopted).pipe(
              Effect.tap(() => Effect.sync(() => adoptions.set(key, adopted))),
              Effect.uninterruptible,
            )
          }
          return { version, definition, copies: adopted.actions ?? {}, unavailable }
        }),
      )
    const notifyAgents = State.changes(list, () => bus.publish(Agent.Event.Updated, {}).pipe(Effect.asVoid))
    const reconcileAdoptions = Effect.gen(function* () {
      const data = state.get()
      for (const [id, pins] of data.mounts) {
        for (const name of Object.keys(pins)) {
          if (data.subagents.has(name)) yield* resolveMount(id, name, { adopt: true })
        }
      }
    })
    const state: State.Interface<Data, Editor> = State.create<Data, Editor>({
      name: "agent",
      initial: () => ({
        agents: new Map(),
        mounts: new Map(),
        routes: new Map(),
        mainAgentMounts: new Map(),
        mainAgents: new Map(),
        subagents: new Map(),
        actionCatalogs: [],
      }),
      editor: (editor) => ({
        list: () => Array.fromIterable(editor.agents.values()),
        get: (id) => editor.agents.get(id),
        default: (id) => {
          editor.default = id
        },
        update: (id, fn) => {
          const current = editor.agents.get(id) ?? (Info.default(id) as Types.DeepMutable<Info>)
          if (!editor.agents.has(id)) editor.agents.set(id, current)
          fn(current)
          current.id = id
        },
        remove: (id) => {
          editor.agents.delete(id)
          editor.mounts.delete(id)
          editor.routes.delete(id)
          editor.mainAgentMounts.delete(id)
        },
        mountSubagents: (id, pins) => editor.mounts.set(id, pins),
        setSubagentRoutes: (id, routes) => editor.routes.set(id, routes),
        configureMainAgent: (id, config) => {
          if (config.main_agent === undefined && config.system === undefined && config.variables === undefined) return
          const previous = editor.mainAgentMounts.get(id)
          editor.mainAgentMounts.set(id, {
            reference: config.main_agent !== undefined ? config.main_agent : previous?.reference,
            overrideSystem: config.system !== undefined || previous?.overrideSystem,
            variables: config.variables === undefined ? previous?.variables : { ...previous?.variables, ...config.variables },
          })
        },
        addMainAgent: (definition) => editor.mainAgents.set(definition.name, definition),
        addSubagent: (publication) => {
          const { name } = publication.definition
          const published = editor.subagents.get(name)
          if (published) published.push(publication)
          else editor.subagents.set(name, [publication])
        },
        addActionCatalog: (publication) => { editor.actionCatalogs.push(publication) },
      }),
      notify: Effect.fnUntraced(function* () {
        yield* reconcileAdoptions
        yield* notifyAgents(state.get())
      }),
    })

    const businessMounts = Effect.fn("Agent.businessMounts")(function* (id: ID) {
      const data = state.get()
      if (!data.agents.has(id)) return []
      const candidates: Mount[] = []
      for (const name of Object.keys(data.mounts.get(id) ?? {})) {
        const mount = yield* resolveMount(id, name)
        if (!mount) continue
        if (mount.definition) {
          candidates.push(mount)
          continue
        }
        const published = data.subagents.get(name) ?? Array.fromIterable(data.subagents.values()).flat()
        const available = published
          .filter((entry) => !mount.provider || entry.provider === mount.provider)
          .map(({ provider, definition }) => ({ provider, name: definition.name, version: definition.version }))
        yield* Effect.logWarning("Unknown business subagent", {
          host: id,
          name,
          version: mount.version,
          provider: mount.provider,
          available,
        })
      }
      return candidates
    })
    const businessSubagents = (id: ID) => businessMounts(id).pipe(Effect.map((mounts) => mounts.map(({ definition }) => definition)))

    return Service.of({
      transform: state.transform,
      reload: state.reload,
      get: Effect.fn("Agent.get")(function* (id) {
        const data = state.get()
        const agent = data.agents.get(id)
        return agent && effectiveAgent(data, agent)
      }),
      resolve: Effect.fnUntraced(function* (id) {
        const data = state.get()
        const agent = id === undefined ? selectedDefault(data) : data.agents.get(ID.make(id))
        return agent && effectiveAgent(data, agent)
      }),
      select: Effect.fn("Agent.select")(function* (id) {
        const data = state.get()
        const agent = id === undefined ? selectedDefault(data) : data.agents.get(id)
        return { id: id ?? agent?.id ?? defaultID, info: agent && effectiveAgent(data, agent) }
      }),
      list: Effect.fn("Agent.list")(function* () {
        return list(state.get())
      }),
      registerSubagent: Effect.fn("Agent.registerSubagent")(function* (provider, definition) {
        const publication = Schema.decodeUnknownSync(Adoption)({ provider, definition })
        return yield* state.transform((editor) => editor.addSubagent(publication))
      }),
      registerActionCatalog: (publication) => state.transform((editor) => editor.addActionCatalog(publication)),
      businessActionTools: Effect.fn("Agent.businessActionTools")(function* (request) {
        const mounts = yield* businessMounts(request.agent)
        const selection = request.subagent
        const mount = selection
          ? mounts.find(({ definition }) => definition.name === selection.name && definition.version === selection.version)
          : mounts.length === 1 ? mounts[0] : undefined
        const tools = new Map<string, AdoptedAction | undefined>()
        if (!mount) return tools

        for (const name of mount.definition.actions) {
          if (!Object.hasOwn(mount.copies, name)) {
            if (mount.unavailable.includes(name)) tools.set(name, undefined)
            continue
          }
          const copy = mount.copies[name]
          const sources = state.get().actionCatalogs.filter((catalog) =>
            catalog.provider === copy.provider && catalog.provides(copy.definition.target),
          )
          const publisher = sources.findLast((catalog) => catalog.matches(copy)) ?? (sources.length === 1 ? sources[0] : undefined)
          const unavailable = (reason: string) => Effect.logWarning("Cannot use adopted Action", {
            host: request.agent,
            subagent: mount.definition.name,
            version: mount.definition.version,
            action: name,
            target: copy.definition.target,
            reason,
          }).pipe(Effect.as(undefined))
          const action = yield* publisher
            ? publisher.restore(copy).pipe(
                Effect.map((tool) => ({ publication: publisher, tool })),
                Effect.catch((error) => unavailable(error.message)),
              )
            : unavailable(sources.length === 0 ? "Target is not registered" : "Target has multiple registrations")
          tools.set(name, action)
        }
        return tools
      }),
      businessSubagents,
      businessRouting: Effect.fnUntraced(function* (id) {
        const data = state.get()
        const host = data.mainAgentMounts.get(id)
        const definition = mainAgent(data, id)
        const inlineRules = data.routes.get(id)
        if (host?.reference && !definition) {
          yield* Effect.logWarning("Main Agent declaration is unavailable", { host: id, mainAgent: host.reference })
          if (inlineRules === undefined) return { rules: [], candidates: [] }
        }
        const rules = inlineRules ?? definition?.subagent_routes ?? []
        if (rules.length === 0 && Object.keys(data.mounts.get(id) ?? {}).length === 0) return
        const variables = definition?.variables || host?.variables ? { ...definition?.variables, ...host?.variables } : undefined
        return { rules, candidates: yield* businessSubagents(id), variables }
      }),
      businessSubagent: Effect.fn("Agent.businessSubagent")(function* (id) {
        const candidates = yield* businessSubagents(id)
        return candidates.length === 1 ? candidates[0] : undefined
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Bus.node, KV.node, Location.node] })
