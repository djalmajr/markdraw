// The one gate between the texts of the person and a provider (MRK-286).
//
// `guard` wraps a provider: every text of a request passes the scrub, whatever
// put it there (the open document, the typed words, the history, the system
// text, a skill). What the tools give back is scrubbed too, because an engine
// adds it to the next request inside its own loop, where no wrapper sees it.
// So a new source of text needs nothing done for it.
//
// The secrets stay in memory, in the closure of the vault: nothing here writes,
// logs or throws them.

import {
  aroundSecrets,
  hideInPiece,
  hideKnownSecrets,
  hideValuesInPiece,
  markerOf,
  replaceMarkers,
  restoreSecrets,
  scrubSecretParts,
  scrubSecrets,
  type FoundSecrets,
  type ProgramSearch,
} from "./secret-scrub.ts";
import type {
  AIMessage,
  AIProvider,
  AIStreamPart,
  AITool,
  ChatOptions,
  ToolApprovalRequest,
} from "./types.ts";

export interface SecretVault {
  /** Take the secrets out: the same secret has the same marker all session.
   *  For a text that the person has: a file, a selection, typed words. */
  scrub: (text: string) => string;
  /** {@link scrub} for a piece of a text (a selection), which can have a password
   *  without its name, or only a part of it. `at` is where it is in `whole`. */
  scrubPiece: (piece: string, whole: string, at?: number) => string;
  /** Put the secrets back. A marker of another session stays as it is. */
  restore: (text: string) => string;
  /** Whether a text that the person has holds this, which only looks like a
   *  marker. */
  wasSeen: (marker: string) => boolean;
  /** The text for the screen, or for a file made of an answer. A secret comes
   *  back, except inside a web address: the text of a model can use one to send
   *  the secret out. There it is `inAddress`, or the marker. A marker of another
   *  session is `lost`. */
  show: (text: string, labels: { lost: string; inAddress?: string }) => string;
  /** An address with the known secrets as markers. */
  hide: (address: string) => string;
  /** The passwords and keys in an address, or in a program (a script, a
   *  diagram), or null. */
  around: (address: string, program?: ProgramSearch) => FoundSecrets | null;
  /** The provider, with every text that goes to it scrubbed. */
  guard: (provider: AIProvider) => AIProvider;
  /** The arguments of a call as the approval card shows them: what will really
   *  be used. The app's own tools restore the secrets, so they are shown. Any
   *  other tool is sent the marker, and the card shows the marker. */
  approvalArgs: (args: unknown) => unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** An image or a sound of a tool result: its data is not text. */
function isMediaData(owner: Record<string, unknown>, key: string): boolean {
  return (
    key === "data" &&
    (owner.type === "image" || owner.type === "audio") &&
    typeof owner.data === "string" &&
    /^[A-Za-z0-9+/=\s]*$/.test(owner.data)
  );
}

/** What an object of another class becomes in a request; undefined when it
 *  cannot be written there. */
function asSent(value: object): unknown {
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return undefined;
  }
}

/** `value` with `change` applied to each string in it. The same value (not a
 *  copy) when nothing changed. A cycle is left for the caller to refuse. */
export function mapStrings(
  value: unknown,
  change: (text: string) => string,
  options: { keys?: boolean } = {},
): unknown {
  const seen = new Map<object, unknown>();
  const visit = (current: unknown): unknown => {
    if (typeof current === "string") return change(current);
    if (typeof current !== "object" || current === null) return current;
    if (seen.has(current)) return seen.get(current);
    seen.set(current, current);
    let next: unknown = current;
    if (Array.isArray(current)) {
      const items = current.map(visit);
      if (items.some((item, i) => item !== current[i])) next = items;
    } else if (isPlainObject(current)) {
      let changed = false;
      const entries = Object.entries(current).map(([key, item]) => {
        const name = options.keys ? change(key) : key;
        const mapped = isMediaData(current, key) ? item : visit(item);
        if (name !== key || mapped !== item) changed = true;
        return [name, mapped] as const;
      });
      if (changed) next = Object.fromEntries(entries);
    } else {
      const sent = asSent(current);
      const mapped = visit(sent);
      if (mapped !== sent) next = mapped;
    }
    seen.set(current, next);
    return next;
  };
  return visit(value);
}

