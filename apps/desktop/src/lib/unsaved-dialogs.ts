// What the app asks or says when a text or a drawing could be lost. Only the
// words are here: the callers in app.tsx open the dialogs and act on the answer.
import * as m from "@markdraw/i18n";
import type { UnsavedTab } from "./close-unsaved-tabs.ts";
import { formatUnsavedTabList } from "./close-unsaved-tabs.ts";

interface Question {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
}

/** Leaving the app with drafts, with files that could not be written, or both. */
export function quitQuestion(losses: { drafts: boolean; files: readonly UnsavedTab[] }): Question {
  const list = formatUnsavedTabList(losses.files);
  const files = losses.files.length > 0;
  return {
    title: files ? m.tree_close_unsaved_title() : m.quit_drafts_title(),
    description: !files
      ? m.quit_drafts_description()
      : losses.drafts
        ? m.quit_drafts_and_files_description({ list })
        : m.quit_files_description({ list }),
    confirmLabel: m.quit_confirm(),
    cancelLabel: m.dialog_cancel(),
  };
}

/** `quitQuestion`, for a restart that installs an update. */
export function updateQuestion(losses: { drafts: boolean; files: readonly UnsavedTab[] }): Question {
  const list = formatUnsavedTabList(losses.files);
  const files = losses.files.length > 0;
  return {
    title: files ? m.tree_close_unsaved_title() : m.quit_drafts_title(),
    description: !files
      ? m.update_drafts_description()
      : losses.drafts
        ? m.update_drafts_and_files_description({ list })
        : m.update_files_description({ list }),
    confirmLabel: m.update_confirm(),
    cancelLabel: m.dialog_cancel(),
  };
}

/** Closing the tab of a draft that has a text. */
export function draftQuestion(name: string): Question & { denyLabel: string } {
  return {
    title: m.draft_save_title(),
    description: m.draft_save_description({ name }),
    confirmLabel: m.command_save(),
    denyLabel: m.tree_close_unsaved_discard(),
    cancelLabel: m.dialog_cancel(),
  };
}

/** A drawing that did not reach the disk; `message` is what the system answered. */
export function drawingSaveFailure(path: string, message: string): Omit<Question, "cancelLabel"> {
  return {
    title: m.drawing_save_failed_title(),
    description: m.drawing_save_failed_description({ path, message }),
    confirmLabel: m.dialog_ok(),
  };
}
