import { createMemo, createSignal, For, Show } from "solid-js";
import type { Component } from "solid-js";
import type { JSX } from "@solidjs/web";

import RawIconArrowUpRight from "~icons/lucide/arrow-up-right";
import RawIconGlobe from "~icons/lucide/globe";

// The ambient `~icons/*` declarations resolve props to `never` under
// plain `tsc` (part of the package's pre-existing error baseline);
// cast once per icon so these files stay error-free there.
const IconArrowUpRight = RawIconArrowUpRight as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;
const IconGlobe = RawIconGlobe as unknown as Component<JSX.SvgSVGAttributes<SVGSVGElement>>;

import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "../ui/trace.tsx";

export interface SourceLink {
  url: string;
  title?: string;
}

export interface SourcesLabels {
  usedSources: (count: number) => string;
  opensInNewTab: string;
}

export interface SourcesProps {
  /** Sources to list; duplicates by URL are dropped (first wins). */
  sources: readonly SourceLink[];
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  labels?: Partial<SourcesLabels>;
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

/**
 * "Used N sources" collapsible list. Only `http:`/`https:` URLs become
 * links (`target="_blank"`, `rel="noreferrer noopener"`); any other
 * scheme renders as plain text. Renders nothing for an empty list.
 * Assumes an ancestor carries `style-mira`.
 */
export function Sources(props: SourcesProps) {
  const [userOpen, setUserOpen] = createSignal<boolean | undefined>(
    props.defaultOpen,
  );
  const unique = createMemo(() => {
    const seen = new Set<string>();
    return props.sources.filter((source) => {
      if (seen.has(source.url)) return false;
      seen.add(source.url);
      return true;
    });
  });
  const isOpen = () => props.open ?? userOpen() ?? true;
  const handleOpenChange = (next: boolean) => {
    setUserOpen(next);
    props.onOpenChange?.(next);
  };
  return (
    <Show when={unique().length > 0}>
      <Trace class={props.class}>
        <TraceCollapsible open={isOpen()} onOpenChange={handleOpenChange}>
          <TraceCollapsibleTrigger>
            <TraceLine>
              <TraceIcon>
                <IconGlobe class="size-4" />
              </TraceIcon>
              <TraceTitle>
                {(
                  props.labels?.usedSources ??
                  ((count: number) => `Used ${count} sources`)
                )(unique().length)}
              </TraceTitle>
            </TraceLine>
          </TraceCollapsibleTrigger>
          <TraceCollapsibleContent>
            <Trace>
              <For each={unique()}>
                {(source) => {
                  const href = () => safeHttpUrl(source.url);
                  const row = (
                    <TraceLine>
                      <TraceIcon>
                        <IconGlobe class="size-4" />
                      </TraceIcon>
                      <TraceTitle>
                        {source.title ?? hostnameOf(source.url)}
                        <Show when={href()}>
                          <span class="sr-only">
                            {" "}
                            {props.labels?.opensInNewTab ??
                              "(opens in a new tab)"}
                          </span>
                        </Show>
                      </TraceTitle>
                      <Show when={href()}>
                        <TraceIcon>
                          <IconArrowUpRight class="size-4" />
                        </TraceIcon>
                      </Show>
                    </TraceLine>
                  );
                  return (
                    <Show when={href()} fallback={row}>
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
          </TraceCollapsibleContent>
        </TraceCollapsible>
      </Trace>
    </Show>
  );
}
