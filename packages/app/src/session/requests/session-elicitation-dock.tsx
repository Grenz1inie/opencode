import { CaseAction } from "@opencode/flight-action"
import { createUniqueId, For, Match, Show, Switch as Branch } from "solid-js"
import { Option, Schema } from "effect"
import type { FormInfo, FormStringField, LocationRef } from "@opencode/client/promise"
import { type Form, isActionConfirmation } from "@opencode/schema/form"
import { Button } from "@opencode/ui/button"
import { Checkbox } from "@opencode/ui/checkbox"
import { Select } from "@opencode/ui/select"
import { Switch } from "@opencode/ui/switch"
import { TextInput } from "@opencode/ui/text-input"
import { Textarea } from "@opencode/ui/textarea"
import { DockPrompt } from "@opencode/session-ui/dock-prompt"
import { LinkedText } from "@opencode/session-ui/linked-text"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { useServerSDK } from "@/runtime/server/client"
import { useData } from "@/runtime/server/current"
import { createElicitationDock } from "./elicitation-controller"
import { elicitationFields, type ElicitationDraft } from "./elicitation-machine"
import "./session-elicitation-dock.css"

type Field = FormInfo["fields"][number]

const decodeMessage = Schema.decodeUnknownOption(Schema.String)

const inputTypes = { email: "email", uri: "url", date: "text", "date-time": "text" } as const satisfies Record<
  NonNullable<FormStringField["format"]>,
  string
>

export function SessionElicitationDock(props: {
  request: FormInfo & { location?: LocationRef }
  onSubmit?: () => void
  forms?: Parameters<typeof createElicitationDock>[0]["forms"]
}) {
  const language = useLanguage()

  const dock = createElicitationDock({
    sdk: useServerSDK(),
    forms: props.forms ?? useData().session.form,
    language,
    request: () => props.request,
    onSubmit: () => props.onSubmit?.(),
  })

  const message = () => Option.getOrUndefined(decodeMessage(props.request.metadata?.message))
  const action = () => props.request.metadata?.kind === "action"
  const confirmation = () => isActionConfirmation(props.request.metadata)
  const caseEditor = () => action() && CaseAction.isEditor(props.request.metadata?.editor)

  return (
    <div data-component="session-elicitation-dock">
      <DockPrompt
        kind="question"
        onKeyDown={(event) => {
          if (event.defaultPrevented) return

          if (event.key === "Escape") {
            event.preventDefault()
            dock.dismiss()

            return
          }

          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.altKey) {
            event.preventDefault()

            if (!confirmation()) dock.reply()
          }
        }}
        header={
          <>
            <div data-slot="question-header-top">
              <div data-slot="question-header-title">
                <bdi>{props.request.title}</bdi>
              </div>
            </div>
            <Show when={message()}>
              {(text) => (
                <div data-slot="question-details">
                  <div data-slot="question-text">
                    <bdi>
                      <LinkedText text={text()} />
                    </bdi>
                  </div>
                </div>
              )}
            </Show>
          </>
        }
        footer={
          <>
            <Button variant="ghost" size="large" disabled={dock.busy()} onClick={dock.dismiss}>
              {language.t(confirmation() ? "ui.common.cancel" : "ui.common.dismiss")}
            </Button>
            <div data-slot="question-footer-actions">
              <Button variant="submit" size="large" disabled={dock.busy()} onClick={dock.reply}>
                {language.t(confirmation() ? "ui.common.confirm" : "ui.common.submit")}
              </Button>
            </div>
          </>
        }
      >
        <ElicitationFields
          fields={confirmation() ? [] : dock.fields()}
          draft={dock.draft()}
          dock={dock}
          action={action()}
          caseEditor={caseEditor()}
        />
      </DockPrompt>
    </div>
  )
}

export function SubmittedElicitationFields(props: { form: FormInfo; answer: Form.Answer }) {
  const entries = () => Object.entries(props.answer)
  const draft = (): ElicitationDraft => ({
    text: Object.fromEntries(entries().flatMap(([key, value]) => typeof value === "string" ? [[key, value]] : [])),
    number: Object.fromEntries(entries().flatMap(([key, value]) => typeof value === "number" ? [[key, String(value)]] : [])),
    flag: Object.fromEntries(entries().flatMap(([key, value]) => typeof value === "boolean" ? [[key, value]] : [])),
    list: Object.fromEntries(entries().flatMap(([key, value]) => Array.isArray(value) ? [[key, value]] : [])),
  })

  return (
    <div data-component="session-elicitation-dock">
      <ElicitationFields
        fields={elicitationFields(props.form.fields)}
        draft={draft()}
        action
        caseEditor={CaseAction.isEditor(props.form.metadata?.editor)}
      />
    </div>
  )
}

