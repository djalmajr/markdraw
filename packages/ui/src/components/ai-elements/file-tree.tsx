import { type Component, createMemo, createSignal, For, Show } from "solid-js"
import IconChevronRightRaw from "~icons/lucide/chevron-right"
import IconFileRaw from "~icons/lucide/file"
import IconFileMinusRaw from "~icons/lucide/file-minus"
import IconFilePenRaw from "~icons/lucide/file-pen"
import IconFilePlusRaw from "~icons/lucide/file-plus"
import IconFolderRaw from "~icons/lucide/folder"

// See plan.tsx: adapt the ambient `~icons/*` type once (its attribute
// props resolve to `never` under `tsc -p packages/ui`); runtime unchanged.
type IconComponent = Component<{ class?: string }>
const IconChevronRight = IconChevronRightRaw as IconComponent
const IconFile = IconFileRaw as IconComponent
const IconFileMinus = IconFileMinusRaw as IconComponent
const IconFilePen = IconFilePenRaw as IconComponent
const IconFilePlus = IconFilePlusRaw as IconComponent
const IconFolder = IconFolderRaw as IconComponent

import { cn } from "@markdraw/core/utils.ts"
import { Button } from "../ui/button.tsx"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "../ui/collapsible.tsx"

export type FileTreeFileStatus = "added" | "modified" | "deleted"

export type FileTreeEntry = {
  path: string
  status?: FileTreeFileStatus
  /** A folder that the turn created: shown with its status, nothing to open. */
  folder?: boolean
  /** A file with nothing to open: shown as text, not as a button. */
  inert?: boolean
  /** Called when this row is chosen, besides `FileTreeProps.onSelect`. */
  onSelect?: () => void
}

export type FileTreeLabels = {
  empty: string
  added: string
  modified: string
  deleted: string
  /** Accessible name of a file row. Without it the row is named by its
   *  status and its name, equal for two files of the same name. */
  file?: (path: string, status?: string) => string
}

export type FileTreeProps = {
  files: (string | FileTreeEntry)[]
  selectedPath?: string
  defaultSelectedPath?: string
  onSelect?: (path: string) => void
  defaultOpen?: boolean
  labels?: Partial<FileTreeLabels>
  class?: string
}

const defaultLabels: FileTreeLabels = {
  empty: "No files changed",
  added: "Added",
  modified: "Modified",
  deleted: "Deleted",
}

type FileNode =
  | {
      type: "file"
      name: string
      path: string
      status?: FileTreeFileStatus
      folder?: boolean
      inert?: boolean
      onSelect?: () => void
    }
  | { type: "folder"; name: string; path: string; children: FileNode[] }

export function buildFileTree(
  files: (string | FileTreeEntry)[],
): FileNode[] {
  const roots: FileNode[] = []
  const folders = new Map<string, Extract<FileNode, { type: "folder" }>>()

  function folderFor(parts: string[], index: number): FileNode[] {
    if (index === 0) {
      return roots
    }
    const parentPath = parts.slice(0, index).join("/")
    return folders.get(parentPath)?.children ?? roots
  }

  for (const entry of files) {
    const normalized =
      typeof entry === "string" ? entry : entry.path
    const status = typeof entry === "string" ? undefined : entry.status
    const extra = typeof entry === "string" ? undefined : entry
    const parts = normalized
      .replace(/\\/g, "/")
      .split("/")
      .filter((part) => part.length > 0 && part !== ".")
    if (parts.length === 0) {
      continue
    }
    for (let index = 0; index < parts.length - 1; index++) {
      const path = parts.slice(0, index + 1).join("/")
      if (!folders.has(path)) {
        const folder: Extract<FileNode, { type: "folder" }> = {
          type: "folder",
          name: parts[index]!,
          path,
          children: [],
        }
        folders.set(path, folder)
        folderFor(parts, index).push(folder)
      }
    }
    const file: FileNode = {
      type: "file",
      name: parts[parts.length - 1]!,
      path: parts.join("/"),
      status,
      ...(extra?.folder ? { folder: true } : {}),
      ...(extra?.inert ? { inert: true } : {}),
      ...(extra?.onSelect ? { onSelect: extra.onSelect } : {}),
    }
    folderFor(parts, parts.length - 1).push(file)
  }
  return roots
}

