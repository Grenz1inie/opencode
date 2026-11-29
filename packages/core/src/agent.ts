export * as Agent from "./agent.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Array, Context, Effect, Layer, Schema, type Scope, Types } from "effect"
import { Agent } from "@opencode/schema/agent"
import type { ConfigAgent } from "@opencode/schema/config/agent"
import { Bus } from "./bus.js"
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

type Data = {
  agents: Map<ID, Types.DeepMutable<Info>>
  mounts: Map<ID, Readonly<Record<string, string>>>
  routes: Map<ID, readonly ConfigAgent.SubagentRoute[]>
  subagents: Map<string, Agent.BusinessSubagent>
  default?: ID
}

export type Editor = {
  list: () => readonly Types.DeepMutable<Info>[]
  get: (id: ID) => Types.DeepMutable<Info> | undefined
  default: (id: ID | undefined) => void
  update: (id: ID, fn: (agent: Types.DeepMutable<Info>) => void) => void
  remove: (id: ID) => void
  mountSubagents: (id: ID, pins: Readonly<Record<string, string>>) => void
  setSubagentRoutes: (id: ID, routes: readonly ConfigAgent.SubagentRoute[]) => void
  addSubagent: (definition: Agent.BusinessSubagent) => void
}

export interface Interface extends State.Transformable<Editor> {
  readonly get: (id: ID) => Effect.Effect<Info | undefined>
  readonly resolve: (id?: ID | string) => Effect.Effect<Info | undefined>
  readonly select: (id?: ID) => Effect.Effect<Selection>
  readonly list: () => Effect.Effect<Info[]>
  readonly registerSubagent: (definition: Agent.BusinessSubagent) => Effect.Effect<State.Registration, never, Scope.Scope>
  readonly businessSubagents: (id: ID) => Effect.Effect<readonly Agent.BusinessSubagent[]>
  readonly businessRouting: (id: ID) => Effect.Effect<BusinessRouting | undefined>
  readonly businessSubagent: (id: ID) => Effect.Effect<Agent.BusinessSubagent | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Agent") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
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
    const state = State.create<Data, Editor>({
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
        addSubagent: (definition) => {
          const key = subagentKey(definition.name, definition.version)
          if (!editor.subagents.has(key)) editor.subagents.set(key, definition)
        },
      }),
      notify: State.changes(list, () => bus.publish(Agent.Event.Updated, {}).pipe(Effect.asVoid)),
    })

    const businessSubagents = Effect.fn("Agent.businessSubagents")(function* (id: ID) {
      const data = state.get()
      if (!data.agents.has(id)) return []
      const candidates: Agent.BusinessSubagent[] = []
      for (const [name, version] of Object.entries(data.mounts.get(id) ?? {})) {
        const definition = data.subagents.get(subagentKey(name, version))
        if (definition) candidates.push(definition)
        else yield* Effect.logWarning("Unknown business subagent", { host: id, name, version })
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
      registerSubagent: Effect.fn("Agent.registerSubagent")(function* (input) {
        const definition = Schema.decodeUnknownSync(Agent.BusinessSubagent)(input)
        return yield* state.transform((editor) => editor.addSubagent(definition))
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

export const node = makeLocationNode({ service: Service, layer, deps: [Bus.node] })

function subagentKey(name: string, version: string) {
  return JSON.stringify([name, version])
}
