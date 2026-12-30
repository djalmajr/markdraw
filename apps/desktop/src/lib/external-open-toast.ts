// The notice of a refused file asked from outside the app. One notice for
// a whole batch: the name goes as text, never as markup.
import * as m from "@markdraw/i18n";
import { showToast } from "@markdraw/ui/components/ui/toast.tsx";
import {
  createExternalOpenReporter,
  externalRefusalName,
  type ExternalOpenReason,
  type ExternalOpenRefusal,
} from "./external-open.ts";

function reasonText(reason: ExternalOpenReason, name: string): string {
  if (reason === "type") return m.external_open_type({ name });
  if (reason === "missing") return m.external_open_missing({ name });
  if (reason === "hidden") return m.external_open_hidden({ name });
  return m.external_open_unreadable({ name });
}

/** The files that a notice names. The rest is only in the number. */
const NAMED = 5;

/** What the notice says: each file with its reason. */
export function noticeOf(refusals: readonly ExternalOpenRefusal[]): { title: string; description?: string } {
  const lines = refusals.slice(0, NAMED).map(({ path, reason }) => reasonText(reason, externalRefusalName(path)));
  if (refusals.length === 1) return { title: lines[0]! };
  if (refusals.length > NAMED) lines.push("…");
  return { title: m.external_open_refused_many({ count: refusals.length }), description: lines.join("\n") };
}

/** Records the refusals of outside opens and tells them once, per batch. */
export function createExternalOpenToastReporter() {
  return createExternalOpenReporter((refusals) => {
    showToast({ ...noticeOf(refusals), variant: "error", duration: 8000 });
  });
}