function StatusIcon(props: { status?: FileTreeFileStatus }) {
  return (
    <Show when={props.status}>
      {(status) =>
        status() === "added" ? (
          <IconFilePlus />
        ) : status() === "modified" ? (
          <IconFilePen />
        ) : (
          <IconFileMinus />
        )
      }
    </Show>
  )
}

const statusDotClass: Record<FileTreeFileStatus, string> = {
  added: "bg-success",
  modified: "bg-warning",
  deleted: "bg-destructive",
}

function StatusMark(props: { status?: FileTreeFileStatus; labels: FileTreeLabels }) {
  return (
    <Show when={props.status}>
      {(status) => (
        <>
          <span
            aria-hidden="true"
            class={cn("size-1.5 shrink-0 rounded-full", statusDotClass[status()])}
          />
          <span class="sr-only">{props.labels[status()]}</span>
        </>
      )}
    </Show>
  )
}

function FileTreeNode(props: {
  node: FileNode
  selectedPath: () => string | undefined
  onSelect: (path: string) => void
  defaultOpen: boolean
  labels: FileTreeLabels
}) {
  return (
    <Show when={props.node}>
      {(node) => {
        const current = node()
        return current.type === "folder" ? (
          <Collapsible defaultOpen={props.defaultOpen} class="group/folder">
            <CollapsibleTrigger
              render={(triggerProps) => (
                <Button
                  {...triggerProps}
                  variant="ghost"
                  size="sm"
                  class="group/folder-trigger w-full justify-start font-normal aria-expanded:bg-transparent aria-expanded:hover:bg-muted dark:aria-expanded:hover:bg-muted/50"
                >
                  <span
                    aria-hidden="true"
                    class="flex transition-transform group-aria-expanded/folder-trigger:rotate-90"
                  >
                    <IconChevronRight />
                  </span>
                  <IconFolder />
                  {current.name}
                </Button>
              )}
            />
            <CollapsibleContent>
              <div class="ml-4 flex flex-col">
                <For each={current.children}>
                  {(child) => (
                    <FileTreeNode
                      node={child}
                      selectedPath={props.selectedPath}
                      onSelect={props.onSelect}
                      defaultOpen={props.defaultOpen}
                      labels={props.labels}
                    />
                  )}
                </For>
              </div>
            </CollapsibleContent>
          </Collapsible>
        ) : current.folder || current.inert ? (
          <div
            data-status={current.status}
            class="flex h-6 w-full items-center justify-start gap-1 px-2 text-xs [&_svg]:size-3"
          >
            {current.folder ? <IconFolder /> : <IconFile />}
            <StatusMark status={current.status} labels={props.labels} />
            {current.name}
          </div>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            aria-label={props.labels.file?.(
              current.path,
              current.status && props.labels[current.status],
            )}
            data-status={current.status}
            class={cn("w-full justify-start font-normal", {
              "bg-accent text-accent-foreground":
                props.selectedPath() === current.path,
            })}
            aria-current={
              props.selectedPath() === current.path ? "true" : undefined
            }
            onClick={() => {
              props.onSelect(current.path)
              current.onSelect?.()
            }}
          >
            <span aria-hidden="true" class="flex">
              <IconFile />
            </span>
            <StatusIcon status={current.status} />
            <StatusMark status={current.status} labels={props.labels} />
            {current.name}
          </Button>
        )
      }}
    </Show>
  )
}

export function FileTree(props: FileTreeProps) {
  const labels = () => ({ ...defaultLabels, ...props.labels })
  const [internalSelected, setInternalSelected] = createSignal<
    string | undefined
  >(props.defaultSelectedPath)
  const selectedPath = () =>
    props.selectedPath ?? internalSelected()
  const tree = createMemo(() => buildFileTree(props.files))

  const handleSelect = (path: string) => {
    if (props.selectedPath === undefined) {
      setInternalSelected(path)
    }
    props.onSelect?.(path)
  }

  return (
    <div class={cn("flex w-full flex-col", props.class)}>
      <Show
        when={tree().length > 0}
        fallback={<p>{labels().empty}</p>}
      >
        <For each={tree()}>
          {(node) => (
            <FileTreeNode
              node={node}
              selectedPath={selectedPath}
              onSelect={handleSelect}
              defaultOpen={props.defaultOpen ?? true}
              labels={labels()}
            />
          )}
        </For>
      </Show>
    </div>
  )
}
