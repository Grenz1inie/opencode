import {
  createWidgetActionHost,
  DataProvider,
  type ActionFollowupHost,
  type ToolFileSource,
  type TurnDiffInput,
} from "@opencode/session-ui/context"
import { ActionFollowup } from "@opencode/schema/action-followup"
import { ActionInputCard } from "@opencode/schema/action-input-card"
import { ActionPresentation } from "@opencode/schema/action-presentation"
import type { OpenCodeEvent } from "@opencode/client/promise"
import { Option, Schema } from "effect"
import { MarkdownProvider, type ReadMarkdownImage } from "@opencode/session-ui/context/markdown"
import { useNavigate, useParams } from "@solidjs/router"
import { createEffect, createMemo, createSignal, on, onCleanup, Show, untrack, type ParentProps } from "solid-js"
import { useProviders } from "@/providers/catalog/providers"
import { LocalProvider, useLocal } from "@/providers/models/selection"
import { composerSelection, sendSessionText } from "@/composer/submit"
import type { ServerConnection } from "@/runtime/server/registry"
import { sessionHref } from "@/shell/routes/session"
import { useData } from "@/runtime/server/current"
import { usePlatform } from "@/runtime/platform/platform"
import { useServerSDK } from "@/runtime/server/client"
import { formatServerError, isSessionNotFoundError } from "@/runtime/server/errors"
import { findSessionTab, useTabs } from "@/shell/tabs/tabs"
import { readLocalImage } from "@/runtime/server/image"
import { useLanguage } from "@/runtime/i18n/language"
import { showToast } from "@/shell/notifications/toast"
import { SessionExportProvider } from "@/session/commands/export-session"
import { SessionElicitationDock } from "@/session/requests/session-elicitation-dock"
import { actionHistoryHost } from "@/session/requests/action-history"
import { actionFormAnchor } from "@/session/requests/session-request-tree"
import { createTurnDiffCache } from "@/session/timeline/turn-diffs"
import { SessionReferenceMenu, type SessionReferenceMenuTarget } from "@/session/session-reference-menu"
import { useSettings } from "@/settings/model"
import {
  INITIAL_SESSION_UI_NAVIGATE_STATE,
  transitionSessionUINavigate,
  type SessionNavigateOrigin,
  type SessionUINavigateEffect,
  type SessionUINavigateEvent,
} from "./session-ui-navigate-machine"
import {
  createSessionReferenceLookupState,
  transitionSessionReferenceLookup,
  type SessionReferenceLookupEffect,
  type SessionReferenceLookupEvent,
} from "./session-reference-lookup-machine"

const decodeActionChange = Schema.decodeUnknownOption(ActionFollowup.Changed)

type SessionUIProviderProps = ParentProps<{ directory: string; server: ServerConnection.Key }>

export function SessionUIProvider(props: SessionUIProviderProps) {
  return (
    <LocalProvider>
      <SessionUIContent directory={props.directory} server={props.server}>
        {props.children}
      </SessionUIContent>
    </LocalProvider>
  )
}