/** The start of a marker at the end of a text: the rest can come next. */
const OPEN_MARKER = /\[(?:s|se|sec|secr|secre|secret|secret-[a-z0-9]{0,8}(?:-\d*)?)?$/;

/** The parts of an answer, with no marker cut between two of them: half of one
 *  can be neither restored nor recognized. */
async function* wholeMarkers(parts: AsyncIterable<AIStreamPart>): AsyncGenerator<AIStreamPart> {
  let held: Extract<AIStreamPart, { type: "text-delta" | "reasoning-delta" }> | undefined;
  for await (const part of parts) {
    if (part.type !== "text-delta" && part.type !== "reasoning-delta") {
      if (held) yield held;
      held = undefined;
      yield part;
      continue;
    }
    if (held && held.type !== part.type) {
      yield held;
      held = undefined;
    }
    const text = (held?.text ?? "") + part.text;
    const cut = OPEN_MARKER.exec(text)?.index ?? text.length;
    held = cut < text.length ? { type: part.type, text: text.slice(cut) } : undefined;
    if (cut > 0) yield { type: part.type, text: text.slice(0, cut) };
  }
  if (held) yield held;
}

export function createSecretVault(): SecretVault {
  const map = new Map<string, string>();
  /** Arguments that waited for a decision and belong to a tool of the app. */
  const ownArgs = new WeakSet<object>();

  const seen = new Set<string>();

  const scrub = (text: string): string => scrubSecrets(text, map).text;
  /** Scrubs a text of the person and remembers the markers that are theirs. */
  function read(text: string): string {
    replaceMarkers(text, (marker) => {
      if (!map.has(marker)) seen.add(marker);
      return marker;
    });
    return scrub(text);
  }
  const restore = (text: string): string => restoreSecrets(text, map);
  function scrubResult(value: unknown): unknown {
    const known = map.size;
    const result = mapStrings(value, scrub, { keys: true });
    // A password can be in an earlier part than the one that has its name.
    return map.size === known ? result : mapStrings(value, scrub, { keys: true });
  }

  /** What a tool threw. The engine tells the model its message. */
  function scrubError(error: unknown): unknown {
    if (!(error instanceof Error)) return scrubResult(error);
    const message = scrub(error.message);
    if (message === error.message) return error;
    const clean = new Error(message);
    clean.name = error.name;
    return clean;
  }

  function guardTool(tool: AITool): AITool {
    return {
      ...tool,
      ...(tool.description !== undefined ? { description: scrub(tool.description) } : {}),
      inputSchema: mapStrings(tool.inputSchema, scrub) as Record<string, unknown>,
      execute: async (args, opts) => {
        try {
          return scrubResult(await tool.execute(args, opts));
        } catch (error) {
          throw scrubError(error);
        }
      },
    };
  }

  function guardOptions<T extends ChatOptions>(options: T): T {
    const ask = options.onApprovalRequest;
    return {
      ...options,
      ...(options.system !== undefined ? { system: scrub(options.system) } : {}),
      ...(options.tools ? { tools: options.tools.map(guardTool) } : {}),
      ...(ask
        ? {
            onApprovalRequest: (req: ToolApprovalRequest) => {
              if (req.inApp && typeof req.args === "object" && req.args !== null) {
                ownArgs.add(req.args);
              }
              return ask(req);
            },
          }
        : {}),
    };
  }

  function guardRequest(
    messages: AIMessage[],
    options: ChatOptions | undefined,
  ): { messages: AIMessage[]; options: ChatOptions | undefined } {
    /** The texts that were scrubbed with every secret known by now. */
    const done = new Map<string, { out: string; known: number }>();
    const once = (text: string): string => {
      const before = done.get(text);
      if (before && before.known === map.size) return before.out;
      const out = read(text);
      done.set(text, { out, known: map.size });
      return out;
    };
    const pass = () => ({
      messages: messages.map((message) => ({
        ...message,
        content: message.role === "user" ? once(message.content) : scrub(message.content),
      })),
      options: options && guardOptions(options),
    });
    const known = map.size;
    const request = pass();
    // A secret found late can have a piece in an earlier message.
    return map.size === known ? request : pass();
  }

  return {
    scrub: read,
    scrubPiece: (piece, whole, at) => {
      const safe = read(whole);
      return read(hideInPiece(piece, safe, restore, at) ?? hideValuesInPiece(piece, safe, restore, (value) => markerOf(value, map)));
    },
    restore,
    wasSeen: (marker) => seen.has(marker),
    show: (text, { lost, inAddress }) =>
      replaceMarkers(text, (marker, host) => {
        const secret = map.get(marker);
        if (secret === undefined) return seen.has(marker) ? marker : lost;
        return host === undefined ? secret : (inAddress ?? marker);
      }),
    hide: (address) => hideKnownSecrets(address, map),
    around: (address, program) => aroundSecrets(address, map, program),
    guard: (provider) => ({
      ...provider,
      chat: (messages, options) => {
        const request = guardRequest(messages, options);
        return wholeMarkers(provider.chat(request.messages, request.options));
      },
      complete: (prompt, options) => {
        const request = guardRequest([{ role: "user", content: prompt }], options);
        return provider.complete(request.messages[0]!.content, request.options);
      },
      embed: (text) =>
        provider.embed(typeof text === "string" ? scrub(text) : scrubSecretParts(text, map)),
    }),
    approvalArgs: (args) =>
      typeof args === "object" && args !== null && ownArgs.has(args)
        ? mapStrings(args, restore)
        : args,
  };
}
