import { Show } from "solid-js";

import { Button } from "../ui/button.tsx";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "../ui/hover-card.tsx";

export interface InlineCitationSource {
  url: string;
  title: string;
  description?: string;
}

export interface InlineCitationLabels {
  opensInNewTab: string;
}

export interface InlineCitationProps {
  source: InlineCitationSource;
  /** Runs when the hover card opens or closes. */
  onOpenChange?: (open: boolean) => void;
  labels?: Partial<InlineCitationLabels>;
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

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "") || url;
  } catch {
    return url;
  }
}

/**
 * An inline citation chip: the source hostname as a button that opens a
 * hover card with the title, description and a link to the source. Only
 * `http:`/`https:` URLs get the chip; any other scheme renders as plain
 * text. Assumes an ancestor carries `style-mira`.
 */
export function InlineCitation(props: InlineCitationProps) {
  const href = () => safeHttpUrl(props.source.url);
  const host = () => hostOf(props.source.url);
  return (
    <Show
      when={href()}
      fallback={<span class={props.class}>{host()}</span>}
    >
      {(url) => (
        <HoverCard
          delay={10}
          closeDelay={100}
          onOpenChange={(open) => props.onOpenChange?.(open)}
        >
          <HoverCardTrigger
            render={(triggerProps) => (
              <Button
                {...triggerProps}
                variant="secondary"
                size="sm"
                class={props.class}
              >
                {host()}
              </Button>
            )}
          />
          <HoverCardContent class="flex w-64 flex-col gap-1">
            <div class="font-medium">{props.source.title}</div>
            <Show when={props.source.description}>
              {(description) => (
                <p class="text-muted-foreground">{description()}</p>
              )}
            </Show>
            <a
              href={url()}
              target="_blank"
              rel="noreferrer noopener"
              class="text-xs text-muted-foreground underline-offset-4 hover:underline"
            >
              {host()}
              <span class="sr-only">
                {" "}
                {props.labels?.opensInNewTab ?? "(opens in a new tab)"}
              </span>
            </a>
          </HoverCardContent>
        </HoverCard>
      )}
    </Show>
  );
}
