import { createSignal, For, Match, Show, Switch } from "solid-js";
import type { Component } from "solid-js";
import type { JSX } from "@solidjs/web";

import RawIconCircleAlert from "~icons/lucide/circle-alert";
import RawIconCircleCheck from "~icons/lucide/circle-check";
import RawIconClock from "~icons/lucide/clock";
import RawIconLoaderCircle from "~icons/lucide/loader-circle";

// The ambient `~icons/*` declarations resolve props to `never` under
// plain `tsc` (part of the package's pre-existing error baseline);
// cast once per icon so these files stay error-free there.
const IconCircleAlert = RawIconCircleAlert as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;
const IconCircleCheck = RawIconCircleCheck as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;
const IconClock = RawIconClock as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;
const IconLoaderCircle = RawIconLoaderCircle as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;

import { Badge } from "../ui/badge.tsx";
import { CodeBlock, CodeBlockContent } from "../ui/code-block.tsx";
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

export type SubagentStatus = "running" | "done" | "error" | "pending";

export interface SubagentStep {
  /** Verb-conjugated step label, e.g. "Ran grep -rn cacheKey scripts". */
  label: string;
  status?: SubagentStatus;
  /** Step output, shown in a code block inside a collapsible step. */
  output?: string;
}

export interface SubagentLabels {
  ran: (name: string) => string;
  running: (name: string) => string;
  failed: (name: string) => string;
  pending: (name: string) => string;
  duration: (seconds: number) => string;
}

export interface SubagentProps {
  /**
   * Who ran, as the demos phrase it ("the research agent"). Used by the
   * default `ran`/`running`/`failed`/`pending` labels. Defaults to "the subagent".
   */
  name?: string;
  /** Full header title; overrides the label computed from `name`/`status`. */
  title?: string;
  /** The task handed to the subagent, shown above its steps. */
  task?: string;
  /** Model chip, e.g. "anthropic/claude-sonnet-4.5". */
  model?: string;
  /** Tool chips, e.g. ["runCommand"]. */
  tools?: readonly string[];
  /**
   * Lifecycle state. When omitted: "done" when a report or steps are
   * present, otherwise "pending".
   */
  status?: SubagentStatus;
  /** Elapsed time in seconds, shown after the title when done. */
  durationSeconds?: number;
  steps?: readonly SubagentStep[];
  /** The subagent's final report text, shown below its steps. */
  report?: string;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  labels?: Partial<SubagentLabels>;
  class?: string;
}

function StatusIcon(props: { status: SubagentStatus }) {
  return (
    <Switch fallback={<IconCircleCheck class="size-4" />}>
      <Match when={props.status === "running"}>
        <IconLoaderCircle class="size-4 animate-spin" />
      </Match>
      <Match when={props.status === "error"}>
        <IconCircleAlert class="size-4" />
      </Match>
      <Match when={props.status === "pending"}>
        <IconClock class="size-4" />
      </Match>
    </Switch>
  );
}

function lineStatus(status: SubagentStatus) {
  switch (status) {
    case "running":
      return "running" as const;
    case "error":
      return "error" as const;
    case "pending":
      return "pending" as const;
    default:
      return undefined;
  }
}

function StepRow(props: { step: SubagentStep }) {
  const status = () => props.step.status ?? "done";
  const line = () => (
    <TraceLine status={lineStatus(status())}>
      <TraceIcon>
        <StatusIcon status={status()} />
      </TraceIcon>
      <TraceTitle>{props.step.label}</TraceTitle>
    </TraceLine>
  );
  return (
    <Show when={props.step.output} fallback={line()}>
      {(output) => (
        <TraceCollapsible>
          <TraceCollapsibleTrigger>{line()}</TraceCollapsibleTrigger>
          <TraceCollapsibleContent>
            <CodeBlock size="sm">
              <CodeBlockContent wrap class="max-h-64">
                {output()}
              </CodeBlockContent>
            </CodeBlock>
          </TraceCollapsibleContent>
        </TraceCollapsible>
      )}
    </Show>
  );
}

/**
 * A subagent run as one trace line ("Running/Ran/Failed to run <name>"),
 * expandable to its task, model/tool chips, steps and final report.
 * Without any detail it renders only the line. Assumes an ancestor
 * carries `style-mira`.
 */
export function Subagent(props: SubagentProps) {
  const [userOpen, setUserOpen] = createSignal<boolean | undefined>(
    props.defaultOpen,
  );
  const status = (): SubagentStatus =>
    props.status ??
    (props.report || props.steps?.length ? "done" : "pending");
  const isOpen = () => props.open ?? userOpen() ?? true;
  const handleOpenChange = (next: boolean) => {
    setUserOpen(next);
    props.onOpenChange?.(next);
  };
  const title = () => {
    if (props.title) return props.title;
    const name = props.name ?? "the subagent";
    switch (status()) {
      case "running":
        return (props.labels?.running ?? ((n: string) => `Running ${n}`))(
          name,
        );
      case "error":
        return (
          props.labels?.failed ?? ((n: string) => `Failed to run ${n}`)
        )(name);
      case "pending":
        return (
          props.labels?.pending ?? ((n: string) => `Waiting to run ${n}`)
        )(name);
      default:
        return (props.labels?.ran ?? ((n: string) => `Ran ${n}`))(name);
    }
  };
  const hasDetails = () =>
    !!props.task ||
    !!props.model ||
    !!props.tools?.length ||
    !!props.steps?.length ||
    !!props.report;
  const line = () => (
    <TraceLine status={lineStatus(status())}>
      <TraceIcon>
        <StatusIcon status={status()} />
      </TraceIcon>
      <TraceTitle>{title()}</TraceTitle>
      <Show
        when={
          status() === "done" && props.durationSeconds !== undefined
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
      <Show
        when={hasDetails()}
        fallback={line()}
      >
        <TraceCollapsible open={isOpen()} onOpenChange={handleOpenChange}>
          <TraceCollapsibleTrigger>{line()}</TraceCollapsibleTrigger>
          <TraceCollapsibleContent class="flex flex-col gap-3">
            <Show when={props.model || props.tools?.length}>
              <div class="flex flex-wrap gap-1.5">
                <Show when={props.model}>
                  {(model) => (
                    <Badge variant="secondary">{model()}</Badge>
                  )}
                </Show>
                <For each={props.tools ?? []}>
                  {(tool) => (
                    <Badge variant="outline" class="font-mono">
                      {tool}
                    </Badge>
                  )}
                </For>
              </div>
            </Show>
            <Show when={props.task}>{(task) => <p>{task()}</p>}</Show>
            <Show when={props.steps?.length}>
              <Trace>
                <For each={props.steps ?? []}>
                  {(step) => <StepRow step={step} />}
                </For>
              </Trace>
            </Show>
            <Show when={props.report}>
              {(report) => <p>{report()}</p>}
            </Show>
          </TraceCollapsibleContent>
        </TraceCollapsible>
      </Show>
    </Trace>
  );
}
