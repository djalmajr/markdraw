import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";

import { switchLocale } from "@markdraw/i18n/solid";
import type { ToolActivity } from "../composables/create-ai-chat-store.ts";
import { AiMessage, type AiMessageProps } from "./ai-message.tsx";

afterEach(cleanup);

function readTool(id: string, path: string, status: ToolActivity["status"] = "done"): ToolActivity {
  return {
    toolCallId: id,
    toolName: "app__read_file",
    source: "app",
    status,
    args: { path },
    result: status === "done" ? `contents of ${path}` : undefined,
  };
}

function fileTool(
  id: string,
  name: string,
  path: string,
  status: ToolActivity["status"],
): ToolActivity {
  return { toolCallId: id, toolName: `app__${name}`, source: "app", status, args: { path } };
}

/** Click every trace-collapsible trigger (bodies mount only when opened). */
function expandAll(container: HTMLElement): void {
  for (const el of [...container.querySelectorAll('[data-slot="trace-collapsible-trigger"]')]) {
    if (el.getAttribute("aria-expanded") !== "true") {
      fireEvent.click(el);
      flush();
    }
  }
}

describe("AiMessage — user turn", () => {
  it("renders the text in an outline end-aligned bubble, escaped", () => {
    const { container } = render(() => (
      <AiMessage role="user" content="hello <b>world</b>" />
    ));
    const bubble = container.querySelector('[data-slot="bubble"]')!;
    expect(bubble.getAttribute("data-align")).toBe("end");
    // `muted` matched the panel background in the light theme and the bubble
    // vanished; `outline` keeps the filled-with-border look in both themes.
    expect(bubble.getAttribute("data-variant")).toBe("outline");
    expect(bubble.textContent).toContain("hello <b>world</b>");
    expect(bubble.querySelector("b")).toBeNull();
  });

  it("keeps the used-context chips with their titles", () => {
    const { container } = render(() => (
      <AiMessage
        role="user"
        content="q"
        context={[
          {
            kind: "folder",
            label: "playwright/",
            path: "output/playwright",
            absolutePath: "/repo/output/playwright",
          },
        ]}
      />
    ));
    expect(container.querySelector(".ai-message-context-chip")?.textContent).toBe(
      "output/playwright",
    );
    expect(container.querySelector(".ai-message-context-chip")?.getAttribute("title")).toContain(
      "/repo/output/playwright",
    );
  });

  it("renders no Checkpoint on a user turn, even with a restore handler", () => {
    const onRestoreCheckpoint = vi.fn();
    const { container, queryByText } = render(() => (
      <AiMessage role="user" content="q" onRestoreCheckpoint={onRestoreCheckpoint} />
    ));
    // The checkpoint sits BETWEEN exchanges, not before a question:
    // restoring to just before "q" would strand it with no reply.
    expect(queryByText("Checkpoint")).toBeNull();
    expect(container.querySelector('[data-slot="marker"]')).toBeNull();
    expect(container.querySelector('[data-slot="bubble"]')).not.toBeNull();
    expect(onRestoreCheckpoint).not.toHaveBeenCalled();
  });

  it("shows a Checkpoint after the assistant reply and restores on click", () => {
    const onRestoreCheckpoint = vi.fn();
    const { container, getByText } = render(() => (
      <AiMessage role="assistant" content="the answer" onRestoreCheckpoint={onRestoreCheckpoint} />
    ));
    expect(getByText("Checkpoint")).toBeTruthy();
    const marker = container.querySelector('[data-slot="marker"]')!;
    // Checkpoint sits AFTER the reply content and its action footer
    // (copy/edit/regenerate buttons) in document order.
    const copyButton = container.querySelector('[aria-label="Copy"]')!;
    expect(copyButton.compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(marker.textContent).toContain("Checkpoint");
    fireEvent.click(getByText("Restore"));
    expect(onRestoreCheckpoint).toHaveBeenCalledTimes(1);
  });

  it("renders no Checkpoint while the assistant reply is streaming", () => {
    const onRestoreCheckpoint = vi.fn();
    const { queryByText } = render(() => (
      <AiMessage role="assistant" content="partial" streaming onRestoreCheckpoint={onRestoreCheckpoint} />
    ));
    expect(queryByText("Checkpoint")).toBeNull();
    expect(queryByText("Restore")).toBeNull();
  });

  it("renders no Checkpoint without onRestoreCheckpoint", () => {
    const { container, queryByText } = render(() => (
      <AiMessage role="user" content="q" />
    ));
    expect(queryByText("Restore")).toBeNull();
    expect(container.querySelector('[data-slot="bubble"]')).not.toBeNull();
  });
});

describe("AiMessage — reasoning", () => {
  it("opens while streaming and closes with the duration afterwards", () => {
    const [streaming, setStreaming] = createSignal(true);
    const { container, getByText, queryByText } = render(() => (
      <AiMessage
        role="assistant"
        content=""
        streaming={streaming()}
        reasoning="weighing the options"
        reasoningStartedAt={Date.now() - 2000}
        reasoningMs={2500}
      />
    ));
    expect(getByText("Thinking")).toBeTruthy();
    expect(getByText("weighing the options")).toBeTruthy();
    const trigger = container.querySelector('[data-slot="trace-collapsible-trigger"]')!;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    setStreaming(false);
    flush();
    expect(queryByText("Thinking")).toBeNull();
    expect(getByText("Thought")).toBeTruthy();
    expect(getByText("2.5s")).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows the live reasoning duration advancing while streaming (fake timers)", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const startedAt = Date.now() - 2000;
      const { container, getByText, queryByText } = render(() => (
        <AiMessage
          role="assistant"
          content=""
          streaming
          reasoning="weighing the options"
          reasoningStartedAt={startedAt}
        />
      ));
      expect(getByText("Thinking")).toBeTruthy();
      expect(getByText("2s")).toBeTruthy();
      // Let the clock effect mount its interval before advancing time.
      await vi.advanceTimersByTimeAsync(0);
      flush();

      await vi.advanceTimersByTimeAsync(1200);
      flush();
      await vi.advanceTimersByTimeAsync(0);
      flush();
      expect(getByText("3.2s")).toBeTruthy();
      expect(queryByText("2s")).toBeNull();
      expect(container.textContent).toContain("Thinking");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AiMessage — markdown", () => {
  it("closes open bold while streaming (renderStreamingChatMarkdown)", async () => {
    const { container } = render(() => (
      <AiMessage role="assistant" content="**bold tail" streaming />
    ));
    await waitFor(() => {
      expect(container.querySelector(".ai-markdown strong")?.textContent).toContain("bold");
    });
  });

  it("escapes raw HTML in a completed reply", () => {
    const { container } = render(() => (
      <AiMessage role="assistant" content="safe <script>alert(1)</script> text" />
    ));
    expect(container.querySelector(".ai-markdown script")).toBeNull();
    expect(container.querySelector(".ai-markdown")?.textContent).toContain("safe");
  });
});

describe("AiMessage — tools", () => {
  it("maps a running tool to a running Tool line and done to Ran with output", () => {
    const [tool, setTool] = createSignal<ToolActivity>({
      toolCallId: "t1",
      toolName: "memory__search_docs",
      source: "memory",
      status: "running",
    });
    const { container } = render(() => (
      <AiMessage role="assistant" content="done" streaming tools={[tool()]} />
    ));
    expect(container.textContent).toContain("Running search_docs · memory");

    setTool({
      toolCallId: "t1",
      toolName: "memory__search_docs",
      source: "memory",
      status: "done",
      result: "two hits",
    });
    flush();
    expect(container.textContent).toContain("Ran search_docs · memory");
    expandAll(container);
    expect(container.textContent).toContain("two hits");
  });

  it("renders tool output as text, never HTML, with displayText applied", () => {
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        displayText={(text) => text.split("[secret-1]").join("sk-realvalue")}
        tools={[
          {
            toolCallId: "t1",
            toolName: "app__read_file",
            source: "app",
            status: "done",
            args: { path: "notes.md" },
            result: "<img src=x onerror=alert(1)> key: [secret-1]",
          },
        ]}
      />
    ));
    expect(container.querySelector("img")).toBeNull();
    expandAll(container);
    expect(container.textContent).toContain("sk-realvalue");
    expect(container.textContent).not.toContain("[secret-1]");
  });

  it("does not group two consecutive reads (threshold is three)", () => {
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[readTool("t1", "a.md"), readTool("t2", "b.md")]}
      />
    ));
    expect(container.textContent).not.toContain("2 steps");
    expect(container.textContent).toContain("Read a.md");
    expect(container.textContent).toContain("Read b.md");
  });

  it("groups three consecutive reads into a ChainOfThought, one step per call", () => {
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[readTool("t1", "a.md"), readTool("t2", "b.md"), readTool("t3", "c.md")]}
      />
    ));
    expect(container.textContent).toContain("3 steps");
    expandAll(container);
    expect(container.querySelectorAll('[data-slot="trace-line"]').length).toBeGreaterThanOrEqual(4);
    expect(container.textContent).toContain("Read a.md");
    expect(container.textContent).toContain("Read c.md");
  });

  it("ChainOfThought gains steps as more reads arrive while streaming", () => {
    const [tools, setTools] = createSignal<ToolActivity[]>([
      readTool("t1", "a.md", "running"),
      readTool("t2", "b.md", "running"),
      readTool("t3", "c.md", "running"),
    ]);
    const { container } = render(() => (
      <AiMessage role="assistant" content="" streaming tools={tools()} />
    ));
    expect(container.textContent).toContain("Researching");

    setTools([
      readTool("t1", "a.md"),
      readTool("t2", "b.md"),
      readTool("t3", "c.md"),
      readTool("t4", "d.md", "running"),
    ]);
    flush();
    expandAll(container);
    expect(container.textContent).toContain("Reading d.md");
    // The new step is listed even though the header only counts at the end.
    expect(container.textContent).toContain("Read a.md");
  });

  it("a non-read call breaks a read run", () => {
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[
          readTool("t1", "a.md"),
          readTool("t2", "b.md"),
          {
            toolCallId: "t3",
            toolName: "app__create_file",
            source: "app",
            status: "done",
            args: { path: "out.md" },
          },
          readTool("t4", "c.md"),
        ]}
      />
    ));
    expect(container.textContent).not.toContain("steps");
    expect(container.textContent).toContain("Created out.md");
  });

  it("renders a shell call as a Terminal", () => {
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[
          {
            toolCallId: "t1",
            toolName: "app__run_command",
            source: "app",
            status: "done",
            args: { command: "git status --short" },
            result: "clean tree",
          },
        ]}
      />
    ));
    expect(container.textContent).toContain("git status --short");
    expandAll(container);
    expect(container.textContent).toContain("clean tree");
    expect(container.textContent).toContain("Ran git status --short");
  });

  it("ai-tool-activity-and-approval: a rejected create_file renders as declined, with no file tree and no output preview", () => {
    const { container, queryByText } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[
          {
            toolCallId: "t1",
            toolName: "app__create_file",
            source: "app",
            status: "done",
            args: { path: "scratch/denied.md", content: "x" },
            result: { rejected: true, error: 'User rejected the "create_file" tool call.' },
          },
        ]}
      />
    ));
    expect(container.textContent).toContain("Did not create scratch/denied.md");
    expect(container.textContent).not.toContain("Created scratch/denied.md");
    // No success preview: the would-be file is not a FileTree entry (bare
    // name, exactly once) and the rejected result is not shown as output.
    expect(queryByText("denied.md")).toBeNull();
    expandAll(container);
    expect(container.textContent).not.toContain("User rejected");
    expect(container.textContent).not.toContain("rejected");
  });

  it("ai-tool-activity-and-approval: a rejected create_file also stays out of a FileTree that lists a real create", () => {
    const { container, queryByText } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[
          {
            toolCallId: "t1",
            toolName: "app__create_file",
            source: "app",
            status: "done",
            args: { path: "scratch/denied.md" },
            result: { rejected: true, error: 'User rejected the "create_file" tool call.' },
          },
          {
            toolCallId: "t2",
            toolName: "app__create_file",
            source: "app",
            status: "done",
            args: { path: "scratch/ok.md" },
          },
        ]}
      />
    ));
    expect(container.textContent).toContain("Did not create scratch/denied.md");
    expect(container.textContent).toContain("Created scratch/ok.md");
    expect(queryByText("denied.md")).toBeNull();
    expect(queryByText("ok.md")).not.toBeNull();
  });

  it("ai-tool-activity-and-approval: a rejected result arriving as an error still renders as declined, not failed", () => {
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[
          {
            toolCallId: "t1",
            toolName: "app__explode",
            source: "app",
            status: "error",
            result: { rejected: true },
          },
        ]}
      />
    ));
    expect(container.textContent).toContain("Rejected explode");
    expect(container.textContent).not.toContain("Failed to run explode");
    expandAll(container);
    expect(container.textContent).not.toContain("rejected");
  });

  it("ai-tool-activity-and-approval: a rejected shell call renders as declined in the Terminal, with no output", () => {
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[
          {
            toolCallId: "t1",
            toolName: "app__run_command",
            source: "app",
            status: "done",
            args: { command: "rm scratch/denied.md" },
            result: { rejected: true, error: 'User rejected the "run_command" tool call.' },
          },
        ]}
      />
    ));
    expect(container.textContent).toContain("Rejected rm scratch/denied.md");
    expect(container.textContent).not.toContain("Ran rm scratch/denied.md");
    expandAll(container);
    expect(container.textContent).not.toContain("User rejected");
    expect(container.textContent).not.toContain("rejected");
  });

  it("ai-tool-activity-and-approval: a rejected read inside a ChainOfThought renders as not read, with no output and no failed count", () => {
    const rejected = readTool("t2", "b.md");
    rejected.result = { rejected: true, error: 'User rejected the "read_file" tool call.' };
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[readTool("t1", "a.md"), rejected, readTool("t3", "c.md")]}
      />
    ));
    expect(container.textContent).toContain("3 steps");
    expect(container.textContent).not.toContain("1 failed");
    expandAll(container);
    // Step bodies mount only once the outer trace opens; a second pass
    // reaches the rejected step's own collapsible, if it had one.
    expandAll(container);
    expect(container.textContent).toContain("Read a.md");
    expect(container.textContent).toContain("Did not read b.md");
    expect(container.textContent).not.toContain("Read b.md");
    expect(container.textContent).not.toContain("User rejected");
    expect(container.textContent).not.toContain("rejected");
  });

  it("shows a StackTrace for an error whose text carries frames", () => {
    const stack = "Error: boom\n    at foo (app.ts:10:5)\n    at bar (main.ts:3:1)";
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[
          {
            toolCallId: "t1",
            toolName: "app__explode",
            source: "app",
            status: "error",
            result: stack,
          },
        ]}
      />
    ));
    // Own frames render as trace lines ("name in file:line"); the error
    // heading carries the localized "Failed:" prefix.
    expect(container.textContent).toContain("foo in app.ts:10");
    expect(container.textContent).toContain("Failed:");
  });

  it("shows no StackTrace for a plain error", () => {
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[
          {
            toolCallId: "t1",
            toolName: "app__explode",
            source: "app",
            status: "error",
            result: "plain failure",
          },
        ]}
      />
    ));
    const frames = [...container.querySelectorAll("li")];
    expect(frames).toHaveLength(0);
    expandAll(container);
    expect(container.textContent).toContain("plain failure");
  });

  it("lists created/edited files once in a FileTree, below the tools", () => {
    const { container, getAllByText } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[
          {
            toolCallId: "t1",
            toolName: "app__create_file",
            source: "app",
            status: "done",
            args: { path: "docs/notes.md", content: "x" },
          },
          {
            toolCallId: "t2",
            toolName: "app__edit_file",
            source: "app",
            status: "done",
            args: { path: "docs/notes.md" },
          },
          {
            toolCallId: "t3",
            toolName: "app__create_folder",
            source: "app",
            status: "done",
            args: { path: "docs" },
          },
        ]}
      />
    ));
    // Deduped: notes.md appears once as a file-tree entry (Tool titles use
    // the full path, the tree splits folder/file segments).
    // Tool titles carry the full "docs/notes.md" path; the file-tree entry
    // is the bare file name, exactly once after dedupe.
    expect(getAllByText("notes.md")).toHaveLength(1);
    expect(container.textContent).toContain("docs");
  });

  it("FileTree gains a file when its create goes running -> done, and not when it goes running -> error", () => {
    const [tools, setTools] = createSignal<ToolActivity[]>([
      fileTool("t1", "create_file", "docs/created.md", "running"),
      fileTool("t2", "create_file", "docs/failed.md", "running"),
    ]);
    const { container, queryByText } = render(() => (
      <AiMessage role="assistant" content="done" streaming tools={tools()} />
    ));
    // Still running: neither file is in the tree (bare names are tree entries).
    expect(queryByText("created.md")).toBeNull();
    expect(queryByText("failed.md")).toBeNull();

    setTools([
      fileTool("t1", "create_file", "docs/created.md", "done"),
      fileTool("t2", "create_file", "docs/failed.md", "error"),
    ]);
    flush();
    expect(queryByText("created.md")).not.toBeNull();
    expect(queryByText("failed.md")).toBeNull();
    expect(container.textContent).toContain("docs");
  });

  it("FileTree excludes edit_file and create_folder calls that did not finish done", () => {
    const { queryByText } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[
          fileTool("t1", "edit_file", "docs/edited.md", "error"),
          fileTool("t2", "create_folder", "docs/newfolder", "running"),
          fileTool("t3", "create_file", "docs/ok.md", "done"),
        ]}
      />
    ));
    expect(queryByText("edited.md")).toBeNull();
    expect(queryByText("newfolder")).toBeNull();
    expect(queryByText("ok.md")).not.toBeNull();
  });

  it("FileTree dedupes normalized spellings of the same path", () => {
    const { getAllByText } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[
          fileTool("t1", "create_file", "./docs/dup.md", "done"),
          fileTool("t2", "edit_file", "docs/dup.md", "done"),
          fileTool("t3", "edit_file", "docs//dup.md", "done"),
          fileTool("t4", "edit_file", "docs\\dup.md", "done"),
        ]}
      />
    ));
    // One tree entry (bare name) however the path was spelled.
    expect(getAllByText("dup.md")).toHaveLength(1);
  });

  it("ChainOfThought header counts failed steps by status (filetree-false-entries variant)", () => {
    const failed = readTool("t2", "b.md", "error");
    failed.result = "plain failure";
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[readTool("t1", "a.md"), failed, readTool("t3", "c.md")]}
      />
    ));
    expect(container.textContent).toContain("3 steps, 1 failed");
  });

  it("shows a StackTrace for a framed ChainOfThought error step, below the steps", () => {
    const stack = "Error: boom\n    at foo (app.ts:10:5)";
    const failed = readTool("t2", "b.md", "error");
    failed.result = stack;
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[readTool("t1", "a.md"), failed, readTool("t3", "c.md")]}
      />
    ));
    expect(container.textContent).toContain("3 steps, 1 failed");
    // Parsed frames render even with the COT still collapsed: the raw
    // error text lives inside the collapsed step, this does not.
    expect(container.textContent).toContain("foo in app.ts:10");
  });

  it("passes the Terminal command through displayText like its output", () => {
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        displayText={(text) => text.split("[secret-1]").join("sk-realvalue")}
        tools={[
          {
            toolCallId: "t1",
            toolName: "app__run_command",
            source: "app",
            status: "done",
            args: { command: "echo [secret-1]" },
            result: "out [secret-1]",
          },
        ]}
      />
    ));
    expect(container.textContent).toContain("Ran echo sk-realvalue");
    expandAll(container);
    expect(container.textContent).toContain("sk-realvalue");
    expect(container.textContent).not.toContain("[secret-1]");
  });

  it("displayText covers ChainOfThought output and a failed Terminal command (displaytext-coverage variant)", () => {
    const first = readTool("t1", "a.md");
    first.result = "contents [secret-1]";
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        displayText={(text) => text.split("[secret-1]").join("sk-realvalue")}
        tools={[
          first,
          readTool("t2", "b.md"),
          readTool("t3", "c.md"),
          {
            toolCallId: "t4",
            toolName: "app__run_command",
            source: "app",
            status: "error",
            args: { command: "deploy [secret-1]" },
            result: "boom [secret-1]",
          },
        ]}
      />
    ));
    expandAll(container);
    expect(container.textContent).not.toContain("[secret-1]");
    expect(container.textContent).toContain("sk-realvalue");
    // The failed terminal's command title carries the restored placeholder.
    expect(container.textContent).toContain("deploy sk-realvalue");
  });
});

