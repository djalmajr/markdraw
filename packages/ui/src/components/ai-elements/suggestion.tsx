import type { JSX } from "@solidjs/web"
import { For, Show } from "solid-js"

import { Button } from "../ui/button.tsx"

export type SuggestionLabels = {
  suggestions: string
}

export type SuggestionProps = {
  suggestion: string
  onSelect?: (suggestion: string) => void
  disabled?: boolean
  class?: string
  children?: JSX.Element
}

export type SuggestionsProps = {
  suggestions: readonly string[]
  onSelect?: (suggestion: string) => void
  disabled?: boolean
  labels?: Partial<SuggestionLabels>
  "aria-label"?: string
  class?: string
}

export function Suggestion(props: SuggestionProps) {
  return (
    <Button
      variant="outline"
      size="sm"
      class={`shrink-0 ${props.class ?? ""}`}
      disabled={props.disabled}
      onClick={() => props.onSelect?.(props.suggestion)}
    >
      {props.children ?? props.suggestion}
    </Button>
  )
}

export function Suggestions(props: SuggestionsProps) {
  const label = () => props["aria-label"] ?? props.labels?.suggestions ?? "Suggestions"
  return (
    <Show when={props.suggestions.length > 0}>
      <div
        role="group"
        aria-label={label()}
        class={`flex scrollbar-none gap-2 overflow-x-auto overscroll-x-contain scroll-fade-x ${props.class ?? ""}`}
      >
        <For each={props.suggestions}>
          {(suggestion) => (
            <Suggestion suggestion={suggestion} disabled={props.disabled} onSelect={props.onSelect} />
          )}
        </For>
      </div>
    </Show>
  )
}
