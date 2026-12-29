import * as m from "@markdraw/i18n";
import { confirm, isConfirmOpen, onConfirmSettled } from "@markdraw/ui/components/confirm-dialog.tsx";
import { showToast } from "@markdraw/ui/components/ui/toast.tsx";
import { invoke } from "./chaos-invoke.ts";

/** A pair of save contents left by a crash, found by the backend. All
 *  paths are absolute; `document` is where the new content belongs. */
export interface CrashRecovery {
  folder: string;
  document: string;
  new: string;
  old: string;
}

export async function findCrashRecoveries(root: string): Promise<CrashRecovery[]> {
  return await invoke<CrashRecovery[]>("find_crash_recoveries", { path: root });
}

/** Recover one pair. Answers the document's path. */
export async function recoverCrashedSave(recovery: CrashRecovery): Promise<string> {
  return await invoke<string>("recover_crashed_save", {
    new: recovery.new,
    old: recovery.old,
    document: recovery.document,
  });
}

const fileName = (path: string) => path.replace(/\\/g, "/").split("/").pop() ?? path;

interface CheckSeams {
  find?: typeof findCrashRecoveries;
  ask?: typeof confirm;
  recover?: typeof recoverCrashedSave;
  tell?: (title: string) => void;
  isDialogOpen?: typeof isConfirmOpen;
  onDialogSettled?: typeof onConfirmSettled;
}

/** Wait while a confirmation is open, so this question never replaces
 *  another one (a new dialog gives the safe answer to the one it
 *  replaces). Asks when it ends. */
async function waitForNoDialog(
  isOpen: () => boolean,
  onSettled: (listener: () => void) => () => void,
): Promise<void> {
  if (!isOpen()) return;
  await new Promise<void>((resolve) => {
    const unsubscribe = onSettled(() => {
      if (!isOpen()) {
        unsubscribe();
        resolve();
      }
    });
  });
}

/** One question at a time for the whole app: folders that open together
 *  wait their turn, and a question never starts while another is open. */
let queue: Promise<unknown> = Promise.resolve();

/** What the check needs of the folders of the app. */
interface Folders {
  isOpen: (root: string) => boolean;
  refresh: (root: string) => Promise<unknown>;
}

export function checkCrashRecoveries(
  root: string,
  folders: Folders,
  seams: CheckSeams = {},
): Promise<void> {
  const run = queue.then(() => checkOne(root, folders, seams));
  queue = run.catch(() => {});
  return run;
}

/** Ask about every crash pair in a folder that just opened, one after the
 *  other. "Not now" changes nothing and the pair is asked again next open.
 *  A recovery refreshes the folder, so the document shows in the tree at
 *  once. A failed find leaves the folder as it is; a failed recovery is
 *  told, and the next pair is asked about. A folder that the person closed
 *  meanwhile asks nothing. */
async function checkOne(
  root: string,
  folders: Folders,
  seams: CheckSeams,
): Promise<void> {
  const find = seams.find ?? findCrashRecoveries;
  const ask = seams.ask ?? confirm;
  const recover = seams.recover ?? recoverCrashedSave;
  const isDialogOpen = seams.isDialogOpen ?? isConfirmOpen;
  const onDialogSettled = seams.onDialogSettled ?? onConfirmSettled;
  const tell = seams.tell ?? ((title: string) => showToast({ title, variant: "error", duration: 8000 }));
  let recoveries: CrashRecovery[];
  try {
    recoveries = await find(root);
  } catch {
    return;
  }
  for (const recovery of recoveries) {
    await waitForNoDialog(isDialogOpen, onDialogSettled);
    if (!folders.isOpen(root)) return;
    const accepted = await ask({
      title: m.crash_recovery_title(),
      description: m.crash_recovery_message({ name: fileName(recovery.document) }),
      confirmLabel: m.crash_recovery_recover(),
      cancelLabel: m.crash_recovery_not_now(),
    });
    if (!accepted) continue;
    try {
      await recover(recovery);
    } catch (error) {
      tell(m.crash_recovery_failed({
        name: fileName(recovery.document),
        error: error instanceof Error ? error.message : String(error),
      }));
      continue;
    }
    await folders.refresh(root);
  }
}