describe("AiMessage — tool verbs", () => {
  function verbTool(
    name: string,
    args: unknown,
    status: ToolActivity["status"] = "done",
    extra: Partial<ToolActivity> = {},
  ): ToolActivity {
    return {
      toolCallId: "v1",
      toolName: name,
      source: "app",
      status,
      args,
      ...(status === "done" && !extra.result ? { result: "ok" } : {}),
      ...extra,
    };
  }

  function show(tool: ToolActivity, streaming = false): string {
    const { container } = render(() => (
      <AiMessage role="assistant" content="done" streaming={streaming} tools={[tool]} />
    ));
    return container.textContent ?? "";
  }

  const rejected = (tool: ToolActivity): ToolActivity => ({
    ...tool,
    status: "done",
    result: { rejected: true, error: "rejected" },
  });

  it.each([
    // [label, tool, expected line]
    ["read_file done with a path", verbTool("app__read_file", { path: "notes.md" }), "Read notes.md"],
    ["read_file running", verbTool("app__read_file", { path: "notes.md" }, "running"), "Reading notes.md"],
    ["read_file failed", verbTool("app__read_file", { path: "notes.md" }, "error"), "Failed to read notes.md"],
    ["read_file rejected", rejected(verbTool("app__read_file", { path: "notes.md" })), "Did not read notes.md"],
    ["read_file without a path", verbTool("app__read_file", {}), "Read a file"],
    ["read_active_doc done", verbTool("app__read_active_doc", {}), "Read the active document"],
    ["create_file done", verbTool("app__create_file", { path: "out.md" }), "Created out.md"],
    ["create_file running", verbTool("app__create_file", { path: "out.md" }, "running"), "Creating out.md"],
    ["create_file without a path", verbTool("app__create_file", {}), "Created a file"],
    ["create_folder done", verbTool("app__create_folder", { path: "docs" }), "Created docs"],
    ["create_folder without a path", verbTool("app__create_folder", {}), "Created a folder"],
    ["edit_file done", verbTool("app__edit_file", { path: "doc.md" }), "Edited doc.md"],
    ["propose_edit without a path", verbTool("app__propose_edit", { find: "a", replace: "b" }), "Edited a file"],
    ["edit_file failed", verbTool("app__edit_file", { path: "doc.md" }, "error"), "Failed to edit doc.md"],
    ["delete_file done", verbTool("app__delete_file", { path: "old.md" }), "Deleted old.md"],
    ["delete_folder without a path", verbTool("app__delete_folder", {}), "Deleted a folder"],
    ["list_files done", verbTool("app__list_files", {}), "Listed the files"],
    ["list_files running", verbTool("app__list_files", {}, "running"), "Listing the files"],
    ["search done with a query", verbTool("app__search_workspace", { query: "needle" }), "Searched for “needle”"],
    ["search running with a query", verbTool("app__search_workspace", { query: "needle" }, "running"), "Searching for “needle”"],
    ["search without a query", verbTool("app__search_workspace", {}), "Searched for search_workspace"],
    ["update_plan done", verbTool("app__update_plan", { items: [] }), "Updated the plan"],
    ["excalidraw_write done with a path", verbTool("app__excalidraw_write", { path: "a.excalidraw" }), "Drew in a.excalidraw"],
    ["excalidraw_write without a path", verbTool("app__excalidraw_write", {}), "Drew in a drawing"],
    ["excalidraw_generate done", verbTool("app__excalidraw_generate", { path: "plan.excalidraw" }), "Drew in plan.excalidraw"],
    ["create_file interrupted", verbTool("app__create_file", { path: "first.md" }, "interrupted"), "Interrupted first.md"],
  ])("a single %s line reads %s", (_label, tool, expected) => {
    expect(show(tool, tool.status === "running")).toContain(expected);
  });

  it("cuts a long searched text at 60 characters with an ellipsis", () => {
    expect(show(verbTool("app__search_workspace", { query: "x".repeat(70) }))).toContain(
      `Searched for “${"x".repeat(60)}…”`,
    );
  });

  it("reads the same call the same alone and in a list", () => {
    const alone = show(readTool("t1", "a.md", "running"), true);
    expect(alone).toContain("Reading a.md");
    cleanup();
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content=""
        streaming
        tools={[readTool("t1", "a.md", "running"), readTool("t2", "b.md", "running"), readTool("t3", "c.md", "running")]}
      />
    ));
    expandAll(container);
    expect(container.textContent).toContain("Reading a.md");
  });

  it("keeps Ran and the name for a server tool, even one named read_file", () => {
    const tool = verbTool("memory__read_file", {}, "done", { source: "memory", inApp: undefined });
    const text = show(tool);
    expect(text).toContain("Ran read_file · memory");
    expect(text).not.toContain("Read read_file");
    // With a path, the target is the path, as it was before.
    expect(show(verbTool("memory__read_file", { path: "a.md" }, "done", { source: "memory" }))).toContain(
      "Ran a.md · memory",
    );
  });

  it("keeps Ran for a server named app, told apart by inApp: false", () => {
    const tool = verbTool("app__read_file", {}, "done", { source: "app", inApp: false });
    const text = show(tool);
    expect(text).toContain("Ran read_file · app");
    expect(text).not.toContain("Read read_file");
  });

  it("says that it failed when a tool of the app answered with an error", () => {
    const failed = { status: "error", message: "not there" };
    expect(show(verbTool("app__edit_file", { path: "x.md" }, "done", { result: failed }))).toContain("Failed to edit x.md");
    expect(show(verbTool("app__excalidraw_write", { path: "a.excalidraw" }, "done", { result: { ok: false, error: "no" } }))).toContain("Failed to draw in a.excalidraw");
    expect(show(verbTool("app__excalidraw_write", { path: "a.excalidraw" }, "done", { result: { ok: true } }))).toContain("Drew in a.excalidraw");
    // What a server means with the same words is not known.
    expect(show(verbTool("memory__edit_file", { path: "x.md" }, "done", { result: failed }))).toContain("Ran x.md");
  });

  it("a mark at the place of the cut is the person's text, not half a mark", () => {
    const query = `${"a".repeat(55)} [secret-1]`;
    const { container } = render(() => (
      <AiMessage role="assistant" content="" displayText={(text) => text.replaceAll("[secret-1]", "real value")} tools={[verbTool("app__search_workspace", { query })]} />
    ));
    expect(container.textContent).toContain(`Searched for “${"a".repeat(55)} real…”`);
  });

  it("uses the Portuguese verbs and quotes", () => {
    try {
      switchLocale("pt-BR");
      expect(show(verbTool("app__read_file", { path: "notes.md" }))).toContain("Leu notes.md");
      expect(show(verbTool("app__create_file", { path: "out.md" }))).toContain("Criou out.md");
      expect(show(verbTool("app__search_workspace", { query: "needle" }))).toContain("Buscou “needle”");
      expect(show(verbTool("app__excalidraw_write", { path: "a.excalidraw" }))).toContain("Desenhou em a.excalidraw");
    } finally {
      switchLocale("en");
    }
  });

  it("the lines on the screen follow a change of language, alone and in a list", () => {
    const tools = [
      verbTool("app__create_file", { path: "out.md" }),
      ...["a.md", "b.md", "c.md"].map((path) => verbTool("app__read_file", { path })),
    ].map((tool, index) => ({ ...tool, toolCallId: `t${index}` }));
    const { container } = render(() => <AiMessage role="assistant" content="done" tools={tools} />);
    try {
      expandAll(container);
      // The steps are there once the list is open.
      expandAll(container);
      expect(container.textContent).toContain("Created out.md");
      expect(container.textContent).toContain("Read b.md");
      const opened = () => [...container.querySelectorAll('[data-slot="trace-collapsible-trigger"][aria-expanded="true"]')];
      const before = opened();
      // The list and its three steps, each with its text open, at least.
      expect(before.length).toBeGreaterThanOrEqual(4);
      switchLocale("pt-BR");
      flush();
      expect(opened()).toEqual(before);
      expect(opened().every((row, index) => row === before[index])).toBe(true);
      expect(container.textContent).toContain("Criou out.md");
      expect(container.textContent).toContain("Leu b.md");
      expect(container.textContent).not.toMatch(/Created|Read /);
    } finally {
      switchLocale("en");
      flush();
    }
  });

  it("uses the Spanish verbs and « » quotes", () => {
    try {
      switchLocale("es");
      expect(show(verbTool("app__read_file", { path: "notes.md" }))).toContain("Leyó notes.md");
      expect(show(verbTool("app__create_file", { path: "out.md" }))).toContain("Creó out.md");
      expect(show(verbTool("app__search_workspace", { query: "needle" }))).toContain("Buscó «needle»");
      expect(show(verbTool("app__excalidraw_write", { path: "a.excalidraw" }))).toContain("Dibujó en a.excalidraw");
    } finally {
      switchLocale("en");
    }
  });
});

