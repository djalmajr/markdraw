import { createSignal, Show } from "solid-js";
import type { Component } from "solid-js";
import type { JSX } from "@solidjs/web";

import RawIconCircleCheck from "~icons/lucide/circle-check";
import RawIconLoaderCircle from "~icons/lucide/loader-circle";

// The ambient `~icons/*` declarations resolve props to `never` under
// plain `tsc` (part of the package's pre-existing error baseline);
// cast once per icon so these files stay error-free there.
const IconCircleCheck = RawIconCircleCheck as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;
const IconLoaderCircle = RawIconLoaderCircle as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;

import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "../ui/trace.tsx";

export interface ReasoningLabels {
  thinking: string;
  thought: string;
  duration: (seconds: number) => string;
}

export interface ReasoningProps {
  /** The model's thinking text. Empty text renders only the status line. */
  text: string;
  /** While true the line reads "Thinking", opens by itself and runs. */
  streaming?: boolean;
  /** Elapsed thinking time in seconds, shown after the title when done;
   *  while streaming only when `showDurationWhileStreaming` is set. */
  durationSeconds?: number;
  /** Also show `durationSeconds` while `streaming` (the caller ticks it
   *  live). Off by default, so existing callers keep the done-only duration. */
  showDurationWhileStreaming?: boolean;
  /** Controlled open state; wins over the internal/user state. */
  open?: boolean;
  /** Initial open state when neither `open` nor `streaming` decides. */
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  labels?: Partial<ReasoningLabels>;
  class?: string;
}

/**
 * The model's reasoning as a trace line: "Thinking" while `streaming`
 * (open, running), then "Thought" (closed, with the duration when given).
 * Once the user toggles the line, their choice wins over `streaming`.
 * Assumes an ancestor carries `style-mira`.
 */
export function Reasoning(props: ReasoningProps) {
  const [userOpen, setUserOpen] = createSignal<boolean | undefined>(
    props.defaultOpen,
  );
  const isOpen = () => props.open ?? userOpen() ?? props.streaming ?? false;
  const handleOpenChange = (next: boolean) => {
    setUserOpen(next);
    props.onOpenChange?.(next);
  };
  const line = () => (
    <TraceLine status={props.streaming ? "running" : undefined}>
      <TraceIcon>
        <Show
          when={props.streaming}
          fallback={<IconCircleCheck class="size-4" />}
        >
          <IconLoaderCircle class="size-4 animate-spin" />
        </Show>
      </TraceIcon>
      <TraceTitle>
        {props.streaming
          ? (props.labels?.thinking ?? "Thinking")
          : (props.labels?.thought ?? "Thought")}
      </TraceTitle>
      <Show
        when={
          props.durationSeconds !== undefined &&
          (!props.streaming || props.showDurationWhileStreaming)
            ? props.durationSeconds
            : undefined
        }
      >
        {(seconds) => (
          <TraceDescription>
            {(props.labels?.duration ?? ((s: number) => `${s}s`))(seconds())}
          </TraceDescription>
        )}
      </Show>
    </TraceLine>
  );
  return (
    <Trace class={props.class}>
      <Show when={props.text.length > 0} fallback={line()}>
        <TraceCollapsible open={isOpen()} onOpenChange={handleOpenChange}>
          <TraceCollapsibleTrigger>{line()}</TraceCollapsibleTrigger>
          <TraceCollapsibleContent class="whitespace-pre-wrap">
            {props.text}
          </TraceCollapsibleContent>
        </TraceCollapsible>
      </Show>
    </Trace>
  );
}
