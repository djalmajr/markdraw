import type { JSX } from "@solidjs/web"
import { createSignal, For, Show } from "solid-js"

import IconTerminalRaw from "~icons/lucide/terminal"

import { CodeBlock, CodeBlockContent } from "../ui/code-block.tsx"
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
export interface TerminalCommand {
  command: string
  output?: string
  errorText?: string
  /** The approval gate turned this call down: it renders as a muted
   *  declined line and never shows output, even if one is passed. */
  rejected?: boolean
  /** The turn ended before the command did: a muted line, without output. */
  interrupted?: boolean
  /** Exit code once the command finished; `null`/`undefined` while running. */
  exitCode?: number | null
  running?: boolean
  defaultOpen?: boolean
}

export interface TerminalLabels {
  ran: string
  running: string
  failedToRun: string
  rejected: string
  interrupted: string
  exitedWithCode: string
}

const defaultLabels: TerminalLabels = {
  ran: "Ran",
  running: "Running",
  failedToRun: "Failed to run",
  rejected: "Rejected",
  interrupted: "Interrupted",
  exitedWithCode: "exited with code",
}

export interface TerminalProps {
  commands: TerminalCommand[]
  class?: string
  labels?: Partial<TerminalLabels>
}

function commandTitle(
  entry: TerminalCommand,
  labels: TerminalLabels,
): { title: string; status: "running" | "error" | "pending" | undefined } {
  if (entry.rejected) {
    return { title: `${labels.rejected} ${entry.command}`, status: "pending" }
  }
  if (entry.interrupted) {
    return { title: `${labels.interrupted} ${entry.command}`, status: "pending" }
  }
  if (entry.running) {
    return { title: `${labels.running} ${entry.command}`, status: "running" }
  }
  if (
    entry.exitCode !== null &&
    entry.exitCode !== undefined &&
    entry.exitCode !== 0
  ) {
    return {
      title: `${entry.command} ${labels.exitedWithCode} ${entry.exitCode}`,
      status: "error",
    }
  }
  if (entry.errorText !== undefined) {
    return { title: `${labels.failedToRun} ${entry.command}`, status: "error" }
  }
  if (entry.exitCode === 0) {
    return { title: `${labels.ran} ${entry.command}`, status: undefined }
  }
  return { title: `${labels.ran} ${entry.command}`, status: undefined }
}

function CommandRow(props: {
  entry: TerminalCommand
  labels: TerminalLabels
}): JSX.Element {
  const title = (): { title: string; status: "running" | "error" | "pending" | undefined } =>
    commandTitle(props.entry, props.labels)
  const body = (): string | undefined =>
    props.entry.rejected || props.entry.interrupted
      ? undefined
      : (props.entry.errorText ?? props.entry.output)
  const hasBody = (): boolean => (body()?.length ?? 0) > 0
  const [userOpen, setUserOpen] = createSignal<boolean | undefined>(undefined)
  const open = (): boolean =>
    userOpen() ?? props.entry.defaultOpen ?? (props.entry.running === true && hasBody())

  return (
    <Show
      when={hasBody()}
      fallback={
        <TraceLine status={title().status}>
          <TraceIcon>
            <IconTerminal />
          </TraceIcon>
          <TraceTitle>{title().title}</TraceTitle>
        </TraceLine>
      }
    >
      <TraceCollapsible open={open()} onOpenChange={setUserOpen}>
        <TraceCollapsibleTrigger>
          <TraceLine status={title().status}>
            <TraceIcon>
              <IconTerminal />
            </TraceIcon>
            <TraceTitle>{title().title}</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <CodeBlock size="sm">
            <CodeBlockContent wrap class="max-h-64">
              {body()}
            </CodeBlockContent>
          </CodeBlock>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Show>
  )
}

/**
 * Shell commands and the output they produced. A command that exits with a
 * non-zero code (or carries `errorText`) reads as an error; while running,
 * the line opens as soon as the first output arrives.
 */
export function Terminal(props: TerminalProps): JSX.Element {
  const labels = (): TerminalLabels => ({ ...defaultLabels, ...props.labels })
  return (
    <Trace class={props.class}>
      <For each={props.commands}>
        {(entry) => <CommandRow entry={entry} labels={labels()} />}
      </For>
    </Trace>
  )
}