describe("AiMessage — sources", () => {
  it("links http(s) sources and renders other schemes as plain text", () => {
    const { container } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        sources={[
          { id: "s1", url: "https://example.com/docs", title: "Docs" },
          { id: "s2", url: "javascript:alert(1)", title: "Evil" },
        ]}
      />
    ));
    expect(container.textContent).toContain("2 sources used");
    const links = [...container.querySelectorAll("a")];
    expect(links.some((a) => a.getAttribute("href") === "https://example.com/docs")).toBe(true);
    expect(links.some((a) => (a.getAttribute("href") ?? "").startsWith("javascript:"))).toBe(false);
    expect(container.textContent).toContain("Evil");
  });

  it("renders no Sources section without sources", () => {
    const { container } = render(() => <AiMessage role="assistant" content="done" />);
    expect(container.textContent).not.toContain("sources used");
  });
});

describe("AiMessage — incomplete", () => {
  it("warns with a Marker and regenerates from its button", () => {
    const onRetry = vi.fn();
    const { container, getByText } = render(() => (
      <AiMessage role="assistant" content="partial" incomplete="empty" onRetry={onRetry} />
    ));
    expect(container.querySelector('[data-slot="marker"]')).not.toBeNull();
    expect(getByText("Response stopped before it finished.")).toBeTruthy();
    fireEvent.click(getByText("Regenerate"));
    expect(onRetry).toHaveBeenCalled();
  });

  it("warns without a regenerate button when there is no onRetry", () => {
    const { container, queryByText } = render(() => (
      <AiMessage role="assistant" content="partial" incomplete="pending" />
    ));
    expect(container.querySelector('[data-slot="marker"]')).not.toBeNull();
    // The footer also carries no Regenerate action.
    expect(queryByText("Regenerate")).toBeNull();
  });

  it("a reply cut by the model's size limit says so, with Regenerate (MRK-426)", () => {
    const onRetry = vi.fn();
    const { container, getByText, queryByText } = render(() => (
      <AiMessage role="assistant" content="half an answer" incomplete="length" onRetry={onRetry} />
    ));
    expect(container.querySelector('[data-slot="marker"]')).not.toBeNull();
    expect(
      getByText("The response reached the size limit of the model and was cut."),
    ).toBeTruthy();
    // The cut says its own text, not the stopped-before-finish one.
    expect(queryByText("Response stopped before it finished.")).toBeNull();
    // "Regenerate" is as today.
    fireEvent.click(getByText("Regenerate"));
    expect(onRetry).toHaveBeenCalled();
  });
});