function SessionUIContent(props: SessionUIProviderProps) {
  const navigate = useNavigate()
  const params = useParams()
  const data = useData()
  const platform = usePlatform()
  const local = useLocal()
  const serverSDK = useServerSDK()
  const tabs = useTabs()
  const language = useLanguage()
  const settings = useSettings()
  const directory = () => props.directory

  const readImage = createMemo<ReadMarkdownImage>(() => {
    const dir = directory()

    return (path, signal) => readLocalImage(serverSDK.api, dir, path, signal)
  })

  const href = (sessionID: string) => sessionHref(props.server, sessionID)

  // The store keeps tool-result files without their bytes (`omitToolFileData`), so a tile reads its file again from
  // the message its call is in.
  const toolFile: ToolFileSource = {
    peek: (input) => serverSDK.toolFiles.peek(input.callID, input.index),
    read(input, signal) {
      const messageID = data.session.message
        .list(input.sessionID)
        .findLast(
          (message) =>
            message.type === "assistant" &&
            message.content.some((part) => part.type === "tool" && part.id === input.callID),
        )?.id

      if (!messageID) return Promise.resolve(undefined)

      return serverSDK.toolFiles.load({ ...input, messageID }, signal)
    },
  }

  const origin = (): SessionNavigateOrigin => ({ server: props.server, sessionID: params.id })
  const [navigation, setNavigation] = createSignal(INITIAL_SESSION_UI_NAVIGATE_STATE)
  const lookups = new Map<number, AbortController>()

  const dispatchNavigation = (event: SessionUINavigateEvent) => {
    const previous = untrack(navigation)
    const next = transitionSessionUINavigate(previous, event)

    if (next.state !== previous) setNavigation(next.state)
    next.effects.forEach((effect) =>
      Promise.try(() => runNavigation(effect)).catch((cause: unknown) => console.error("[session.navigate]", cause)),
    )
  }

  function runNavigation(effect: SessionUINavigateEffect) {
    if (effect.type === "child.sync") {
      const settled = () => dispatchNavigation({ type: "child.synced", attempt: effect.attempt })
      void Promise.try(() => data.session.sync(effect.targetSessionID)).then(settled, settled)

      return
    }

    if (effect.type === "child.navigate") {
      // The tab remembers the child only when the screen goes there, so it never disagrees with the route.
      const tab = effect.origin.sessionID ? tabs.sessionTab(effect.origin.server, effect.origin.sessionID) : undefined

      if (tab?.type === "session") tabs.rememberSessionRoute(tab, effect.targetSessionID, effect.origin.sessionID)
      navigate(sessionHref(effect.origin.server, effect.targetSessionID))

      return
    }

    if (effect.type === "referenced.lookup") {
      // The transcript may mention a session from another server (or one that was deleted).
      // Resolve it on this server before touching tabs or the current route.
      const controller = new AbortController()
      lookups.set(effect.attempt, controller)
      void Promise.try(() =>
        serverSDK.api.session.get({ sessionID: effect.targetSessionID }, { signal: controller.signal }),
      )
        .finally(() => lookups.delete(effect.attempt))
        .then(
          (session) =>
            dispatchNavigation(
              session.time.archived
                ? { type: "referenced.missing", attempt: effect.attempt }
                : { type: "referenced.resolved", attempt: effect.attempt, session },
            ),
          (cause: unknown) =>
            dispatchNavigation(
              isSessionNotFoundError(cause, effect.targetSessionID)
                ? { type: "referenced.missing", attempt: effect.attempt }
                : { type: "referenced.failed", attempt: effect.attempt, cause },
            ),
        )

      return
    }

    if (effect.type === "referenced.abort") {
      lookups.get(effect.attempt)?.abort()
      lookups.delete(effect.attempt)

      return
    }

    if (effect.type === "referenced.open") {
      data.session.remember(effect.session)
      tabs.select(tabs.addSessionTab({ server: effect.server, sessionId: effect.session.id }))

      return
    }

    if (effect.type === "toast.not-found") return showToast({ title: language.t("session.error.notFound") })

    showToast({ title: formatServerError(effect.cause, language.t, language.t("common.requestFailed")) })
  }

  createEffect(
    on(origin, (current) => dispatchNavigation({ type: "origin.changed", origin: current }), { defer: true }),
  )
  onCleanup(() => dispatchNavigation({ type: "disposed" }))

  const navigateToSession = (sessionID: string) =>
    dispatchNavigation({ type: "child.requested", origin: untrack(origin), targetSessionID: sessionID })

  const openReferencedSession = (sessionID: string) =>
    dispatchNavigation({ type: "referenced.requested", origin: untrack(origin), targetSessionID: sessionID })

  let referenceLookup = createSessionReferenceLookupState()
  const referenceLookups = new Map<number, AbortController>()

  const dispatchReferenceLookup = (event: SessionReferenceLookupEvent) => {
    const next = transitionSessionReferenceLookup(referenceLookup, event)

    referenceLookup = next.state
    next.effects.forEach((effect) =>
      Promise.try(() => runReferenceLookup(effect)).catch((cause: unknown) =>
        console.error("[session.reference]", cause),
      ),
    )
  }

  function runReferenceLookup(effect: SessionReferenceLookupEffect) {
    if (effect.type === "abort-all") {
      referenceLookups.forEach((controller) => controller.abort())
      referenceLookups.clear()

      return
    }

    if (effect.type === "remember") return data.session.remember(effect.session)
    const controller = new AbortController()
    referenceLookups.set(effect.attempt, controller)
    void Promise.try(() => serverSDK.api.session.get({ sessionID: effect.sessionID }, { signal: controller.signal }))
      .finally(() => referenceLookups.delete(effect.attempt))
      .then(
        (session) =>
          dispatchReferenceLookup({ type: "resolved", sessionID: effect.sessionID, attempt: effect.attempt, session }),
        () => dispatchReferenceLookup({ type: "unavailable", sessionID: effect.sessionID, attempt: effect.attempt }),
      )
  }

  createEffect(
    on(
      () => props.server,
      () => dispatchReferenceLookup({ type: "server.changed" }),
      { defer: true },
    ),
  )
  onCleanup(() => dispatchReferenceLookup({ type: "disposed" }))

  const sessionTitle = (id: string) => {
    if (id === params.id) return
    const session = data.session.get(id)

    // Markdown calls this inside its render effect.
    if (!session) untrack(() => dispatchReferenceLookup({ type: "requested", sessionID: id }))

    return session && !session.time.archived ? session.title || language.t("command.session.new") : undefined
  }

  const [referenceMenu, setReferenceMenu] = createSignal<SessionReferenceMenuTarget>()

  const providers = useProviders(directory)

  // Turn diffs live in the routed tab's in-memory state, so they outlast timeline remounts and go when the tab closes.
  // A cached timeline keeps the source it had while routed, so a child keeps its tab's diffs after the tab returns to
  // the parent. A route without an open tab, such as one whose tab is closing, loads into a loose cache rather than
  // tab state nothing would remove.
  const looseTurnDiffs = createTurnDiffCache()

  const turnDiffCache = createMemo(() => {
    const tab = params.id ? findSessionTab(tabs.store, props.server, params.id) : undefined

    return tab ? untrack(() => tabs.state(tab, "turnDiffs", createTurnDiffCache)) : looseTurnDiffs
  })

  const turnDiff = createMemo(() => {
    const cache = turnDiffCache()

    return {
      state: cache.state,
      load: (input: TurnDiffInput) => cache.load(input, (signal) => serverSDK.api.session.diff(input, { signal })),
    }
  })

  const cardLocation = (card: ActionFollowup.Card) =>
    data.session.get(card.sessionID)?.location ?? { directory: directory() }

  const cardPolicyChanged = (card: ActionFollowup.Card, event: OpenCodeEvent) => {
    switch (event.type) {
      case "server.connected":
        return true
      case "session.agent.selected":
      case "session.metadata.updated":
      case "session.permissions":
      case "session.revert.staged":
      case "session.revert.cleared":
        return event.data.sessionID === card.sessionID
      case "agent.updated":
      case "config.updated":
      case "plugin.updated": {
        const location = cardLocation(card)

        return !event.location || (event.location.directory === location.directory &&
          event.location.workspaceID === ("workspaceID" in location ? location.workspaceID : undefined))
      }

      default:
        return false
    }
  }

  const actionFollowup: ActionFollowupHost = {
    get: (card, signal) =>
      serverSDK.api.rpc(ActionFollowup.Definition).get(card, { location: cardLocation(card), signal }),
    change: (input, signal) =>
      serverSDK.api.rpc(ActionFollowup.Definition).run(input, { location: cardLocation(input.card), signal }),
    callAgentFunction: (input, signal) =>
      serverSDK.api.rpc(ActionFollowup.Definition).callAgentFunction(input, { location: cardLocation(input.card), signal }),
    presentation: (input, recover, signal) => {
      const client = serverSDK.api.rpc(ActionPresentation.Definition)
      const options = { location: cardLocation(input.card), signal }

      return recover ? client.recover(input, options) : client.get(input, options)
    },
    listen: (card, receive, refresh) =>
      serverSDK.event.listen((event) => {
        if (cardPolicyChanged(card, event)) return refresh()

        if (event.type !== "rpc.opencode.action-followup.changed") return

        const changed = Option.getOrUndefined(decodeActionChange(event.data))

        if (changed) receive(changed)
      }),
  }

  const widgetActions = createWidgetActionHost({
    sendMessage(sessionID, text) {
      const selection = params.id === sessionID ? composerSelection(local.model, local.agent.current()?.name) : undefined
      const delivery = selection && data.session.status(sessionID) !== "running" ? "steer" : "queue"

      return sendSessionText(
        { id: sessionID, api: serverSDK.api.session, current: () => data.session.get(sessionID), data },
        { text, delivery, selection },
        local.model.trackSessionCommit,
      )
    },
    openLink: (url) => platform.openExternal(url),
  })

  const actionHistory = actionHistoryHost(() => params.id, () => params.id ? data.session.message.list(params.id) : [], openReferencedSession)

  const sessionUIData = createMemo(() => ({
    provider: providers.ready()
      ? { all: providers.all(), default: providers.default(), connected: providers.connected().map((item) => item.id) }
      : undefined,
    session: data.session.list(),
    session_status: Object.fromEntries(
      data.session
        .list()
        .map((session) => [
          session.id,
          data.session.status(session.id) === "running" ? ({ type: "busy" } as const) : ({ type: "idle" } as const),
        ]),
    ),
    session_diff: {},
  }))

  return (
    <DataProvider
      data={sessionUIData()}
      directory={directory()}
      sessionID={params.id}
      agents={settings.visibility.customAgents()}
      flags={data.location.flags.list({ directory: directory() })}
      shellRunning={(id) => !!data.shell.get(id)}
      shellOutput={(input) => serverSDK.api.shell.output(input)}
      readMedia={(uri, mime, signal) => serverSDK.media.load(uri, mime, signal)}
      peekMedia={(uri, mime) => serverSDK.media.peek(uri, mime)}
      toolFile={toolFile}
      turnDiff={turnDiff()}
      actionFollowup={actionFollowup}
      submitInputCard={(input, signal) =>
        serverSDK.api.rpc(ActionInputCard.Definition).submit(input, { location: cardLocation(input.card), signal })
      }
      actionHistory={actionHistory}
      renderActionForm={(card) => (
        <Show when={data.session.form.list(card.sessionID)?.find((request) => {
          if (actionHistory.hasForm(request.id)) return false
          const anchor = actionFormAnchor(data.session, request)

          return anchor?.messageID === card.messageID && anchor.callID === card.callID
        })} keyed>
          {(request) => <div class="mt-2"><SessionElicitationDock request={request} /></div>}
        </Show>
      )}
      widgetActions={widgetActions}
      onNavigateToSession={navigateToSession}
      onSessionHref={href}
    >
      <MarkdownProvider
        readImage={readImage()}
        openSession={openReferencedSession}
        sessionTitle={sessionTitle}
        sessionMenu={(target) => setReferenceMenu({ ...target })}
        codeWrap={settings.general.wrapCodeBlocks()}
      >
        <SessionExportProvider>{props.children}</SessionExportProvider>
        <SessionReferenceMenu
          target={referenceMenu()}
          currentSessionID={params.id}
          onOpenSession={openReferencedSession}
          onClose={() => setReferenceMenu(undefined)}
        />
      </MarkdownProvider>
    </DataProvider>
  )
}
