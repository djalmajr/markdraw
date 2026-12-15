import { type ComponentProps } from "@solidjs/web"
import * as InputPrimitive from "@ui-sdk/solid/input"
import { merge } from "solid-js"

import { cn } from "@markdraw/core/utils.ts"

type InputProps = Omit<ComponentProps<typeof InputPrimitive.Input>, "class"> & {
  class?: string
}

const Input = (props: InputProps) => {
  // The ui-sdk part stamps its own `data-slot="input"` over a spread
  // `data-slot`, so a caller slot (e.g. `input-group-control` from
  // `InputGroupInput`) only wins through `render`: the part hands us
  // its props and we stamp the caller's slot onto the element we
  // return. Documented in @ui-sdk/solid docs `parts-and-composition.md`
  // ("Choose the Element"). Without an explicit slot the default
  // rendering is untouched.
  const slot = props["data-slot"] as string | undefined
  const callerRender = (
    props as { render?: ComponentProps<typeof InputPrimitive.Input>["render"] }
  ).render
  return (
    <InputPrimitive.Input
      {...props}
      class={cn(
        "cn-input w-full min-w-0 outline-none file:inline-flex file:border-0 file:bg-transparent file:text-foreground placeholder:text-muted-foreground disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
        props.class
      )}
      render={
        slot || callerRender
          ? (part, state) => {
              const forwarded = slot ? merge(part, { "data-slot": slot }) : part
              return callerRender ? (
                callerRender(forwarded, state)
              ) : (
                <input {...forwarded} />
              )
            }
          : undefined
      }
    />
  )
}

export { Input, type InputProps }