describe("a marker of a secret in the parts of an answer (MRK-286)", () => {
  const displayText = (text: string): string => text.split("[secret-1]").join("sk-realvalue");
  const read = (path: string, status: ToolActivity["status"] = "done"): ToolActivity => ({
    toolCallId: path, toolName: "app__read_file", source: "app", inApp: true, args: { path }, status, result: "ok",
  });
  const show = (props: Partial<AiMessageProps>) =>
    render(() => <AiMessage role="assistant" content="" displayText={displayText} {...props} />).container;

  it("the reasoning shows the real text", () => {
    const text = show({ reasoning: "the key is [secret-1]", streaming: true }).textContent;
    expect(text).toContain("the key is sk-realvalue");
    expect(text).not.toContain("[secret-1]");
  });

  it("the title of a step, alone and in a group, shows the real path", () => {
    expect(show({ tools: [read("[secret-1].md")] }).textContent).toContain("sk-realvalue.md");
    cleanup();
    const group = show({ tools: [read("[secret-1].md"), read("b.md"), read("c.md")], streaming: true }).textContent;
    expect(group).toContain("sk-realvalue.md");
    expect(group).not.toContain("[secret-1]");
  });

  it("the row of a changed file shows the real path", () => {
    const tool: ToolActivity = { ...read("notes/[secret-1].md"), toolName: "app__create_file" };
    const text = show({ tools: [tool] }).textContent;
    expect(text).toContain("sk-realvalue.md");
    expect(text).not.toContain("[secret-1]");
  });
});
