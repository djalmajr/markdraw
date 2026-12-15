import type { JSX } from "@solidjs/web"
import { type Component, For, Show } from "solid-js"
import IconCheckCircle2Raw from "~icons/lucide/circle-check"
import IconCircleRaw from "~icons/lucide/circle"
import IconDotCircleRaw from "~icons/lucide/circle-dot"
import IconRouteRaw from "~icons/lucide/route"

// The ambient `~icons/*` type resolves attribute props to `never` under
// `tsc -p packages/ui` (the baseline errors in `ui/select.tsx` come from
// the same declaration). Adapt once here; the runtime component is the
// same `~icons/lucide/*` module the rest of Markdraw imports.
type IconComponent = Component<{ class?: string }>
const IconCheckCircle2 = IconCheckCircle2Raw as IconComponent
const IconCircle = IconCircleRaw as IconComponent
const IconDotCircle = IconDotCircleRaw as IconComponent
const IconRoute = IconRouteRaw as IconComponent

import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "../ui/trace.tsx"

export type PlanStepStatus = "done" | "running" | "pending"

export type PlanStep = {
  title: string
  status?: PlanStepStatus
}

export type PlanLabels = {
  doneCount: string | ((done: number, total: number) => string)
  empty: string
}

export type PlanProps = {
  title: string
  steps: PlanStep[]
  description?: string
  streaming?: boolean
  defaultOpen?: boolean
  labels?: Partial<PlanLabels>
  class?: string
  /** When present, each step gains a native checkbox (aria-label = step
   *  title, checked when status is "done") that reports its index. */
  onToggleStep?: (index: number) => void
  /** Extra header controls rendered beside the counter, outside the
   *  collapsible trigger so clicking them does not collapse the plan. */
  actions?: JSX.Element
}

const defaultLabels: PlanLabels = {
  doneCount: (done, total) => `${done} of ${total} done`,
  empty: "No steps yet",
}

function StepIcon(props: { status: PlanStepStatus }) {
  return (
    <Show
      when={props.status === "done"}
      fallback={
        <Show
          when={props.status === "running"}
          fallback={<IconCircle />}
        >
          <IconDotCircle />
        </Show>
      }
    >
      <IconCheckCircle2 />
    </Show>
  )
}

export function Plan(props: PlanProps) {
  const labels = () => ({ ...defaultLabels, ...props.labels })
  const doneCount = () =>
    props.steps.filter((step) => step.status === "done").length
  const running = () =>
    props.streaming === true && doneCount() < props.steps.length
  const doneText = () => {
    const value = labels().doneCount
    return typeof value === "function"
      ? value(doneCount(), props.steps.length)
      : value
  }

  return (
    <Trace class={props.class}>
      <TraceCollapsible defaultOpen={props.defaultOpen ?? true}>
        <div class="flex items-center gap-1">
          <TraceCollapsibleTrigger>
            <TraceLine status={running() ? "running" : undefined}>
              <TraceIcon aria-hidden="true">
                <IconRoute />
              </TraceIcon>
              <TraceTitle>{props.title}</TraceTitle>
              <TraceDescription>{doneText()}</TraceDescription>
            </TraceLine>
          </TraceCollapsibleTrigger>
          <Show when={props.actions}>{(actions) => actions()}</Show>
        </div>
        <TraceCollapsibleContent>
          <Show when={props.description}>
            {(description) => <p class="mb-3">{description()}</p>}
          </Show>
          <Show
            when={props.steps.length > 0}
            fallback={<p>{labels().empty}</p>}
          >
            <Trace>
              <For each={props.steps}>
                {(step, index) => (
                  <TraceLine
                    status={
                      step.status === "pending"
                        ? "pending"
                        : props.streaming === true &&
                            step.status === "running"
                          ? "running"
                          : undefined
                    }
                  >
                    <TraceIcon aria-hidden="true">
                      <StepIcon status={step.status ?? "pending"} />
                    </TraceIcon>
                    <Show when={props.onToggleStep}>
                      <input
                        aria-label={step.title}
                        checked={step.status === "done"}
                        onChange={() => props.onToggleStep?.(index())}
                        type="checkbox"
                      />
                    </Show>
                    <TraceTitle>{step.title}</TraceTitle>
                  </TraceLine>
                )}
              </For>
            </Trace>
          </Show>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  )
}
