import type { JSX } from "@solidjs/web"
import { createSignal, For, Show } from "solid-js"

import IconArrowUpRaw from "~icons/lucide/arrow-up"
import IconFileTextRaw from "~icons/lucide/file-text"
import IconPlusRaw from "~icons/lucide/plus"
import IconSquareRaw from "~icons/lucide/square"
import IconXRaw from "~icons/lucide/x"

import { isInputMethodKey } from "../../lib/input-method.ts"

import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle
} from "../ui/attachment.tsx"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea
} from "../ui/input-group.tsx"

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
const IconArrowUp = asIcon(IconArrowUpRaw)
const IconFileText = asIcon(IconFileTextRaw)
const IconPlus = asIcon(IconPlusRaw)
const IconSquare = asIcon(IconSquareRaw)
const IconX = asIcon(IconXRaw)

export type PromptInputStatus = "ready" | "submitted" | "streaming" | "error"

export type PromptInputAttachment = {
  id: string
  name: string
  description?: string
  state?: "idle" | "uploading" | "processing" | "error" | "done"
}

export type PromptInputLabels = {
  placeholder: string
  attachFiles: string
  send: string
  stop: string
  removeAttachment: string
}

export type PromptInputProps = {
  value?: string
  defaultValue?: string
  status?: PromptInputStatus
  attachments?: readonly PromptInputAttachment[]
  error?: string
  disabled?: boolean
  placeholder?: string
  onInput?: (value: string) => void
  onSubmit?: () => void
  onStop?: () => void
  onAttachClick?: () => void
  onFilesSelected?: (files: File[]) => void
  onRemoveAttachment?: (id: string) => void
  labels?: Partial<PromptInputLabels>
  children?: JSX.Element
  class?: string
}

const defaultLabels: PromptInputLabels = {
  placeholder: "Ask the agent to change your code...",
  attachFiles: "Attach files",
  send: "Send",
  stop: "Stop",
  removeAttachment: "Remove"
}

export function PromptInput(props: PromptInputProps) {
  const labels = () => ({ ...defaultLabels, ...props.labels })
  const [internalValue, setInternalValue] = createSignal(props.defaultValue ?? "")
  const value = () => props.value ?? internalValue()
  const busy = () => props.status === "submitted" || props.status === "streaming"
  const canSend = () => value().trim().length > 0 && !props.disabled && !busy()
  const showAttach = () => !props.disabled && (!!props.onAttachClick || !!props.onFilesSelected)

  let formRef: HTMLFormElement | undefined
  let fileInputRef: HTMLInputElement | undefined

  const submit = (event: SubmitEvent & { currentTarget: HTMLFormElement }) => {
    event.preventDefault()
    if (canSend()) props.onSubmit?.()
  }

  const attach = () => {
    if (props.onAttachClick) {
      props.onAttachClick()
      return
    }
    fileInputRef?.click()
  }

  const filesSelected = (event: Event & { currentTarget: HTMLInputElement }) => {
    const selected = event.currentTarget.files
    if (selected && selected.length > 0) props.onFilesSelected?.(Array.from(selected))
    event.currentTarget.value = ""
  }

  return (
    <form
      ref={(element) => {
        formRef = element
      }}
      onSubmit={submit}
      class={props.class}
    >
      <Show when={props.onFilesSelected && !props.onAttachClick}>
        <input
          ref={(element) => {
            fileInputRef = element
          }}
          type="file"
          multiple
          class="sr-only"
          tabindex={-1}
          onChange={filesSelected}
        />
      </Show>
      <InputGroup>
        <Show when={(props.attachments?.length ?? 0) > 0}>
          <InputGroupAddon align="block-start" class="flex-wrap">
            <For each={props.attachments}>
              {(file) => (
                <Attachment size="sm" state={file.state ?? "done"}>
                  <AttachmentMedia>
                    <IconFileText aria-hidden="true" />
                  </AttachmentMedia>
                  <AttachmentContent>
                    <AttachmentTitle>{file.name}</AttachmentTitle>
                    <Show when={file.description}>
                      {(description) => (
                        <AttachmentDescription>{description()}</AttachmentDescription>
                      )}
                    </Show>
                  </AttachmentContent>
                  <Show when={props.onRemoveAttachment}>
                    <AttachmentActions>
                      <AttachmentAction
                        aria-label={`${labels().removeAttachment} ${file.name}`}
                        onClick={() => props.onRemoveAttachment?.(file.id)}
                      >
                        <IconX aria-hidden="true" />
                      </AttachmentAction>
                    </AttachmentActions>
                  </Show>
                </Attachment>
              )}
            </For>
          </InputGroupAddon>
        </Show>
        <InputGroupTextarea
          value={value()}
          disabled={props.disabled}
          placeholder={props.placeholder ?? labels().placeholder}
          onInput={(event) => {
            setInternalValue(event.currentTarget.value)
            props.onInput?.(event.currentTarget.value)
          }}
          onKeyDown={(event) => {
            if (isInputMethodKey(event)) return
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault()
              formRef?.requestSubmit()
            }
          }}
          class="p-3"
        />
        <InputGroupAddon align="block-end">
          <Show when={showAttach()}>
            <InputGroupButton
              size="icon-sm"
              variant="outline"
              class="rounded-full"
              aria-label={labels().attachFiles}
              onClick={attach}
            >
              <IconPlus aria-hidden="true" />
            </InputGroupButton>
          </Show>
          {props.children}
          <Show
            when={busy()}
            fallback={
              <InputGroupButton
                type="submit"
                size="icon-sm"
                variant="default"
                class="rounded-full"
                disabled={!canSend()}
                aria-label={labels().send}
              >
                <IconArrowUp aria-hidden="true" />
              </InputGroupButton>
            }
          >
            <InputGroupButton
              size="icon-sm"
              variant="default"
              class="rounded-full"
              disabled={!props.onStop || props.disabled}
              aria-label={labels().stop}
              onClick={() => props.onStop?.()}
            >
              <IconSquare aria-hidden="true" />
            </InputGroupButton>
          </Show>
        </InputGroupAddon>
      </InputGroup>
      <Show when={props.error || props.status === "error"}>
        <Show when={props.error}>
          {(message) => (
            <p role="alert" class="mt-1.5 text-xs text-muted-foreground">
              {message()}
            </p>
          )}
        </Show>
      </Show>
    </form>
  )
}
