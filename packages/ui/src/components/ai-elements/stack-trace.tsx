import type { JSX } from "@solidjs/web"
import { For, Show } from "solid-js"

import IconCircleXRaw from "~icons/lucide/circle-x"
import IconFileCodeRaw from "~icons/lucide/file-code"
import IconLayersRaw from "~icons/lucide/layers"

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
const IconCircleX = IconCircleXRaw as unknown as IconComponent
const IconFileCode = IconFileCodeRaw as unknown as IconComponent
const IconLayers = IconLayersRaw as unknown as IconComponent
export interface StackTraceFrame {
  raw: string
  name?: string
  file?: string
  lineNumber?: string
  column?: string
  internal: boolean
}

export interface StackTraceLabels {
  failed: string
  frameworkFrames: string
  emptyStack: string
  frameIn: string
}

const defaultLabels: StackTraceLabels = {
  failed: "Failed:",
  frameworkFrames: "framework frames",
  emptyStack: "No stack trace",
  frameIn: "in",
}

export interface StackTraceProps {
  stack: string
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Clicking one of your own frames; renders a button instead of a plain
   *  line only when this is given, so there is never a dead link. */
  onFrameClick?: (frame: StackTraceFrame) => void
  class?: string
  labels?: Partial<StackTraceLabels>
}

const framePattern = /^at (.+) \((.+):(\d+):(\d+)\)$/

export function parseStackTrace(stack: string): {
  error: string
  frames: StackTraceFrame[]
} {
  const [error = "", ...lines] = stack.split("\n").map((line) => line.trim())
  const frames = lines
    .filter((line) => line.length > 0)
    .map((line): StackTraceFrame => {
      const match = line.match(framePattern)
      const file = match?.[2]
      return {
        raw: line,
        name: match?.[1],
        file,
        lineNumber: match?.[3],
        column: match?.[4],
        internal:
          line.includes("node_modules") ||
          line.includes("node:") ||
          (file !== undefined &&
            (file.includes("node_modules") ||
              file.startsWith("node:") ||
              file.includes("node:internal"))),
      }
    })
  return { error, frames }
}

function frameTitle(frame: StackTraceFrame, frameIn: string): string {
  if (frame.name !== undefined && frame.file !== undefined) {
    return `${frame.name} ${frameIn} ${frame.file}:${frame.lineNumber ?? ""}`
  }
  return frame.raw
}

/**
 * A failed tool call as its stack: the error is the title, your own frames
 * list first (clickable when `onFrameClick` is given), and the framework
 * frames fold into a collapsible of their own.
 */
export function StackTrace(props: StackTraceProps): JSX.Element {
  const labels = (): StackTraceLabels => ({ ...defaultLabels, ...props.labels })
  const parsed = (): { error: string; frames: StackTraceFrame[] } =>
    parseStackTrace(props.stack)
  const appFrames = (): StackTraceFrame[] =>
    parsed().frames.filter((frame) => !frame.internal)
  const internalFrames = (): StackTraceFrame[] =>
    parsed().frames.filter((frame) => frame.internal)
  const title = (): string => {
    const error = parsed().error.trim()
    return error
      ? `${labels().failed} ${error}`
      : labels().emptyStack
  }

  return (
    <Trace class={props.class}>
      <TraceCollapsible
        open={props.open}
        onOpenChange={props.onOpenChange}
        defaultOpen={props.defaultOpen ?? true}
      >
        <TraceCollapsibleTrigger>
          <TraceLine status="error">
            <TraceIcon>
              <IconCircleX />
            </TraceIcon>
            <TraceTitle>{title()}</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent class="flex flex-col gap-2">
          <Show when={parsed().error.trim()}>
            <p class="font-mono text-xs text-destructive">{parsed().error}</p>
          </Show>
          <Trace>
            <For each={appFrames()}>
              {(frame) => (
                <Show
                  when={props.onFrameClick && frame.file !== undefined}
                  fallback={
                    <TraceLine>
                      <TraceIcon>
                        <IconFileCode />
                      </TraceIcon>
                      <TraceTitle>{frameTitle(frame, labels().frameIn)}</TraceTitle>
                    </TraceLine>
                  }
                >
                  <button
                    type="button"
                    class="text-left"
                    onClick={() => props.onFrameClick?.(frame)}
                  >
                    <TraceLine>
                      <TraceIcon>
                        <IconFileCode />
                      </TraceIcon>
                      <TraceTitle>{frameTitle(frame, labels().frameIn)}</TraceTitle>
                    </TraceLine>
                  </button>
                </Show>
              )}
            </For>
            <Show when={internalFrames().length > 0}>
              <TraceCollapsible>
                <TraceCollapsibleTrigger>
                  <TraceLine>
                    <TraceIcon>
                      <IconLayers />
                    </TraceIcon>
                    <TraceTitle>
                      {internalFrames().length} {labels().frameworkFrames}
                    </TraceTitle>
                  </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent>
                  <ol class="flex flex-col gap-1 overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">
                    <For each={internalFrames()}>
                      {(frame) => <li class="whitespace-nowrap">{frame.raw}</li>}
                    </For>
                  </ol>
                </TraceCollapsibleContent>
              </TraceCollapsible>
            </Show>
          </Trace>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  )
}
