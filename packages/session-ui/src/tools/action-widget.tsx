import { ActionOutput, CustomerReviews, FlightAction, Widget } from "@opencode/flight-action"
import { Badge } from "@opencode/ui/badge"
import { useI18n } from "@opencode/ui/context/i18n"
import { Icon } from "@opencode/ui/icon"
import { Schema } from "effect"
import { createEffect, createMemo, createSignal, For, Match, on, onCleanup, Show, Switch } from "solid-js"
import type { WidgetActionHost } from "../context"
import {
  initialWidgetAction,
  transitionWidgetAction,
  widgetActionView,
  type WidgetActionEvent,
  type WidgetActionState,
} from "./widget-action-machine"
import "./flight-widget.css"

const resource = {
  type: "lightning__agentforceWidget",
  contentBody: {
    widgetBody: {
      definition: "tile/widget",
      children: [
        { definition: "tile/text", attributes: { text: "{!$attrs.dateOfTravel}", variant: "h2" } },
        {
          definition: "tile/column",
          meta: { if: "{!$attrs.empty}" },
          children: [
            { definition: "tile/text", attributes: { text: "{!$attrs.originCity} → {!$attrs.destinationCity}" } },
            { definition: "tile/text", attributes: { text: "{!$attrs.emptyLabel}", color: "muted" } },
          ],
        },
        {
          definition: "tile/column",
          meta: { forEach: "{!$attrs.flights}", forItem: "$flight" },
          children: [
            { definition: "tile/text", attributes: { text: "{!$flight.number}", variant: "h4" } },
            { definition: "tile/text", attributes: { text: "{!$attrs.originCity} → {!$attrs.destinationCity}" } },
            { definition: "tile/text", attributes: { text: "{!$attrs.dateOfTravel}" } },
            {
              definition: "tile/row",
              children: [
                { definition: "tile/text", attributes: { text: "{!$flight.departure} → {!$flight.arrival}" } },
                { definition: "tile/text", attributes: { text: "{!$flight.duration}" } },
                { definition: "tile/text", attributes: { text: "¥{!$flight.fare}" } },
              ],
            },
          ],
        },
        {
          definition: "tile/button",
          id: FlightAction.changeDate.node,
          attributes: {
            label: "Change date",
            actions: { click: [{ definition: FlightAction.changeDate.definition, attributes: { content: "Change the travel date" } }] },
          },
        },
      ],
    },
  },
} satisfies { type: "lightning__agentforceWidget"; contentBody: { widgetBody: Widget.Node } }

const flightWidgetResource = resource.contentBody.widgetBody

export function renderFlightWidget(attributes: Schema.JsonObject, emptyLabel: string) {
  return Widget.render(FlightAction.widget, flightWidgetResource, {
    ...attributes,
    empty: Array.isArray(attributes.flights) && attributes.flights.length === 0,
    emptyLabel,
  })
}

type Registration = {
  widget: string
  tool: string
  output: string
  resource: Widget.Node
  label: "ui.flightAction.results" | "ui.customerReviews.results"
  bind: (outputs: Schema.JsonObject) => ActionOutput.Binding<{ attributes: Schema.JsonObject }>
}

const registry: readonly Registration[] = [
  {
    widget: FlightAction.widget,
    tool: FlightAction.definition.name,
    output: "results",
    resource: flightWidgetResource,
    label: "ui.flightAction.results",
    bind: FlightAction.bind,
  },
  {
    widget: CustomerReviews.widget,
    tool: CustomerReviews.name,
    output: "reviews",
    resource: CustomerReviews.resource,
    label: "ui.customerReviews.results",
    bind: CustomerReviews.bind,
  },
]

const isWidgetAttributes = Schema.is(Schema.JsonObject)

type WidgetResult = {
  tree?: Widget.Rendered
  label?: Registration["label"]
  title?: string
  diagnostic?: string
  rejectedOutput?: string
}

