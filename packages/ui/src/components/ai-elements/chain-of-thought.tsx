import { createSignal, For, Show } from "solid-js";
import type { Component } from "solid-js";
import type { JSX } from "@solidjs/web";

import RawIconArrowUpRight from "~icons/lucide/arrow-up-right";
import RawIconCircleAlert from "~icons/lucide/circle-alert";
import RawIconCircleCheck from "~icons/lucide/circle-check";
import RawIconClock from "~icons/lucide/clock";
import RawIconGlobe from "~icons/lucide/globe";
import RawIconLoaderCircle from "~icons/lucide/loader-circle";

// The ambient `~icons/*` declarations resolve props to `never` under
// plain `tsc` (part of the package's pre-existing error baseline);
// cast once per icon so these files stay error-free there.
const IconArrowUpRight = RawIconArrowUpRight as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;
const IconCircleAlert = RawIconCircleAlert as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;
const IconCircleCheck = RawIconCircleCheck as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;
const IconClock = RawIconClock as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;
const IconGlobe = RawIconGlobe as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;
const IconLoaderCircle = RawIconLoaderCircle as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;

import { Badge } from "../ui/badge.tsx";
import { CodeBlock, CodeBlockContent } from "../ui/code-block.tsx";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "../ui/trace.tsx";

export type ChainOfThoughtStepStatus = "running" | "error" | "pending";

export type ChainOfThoughtStepOutput =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "links"; items: readonly { url: string; title?: string }[] }
  | { kind: "files"; items: readonly string[] };

export interface ChainOfThoughtStep {
  /** Verb-conjugated step title, e.g. "Searched the web for cacheKey". */
  title: string;
  status?: ChainOfThoughtStepStatus;
  defaultOpen?: boolean;
  /** Step result; ignored when `errorText` is set. */
  output?: ChainOfThoughtStepOutput;
  /** Failure detail, rendered as a destructive code block. */
  errorText?: string;
}

export interface ChainOfThoughtLabels {
  researching: string;
  researched: (steps: number, failed: number) => string;
  opensInNewTab: string;
}

export interface ChainOfThoughtProps {
  steps: readonly ChainOfThoughtStep[];
  /** The turn is still producing steps (and no answer text yet). */
  streaming?: boolean;
  /** Answer text has started, so research is over even while streaming. */
  answering?: boolean;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  labels?: Partial<ChainOfThoughtLabels>;
  class?: string;
}

function safeHttpUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

function StepIcon(props: { status?: ChainOfThoughtStepStatus }) {
  switch (props.status) {
    case "running":
      return <IconLoaderCircle class="size-4 animate-spin" />;
    case "error":
      return <IconCircleAlert class="size-4" />;
    case "pending":
      return <IconClock class="size-4" />;
    default:
      return <IconCircleCheck class="size-4" />;
  }
}

function StepOutput(props: {
  step: ChainOfThoughtStep;
  labels?: Partial<ChainOfThoughtLabels>;
}): JSX.Element {
  const output = props.step.output;
  if (!output) return <></>;
  switch (output.kind) {
    case "text":
      return <p>{output.text}</p>;
    case "code":
      return (
        <CodeBlock size="sm">
          <CodeBlockContent wrap class="max-h-64">
            {output.text}
          </CodeBlockContent>
        </CodeBlock>
      );
    case "files":
      return (
        <div class="flex flex-wrap gap-1.5">
          <For each={output.items}>
            {(file) => (
              <Badge variant="secondary" class="font-mono">
                {file}
              </Badge>
            )}
          </For>
        </div>
      );
    case "links":
      return (
        <Trace>
          <For each={output.items}>
            {(item) => {
              const href = safeHttpUrl(item.url);
              const row = (
                <TraceLine>
                  <TraceIcon>
                    <IconGlobe class="size-4" />
                  </TraceIcon>
                  <TraceTitle>
                    {item.title ?? hostnameOf(item.url)}
                    <Show when={href}>
                      <span class="sr-only">
                        {" "}
                        {props.labels?.opensInNewTab ?? "(opens in a new tab)"}
                      </span>
                    </Show>
                  </TraceTitle>
                  <Show when={href}>
                    <TraceIcon>
                      <IconArrowUpRight class="size-4" />
                    </TraceIcon>
                  </Show>
                </TraceLine>
              );
              return (
                <Show when={href} fallback={row}>
                  {(url) => (
                    <a
                      href={url()}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      {row}
                    </a>
                  )}
                </Show>
              );
            }}
          </For>
        </Trace>
      );
  }
}

function StepRow(props: {
  step: ChainOfThoughtStep;
  labels?: Partial<ChainOfThoughtLabels>;
}) {
  const line = () => (
    <TraceLine status={props.step.status}>
      <TraceIcon>
        <StepIcon status={props.step.status} />
      </TraceIcon>
      <TraceTitle>{props.step.title}</TraceTitle>
    </TraceLine>
  );
  const hasBody = () =>
    props.step.errorText !== undefined || props.step.output !== undefined;
  return (
    <Show
      when={hasBody()}
      fallback={line()}
    >
      <TraceCollapsible defaultOpen={props.step.defaultOpen ?? false}>
        <TraceCollapsibleTrigger>{line()}</TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <Show
            when={props.step.errorText}
            fallback={<StepOutput step={props.step} labels={props.labels} />}
          >
            {(errorText) => (
              <CodeBlock size="sm" variant="destructive">
                <CodeBlockContent wrap class="max-h-64">
                  {errorText()}
                </CodeBlockContent>
              </CodeBlock>
            )}
          </Show>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Show>
  );
}

/**
 * The model's research steps as one collapsible trace line ("Researching"
 * while running, then "Researched in N steps"). Opens by itself while
 * running; once the user toggles it, their choice wins. Renders nothing
 * when there are no steps. Assumes an ancestor carries `style-mira`.
 */
export function ChainOfThought(props: ChainOfThoughtProps) {
  const [userOpen, setUserOpen] = createSignal<boolean | undefined>(
    props.defaultOpen,
  );
  const isRunning = () => !!props.streaming && !props.answering;
  const failed = () =>
    props.steps.filter((step) => step.status === "error").length;
  const headerStatus = () =>
    isRunning() ? "running" : failed() > 0 ? "error" : undefined;
  const isOpen = () =>
    props.open ?? userOpen() ?? isRunning() ?? false;
  const handleOpenChange = (next: boolean) => {
    setUserOpen(next);
    props.onOpenChange?.(next);
  };
  return (
    <Show when={props.steps.length > 0}>
      <Trace class={props.class}>
        <TraceCollapsible open={isOpen()} onOpenChange={handleOpenChange}>
          <TraceCollapsibleTrigger>
            <TraceLine status={headerStatus()}>
              <TraceIcon>
                <StepIcon status={headerStatus()} />
              </TraceIcon>
              <TraceTitle>
                {isRunning()
                  ? (props.labels?.researching ?? "Researching")
                  : (
                      props.labels?.researched ??
                      ((steps: number, failedCount: number) =>
                        failedCount > 0
                          ? `Researched in ${steps} steps, ${failedCount} failed`
                          : `Researched in ${steps} steps`)
                    )(props.steps.length, failed())}
              </TraceTitle>
            </TraceLine>
          </TraceCollapsibleTrigger>
          <TraceCollapsibleContent>
            <Trace>
              <For each={props.steps}>
                {(step) => <StepRow step={step} labels={props.labels} />}
              </For>
            </Trace>
          </TraceCollapsibleContent>
        </TraceCollapsible>
      </Trace>
    </Show>
  );
}
