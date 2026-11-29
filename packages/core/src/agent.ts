export * as Agent from "./agent.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Array, Context, Effect, Layer, Option, Schema, Semaphore, type Scope, Types } from "effect"
import { Agent } from "@opencode/schema/agent"
import type { ConfigAgent } from "@opencode/schema/config/agent"
import { Bus } from "./bus.js"
import { KV } from "./kv.js"
import { Location } from "./location.js"
import { State } from "./state.js"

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
}

export { Event } from "@opencode/schema/agent"

export interface Selection {
  readonly id: ID
  readonly info: Info | undefined
}

const Adoption = Schema.Struct({ provider: Schema.NonEmptyString, definition: Agent.BusinessSubagent })
type Adoption = typeof Adoption.Type
const decodeAdoption = Schema.decodeUnknownOption(Adoption)

type Data = {
  agents: Map<ID, Types.DeepMutable<Info>>
  mounts: Map<ID, Readonly<Record<string, ConfigAgent.SubagentMount>>>
  routes: Map<ID, readonly ConfigAgent.SubagentRoute[]>
  subagents: Map<string, Adoption[]>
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
  addSubagent: (publication: Adoption) => void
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
    const list = (data: Data) => {
      const agents = Array.fromIterable(data.agents.values())
      const selected = selectedDefault(data)
      if (!selected) return agents
      return [selected, ...agents.filter((agent) => agent.id !== selected.id)]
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
          if (eligible.length === 0) return { version }

          // A later version keeps the publisher eligible without changing an adopted definition.
          const source =
            saved?.definition.version === version ? saved : eligible.find((entry) => entry.definition.version === version)
          if (!source) return { version }
          // Only a reconciled registration can become an adopted copy.
          if (options?.adopt && source !== saved) {
            yield* kv.set(key, source).pipe(
              Effect.tap(() => Effect.sync(() => adoptions.set(key, source))),
              Effect.uninterruptible,
            )
          }
          const definition = typeof mount === "string" ? source.definition : { ...source.definition, ...mount }
          return { version, definition }
        }),
      )
    const notifyAgents = State.changes(list, () => bus.publish(Agent.Event.Updated, {}).pipe(Effect.asVoid))
    const state: State.Interface<Data, Editor> = State.create<Data, Editor>({
      name: "agent",
      initial: () => ({ agents: new Map(), mounts: new Map(), routes: new Map(), subagents: new Map() }),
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
        },
        mountSubagents: (id, pins) => editor.mounts.set(id, pins),
        setSubagentRoutes: (id, routes) => editor.routes.set(id, routes),
        addSubagent: (publication) => {
          const { name } = publication.definition
          const published = editor.subagents.get(name)
          if (published) published.push(publication)
          else editor.subagents.set(name, [publication])
        },
      }),
      notify: Effect.fnUntraced(function* (data) {
        for (const [id, pins] of data.mounts) {
          for (const name of Object.keys(pins)) {
            if (data.subagents.has(name)) yield* resolveMount(id, name, { adopt: true })
          }
        }
        yield* notifyAgents(state.get())
      }),
    })

    const businessSubagents = Effect.fn("Agent.businessSubagents")(function* (id: ID) {
      const data = state.get()
      if (!data.agents.has(id)) return []
      const candidates: Agent.BusinessSubagent[] = []
      for (const name of Object.keys(data.mounts.get(id) ?? {})) {
        const mount = yield* resolveMount(id, name)
        if (!mount) continue
        if (mount.definition) candidates.push(mount.definition)
        else yield* Effect.logWarning("Unknown business subagent", { host: id, name, version: mount.version })
      }
      return candidates
    })

    return Service.of({
      transform: state.transform,
      reload: state.reload,
      get: Effect.fn("Agent.get")(function* (id) {
        return state.get().agents.get(id)
      }),
      resolve: Effect.fnUntraced(function* (id) {
        if (id !== undefined) return state.get().agents.get(ID.make(id))
        return selectedDefault(state.get())
      }),
      select: Effect.fn("Agent.select")(function* (id) {
        if (id !== undefined) return { id, info: state.get().agents.get(id) }
        const info = selectedDefault(state.get())
        return { id: info?.id ?? defaultID, info }
      }),
      list: Effect.fn("Agent.list")(function* () {
        return list(state.get())
      }),
      registerSubagent: Effect.fn("Agent.registerSubagent")(function* (provider, definition) {
        const publication = Schema.decodeUnknownSync(Adoption)({ provider, definition })
        return yield* state.transform((editor) => editor.addSubagent(publication))
      }),
      businessSubagents,
      businessRouting: Effect.fnUntraced(function* (id) {
        const data = state.get()
        const rules = data.routes.get(id) ?? []
        if (rules.length === 0 && Object.keys(data.mounts.get(id) ?? {}).length === 0) return
        return { rules, candidates: yield* businessSubagents(id) }
      }),
      businessSubagent: Effect.fn("Agent.businessSubagent")(function* (id) {
        const candidates = yield* businessSubagents(id)
        return candidates.length === 1 ? candidates[0] : undefined
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Bus.node, KV.node, Location.node] })