export function renderActionWidget(
  widget: string | undefined,
  outputs: Schema.JsonObject,
  tool?: string,
  emptyFlightLabel = "",
  view?: ActionOutput.View,
): WidgetResult {
  if (view) {
    const selected = view.output && Object.hasOwn(outputs, view.output) ? outputs[view.output] : undefined
    const attributes = view.output === undefined ? outputs : isWidgetAttributes(selected) ? selected : undefined

    return attributes
      ? { ...renderTree(() => Widget.render(view.id, view.body, attributes, view.components)), title: view.label }
      : { diagnostic: `${view.id} · $.outputs.${view.output}`, title: view.label }
  }

  const entry = registry.find((registration) => registration.widget === widget)
  const known = registry.find((registration) => registration.tool === tool && Object.hasOwn(outputs, registration.output))
  const source = known ?? entry
  const result = source?.bind(outputs)
  const rejectedOutput = result?.rejectedOutput

  if (widget && (!entry || source !== entry)) return { diagnostic: `${widget} · $.widget`, rejectedOutput }

  if (!source || !result) return {}

  if (!result.view) return { diagnostic: `${source.widget} · ${result.path ?? "$.outputs"}`, rejectedOutput }

  if (!entry) return {}

  const attributes = result.view.attributes

  const render = () => entry.widget === FlightAction.widget
    ? renderFlightWidget(attributes, emptyFlightLabel)
    : Widget.render(entry.widget, entry.resource, attributes)

  return { ...renderTree(render), label: entry.label }
}

function renderTree(render: () => Widget.Rendered) {
  try {
    return { tree: render() }
  } catch (error) {
    if (!(error instanceof Widget.BindingError)) throw error

    return { diagnostic: `${error.resource} · ${error.path}` }
  }
}

export type WidgetActions = {
  widget: string
  disabled?: boolean
  buttonLabel?: string
  run: (operation: Widget.Operation | undefined) => void
}

type WidgetInteraction = { resource: string; sessionID: string; host: WidgetActionHost }
type WidgetControls = {
  actions?: WidgetActions
  interaction?: WidgetInteraction
  showInactiveActions?: boolean
}

export function ActionWidget(props: WidgetControls & { tree: Widget.Rendered; label: string }) {
  return (
    <section aria-label={props.label} class="flight-widget">
      <WidgetElement node={props.tree} controls={props} />
    </section>
  )
}

function widgetIcon(name: string | undefined) {
  if (name === "list") return "checklist"

  if (name === "building") return "workspace"
}

