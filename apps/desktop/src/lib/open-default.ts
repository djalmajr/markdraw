// A file that Markdraw does not show, opened in the program the system
// chose for it. The rule lives in Rust (`open_in_default_app`): this
// helper only asks, asks the person when the file is outside the open
// folders, and tells a refusal. A click that comes twice in a row is
// one open: the second call waits on the first.
//
// The answer brings the real path. The question shows that path, and
// the second call gives the list of real paths the person said to open:
// a path that leads elsewhere by then is a new question, as in
// `followLink` of `navigation.ts`.

import type { Accessor } from "solid-js";
import * as m from "@markdraw/i18n";
import { visiblePath } from "@markdraw/core/utils.ts";

/** Why the system did not open the file. The closed list of the Rust command. */
export type OpenDefaultReason =
  | "not_there" | "not_a_file" | "type" | "outside" | "network" | "no_program" | "failed";

/** What the command answered: the result, and the real path when the
 *  disk was looked at. */
export interface OpenDefaultAnswer {
  /** `"duplicate"` is a call sent again after a page reload: the first one
   *  already opened (or refused) the file, and this one did nothing. */
  result: "opened" | "duplicate" | OpenDefaultReason;
  path: string | null;
}

export interface OpenDefaultRequest {
  /** The path as the page gave it: relative to `rootId`, whole, or a `file://` address. */
  path: string;
  /** The open folder the path is relative to, when there is one. */
  rootId?: string;
}

/** A refusal the host turns into a notice: the name as text, never markup. */
export interface OpenDefaultRefusal {
  reason: Exclude<OpenDefaultReason, "outside">;
  /** The base name of the file, from the real path when there is one. */
  name: string;
  /** The real path, for "Show in folder"; null when the disk was not looked at. */
  path: string | null;
  /** Whether "Show in folder" is offered: only for a file that was looked at. */
  reveal: boolean;
}

export interface OpenDefaultDeps {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  rootPaths: Accessor<Map<string, string>>;
  /** Asks the person, as the confirm dialog does. Without it, nothing outside opens. */
  confirm?: (question: { title: string; description: string; confirmLabel: string }) => Promise<boolean>;
  /** A refusal, after the person said no to the outside question or the command refused. */
  notify?: (refusal: OpenDefaultRefusal) => void;
}

/** The base name of a path, for the notice: plain text, never markup. */
export function openDefaultName(path: string): string {
  const plain = path.replace(/^file:\/\//i, "").replace(/\\/g, "/").replace(/\/+$/, "");
  const name = plain.split("/").pop() ?? "";
  return name === "" ? path : name;
}

export function createOpenInDefaultApp(deps: OpenDefaultDeps) {
  const inFlight = new Map<string, Promise<boolean>>();

  async function askOnce(request: OpenDefaultRequest, approved: string[]): Promise<OpenDefaultAnswer> {
    const roots = deps.rootPaths();
    const base = request.rootId ? [...roots.keys()].indexOf(request.rootId) : -1;
    // A fresh id for each ask: a re-send of this one (same id, after a page
    // reload) is refused in Rust, while the next question of the loop, with
    // a new `approved` list, is a new request and gets a new id.
    return deps.invoke<OpenDefaultAnswer>("open_in_default_app", {
      request: {
        roots: [...roots.values()],
        base: base < 0 ? null : base,
        link: request.path,
        approved,
      },
      callId: crypto.randomUUID(),
    });
  }

  function tell(answer: OpenDefaultAnswer, request: OpenDefaultRequest): void {
    if (
      answer.result === "opened" ||
      answer.result === "outside" ||
      answer.result === "duplicate"
    ) return;
    const name = visiblePath(openDefaultName(answer.path ?? request.path));
    deps.notify?.({
      reason: answer.result,
      name,
      path: answer.path,
      // A server that was not contacted, and a file that is not there,
      // get no button: revealing one would contact the server.
      reveal: answer.path !== null && ["type", "not_a_file", "no_program"].includes(answer.result),
    });
  }

  async function open(request: OpenDefaultRequest): Promise<boolean> {
    const key = `${request.rootId ?? ""}\0${request.path}`;
    const running = inFlight.get(key);
    if (running) return running;
    const run = (async () => {
      const approved: string[] = [];
      for (;;) {
        const answer = await askOnce(request, approved);
        if (answer.result === "opened") return true;
        // Sent again after a page reload: the first call already acted.
        // Nothing happened, and nothing is told.
        if (answer.result === "duplicate") return false;
        if (answer.result !== "outside") {
          tell(answer, request);
          return false;
        }
        // Outside, and not one of the real paths already approved: ask
        // about this one, by its real path. A link that leads elsewhere
        // now gives another path, and is asked about again.
        if (!answer.path || approved.includes(answer.path)) return false;
        const ok = await deps.confirm?.({
          title: m.open_default_outside_title(),
          description: m.open_default_outside({ path: visiblePath(answer.path) }),
          confirmLabel: m.reply_link_open(),
        });
        if (!ok) return false;
        approved.push(answer.path);
      }
    })();
    inFlight.set(key, run);
    try {
      return await run;
    } finally {
      if (inFlight.get(key) === run) inFlight.delete(key);
    }
  }

  return { open };
}
