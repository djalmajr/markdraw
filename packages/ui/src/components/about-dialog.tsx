import IconX from "~icons/lucide/x";
import IconDot from "~icons/lucide/dot";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { createDialogReturn } from "./palette-focus.tsx";

export interface AboutDialogProps {
  open: boolean;
  /** Application semantic version, e.g. "0.9.0". */
  version: string;
  /** Optional commit short SHA injected at build time. */
  commit?: string;
  onClose: () => void;
}

/**
 * "About Markdraw" modal — version, links, license. Triggered by the
 * Command Palette's `Help: About Markdraw` entry and the
 * "About Markdraw" menu item. Mirrors the layout of
 * `<UpdateAvailableDialog>` so the two dialogs feel consistent.
 */
export function AboutDialog(props: AboutDialogProps) {
  const returnFocus = createDialogReturn(() => props.open);

  return (
    <AlertDialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      {/*
       * No `relative` here — `AlertDialogContent` ships `position: fixed`
       * for the centered placement; adding `relative` would override it
       * and the modal would render at document-flow position. The X
       * button uses `absolute`, which still anchors to the fixed
       * dialog because there is no other positioned ancestor inside.
       */}
      <AlertDialogContent finalFocus={returnFocus} class="flex max-h-[80vh] w-full max-w-md flex-col gap-0 overflow-hidden p-6">
        <button
          aria-label={(useLocale(), m.about_close())}
          class="absolute right-3 top-1.5 inline-flex h-6 w-6 items-center justify-center rounded-[2px] text-muted-foreground ring-inset hover:bg-accent hover:text-foreground focus:outline-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          type="button"
          onClick={props.onClose}
        >
          <IconX width={14} height={14} />
        </button>

        <div class="flex flex-col items-center gap-2 pb-2">
          <img
            alt="Markdraw"
            class="h-12 w-12"
            src="/markdraw-logo.svg"
            onError={(e) => {
              // Logo asset isn't shipped with the desktop bundle today;
              // hide the broken-image icon if so.
              (e.currentTarget as HTMLImageElement).style.display = "none";
            }}
          />
          <div class="flex flex-col items-center gap-0.5">
            <AlertDialogTitle class="text-lg font-semibold leading-none">
              Markdraw
            </AlertDialogTitle>
            {/* Version slips in directly under the wordmark — no chip,
                no label, sized to match the footer link row so the
                metadata reads as a single subtle layer. */}
            <span class="text-xs text-muted-foreground">v{props.version}</span>
          </div>
          <AlertDialogDescription class="mt-1 text-center text-sm text-muted-foreground">
            {(useLocale(), m.about_tagline())}
          </AlertDialogDescription>
          {props.commit && (
            <div class="flex items-center gap-1 text-xs text-muted-foreground">
              <span>{(useLocale(), m.about_commit_label())}</span>
              <code class="font-mono">{props.commit}</code>
            </div>
          )}
        </div>

        {/* Footer links — single row separated by lucide dot icons
            so the metadata block reads as one quiet line below the
            title/tagline. The dots are decorative; `aria-hidden`
            keeps screen readers from announcing them between names. */}
        <div class="mt-4 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <a
            class="text-primary underline-offset-2 hover:underline"
            href="https://markdraw.app/"
            rel="noreferrer"
            target="_blank"
          >
            {(useLocale(), m.about_website())}
          </a>
          <IconDot
            aria-hidden="true"
            class="text-muted-foreground/60"
            width={14}
            height={14}
          />
          <a
            class="text-primary underline-offset-2 hover:underline"
            href="https://github.com/djalmajr/markdraw/releases"
            rel="noreferrer"
            target="_blank"
          >
            {(useLocale(), m.about_releases())}
          </a>
          <IconDot
            aria-hidden="true"
            class="text-muted-foreground/60"
            width={14}
            height={14}
          />
          <a
            class="text-primary underline-offset-2 hover:underline"
            href="https://github.com/djalmajr/markdraw/issues"
            rel="noreferrer"
            target="_blank"
          >
            {(useLocale(), m.about_report_issue())}
          </a>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
