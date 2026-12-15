import { type Component, For, Show } from "solid-js"
import IconCheckCircle2Raw from "~icons/lucide/circle-check"
import IconCircleRaw from "~icons/lucide/circle"
import IconDotCircleRaw from "~icons/lucide/circle-dot"
import IconListChecksRaw from "~icons/lucide/list-checks"
import IconListTodoRaw from "~icons/lucide/list-todo"

// See plan.tsx: adapt the ambient `~icons/*` type once (its attribute
// props resolve to `never` under `tsc -p packages/ui`); runtime unchanged.
type IconComponent = Component<{ class?: string }>
const IconCheckCircle2 = IconCheckCircle2Raw as IconComponent
const IconCircle = IconCircleRaw as IconComponent
const IconDotCircle = IconDotCircleRaw as IconComponent
const IconListChecks = IconListChecksRaw as IconComponent
const IconListTodo = IconListTodoRaw as IconComponent

import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "../ui/trace.tsx"

export type QueueItemStatus = "pending" | "in_progress" | "completed"

export type QueueItem = {
  title: string
  description?: string
  status?: QueueItemStatus
}

export type QueueLabels = {
  toDo: string | ((count: number) => string)
  completed: string | ((count: number) => string)
  empty: string
}

export type QueueProps = {
  items: QueueItem[]
  streaming?: boolean
  defaultOpen?: boolean
  completedDefaultOpen?: boolean
  labels?: Partial<QueueLabels>
  class?: string
}

const defaultLabels: QueueLabels = {
  toDo: (count) => `${count} to do`,
  completed: (count) => `${count} completed`,
  empty: "No tasks yet",
}

function countText(
  value: string | ((count: number) => string),
  count: number,
) {
  return typeof value === "function" ? value(count) : value
}

function isCompleted(item: QueueItem) {
  return item.status === "completed"
}

function ItemIcon(props: { item: QueueItem }) {
  return (
    <Show
      when={isCompleted(props.item)}
      fallback={
        <Show
          when={props.item.status === "in_progress"}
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

function QueueRow(props: { item: QueueItem; streaming?: boolean }) {
  const line = (
    <TraceLine
      status={
        props.streaming === true && props.item.status === "in_progress"
          ? "running"
          : undefined
      }
    >
      <TraceIcon aria-hidden="true">
        <ItemIcon item={props.item} />
      </TraceIcon>
      <TraceTitle>{props.item.title}</TraceTitle>
    </TraceLine>
  )
  return (
    <Show
      when={props.item.description}
      fallback={line}
    >
      {(description) => (
        <TraceCollapsible>
          <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
          <TraceCollapsibleContent>{description()}</TraceCollapsibleContent>
        </TraceCollapsible>
      )}
    </Show>
  )
}

export function Queue(props: QueueProps) {
  const labels = () => ({ ...defaultLabels, ...props.labels })
  const pending = () => props.items.filter((item) => !isCompleted(item))
  const completed = () => props.items.filter((item) => isCompleted(item))

  return (
    <Show
      when={props.items.length > 0}
      fallback={
        <Trace class={props.class}>
          <p>{labels().empty}</p>
        </Trace>
      }
    >
      <Trace class={props.class}>
        <Show when={pending().length > 0}>
          <TraceCollapsible defaultOpen={props.defaultOpen ?? true}>
            <TraceCollapsibleTrigger>
              <TraceLine>
                <TraceIcon aria-hidden="true">
                  <IconListTodo />
                </TraceIcon>
                <TraceTitle>
                  {countText(labels().toDo, pending().length)}
                </TraceTitle>
              </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent>
              <Trace>
                <For each={pending()}>
                  {(item) => (
                    <QueueRow item={item} streaming={props.streaming} />
                  )}
                </For>
              </Trace>
            </TraceCollapsibleContent>
          </TraceCollapsible>
        </Show>
        <Show when={completed().length > 0}>
          <TraceCollapsible defaultOpen={props.completedDefaultOpen ?? false}>
            <TraceCollapsibleTrigger>
              <TraceLine>
                <TraceIcon aria-hidden="true">
                  <IconListChecks />
                </TraceIcon>
                <TraceTitle>
                  {countText(labels().completed, completed().length)}
                </TraceTitle>
              </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent>
              <Trace>
                <For each={completed()}>
                  {(item) => (
                    <QueueRow item={item} streaming={props.streaming} />
                  )}
                </For>
              </Trace>
            </TraceCollapsibleContent>
          </TraceCollapsible>
        </Show>
      </Trace>
    </Show>
  )
}
