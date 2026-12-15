import type { JSX } from "@solidjs/web";

import { Separator as SeparatorPrimitive } from "@ui-sdk/solid/separator";
import { merge } from "solid-js";

import { cn } from "@markdraw/core/utils.ts";

type SeparatorProps = {
  orientation?: "horizontal" | "vertical";
  decorative?: boolean;
  class?: string | undefined;
  children?: JSX.Element;
  "data-slot"?: string;
};

/** The ui-sdk part already sets `data-orientation` and the separator role
 *  (`role="none"` when `decorative`); only the Markdraw styles are added.
 *  A caller `data-slot` wins over the part's own `separator`: the part
 *  stamps its slot over spread props, so the override goes through
 *  `render` (documented in @ui-sdk/solid docs `separator.md`, "Custom
 *  Rendering"). Without an explicit slot the default rendering is
 *  untouched. */
const Separator = (props: SeparatorProps) => {
  const orientation = () => props.orientation ?? "horizontal";
  return (
    <SeparatorPrimitive
      orientation={orientation()}
      decorative={props.decorative}
      class={cn(
        "shrink-0 bg-border",
        orientation() === "vertical" ? "h-full w-px" : "h-px w-full",
        props.class
      )}
      render={
        props["data-slot"]
          ? (part) => {
              const forwarded = merge(part, { "data-slot": props["data-slot"]! });
              return <div {...forwarded}>{props.children}</div>;
            }
          : undefined
      }
    >
      {props.children}
    </SeparatorPrimitive>
  );
};

export { Separator };
