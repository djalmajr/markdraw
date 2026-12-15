// Inline SVG icons from Lucide (https://lucide.dev), ISC License, Copyright (c) Lucide Icons and Contributors.
import type { ComponentProps } from "@solidjs/web"
import * as ScrollAreaPrimitive from "@ui-sdk/solid/scroll-area"
import { omit } from "solid-js"

import { cn } from "@markdraw/core/utils.ts"
import { Button } from "./button.tsx"

export { createScrollAreaController as createMessageScrollerController } from "@ui-sdk/solid/scroll-area"
export function MessageScroller(
  props: Omit<
    ComponentProps<typeof ScrollAreaPrimitive.ScrollArea>,
    "class"
  > & {
    class?: string
  }
) {
  return (
    <ScrollAreaPrimitive.ScrollArea
      stickToEnd
      {...props}
      class={cn(
        "cn-message-scroller relative min-h-0 min-w-0 overflow-hidden",
        props.class
      )}
    />
  )
}
export function MessageScrollerViewport(
  props: Omit<
    ComponentProps<typeof ScrollAreaPrimitive.ScrollAreaViewport>,
    "class"
  > & {
    class?: string
  }
) {
  return (
    <ScrollAreaPrimitive.ScrollAreaViewport
      {...props}
      class={cn(
        "cn-message-scroller-viewport size-full overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-ring",
        props.class
      )}
    />
  )
}
export function MessageScrollerContent(
  props: Omit<
    ComponentProps<typeof ScrollAreaPrimitive.ScrollAreaContent>,
    "class"
  > & {
    class?: string
  }
) {
  return (
    <ScrollAreaPrimitive.ScrollAreaContent
      {...props}
      class={cn(
        "cn-message-scroller-content flex min-w-0 flex-col",
        props.class
      )}
    />
  )
}
export function MessageScrollerItem(props: ComponentProps<"div">) {
  return (
    <div
      {...props}
      data-slot="message-scroller-item"
      class={cn("cn-message-scroller-item min-w-0", props.class)}
    />
  )
}
export function MessageScrollerButton(
  props: Omit<
    ComponentProps<typeof ScrollAreaPrimitive.ScrollAreaScrollToEnd>,
    "class"
  > & {
    class?: string
    /** Accessible label for the scroll-to-end button. */
    ariaLabel?: string
  }
) {
  const rest = omit(props, "class", "children", "ariaLabel")
  return (
    <ScrollAreaPrimitive.ScrollAreaScrollToEnd
      aria-label={props.ariaLabel ?? "Scroll to end"}
      render={(p) => (
        <Button
          {...p}
          data-slot={
            (props["data-slot"] as string | undefined) ??
            "message-scroller-button"
          }
          variant="outline"
          size="icon"
          class={cn(p.class as string | undefined, "size-5")}
        />
      )}
      {...rest}
      class={cn(
        "cn-message-scroller-button absolute start-1/2 bottom-4 -translate-x-1/2 not-data-visible:pointer-events-none not-data-visible:opacity-0 rtl:translate-x-1/2",
        props.class
      )}
    >
      {props.children ?? (
        <svg
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M12 5v14" />
          <path d="m19 12-7 7-7-7" />
        </svg>
      )}
    </ScrollAreaPrimitive.ScrollAreaScrollToEnd>
  )
}