function WidgetElement(props: { node: Widget.Rendered; controls: WidgetControls }) {
  const attributes = () => props.node.attributes

  const gap = () => {
    const value = attributes()?.gap

    return value === "xs" || value === "sm" || value === "md" || value === "lg" ? value : undefined
  }

  const children = () => (
    <For each={props.node.children}>
      {(node) => <WidgetElement node={node} controls={props.controls} />}
    </For>
  )

  return (
    <Switch>
      <Match when={props.node.renderer === "widget"}>{children()}</Match>
      <Match when={props.node.renderer === "column" && props.node.repeated}>
        <article class="flight-widget-card" data-gap={gap()}>{children()}</article>
      </Match>
      <Match when={props.node.renderer === "column"}>
        <div class="action-widget-column" data-gap={gap()}>{children()}</div>
      </Match>
      <Match when={props.node.renderer === "row"}>
        <div
          class="flight-widget-row"
          data-gap={gap()}
          data-justify={attributes()?.justify === "between" ? "between" : undefined}
          data-align={attributes()?.align === "center" ? "center" : undefined}
        >
          {children()}
        </div>
      </Match>
      <Match when={props.node.renderer === "icon" && attributes()?.name === "star"}>
        <span class="action-widget-star" role="img" aria-label={String(attributes()?.alt ?? "")}>★</span>
      </Match>
      <Match when={props.node.renderer === "icon" && widgetIcon(attributes()?.name)}>
        {(name) => <span role="img" aria-label={attributes()?.alt}><Icon name={name()} /></span>}
      </Match>
      <Match when={props.node.renderer === "separator"}>
        <hr class="action-widget-separator" />
      </Match>
      <Match when={props.node.renderer === "button" && (props.controls.actions || props.controls.showInactiveActions)}>
        <WidgetButton node={props.node} controls={props.controls} />
      </Match>
      <Match when={props.node.renderer === "badge"}>
        <Badge
          class="action-widget-badge"
          appearance="standard"
          variant={attributes()?.variant === "error" ? "danger" : undefined}
          data-widget-variant={attributes()?.variant}
        >
          {attributes()?.label}
        </Badge>
      </Match>
      <Match when={props.node.renderer === "text" && attributes()?.variant === "h2"}>
        <h2 class="action-widget-heading">{props.node.text}</h2>
      </Match>
      <Match when={props.node.renderer === "text" && attributes()?.variant === "h4"}>
        <h4>{props.node.text}</h4>
      </Match>
      <Match when={props.node.renderer === "text"}>
        <span
          data-muted={attributes()?.color === "muted" ? "" : undefined}
          data-caption={attributes()?.variant === "caption" ? "" : undefined}
          data-semibold={attributes()?.weight === "semibold" ? "" : undefined}
        >{props.node.text}</span>
      </Match>
    </Switch>
  )
}

function WidgetButton(props: { node: Widget.Rendered; controls: WidgetControls }) {
  const i18n = useI18n()
  const [state, setState] = createSignal<WidgetActionState>(initialWidgetAction)
  const dispatch = (event: WidgetActionEvent) => setState((current) => transitionWidgetAction(current, event))
  const view = createMemo(() => widgetActionView(state()))
  const disabled = () => props.controls.actions
    ? props.controls.actions.disabled
    : !props.controls.interaction || !props.node.clicks?.length || view().busy

  createEffect(on(
    [() => props.node, () => props.controls.interaction],
    () => dispatch({ type: "reset" }),
    { defer: true },
  ))
  onCleanup(() => dispatch({ type: "reset" }))

  const run = () => {
    const actions = props.controls.actions
    if (actions) {
      if (!actions.disabled) actions.run(Widget.operation(actions.widget, props.node))
      return
    }
    const interaction = props.controls.interaction
    if (!interaction) return

    const attempt = Symbol()
    const requested = dispatch({ type: "click", attempt, clicks: props.node.clicks })
    if (requested.status !== "running" || requested.attempt !== attempt) return

    const settle = (type: "succeeded" | "failed") => dispatch({ type, attempt })
    const action = requested.action
    if (action.type === "link") {
      try {
        // The browser needs the original click gesture to open a new tab.
        interaction.host.openLink(action.url)
        settle("succeeded")
      } catch {
        settle("failed")
      }
      return
    }
    void Promise.try(() => interaction.host.sendMessage(interaction.sessionID, action.text))
      .then(() => settle("succeeded"), () => settle("failed"))
  }

  return (
    <>
      <button
        type="button"
        class="action-widget-button"
        data-widget-variant={props.node.attributes.variant}
        disabled={disabled()}
        onClick={run}
      >
        <Show when={widgetIcon(props.node.attributes.iconName)}>
          {(name) => <Icon name={name()} size="small" aria-hidden="true" />}
        </Show>
        {props.controls.actions?.buttonLabel ?? props.node.attributes.label}
      </button>
      <Show when={view().diagnostic}>
        {(diagnostic) => (
          <p role="alert">
            {i18n.t(`ui.actionOutput.interaction.${diagnostic().reason}`, {
              widget: props.controls.interaction?.resource ?? "",
              action: diagnostic().action,
            })}
          </p>
        )}
      </Show>
    </>
  )
}
