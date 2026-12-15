import { For, Show } from "solid-js"

import { Button } from "../ui/button.tsx"
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "../ui/hover-card.tsx"
import { Progress } from "../ui/progress.tsx"

export type ContextLabels = {
  title: string
  trigger: string | ((percent: number) => string)
  /** Accessible name for the trigger button; when omitted the trigger has
   *  no aria-label and its visible percent text is its name. */
  triggerAriaLabel?: string
  contextUsed: string
  input: string
  output: string
  reasoning: string
  cost: string
}

export type ContextRow = {
  label: string
  tokens: number
}

export type ContextProps = {
  usedTokens: number
  maxTokens: number
  inputTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  cost?: number
  /** Custom detail rows. When present they replace the fixed input/output/
   *  reasoning/cost rows above; an empty array shows no detail rows. */
  rows?: ContextRow[]
  delay?: number
  closeDelay?: number
  /** Fired when the hover card opens or closes, however it was opened
   *  (pointer or keyboard focus). */
  onOpenChange?: (open: boolean) => void
  labels?: Partial<ContextLabels>
  class?: string
}

const defaultLabels: ContextLabels = {
  title: "Context",
  trigger: (percent) => `${percent}% context`,
  contextUsed: "Context used",
  input: "Input",
  output: "Output",
  reasoning: "Reasoning",
  cost: "Cost",
}

export function formatContextTokens(value: number) {
  if (value < 1000) {
    return String(value)
  }
  return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`
}

export function Context(props: ContextProps) {
  const labels = () => ({ ...defaultLabels, ...props.labels })
  const percent = () =>
    props.maxTokens > 0
      ? Math.round((props.usedTokens / props.maxTokens) * 100)
      : 0
  const clampedPercent = () => Math.min(100, Math.max(0, percent()))
  const triggerText = () => {
    const value = labels().trigger
    return typeof value === "function" ? value(percent()) : value
  }
  const fixedRows = () => {
    const current = labels()
    const result: { label: string; value: string }[] = []
    if (props.inputTokens !== undefined) {
      result.push({
        label: current.input,
        value: formatContextTokens(props.inputTokens),
      })
    }
    if (props.outputTokens !== undefined) {
      result.push({
        label: current.output,
        value: formatContextTokens(props.outputTokens),
      })
    }
    if (props.reasoningTokens !== undefined) {
      result.push({
        label: current.reasoning,
        value: formatContextTokens(props.reasoningTokens),
      })
    }
    if (props.cost !== undefined) {
      result.push({
        label: current.cost,
        value: `$${props.cost.toFixed(2)}`,
      })
    }
    return result
  }
  const rows = (): { label: string; value: string }[] => {
    if (props.rows !== undefined) {
      return props.rows.map((row) => ({
        label: row.label,
        value: formatContextTokens(row.tokens),
      }))
    }
    return fixedRows()
  }

  return (
    <div class={props.class}>
      <HoverCard
        delay={props.delay ?? 10}
        closeDelay={props.closeDelay ?? 100}
        onOpenChange={props.onOpenChange}
      >
        <HoverCardTrigger
          render={(triggerProps) => (
            <Button
              {...triggerProps}
              variant="outline"
              size="sm"
              aria-label={labels().triggerAriaLabel}
            >
              {triggerText()}
            </Button>
          )}
        />
        <HoverCardContent class="flex w-64 flex-col gap-3">
          <div class="flex items-center justify-between gap-3 text-sm">
            <span class="font-medium">{labels().title}</span>
            <span class="text-muted-foreground">
              {formatContextTokens(props.usedTokens)} /{" "}
              {formatContextTokens(props.maxTokens)}
            </span>
          </div>
          <Progress
            value={clampedPercent()}
            aria-label={labels().contextUsed}
          />
          <Show when={rows().length > 0}>
            <div class="flex flex-col gap-1 text-sm">
              <For each={rows()}>
                {(row) => (
                  <div class="flex justify-between gap-3">
                    <span class="text-muted-foreground">{row.label}</span>
                    <span>{row.value}</span>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </HoverCardContent>
      </HoverCard>
    </div>
  )
}
