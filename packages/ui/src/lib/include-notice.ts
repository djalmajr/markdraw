// The words of the notice in the place of an include that shows no text. The
// converter leaves an empty element there (packages/core/src/include-notice.ts).
import * as m from "@markdraw/i18n";
import type { IncludeProblem } from "@markdraw/core/include-notice.ts";

const REASONS: Record<IncludeProblem, () => string> = {
  itself: () => m.preview_include_itself(),
  limit: () => m.preview_include_limit(),
  missing: () => m.preview_include_missing(),
  outside: () => m.preview_include_outside(),
};

export const INCLUDE_NOTICE = ".include-notice";

/** Writes the notices of `container` in the language of the app. */
export function labelIncludes(container: ParentNode): void {
  for (const notice of container.querySelectorAll(INCLUDE_NOTICE)) {
    const problem = (Object.keys(REASONS) as IncludeProblem[]).find((name) => notice.classList.contains(`include-${name}`));
    if (!problem) continue;
    const reason = document.createElement("span");
    reason.textContent = REASONS[problem]();
    const written = notice.getAttribute("title");
    const address = document.createElement("code");
    address.textContent = written;
    // The space is for a reader that takes only the text, as a copy does. The
    // converter leaves the address empty when it cannot tell how it is written.
    notice.replaceChildren(reason, ...(written ? [" ", address] : []));
    notice.setAttribute("role", "note");
  }
}
