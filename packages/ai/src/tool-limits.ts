// Per-tool call budgets for one run (generalizes skedly's web-search cap,
// skia/runtime.ts:938-961: once a tool has been called its limit times in
// the finished steps, it leaves `activeTools` for the remaining steps).
// Counting is by tool NAME (the host's namespaced id, e.g.
// `"<serverId>__<toolName>"`), never by call id, so a renamed MCP tool
// counts under its full name.

/** Default calls allowed per tool per run when `ChatOptions.toolCallLimits`
 *  does not name the tool. */
export const DEFAULT_TOOL_CALL_LIMIT = 8;

/** Instruction for the step that runs after every tool spent its budget:
 *  same shape as the final-step rule (`toolChoice: "none"`, tools still
 *  defined) but announced as a spent budget, not the end of the step budget. */
export const TOOL_LIMIT_INSTRUCTION =
  "Your tool-call budget is spent: every tool has reached its per-run call limit. " +
  "Do not call any tool. Answer the user now with what you found, and say what is still missing, if anything.";

/** The limit for one tool: its configured budget, else the default.
 *  A limit of 0 exhausts the tool from the first step. */
export function toolCallLimitFor(
  toolName: string,
  limits?: Record<string, number>,
): number {
  return limits?.[toolName] ?? DEFAULT_TOOL_CALL_LIMIT;
}

/** Calls per tool name over the finished steps of the current run. */
export function countToolCalls(
  steps: ReadonlyArray<{ toolCalls: ReadonlyArray<{ toolName: string }> }>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const step of steps) {
    for (const call of step.toolCalls) {
      counts.set(call.toolName, (counts.get(call.toolName) ?? 0) + 1);
    }
  }
  return counts;
}

/** Tools whose finished-step call count reached their limit. */
export function exhaustedTools(
  toolNames: readonly string[],
  steps: ReadonlyArray<{ toolCalls: ReadonlyArray<{ toolName: string }> }>,
  limits?: Record<string, number>,
): Set<string> {
  const counts = countToolCalls(steps);
  return new Set(
    toolNames.filter((name) => (counts.get(name) ?? 0) >= toolCallLimitFor(name, limits)),
  );
}

/** The tools still callable after the finished steps: every name except
 *  the exhausted ones, in the caller's original order. */
export function activeToolsAfterLimits(
  toolNames: readonly string[],
  steps: ReadonlyArray<{ toolCalls: ReadonlyArray<{ toolName: string }> }>,
  limits?: Record<string, number>,
): string[] {
  const exhausted = exhaustedTools(toolNames, steps, limits);
  return toolNames.filter((name) => !exhausted.has(name));
}
