import { ActionOutput, Widget } from "@opencode/action-ui"
import { CustomerReviews, FlightAction } from "@opencode/flight-action"
import { Badge } from "@opencode/ui/badge"
import { useI18n } from "@opencode/ui/context/i18n"
import { Icon } from "@opencode/ui/icon"
import { Loader } from "@opencode/ui/loader"
import { Schema } from "effect"
import { createMemo, For, Match, Show, Switch } from "solid-js"
import type { WidgetActionHost } from "../context"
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
  a2ui?: { template: ActionOutput.A2uiView; attributes: Schema.JsonObject }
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
    if (view.format === "a2ui") return view.attributes || view.records
      ? { a2ui: { template: view, attributes: view.attributes ?? {} }, title: view.label }
      : { diagnostic: `${view.id} · $.attributes`, title: view.label }

    const selected = view.output && Object.hasOwn(outputs, view.output) ? outputs[view.output] : undefined

    const attributes = view.attributes ??
      (view.output === undefined ? outputs : isWidgetAttributes(selected) ? selected : undefined)

    if (!attributes) return { diagnostic: `${view.id} · $.outputs.${view.output}`, title: view.label }

    return { ...renderTree(() => Widget.render(view.id, view.body, attributes, view.components)), title: view.label }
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

    return { diagnostic: [error.resource, error.path, error.action].filter(Boolean).join(" · ") }
  }
}

export type WidgetFollowup = {
  operations: readonly { id: string }[]
  busy: boolean
  run: (operation: string) => void
}

type WidgetInteraction = { resource: string; sessionID: string; cardKey: string; host: WidgetActionHost }

type WidgetControls = {
  followup?: WidgetFollowup
  interaction?: WidgetInteraction
  showInactiveActions?: boolean
}

export function ActionWidget(props: WidgetControls & { tree: Widget.Rendered; label: string }) {
  return (
    <section aria-label={props.label} class="flight-widget">
      <WidgetElement node={props.tree} controls={props} path="" />
    </section>
  )
}

function widgetIcon(name: string | undefined) {
  if (name === "list") return "checklist"

  if (name === "building") return "workspace"
}

function WidgetElement(props: { node: Widget.Rendered; controls: WidgetControls; path: string }) {
  const attributes = () => props.node.attributes

  const gap = () => {
    const value = attributes()?.gap

    return value === "xs" || value === "sm" || value === "md" || value === "lg" ? value : undefined
  }

  const children = () => (
    <For each={props.node.children}>
      {(node, index) => <WidgetElement node={node} controls={props.controls} path={`${props.path}/${index()}`} />}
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
      <Match when={props.node.renderer === "button" && props.controls.showInactiveActions}>
        <WidgetButton node={props.node} controls={props.controls} path={props.path} />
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

function WidgetButton(props: { node: Widget.Rendered; controls: WidgetControls; path: string }) {
  const i18n = useI18n()

  const view = createMemo(() => {
    const interaction = props.controls.interaction

    return interaction?.host.view(interaction.cardKey + props.path)
  })

  const busy = () => props.node.followup !== undefined ? props.controls.followup?.busy : view()?.busy

  const disabled = () => busy() || (props.node.followup !== undefined
    ? !props.controls.followup?.operations.some(({ id }) => id === props.node.followup)
    : !props.controls.interaction || !props.node.clicks?.length)

  const run = () => {
    if (disabled()) return

    if (props.node.followup !== undefined) {
      props.controls.followup?.run(props.node.followup)

      return
    }

    const interaction = props.controls.interaction

    interaction?.host.activate(interaction.cardKey + props.path, interaction.sessionID, props.node.clicks)
  }

  return (
    <>
      <button
        type="button"
        class="action-widget-button"
        data-widget-variant={props.node.attributes.variant}
        disabled={disabled()}
        aria-busy={busy() || undefined}
        onClick={run}
      >
        <Show when={!busy()} fallback={<Loader />}>
          <Show when={widgetIcon(props.node.attributes.iconName)}>
            {(name) => <Icon name={name()} size="small" aria-hidden="true" />}
          </Show>
        </Show>
        {props.node.attributes.label}
      </button>
      <Show when={view()?.diagnostic}>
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
