import { Show } from "solid-js"

import { Button } from "../ui/button.tsx"
import { Marker, MarkerContent } from "../ui/marker.tsx"

export type CheckpointLabels = {
  restore: string
  restoreTo: string | ((label: string) => string)
}

export type CheckpointProps = {
  label: string
  onRestore?: (label: string) => void
  labels?: Partial<CheckpointLabels>
  class?: string
}

const defaultLabels: CheckpointLabels = {
  restore: "Restore",
  restoreTo: (label) => `Restore to ${label}`,
}

export function Checkpoint(props: CheckpointProps) {
  const labels = () => ({ ...defaultLabels, ...props.labels })
  const restoreLabel = () => {
    const value = labels().restoreTo
    return typeof value === "function" ? value(props.label) : value
  }

  return (
    <Marker variant="separator" class={props.class}>
      <MarkerContent class="inline-flex items-center gap-2">
        {props.label}
        <Show when={props.onRestore}>
          {(onRestore) => (
            <Button
              size="sm"
              variant="outline"
              aria-label={restoreLabel()}
              onClick={() => onRestore()(props.label)}
            >
              {labels().restore}
            </Button>
          )}
        </Show>
      </MarkerContent>
    </Marker>
  )
}
