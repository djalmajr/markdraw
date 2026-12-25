import type { JSX } from "@solidjs/web"
import { createSignal, onCleanup, Show } from "solid-js"

import IconLoaderCircleRaw from "~icons/lucide/loader-circle"
import IconTerminalRaw from "~icons/lucide/terminal"

import { Button } from "../ui/button.tsx"
import { CodeBlock, CodeBlockContent } from "../ui/code-block.tsx"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle
} from "../ui/item.tsx"
import { Trace, TraceIcon, TraceLine, TraceTitle } from "../ui/trace.tsx"

type LucideIconProps = {
  class?: string
  width?: number | string
  height?: number | string
  "aria-hidden"?: boolean | string
}

// The ambient "~icons/*" declaration resolves its props to `never` under
// this package's `tsc -p` config (the same pre-existing errors seen in
// ai-message.tsx), so the imported icons are narrowed to a local prop type.
const asIcon = (icon: unknown) => icon as (props: LucideIconProps) => JSX.Element
const IconLoaderCircle = asIcon(IconLoaderCircleRaw)
const IconTerminal = asIcon(IconTerminalRaw)

export type ConfirmationState = "pending" | "running" | "completed" | "denied" | "error"

export type ConfirmationLabels = {
  approve: string
  deny: string
  completed: string
  denied: string
  running: string
  error: string
  arguments: string
}

export type ConfirmationProps = {
  toolName: string
  title?: string
  args?: unknown
  description?: string
  state?: ConfirmationState
  onApprove?: () => void
  /** When set, the approve button carries `data-agent-confirm` with this
   *  text, so an agent operating the UI must wait for the person before
   *  pressing it (ui-sdk agents.md, "Mark what needs a person"). The deny
   *  button never carries the lock. */
  approveConfirm?: string
  onDeny?: () => void
  labels?: Partial<ConfirmationLabels>
  class?: string
}

const defaultLabels: ConfirmationLabels = {
  approve: "Approve",
  deny: "Deny",
  completed: "Ran",
  denied: "Denied",
  running: "Running",
  error: "Error",
  arguments: "Arguments"
}

const formatArgs = (args: unknown): string | undefined => {
  if (args === undefined || args === null) return undefined
  if (typeof args === "string") return args.length > 0 ? args : undefined
  const seen = new WeakSet<object>()
  const replacer = (_key: string, val: unknown): unknown => {
    if (typeof val === "bigint") return `${val}n`
    if (val !== null && typeof val === "object") {
      if (seen.has(val)) return "[Circular]"
      seen.add(val)
    }
    return val
  }
  try {
    return JSON.stringify(args, replacer, 2)
  } catch {
    return undefined
  }
}

export function Confirmation(props: ConfirmationProps) {
  const labels = () => ({ ...defaultLabels, ...props.labels })
  const state = () => props.state ?? "pending"
  const [answered, setAnswered] = createSignal(false)

  // Dismissing a pending approval without choosing counts as denying it: if
  // this component is removed while still pending and unanswered, deny.
  onCleanup(() => {
    if (state() === "pending" && !answered()) props.onDeny?.()
  })

  // The second click of a double click lands on the card that took the place of
  // the one just answered: nobody read that one yet, so it decides nothing.
  const isRepeatedClick = (event: MouseEvent): boolean => event.detail > 1

  const approve = (event: MouseEvent) => {
    if (isRepeatedClick(event)) return
    setAnswered(true)
    props.onApprove?.()
  }

  const deny = (event: MouseEvent) => {
    if (isRepeatedClick(event)) return
    setAnswered(true)
    props.onDeny?.()
  }

  const traceStatus = () =>
    state() === "running"
      ? "running"
      : state() === "denied" || state() === "error"
        ? "error"
        : undefined

  const traceVerb = () =>
    state() === "completed"
      ? labels().completed
      : state() === "denied"
        ? labels().denied
        : state() === "running"
          ? labels().running
          : labels().error

  return (
    <Show
      when={state() === "pending"}
      fallback={
        <Trace class={props.class}>
          <TraceLine status={traceStatus()}>
            <TraceIcon>
              <Show
                when={state() === "running"}
                fallback={<IconTerminal aria-hidden="true" />}
              >
                <span class="animate-spin"><IconLoaderCircle aria-hidden="true" /></span>
              </Show>
            </TraceIcon>
            <TraceTitle>
              {traceVerb()} {props.toolName}
            </TraceTitle>
          </TraceLine>
          <Show when={props.description}>
            {(description) => (
              <ItemDescription class="pl-6">{description()}</ItemDescription>
            )}
          </Show>
        </Trace>
      }
    >
      <Item variant="outline" size="sm" class={props.class}>
        <ItemMedia variant="icon">
          <IconTerminal aria-hidden="true" />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>{props.title ?? props.toolName}</ItemTitle>
          <Show when={props.description}>
            {(description) => <ItemDescription>{description()}</ItemDescription>}
          </Show>
          <Show when={formatArgs(props.args)}>
            {(formatted) => (
              <CodeBlock size="sm" class="mt-1" role="group" aria-label={labels().arguments}>
                <CodeBlockContent>{formatted()}</CodeBlockContent>
              </CodeBlock>
            )}
          </Show>
        </ItemContent>
        <ItemActions>
          <Button
            size="sm"
            variant="outline"
            disabled={!props.onDeny}
            onClick={deny}
          >
            {labels().deny}
          </Button>
          <Button size="sm" disabled={!props.onApprove} onClick={approve} data-agent-confirm={props.approveConfirm}>
            {labels().approve}
          </Button>
        </ItemActions>
      </Item>
    </Show>
  )
}
