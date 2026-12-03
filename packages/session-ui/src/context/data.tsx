import type {
  FileDiffInfo,
  SessionInfo,
  SessionStatus,
  ShellOutputInput,
  ShellOutputOutput,
} from "@opencode/client/promise"
import type { ActionFollowup } from "@opencode/schema/action-followup"
import type { ActionPresentation } from "@opencode/schema/action-presentation"
import type { Schema } from "effect"
import { createSimpleContext } from "@opencode/ui/context"
import { PreloadMultiFileDiffResult } from "@pierre/diffs/ssr"
import { createMemo, Show, type JSX } from "solid-js"
import type { WidgetActionHost } from "../tools/widget-action-host"
import type { CardChangeHost } from "../tools/card-change"
import type { SubmitInputCard } from "../tools/action-input-submit"

export type SessionSummary = Pick<SessionInfo, "id" | "parentID" | "title" | "time">

type ProviderCatalog = {
  all: Map<string, { models: Record<string, { name: string; speed?: { base: string; id: string } }> }>
  default: {
    [key: string]: string
  }
  connected: Array<string>
}

type Data = {
  agent?: {
    name: string
    color?: string
  }[]
  provider?: ProviderCatalog
  session: SessionSummary[]
  session_status: {
    [sessionID: string]: SessionStatus
  }
  session_diff: {
    [sessionID: string]: FileDiffInfo[]
  }
  session_diff_preload?: {
    [sessionID: string]: PreloadMultiFileDiffResult<unknown, undefined>[]
  }
}

/** Names a finished turn by its Session and the user message that opened it. */
export type TurnDiffInput = { sessionID: string; from: string }

/** A turn's diff load as the host reports it; a turn not loaded yet reads as `loading`. */
export type TurnDiffState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly diffs: readonly FileDiffInfo[] }
  | { readonly status: "failed" }

/** The host's cache of the files each finished turn changed. */
export type TurnDiffSource = {
  state: (input: TurnDiffInput) => TurnDiffState
  /** Starts loading the turn's diffs, or retries a failed load; does nothing while loading or once loaded. */
  load: (input: TurnDiffInput) => void
}

export type NavigateToSessionFn = (sessionID: string) => void

export type SessionHrefFn = (sessionID: string) => string

export type ReadMediaUrlFn = (uri: string, mime: string, signal?: AbortSignal) => Promise<string | undefined>

export type PeekMediaUrlFn = (uri: string, mime: string) => string | undefined

/** A file in the result of a call in a Session, by the call's ID and the file's position in the call's content. */
export type ToolFileInput = { sessionID: string; callID: string; index: number; mime: string }

/** Reads tool-result files the host keeps without their bytes, one at a time as they show. */
export type ToolFileSource = {
  read: (input: ToolFileInput, signal?: AbortSignal) => Promise<string | undefined>
  peek: (input: ToolFileInput) => string | undefined
}

export type ActionFollowupHost = CardChangeHost<ActionFollowup.Result, ActionFollowup.Run["operation"]> & {
  callAgentFunction: (input: ActionFollowup.FunctionRun, signal: AbortSignal) => Promise<ActionFollowup.FunctionResponse>
  presentation?: (input: ActionPresentation.Input, recover: boolean, signal?: AbortSignal) => Promise<Schema.Json>
}

export const {
  use: useData,
  provider: DataProvider,
  context: DataContext,
} = createSimpleContext({
  name: "Data",
  init: (props: {
    data: Data
    directory: string
    sessionID?: string
    /** Whether message meta names the agent; the app follows its Show agent setting. Defaults to true. */
    agents?: boolean
    shellRunning?: (id: string) => boolean
    shellOutput?: (input: ShellOutputInput) => Promise<ShellOutputOutput>
    turnDiff?: TurnDiffSource
    actionFollowup?: ActionFollowupHost
    submitInputCard?: SubmitInputCard
    draftWidgetPrompt?: (sessionID: string, text: string) => void
    actionHistory?: {
      render: (messageID: string) => JSX.Element
      hasResult: (card: ActionFollowup.Card) => boolean
      latestInput?: (card: ActionFollowup.Card, revision: string, fields: readonly string[]) => { id: string; values: Schema.JsonObject } | undefined
    }
    renderActionForm?: (card: ActionFollowup.Card) => JSX.Element
    widgetActions?: WidgetActionHost
    readMedia?: ReadMediaUrlFn
    peekMedia?: PeekMediaUrlFn
    toolFile?: ToolFileSource
    onNavigateToSession?: NavigateToSessionFn
    onSessionHref?: SessionHrefFn
    /** Resolved feature flags of the session's location, from the server's experimental flag endpoint. */
    flags?: Readonly<Record<string, boolean>>
  }) => {
    return {
      get store() {
        return props.data
      },
      get directory() {
        return props.directory
      },
      get sessionID() {
        return props.sessionID
      },
      get agents() {
        return props.agents ?? true
      },
      get flags() {
        return props.flags
      },
      /** Whether the server reports `key` on for the session's location; off when unknown. */
      flag(key: string) {
        return props.flags?.[key] === true
      },
      navigateToSession: props.onNavigateToSession,
      sessionHref: props.onSessionHref,
      shellRunning: props.shellRunning,
      shellOutput: props.shellOutput,
      get actionFollowup() {
        return props.actionFollowup
      },
      get submitInputCard() {
        return props.submitInputCard
      },
      get draftWidgetPrompt() {
        return props.draftWidgetPrompt
      },
      get actionHistory() {
        return props.actionHistory
      },
      get renderActionForm() {
        return props.renderActionForm
      },
      get widgetActions() {
        return props.widgetActions
      },
      get turnDiff() {
        return props.turnDiff
      },
      readMedia: props.readMedia,
      peekMedia: props.peekMedia,
      toolFile: props.toolFile,
    }
  },
})

export function ToolActionForm(props: { sessionID?: string; messageID?: string; callID?: string }) {
  const data = useData()

  const card = createMemo(() => {
    const sessionID = props.sessionID ?? data.sessionID

    if (sessionID && props.messageID && props.callID) return { sessionID, messageID: props.messageID, callID: props.callID }
  })

  return <Show when={card()} keyed>{(card) => data.renderActionForm?.(card)}</Show>
}
