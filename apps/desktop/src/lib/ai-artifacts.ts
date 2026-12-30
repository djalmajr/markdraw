// Persistence for AI-produced artifacts (Plan-mode plans, chat exports).
// The chat store and plan turns keep `[secret-N]` placeholders by design
// (the provider must never see real secrets), and the secret map is
// session-scoped — a placeholder written to disk would be permanently
// unresolvable after restart. So anything leaving the session for a REAL
// file is restored here, at the write site.

import { slugifyTitle } from "@markdraw/ui/lib/chat-export.ts";

interface ArtifactDeps {
  /** Map session `[secret-N]` placeholders back to their real values, and
   *  label the ones of an earlier session: no placeholder goes to a file. */
  restoreSecrets: (text: string) => string;
  /** Write content to an ABSOLUTE path (parent dirs are created). */
  writeFile: (path: string, content: string) => Promise<void>;
}

export interface PlanArtifactDeps extends ArtifactDeps {
  /** Makes a file, and the folders that it needs, inside `root`. It refuses a path that
   *  a link takes out of it. */
  createFile: (root: string, relative: string) => Promise<void>;
}

export interface ChatExportDeps extends ArtifactDeps {
  /** Native Save As dialog. Resolves to the chosen absolute path, or
   *  null when the user cancels. */
  saveFileDialog: (defaultDir: string | null, defaultName: string) => Promise<string | null>;
}

/** Local-time filename stamp: YYYYMMDD-HHMMSS. */
function artifactStamp(d: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

/** Persist a Plan-mode result to `<root>/.markdraw/plans/plan-<stamp>.md`,
 *  restoring scrubbed placeholders first. Returns the written path. Nobody chooses the
 *  place, so it is always inside `root`. */
export async function savePlanArtifact(
  deps: PlanArtifactDeps,
  root: string,
  content: string,
  now: Date = new Date(),
): Promise<string> {
  const relative = `.markdraw/plans/plan-${artifactStamp(now)}.md`;
  const path = `${root}/${relative}`;
  await deps.createFile(root, relative);
  await deps.writeFile(path, deps.restoreSecrets(content));
  return path;
}

/** Export a chat transcript via Save As, defaulting to
 *  `<root>/.markdraw/chats/<slug>-<stamp>.md`, restoring scrubbed
 *  placeholders first. Returns the written path, or null on cancel. */
export async function exportChatArtifact(
  deps: ChatExportDeps,
  root: string | null,
  payload: { markdown: string; title: string },
  now: Date = new Date(),
): Promise<string | null> {
  const defaultName = `${slugifyTitle(payload.title)}-${artifactStamp(now)}.md`;
  const path = await deps.saveFileDialog(root ? `${root}/.markdraw/chats` : null, defaultName);
  if (!path) return null; // user cancelled
  await deps.writeFile(path, deps.restoreSecrets(payload.markdown));
  return path;
}