function ElicitationFields(props: {
  fields: readonly Field[]
  draft: ElicitationDraft
  dock?: ReturnType<typeof createElicitationDock>
  action: boolean
  caseEditor: boolean
}) {
  const language = useLanguage()
  const platform = usePlatform()
  const errorID = createUniqueId()
  const disabled = () => props.dock?.busy() ?? true

  return (
    <div data-slot="elicitation-fields">
      <For each={props.fields}>
        {(field) => (
          <div data-slot="elicitation-field">
            <Branch>
              <Match when={field.type === "boolean" && field}>
                <Label field={field} />
                <Switch
                  hideLabel
                  checked={props.draft.flag[field.key] === true}
                  onChange={(checked) => props.dock?.setFlag(field.key, checked)}
                  disabled={disabled()}
                >
                  {field.title ?? field.key}
                </Switch>
              </Match>
              <Match when={(field.type === "number" || field.type === "integer") && field}>
                <Label field={field} />
                <TextInput
                  type="number"
                  numeric
                  step={field.type === "integer" ? 1 : "any"}
                  value={props.draft.number[field.key] ?? ""}
                  disabled={disabled()}
                  aria-label={field.title ?? field.key}
                  onInput={(event) => props.dock?.setNumber(field.key, event.currentTarget.value)}
                />
              </Match>
              <Match when={field.type === "string" && field.options?.length ? field : undefined}>
                {(select) => (
                  <>
                    <Label field={select()} />
                    <Select
                      aria-label={select().title ?? select().key}
                      options={select().options ?? []}
                      current={select().options?.find((option) => option.value === props.draft.text[select().key])}
                      value={(option) => option.value}
                      label={(option) => option.label}
                      onSelect={(option) => props.dock?.setText(select().key, option?.value ?? "")}
                      placeholder={language.t("session.elicitation.selectPlaceholder")}
                      disabled={disabled()}
                      invalid={!!props.dock?.fieldError(select().key)}
                    />
                  </>
                )}
              </Match>
              <Match when={field.type === "string" && props.caseEditor && field.key === CaseAction.description && field}>
                {(description) => (
                  <>
                    <Label field={description()} />
                    <Textarea
                      aria-label={description().title ?? description().key}
                      value={props.draft.text[description().key] ?? ""}
                      disabled={disabled()}
                      onInput={(event) => props.dock?.setText(description().key, event.currentTarget.value)}
                    />
                  </>
                )}
              </Match>
              <Match when={field.type === "string" && field}>
                {(text) => {
                  const error = () => props.dock?.fieldError(text().key)

                  return (
                    <>
                      <Label field={text()} />
                      <TextInput
                        type={props.action && text().format === "date" ? "date" : inputType(text().format)}
                        value={props.draft.text[text().key] ?? ""}
                        placeholder={text().placeholder}
                        disabled={disabled()}
                        invalid={!!error()}
                        aria-required={props.action ? text().required : undefined}
                        aria-label={text().title ?? text().key}
                        aria-describedby={error() ? errorID : undefined}
                        onInput={(event) => props.dock?.setText(text().key, event.currentTarget.value)}
                      />
                    </>
                  )
                }}
              </Match>
              <Match when={field.type === "multiselect" && field}>
                {(multi) => (
                  <>
                    <Label field={multi()} />
                    <For each={multi().options}>
                      {(option) => (
                        <Checkbox
                          checked={(props.draft.list[multi().key] ?? []).includes(option.value)}
                          disabled={disabled()}
                          onChange={(checked) => props.dock?.toggle(multi().key, option.value, checked)}
                        >
                          {option.label}
                        </Checkbox>
                      )}
                    </For>
                  </>
                )}
              </Match>
              <Match when={field.type === "external" && field}>
                {(external) => (
                  <>
                    <Label field={external()} />
                    <div data-slot="elicitation-external">
                      <span data-slot="elicitation-url">{external().url}</span>
                      <Button
                        variant="neutral"
                        size="small"
                        disabled={disabled()}
                        onClick={() => platform.openExternal(external().url)}
                      >
                        {language.t("common.open")}
                      </Button>
                    </div>
                  </>
                )}
              </Match>
            </Branch>
            <Show when={props.dock?.fieldError(field.key)}>
              {(description) => (
                <span id={errorID} data-slot="elicitation-error" role="alert">
                  {description()}
                </span>
              )}
            </Show>
          </div>
        )}
      </For>
    </div>
  )
}

function Label(props: { field: Field }) {
  return (
    <Show when={props.field.title || props.field.description}>
      <div data-slot="elicitation-label">
        <Show when={props.field.title}>
          <span data-slot="elicitation-title">{props.field.title}</span>
        </Show>
        <Show when={props.field.description}>
          {(description) => (
            <span data-slot="elicitation-description">
              <LinkedText text={description()} />
            </span>
          )}
        </Show>
      </div>
    </Show>
  )
}

function inputType(format: FormStringField["format"]) {
  return format ? inputTypes[format] : "text"
}
