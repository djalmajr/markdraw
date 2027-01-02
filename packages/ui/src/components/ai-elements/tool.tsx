import type { JSX } from "@solidjs/web"
import { Show } from "solid-js"

import IconTerminalRaw from "~icons/lucide/terminal"

import { Button } from "../ui/button.tsx"
import { CodeBlock, CodeBlockContent } from "../ui/code-block.tsx"
import { Item, ItemActions, ItemContent, ItemMedia, ItemTitle } from "../ui/item.tsx"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "../ui/trace.tsx"

// The package's ambient `~icons/*` types resolve props to `never` under
// `tsc -p packages/ui` (the pre-existing errors in ai-message.tsx and
// ui/select.tsx), so alias each icon to the props it actually receives:
// none here — the style-mira CSS sizes bare trace-icon SVGs.
type IconComponent = (props: { class?: string }) => JSX.Element
const IconTerminal = IconTerminalRaw as unknown as IconComponent

export type ToolState =
  | "input-streaming"
  | "input-available"
  | "approval-requested"
  | "approval-responded"
  | "output-available"
  | "output-error"
  | "output-denied"
  | "interrupted"

export interface ToolLabels {
  ran: string
  running: string
  failedToRun: string
  denied: string
  interrupted: string
  runQuestion: string
  approve: string
  deny: string
}

const defaultLabels: ToolLabels = {
  ran: "Ran",
  running: "Running",
  failedToRun: "Failed to run",
  denied: "Denied",
  interrupted: "Interrupted",
  runQuestion: "Run",
  approve: "Approve",
  deny: "Deny",
}

export interface ToolProps {
  state: ToolState
  /** The tool's target as the caller wants it read after the verb, e.g. the
   *  command (`git status --short`). The verb comes from `labels`, unless
   *  `verb` is given. */
  title: string
  /** The verb for this call, already chosen by the caller (e.g. "Read").
   *  When given it replaces the `labels` verb for every state, so the line
   *  reads the same as a step of a list for the same call. */
  verb?: string
  output?: string
  errorText?: string
  /** Only for `approval-responded`: whether the person approved. */
  approved?: boolean
  /** While the chat streams, an `input-*` (or approved) call is running;
   *  once it stops without output, the call failed. */
  streaming?: boolean
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Approval buttons render only when the matching callback is given, so a
   *  button never sits without a real action behind it. */
  onApprove?: () => void
  onDeny?: () => void
  icon?: JSX.Element
  class?: string
  labels?: Partial<ToolLabels>
}

function withTarget(verb: string, title: string): string {
  const target = title.trim()
  return target ? `${verb} ${target}` : verb
}

/**
 * One tool call, from input to output. A pending approval is a question for
 * the person, so it renders as an `Item` outside `Trace`; every other state
 * is a trace line, collapsible once output arrives.
 */
export function Tool(props: ToolProps): JSX.Element {
  const labels = (): ToolLabels => ({ ...defaultLabels, ...props.labels })
  const icon = (): JSX.Element => props.icon ?? <IconTerminal />
  const isApproval = (): boolean => props.state === "approval-requested"
  const isCollapsible = (): boolean =>
    props.state === "output-available" || props.state === "output-error"
  const failed = (): boolean => props.state === "output-error"
  const lineTitle = (): string => {
    if (props.verb !== undefined) return withTarget(props.verb, props.title)
    switch (props.state) {
      case "output-available":
        return withTarget(labels().ran, props.title)
      case "output-error":
        return withTarget(labels().failedToRun, props.title)
      case "output-denied":
        return withTarget(labels().denied, props.title)
      case "interrupted":
        return withTarget(labels().interrupted, props.title)
      case "approval-responded":
        return props.approved
          ? withTarget(labels().running, props.title)
          : withTarget(labels().denied, props.title)
      default:
        return props.streaming
          ? withTarget(labels().running, props.title)
          : withTarget(labels().failedToRun, props.title)
    }
  }
  const lineStatus = (): "running" | "error" | undefined => {
    if (props.state === "output-error") return "error"
    if (props.state === "approval-responded") {
      return props.approved ? "running" : undefined
    }
    if (props.state === "input-streaming" || props.state === "input-available") {
      return props.streaming ? "running" : "error"
    }
    return undefined
  }

  return (
    <Show
      when={isApproval()}
      fallback={
        <Trace class={props.class}>
          <Show
            when={isCollapsible()}
            fallback={
              <TraceLine status={lineStatus()}>
                <TraceIcon>{icon()}</TraceIcon>
                <TraceTitle>{lineTitle()}</TraceTitle>
              </TraceLine>
            }
          >
            <TraceCollapsible
              open={props.open}
              onOpenChange={props.onOpenChange}
              defaultOpen={props.defaultOpen ?? false}
            >
              <TraceCollapsibleTrigger>
                <TraceLine status={failed() ? "error" : undefined}>
                  <TraceIcon>{icon()}</TraceIcon>
                  <TraceTitle>{lineTitle()}</TraceTitle>
                </TraceLine>
              </TraceCollapsibleTrigger>
              <TraceCollapsibleContent>
                <CodeBlock size="sm">
                  <CodeBlockContent wrap class="max-h-64">
                    {failed() ? props.errorText : props.output}
                  </CodeBlockContent>
                </CodeBlock>
              </TraceCollapsibleContent>
            </TraceCollapsible>
          </Show>
        </Trace>
      }
    >
      <Item variant="outline" size="sm" class={props.class}>
        <ItemMedia variant="icon">{icon()}</ItemMedia>
        <ItemContent>
          <ItemTitle>
            {props.title.trim()
              ? `${labels().runQuestion} ${props.title.trim()}?`
              : `${labels().runQuestion}?`}
          </ItemTitle>
        </ItemContent>
        <Show when={props.onDeny || props.onApprove}>
          <ItemActions>
            <Show when={props.onDeny}>
              <Button size="sm" variant="outline" onClick={() => props.onDeny?.()}>
                {labels().deny}
              </Button>
            </Show>
            <Show when={props.onApprove}>
              <Button size="sm" onClick={() => props.onApprove?.()}>
                {labels().approve}
              </Button>
            </Show>
          </ItemActions>
        </Show>
      </Item>
    </Show>
  )
}
