import type { AgentApi } from "@opencode/client/effect/api"
import type { Agent } from "@opencode/schema/agent"
import type { Effect, Scope, Types } from "effect"
import type { Registration, Transform } from "./registration.js"

export interface AgentEditor {
  list(): readonly Types.DeepMutable<Agent.Info>[]
  get(id: string): Types.DeepMutable<Agent.Info> | undefined
  default(id: string | undefined): void
  update(id: string, update: (agent: Types.DeepMutable<Agent.Info>) => void): void
  remove(id: string): void
}

export interface AgentDomain extends AgentApi<unknown> {
  readonly transform: Transform<AgentEditor>
  readonly reload: () => Effect.Effect<void>
}

export interface ExperimentalSubagentDomain {
  /** Publish a named version in this Location for the lifetime of the plugin registration. */
  readonly register: (definition: Agent.BusinessSubagent) => Effect.Effect<Registration, never, Scope.Scope>
  /** List the resolved name and version pins of a host agent in this Location. */
  readonly list: (input: { readonly agentID: string }) => Effect.Effect<readonly Agent.BusinessSubagent[]>
}
