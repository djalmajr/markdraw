import type { JSX } from "@solidjs/web"
import { createSignal, For, Show } from "solid-js"

import IconCheckRaw from "~icons/lucide/check"
import IconCircleDashedRaw from "~icons/lucide/circle-dashed"
import IconCircleXRaw from "~icons/lucide/circle-x"
import IconLoaderCircleRaw from "~icons/lucide/loader-circle"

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
const IconCheck = IconCheckRaw as unknown as IconComponent
const IconCircleDashed = IconCircleDashedRaw as unknown as IconComponent
const IconCircleX = IconCircleXRaw as unknown as IconComponent
const IconLoaderCircle = IconLoaderCircleRaw as unknown as IconComponent
export type TaskStepStatus = "done" | "running" | "error" | "pending"

export interface TaskStep {
  title: string
  status: TaskStepStatus
}

export interface TaskLabels {
  done: string
  running: string
  error: string
  pending: string
}

const defaultLabels: TaskLabels = {
  done: "done",
  running: "running",
  error: "error",
  pending: "pending",
}

export interface TaskProps {
  /** What the agent is doing, then what it did — the caller composes the
   *  present/past title, as in the demo. */
  title: string
  steps: TaskStep[]
  /** A `running` step reads as running only while the chat streams; after
   *  it stops, a still-`running` step failed. */
  streaming?: boolean
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  class?: string
  labels?: Partial<TaskLabels>
}

type LineStatus = "running" | "error" | "pending" | undefined

function stepLineStatus(
  step: TaskStep,
  streaming: boolean | undefined,
): LineStatus {
  switch (step.status) {
    case "done":
      return undefined
    case "pending":
      return "pending"
    case "running":
      return streaming ? "running" : "error"
    default:
      return "error"
  }
}

function aggregateStatus(steps: TaskStep[], streaming: boolean | undefined): LineStatus {
  const statuses = steps.map((step) => stepLineStatus(step, streaming))
  if (statuses.includes("error")) return "error"
  if (statuses.includes("running")) return "running"
  if (statuses.includes("pending")) return "pending"
  return undefined
}

/**
 * One piece of work the agent is doing, with the steps it has taken so far.
 * The header icon follows the steps: spinner while one runs, error while one
 * failed, check once every step is done. Open while running, unless the
 * caller pins it with `open`/`defaultOpen`.
 */
export function Task(props: TaskProps): JSX.Element {
  const [userOpen, setUserOpen] = createSignal<boolean | undefined>(undefined)
  const labels = (): TaskLabels => ({ ...defaultLabels, ...props.labels })
  const status = (): LineStatus => aggregateStatus(props.steps, props.streaming)
  const srStatus = (): string => {
    switch (status()) {
      case "running":
        return labels().running
      case "error":
        return labels().error
      case "pending":
        return labels().pending
      default:
        return labels().done
    }
  }
  const icon = (): JSX.Element => {
    switch (status()) {
      case "running":
        return (
          <span class="inline-flex animate-spin">
            <IconLoaderCircle />
          </span>
        )
      case "error":
        return <IconCircleX />
      case "pending":
        return <IconCircleDashed />
      default:
        return <IconCheck />
    }
  }
  const line = (): JSX.Element => (
    <TraceLine status={status()}>
      <TraceIcon>{icon()}</TraceIcon>
      <TraceTitle>{props.title}</TraceTitle>
      <span class="sr-only">({srStatus()})</span>
    </TraceLine>
  )

  return (
    <Trace class={props.class}>
      <Show
        when={props.steps.length > 0}
        fallback={line()}
      >
        <TraceCollapsible
          open={props.open ?? userOpen() ?? (props.defaultOpen ?? status() === "running")}
          onOpenChange={(open) => {
            setUserOpen(open)
            props.onOpenChange?.(open)
          }}
        >
          <TraceCollapsibleTrigger>{line()}</TraceCollapsibleTrigger>
          <TraceCollapsibleContent>
            <Trace>
              <For each={props.steps}>
                {(step) => (
                  <TraceLine status={stepLineStatus(step, props.streaming)}>
                    <TraceTitle>{step.title}</TraceTitle>
                  </TraceLine>
                )}
              </For>
            </Trace>
          </TraceCollapsibleContent>
        </TraceCollapsible>
      </Show>
    </Trace>
  )
}
