// The notice over a drawing whose file somebody else changed (MRK-198). What each
// button does to the file is in drawing-files.ts.
import * as m from "@markdraw/i18n";
import type { DocumentNotice } from "@markdraw/ui/components/pane-notice.tsx";
import { documentRootId, type PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { saveTextAs, type SaveAsDeps } from "../lib/save-failure.ts";
import { drawingFiles } from "./drawing-files.ts";

export interface DrawingNoticesDeps {
  rootPathOf: (rootId: string) => string | undefined;
  /** Asks before the changes of the drawing `name` are dropped. */
  confirmDrop: (name: string) => Promise<boolean>;
  saveAs: SaveAsDeps;
}

export function createDrawingNotices(deps: DrawingNoticesDeps) {
  // One object for each file, so the buttons stay in place.
  const notices = new Map<string, DocumentNotice>();

  function noticeFor(path: string): DocumentNotice {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const useDisk = async () => {
      const problem = await drawingFiles.useDisk(path, () => deps.confirmDrop(name));
      if (problem !== null) deps.saveAs.tell(m.excalidraw_open_failed({ reason: problem }));
    };
    const saveCopy = async () => {
      const content = drawingFiles.unsaved(path);
      if (content === undefined || !(await saveTextAs(deps.saveAs, content, name))) return;
      // The person may have picked the file itself.
      await drawingFiles.saveFile(path);
    };
    return {
      text: () => [m.save_failed({ name }), m.save_failed_changed(), m.save_changed_drawing_kept()].join(" "),
      actions: [
        { label: () => m.save_changed_drawing_keep(), run: () => { void drawingFiles.keep(path); } },
        { label: () => m.save_changed_use_disk(), run: () => { void useDisk(); } },
        { label: () => m.save_failed_copy(), run: () => { void saveCopy(); } },
      ],
    };
  }

  /** The notice about the drawing `pane` shows; both panes of one file have it. */
  return function noticeOf(pane: PaneStore): DocumentNotice | null {
    const file = pane.selectedFile();
    const root = deps.rootPathOf(documentRootId(pane) ?? "");
    const path = `${root}/${file?.path}`;
    if (!file || !root || !drawingFiles.isHeld(path)) return null;
    const notice = notices.get(path) ?? noticeFor(path);
    notices.set(path, notice);
    return notice;
  };
}
