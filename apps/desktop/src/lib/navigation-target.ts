export interface ResolvedNavigationTarget {
  path: string;
  rootId?: string;
}

function withoutTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

export function decodeMaybe(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function stripFileScheme(path: string): string {
  if (!path.toLowerCase().startsWith("file://")) return path;
  return path.replace(/^file:\/\/(?:localhost(?=\/))?/i, "");
}

function normalizeTargetPath(path: string): string {
  let normalized = decodeMaybe(stripFileScheme(path)).replace(/\\/g, "/");
  if (normalized.startsWith("./")) normalized = normalized.slice(2);
  return normalized;
}

function basename(path: string): string {
  const normalized = withoutTrailingSlash(path.replace(/\\/g, "/"));
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[a-z]:\//i.test(path);
}

export function resolveNavigationTarget(
  targetPath: string,
  roots: Map<string, string>,
): ResolvedNavigationTarget {
  return resolvePlainTarget(normalizeTargetPath(targetPath), roots);
}

function resolvePlainTarget(normalizedTarget: string, roots: Map<string, string>): ResolvedNavigationTarget {
  if (isAbsolutePath(normalizedTarget)) {
    const rootMatches = [...roots.entries()]
      .map(([rootId, rootPath]) => ({
        rootId,
        rootPath: withoutTrailingSlash(rootPath.replace(/\\/g, "/")),
      }))
      .filter(({ rootPath }) =>
        normalizedTarget === rootPath || normalizedTarget.startsWith(`${rootPath}/`),
      )
      .sort((a, b) => b.rootPath.length - a.rootPath.length);
    const match = rootMatches[0];
    if (match) {
      return {
        path: normalizedTarget === match.rootPath
          ? ""
          : normalizedTarget.slice(match.rootPath.length + 1),
        rootId: match.rootId,
      };
    }
  }

  for (const [rootId, rootPath] of roots.entries()) {
    const rootName = basename(rootPath);
    if (rootName && normalizedTarget.startsWith(`${rootName}/`)) {
      return { path: normalizedTarget.slice(rootName.length + 1), rootId };
    }
  }

  return { path: normalizedTarget };
}

/** Where the text of a link of a document leads: `stays` in an open folder, or
 *  leaves them. The disk is not asked, so a link in it does not count. */
export type WrittenTarget =
  /** `exact` names one file: no other open folder can answer for it. */
  | { stays: true; path: string; rootId?: string; exact: boolean; text: string }
  /** `whole` is null when a `..` has no folder to start from. */
  | { stays: false; whole: string | null; text: string };

/** Without `.` and `..`, but for the ones that climb out of a relative path. */
function collapse(path: string): string {
  const top = /^(?:[a-z]:\/|\/+)/i.exec(path)?.[0] ?? "";
  const names: string[] = [];
  for (const name of path.slice(top.length).split("/")) {
    if (name === "" || name === ".") continue;
    if (name !== "..") names.push(name);
    else if (names.length > 0 && names.at(-1) !== "..") names.pop();
    else if (!top) names.push(name);
  }
  return top + names.join("/");
}

export function resolveWrittenTarget(
  targetPath: string,
  roots: Map<string, string>,
  documentRoot: string | null,
): WrittenTarget {
  const text = collapse(normalizeTargetPath(targetPath));
  const absolute = isAbsolutePath(text);
  if (!absolute && !/^\.\.(?:\/|$)/.test(text)) {
    return { stays: true, exact: false, text, ...resolvePlainTarget(text, roots) };
  }

  const own = documentRoot === null ? undefined : roots.get(documentRoot);
  if (!absolute && own === undefined) return { stays: false, whole: null, text };
  const whole = absolute ? text : `${own}/${text}`;
  const written = `${collapse(whole.replace(/\\/g, "/"))}/`;
  // The folder of the document first, and then the innermost.
  const folders = [...roots]
    .map(([rootId, path]) => ({ rootId, top: path.replace(/\\/g, "/").replace(/\/*$/, "/") }))
    .sort((a, b) => Number(b.rootId === documentRoot) - Number(a.rootId === documentRoot) || b.top.length - a.top.length);
  const folder = folders.find(({ top }) => written.startsWith(top));
  if (!folder) return { stays: false, whole, text };
  return { stays: true, exact: true, text, rootId: folder.rootId, path: written.slice(folder.top.length, -1) };
}
