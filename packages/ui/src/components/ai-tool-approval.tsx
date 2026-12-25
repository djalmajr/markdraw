import { createMemo, onCleanup, Show } from "solid-js";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import { APP_TOOL_SOURCE } from "../composables/create-ai-chat-store.ts";
import { Confirmation, type ConfirmationLabels } from "./ai-elements/confirmation.tsx";
import type { McpApprovalRequest } from "./mcp-approval-dialog.tsx";

/** A prompt-tier engine tool call awaiting the user's decision (the shape
 *  `createApprovalGate` shows the host: tool name, optional source and the
 *  raw arguments the model produced). */
export interface AiToolApprovalToolRequest {
  toolName: string;
  source?: string;
  /** The tool is the app's own: the card says so by the name of the app. */
  inApp?: boolean;
  args?: unknown;
  decide: (approved: boolean) => void;
}

export interface AiToolApprovalProps {
  /** Head of the MCP approval queue, when one is waiting. */
  mcpRequest?: McpApprovalRequest | null;
  onMcpDecide?: (id: string, approved: boolean) => void;
  /** The prompt-tier engine tool call waiting on its gate, when one is. */
  toolRequest?: AiToolApprovalToolRequest | null;
}

const isEmptyArgs = (args: unknown): boolean =>
  args === undefined ||
  args === null ||
  args === "" ||
  (Array.isArray(args) && args.length === 0) ||
  (typeof args === "object" && Object.keys(args as Record<string, unknown>).length === 0);

/**
 * One pending approval card. `Confirmation` calls `onDeny` both for the Deny
 * button and when it unmounts unanswered, so deny is deferred a microtask:
 * a button deny decides, while an unmount deny (the request was resolved,
 * aborted or the panel/chat unmounted) is swallowed — the host already
 * settled that request, or it is still waiting and must reappear with the
 * panel. Approving decides synchronously. Each decision target decides at
 * most once, so a double click cannot answer twice.
 */
function ApprovalCard(props: {
  decisionKey: object;
  title: string;
  toolName: string;
  description?: string;
  args?: unknown;
  labels: Partial<ConfirmationLabels>;
  /** Agent-confirm lock text for the approve button (never for deny). */
  approveConfirm?: string;
  onDecide: (approved: boolean) => void;
}) {
  // Plain fields, not signals: a decided flag must stay readable from
  // `Confirmation`'s unmount cleanup, when reactive reads are stale.
  let decidedKey: object | null = null;
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  const decideOnce = (approved: boolean): boolean => {
    if (disposed || decidedKey === props.decisionKey) return false;
    decidedKey = props.decisionKey;
    props.onDecide(approved);
    return true;
  };

  const approve = () => {
    decideOnce(true);
  };

  const deny = () => {
    if (disposed || decidedKey === props.decisionKey) return;
    decidedKey = props.decisionKey;
    const key = props.decisionKey;
    queueMicrotask(() => {
      if (disposed || decidedKey !== key) return;
      props.onDecide(false);
    });
  };

  return (
    <Confirmation
      state="pending"
      title={props.title}
      toolName={props.toolName}
      description={props.description}
      args={props.args}
      labels={props.labels}
      approveConfirm={props.approveConfirm}
      onApprove={approve}
      onDeny={deny}
    />
  );
}

/**
 * Inline tool approvals in the conversation, replacing the MCP modal and the
 * floating prompt-tier bar. Renders the MCP queue head and/or the engine
 * gate's pending call — both at once when they coincide, each deciding only
 * its own request. Argument values reach `Confirmation` as data (text), never
 * HTML, so a hostile argument from the model or an MCP server stays inert.
 */
export function AiToolApproval(props: AiToolApprovalProps) {
  const mcpTitle = createMemo(() => (useLocale(), m.mcp_approval_title()));
  const mcpLabels = createMemo(
    (): Partial<ConfirmationLabels> => ({
      approve: (useLocale(), m.mcp_approval_allow()),
      deny: (useLocale(), m.mcp_approval_deny()),
      arguments: (useLocale(), m.ai_tool_approval_args_title()),
    }),
  );
  const toolTitle = createMemo(() => (useLocale(), m.ai_tool_approval_title()));
  const toolLabels = createMemo(
    (): Partial<ConfirmationLabels> => ({
      approve: (useLocale(), m.ai_inline_accept()),
      deny: (useLocale(), m.ai_inline_reject()),
      arguments: (useLocale(), m.ai_tool_approval_args_title()),
    }),
  );
  const emptyArgs = createMemo(() => (useLocale(), m.ai_tool_approval_empty_args()));

  return (
    <>
      <Show when={props.mcpRequest} keyed>
        {(req) => {
          // `keyed` remounts per request, so this snapshot is both reactive
          // (the next queued request gets a fresh card) and safe to hold:
          // reading a Show accessor after disposal would throw stale.
          const decide = props.onMcpDecide;
          return (
            <ApprovalCard
              decisionKey={req}
              title={mcpTitle()}
              toolName={req.operation}
              description={
                `${(useLocale(), m.mcp_approval_origin())} · ` +
                `${(useLocale(), m.mcp_approval_operation())}: ${req.operation} · ` +
                `${(useLocale(), m.mcp_approval_target())}: ${req.target} · ` +
                `${(useLocale(), m.mcp_approval_summary())}: ${req.summary}`
              }
              args={{
                operation: req.operation,
                target: req.target,
                summary: req.summary,
              }}
              labels={mcpLabels()}
              approveConfirm={(useLocale(), m.mcp_approval_allow())}
              onDecide={(approved) => decide?.(req.id, approved)}
            />
          );
        }}
      </Show>
      <Show when={props.toolRequest} keyed>
        {(req) => {
          const source = req.inApp ? APP_TOOL_SOURCE : req.source;
          return (
            <ApprovalCard
              decisionKey={req}
              title={toolTitle()}
              toolName={req.toolName}
              description={
                `${(useLocale(), m.ai_tool_approval_tool())}: ${req.toolName}` +
                (source
                  ? ` · ${(useLocale(), m.ai_tool_approval_source())}: ${source}`
                  : "")
              }
              args={isEmptyArgs(req.args) ? emptyArgs() : req.args}
              labels={toolLabels()}
              approveConfirm={
                `${(useLocale(), m.ai_tool_approval_title())} ` +
                `(${(useLocale(), m.ai_tool_approval_tool())}: ${req.toolName})`
              }
              onDecide={(approved) => req.decide(approved)}
            />
          );
        }}
      </Show>
    </>
  );
}
