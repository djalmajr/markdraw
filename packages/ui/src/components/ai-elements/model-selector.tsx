import type { JSX } from "@solidjs/web"
import { createMemo, createSignal, For, Show } from "solid-js"

import IconChevronDownRaw from "~icons/lucide/chevron-down"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroupLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "../ui/dropdown-menu.tsx"
import { InputGroupButton } from "../ui/input-group.tsx"

type LucideIconProps = {
  class?: string
  width?: number | string
  height?: number | string
  "aria-hidden"?: boolean | string
}

// The ambient "~icons/*" declaration resolves its props to `never` under
// this package's `tsc -p` config (the same pre-existing errors seen in
// ai-message.tsx), so the imported icons are narrowed to a local prop type.
const asIcon = (icon: unknown) => icon as (props: LucideIconProps) => JSX.Element
const IconChevronDown = asIcon(IconChevronDownRaw)

export type ModelSelectorModel = {
  id: string
  name: string
}

export type ModelSelectorProvider = {
  id?: string
  name: string
  models: readonly ModelSelectorModel[]
}

export type ModelSelectorEffort = {
  id: string
  name: string
}

export type ModelSelectorLabels = {
  model: string
  effort: string
  noModel: string
}

export type ModelSelectorProps = {
  providers: readonly ModelSelectorProvider[]
  value?: string
  defaultValue?: string
  onValueChange?: (modelId: string) => void
  efforts?: readonly ModelSelectorEffort[]
  effortValue?: string
  defaultEffortValue?: string
  onEffortChange?: (effortId: string) => void
  disabled?: boolean
  labels?: Partial<ModelSelectorLabels>
}

const defaultLabels: ModelSelectorLabels = {
  model: "Model",
  effort: "Effort",
  noModel: "No model"
}

export function ModelSelector(props: ModelSelectorProps) {
  const labels = () => ({ ...defaultLabels, ...props.labels })
  const allModels = createMemo(() => props.providers.flatMap((provider) => provider.models))

  const [internalModel, setInternalModel] = createSignal<string | undefined>(props.defaultValue)
  const [internalEffort, setInternalEffort] = createSignal<string | undefined>(
    props.defaultEffortValue
  )

  const rawModelId = () => props.value ?? internalModel() ?? allModels()[0]?.id
  const currentModel = createMemo(
    () => allModels().find((model) => model.id === rawModelId()) ?? allModels()[0]
  )
  // Displayed/checked id always resolves through the found model, so a stale
  // controlled value (not in `providers`) shows and checks the fallback.
  const modelId = () => currentModel()?.id

  const rawEffortId = () =>
    props.effortValue ?? internalEffort() ?? props.efforts?.[1]?.id ?? props.efforts?.[0]?.id
  const currentEffort = createMemo(
    () =>
      props.efforts?.find((effort) => effort.id === rawEffortId()) ??
      props.efforts?.[1] ??
      props.efforts?.[0]
  )
  const effortId = () => currentEffort()?.id

  const selectModel = (id: string) => {
    setInternalModel(id)
    props.onValueChange?.(id)
  }

  const selectEffort = (id: string) => {
    setInternalEffort(id)
    props.onEffortChange?.(id)
  }

  return (
    <>
      <Show
        when={currentModel()}
        fallback={
          <InputGroupButton
            size="sm"
            variant="outline"
            class="ml-auto"
            disabled
            aria-label={labels().model}
          >
            {labels().noModel}
          </InputGroupButton>
        }
      >
        {(model) => (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={(triggerProps) => (
                <InputGroupButton
                  {...triggerProps}
                  size="sm"
                  variant="outline"
                  class="ml-auto"
                  disabled={props.disabled}
                  aria-label={`${labels().model}: ${model().name}`}
                >
                  {model().name}
                  <IconChevronDown aria-hidden="true" />
                </InputGroupButton>
              )}
            />
            <DropdownMenuContent align="start" class="w-48">
              <For each={props.providers}>
                {(provider, index) => (
                  <>
                    <Show when={index() > 0}>
                      <DropdownMenuSeparator />
                    </Show>
                    {/* One radio group per provider, label inside it (the
                        ui-sdk radio-group pattern): a label takes its radio
                        group's key, so labels in a shared group collide. */}
                    <DropdownMenuRadioGroup
                      value={
                        provider.models.some((item) => item.id === modelId())
                          ? modelId()
                          : null
                      }
                      onValueChange={selectModel}
                    >
                      <DropdownMenuGroupLabel>{provider.name}</DropdownMenuGroupLabel>
                      <For each={provider.models}>
                        {(item) => (
                          <DropdownMenuRadioItem value={item.id}>{item.name}</DropdownMenuRadioItem>
                        )}
                      </For>
                    </DropdownMenuRadioGroup>
                  </>
                )}
              </For>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </Show>
      <Show when={(props.efforts?.length ?? 0) > 0 && currentEffort()}>
        {(effort) => (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={(triggerProps) => (
                <InputGroupButton
                  {...triggerProps}
                  size="sm"
                  variant="outline"
                  disabled={props.disabled}
                  aria-label={`${labels().effort}: ${effort().name}`}
                >
                  <span class="text-muted-foreground">{labels().effort}</span>
                  {effort().name}
                  <IconChevronDown aria-hidden="true" />
                </InputGroupButton>
              )}
            />
            <DropdownMenuContent align="start" class="w-36">
              <DropdownMenuRadioGroup value={effortId()} onValueChange={selectEffort}>
                <DropdownMenuGroupLabel>{labels().effort}</DropdownMenuGroupLabel>
                <For each={props.efforts}>
                  {(item) => (
                    <DropdownMenuRadioItem value={item.id}>{item.name}</DropdownMenuRadioItem>
                  )}
                </For>
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </Show>
    </>
  )
}
