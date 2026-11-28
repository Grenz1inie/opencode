import { ActionOutput, CustomerReviews, FlightAction, Widget } from "@opencode/flight-action"
import { Badge } from "@opencode/ui/badge"
import { Icon } from "@opencode/ui/icon"
import { Schema } from "effect"
import { For, Match, Show, Switch } from "solid-js"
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

export function ActionWidget(props: { tree: Widget.Rendered; label: string; actions?: WidgetActions; showInactiveActions?: boolean }) {
  return (
    <section aria-label={props.label} class="flight-widget">
      <WidgetElement node={props.tree} actions={props.actions} showInactiveActions={props.showInactiveActions} />
    </section>
  )
}

function widgetIcon(name: string | undefined) {
  if (name === "list") return "checklist"

  if (name === "building") return "workspace"
}

function WidgetElement(props: { node: Widget.Rendered; actions?: WidgetActions; showInactiveActions?: boolean }) {
  const attributes = () => props.node.attributes

  const gap = () => {
    const value = attributes()?.gap

    return value === "xs" || value === "sm" || value === "md" || value === "lg" ? value : undefined
  }

  const children = () => (
    <For each={props.node.children}>
      {(node) => <WidgetElement node={node} actions={props.actions} showInactiveActions={props.showInactiveActions} />}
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
      <Match when={props.node.renderer === "button" && (props.actions || props.showInactiveActions)}>
        <button
          type="button"
          class="action-widget-button"
          data-widget-variant={attributes()?.variant}
          disabled={!props.actions || props.actions.disabled}
          onClick={() => {
            const actions = props.actions

            if (actions) actions.run(Widget.operation(actions.widget, props.node))
          }}
        >
          <Show when={widgetIcon(attributes()?.iconName)}>
            {(name) => <Icon name={name()} size="small" aria-hidden="true" />}
          </Show>
          {props.actions?.buttonLabel ?? attributes()?.label}
        </button>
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
