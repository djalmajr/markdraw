// The requests of the chat that wait for the decision of the person, each one
// tied to the conversation that asked (MRK-237).
//
// A reply goes on in the background when the person changes chat, so two
// conversations can ask at the same time. Each has its own queue: its requests
// keep their order, and an answer settles only the request it was given to.
// Whatever ends the wait without an answer (Stop, the conversation or a folder
// closed) is a refusal, and a request of no open conversation is refused at
// once: it is never shown somewhere else.

import { createSignal } from "solid-js";
import { createApprovalGate } from "@markdraw/ai/approval-policy.ts";
import type { ToolApprovalRequest } from "@markdraw/ai/types.ts";

/** The request that a conversation shows now. The object is also the identity
 *  of the card, so it is built once for each request. */
export interface AiChatApproval {
  conversationId: string;
  toolName: string;
  source?: string;
  /** The tool is the app's own (see `AITool.inApp`). */
  inApp?: true;
  args: unknown;
  decide: (approved: boolean) => void;
}

export interface AiChatApprovalsConfig {
  /** Whether the conversation is open now (it has a live store). */
  isOpen: (conversationId: string) => boolean;
  /** The ids of the open folders. */
  openFolders: () => Iterable<string>;
  /** Display copy of the arguments. */
  displayArgs?: (args: unknown) => unknown;
}

export interface AiChatApprovals {
  /** Resolves to the decision of the person; false when nobody can decide. */
  request: (conversationId: string, req: ToolApprovalRequest) => Promise<boolean>;
  /** The request that waits in this conversation, or null. Reactive. */
  pendingFor: (conversationId: string | null) => AiChatApproval | null;
  /** The last request that came to the front of its queue. Reactive: it changes
   *  only when a new one does, never on a change of chat. */
  lastArrived: () => AiChatApproval | null;
  /** Refuse every request of a conversation that closes. */
  conversationClosed: (conversationId: string) => void;
  /** Refuse the requests made while this folder was open: a tool finds its file
   *  in the open folders, so without one the same words can mean another file. */
  folderClosed: (folderId: string) => void;
}

interface Waiting {
  conversationId: string;
  folders: ReadonlySet<string>;
  refusal: AbortController;
}

export function createAiChatApprovals(config: AiChatApprovalsConfig): AiChatApprovals {
  const [shown, setShown] = createSignal<ReadonlyMap<string, AiChatApproval>>(new Map());
  const [lastArrived, setLastArrived] = createSignal<AiChatApproval | null>(null);
  const waiting = new Set<Waiting>();
  const gates = new Map<string, ReturnType<typeof createApprovalGate>>();

  function gateOf(conversationId: string): ReturnType<typeof createApprovalGate> {
    let gate = gates.get(conversationId);
    if (!gate) {
      gate = createApprovalGate((req, decide) => {
        const approval: AiChatApproval = {
          conversationId,
          toolName: req.toolName,
          ...(req.source !== undefined ? { source: req.source } : {}),
          ...(req.inApp ? { inApp: true as const } : {}),
          args: config.displayArgs ? config.displayArgs(req.args) : req.args,
          decide,
        };
        setShown((prev) => new Map(prev).set(conversationId, approval));
        setLastArrived(approval);
        return () =>
          setShown((prev) => {
            const next = new Map(prev);
            next.delete(conversationId);
            return next;
          });
      });
      gates.set(conversationId, gate);
    }
    return gate;
  }

  async function request(conversationId: string, req: ToolApprovalRequest): Promise<boolean> {
    if (req.signal?.aborted || !config.isOpen(conversationId)) return false;
    const refusal = new AbortController();
    const wait: Waiting = { conversationId, folders: new Set(config.openFolders()), refusal };
    const stop = (): void => refusal.abort();
    req.signal?.addEventListener("abort", stop, { once: true });
    waiting.add(wait);
    try {
      const approved = await gateOf(conversationId)({ ...req, signal: refusal.signal });
      // Closed between the click and here: the refusal wins.
      return approved && !refusal.signal.aborted;
    } finally {
      waiting.delete(wait);
      req.signal?.removeEventListener("abort", stop);
    }
  }

  function refuse(which: (wait: Waiting) => boolean): void {
    for (const wait of [...waiting]) if (which(wait)) wait.refusal.abort();
  }

  return {
    request,
    pendingFor: (conversationId) =>
      conversationId === null ? null : (shown().get(conversationId) ?? null),
    lastArrived,
    conversationClosed: (conversationId) =>
      refuse((wait) => wait.conversationId === conversationId),
    folderClosed: (folderId) => refuse((wait) => wait.folders.has(folderId)),
  };
}
