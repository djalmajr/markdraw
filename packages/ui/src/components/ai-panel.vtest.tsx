import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createRoot, createSignal, flush, OBSERVE } from "solid-js";
import { attribution } from "solid-js/attribution";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createMockProvider } from "@markdraw/ai/mock-provider.ts";
import type { SlashCommandDef } from "@markdraw/ai/slash-commands.ts";
import type { AIMessage, AIProvider } from "@markdraw/ai/types.ts";
import { createAiChatStore, type AiChatStore } from "../composables/create-ai-chat-store.ts";
import { createAppState, type ThemeMode } from "../composables/create-app-state.ts";
import {
  getAiDraftRegistry,
  resetAiDraftRegistry,
} from "../composables/create-ai-drafts.ts";
import {
  buildContextPreamble,
  type AiContextItem,
} from "../composables/ai-context.ts";
import { AiPanel, type AiMentionEntry, type AiSkillEntry } from "./ai-panel.tsx";
import { AiMessage } from "./ai-message.tsx";

// Spy on the props the panel hands each AiMessage/AiPlan (the wrapper still
// renders the real component): the panel's data wiring is asserted through
// these captured props, not through AiMessage's own markup.
type CapturedProps = Record<string, unknown>;
const messagePropsSpy = vi.hoisted(() => ({ instances: [] as CapturedProps[] }));
const planPropsSpy = vi.hoisted(() => ({ instances: [] as CapturedProps[] }));
vi.mock("./ai-message.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ai-message.tsx")>();
  const AiMessageSpy = (props: CapturedProps) => {
    messagePropsSpy.instances.push(props);
    return actual.AiMessage(props as never);
  };
  return { ...actual, AiMessage: AiMessageSpy };
});
// Fake MessageScroller controllers: records every controller the panel
// creates and delegates to the real ScrollArea API once the primitive
// attaches (happy-dom has no layout, so the delegated scroll is inert;
// the recorded scrollToEnd calls are the proof that a send scrolls).
type FakeScrollerController = {
  scrollToEnd: ReturnType<typeof vi.fn>;
  scrollToStart: ReturnType<typeof vi.fn>;
  isAtEnd: () => boolean;
  isAtStart: () => boolean;
  isSticking: () => boolean;
};
const scrollerSpy = vi.hoisted(() => ({ controllers: [] as unknown[] }));
vi.mock("./ui/message-scroller.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ui/message-scroller.tsx")>();
  return {
    ...actual,
    createMessageScrollerController: () => {
      let api: Record<string, (...args: never[]) => unknown> | undefined;
      const controller = {
        scrollToEnd: vi.fn((options?: unknown) =>
          (api?.scrollToEnd as ((o?: unknown) => void) | undefined)?.(options),
        ),
        scrollToStart: vi.fn((options?: unknown) =>
          (api?.scrollToStart as ((o?: unknown) => void) | undefined)?.(options),
        ),
        isAtEnd: () => (api?.isAtEnd as (() => boolean) | undefined)?.() ?? true,
        isAtStart: () => (api?.isAtStart as (() => boolean) | undefined)?.() ?? true,
        isSticking: () => (api?.isSticking as (() => boolean) | undefined)?.() ?? false,
        subscribe: (listener: () => void) =>
          (api?.subscribe as ((l: () => void) => (() => void)) | undefined)?.(listener) ?? (() => {}),
        [Symbol.for("ui-sdk.controller.attach")]: (attached: never) => {
          api = attached as Record<string, (...args: never[]) => unknown>;
        },
        [Symbol.for("ui-sdk.controller.detach")]: (attached: never) => {
          if (api === (attached as unknown)) api = undefined;
        },
      };
      Object.defineProperty(controller, Symbol.for("ui-sdk.controller.attached"), {
        get: () => api !== undefined,
      });
      scrollerSpy.controllers.push(controller);
      return controller as never;
    },
  };
});
vi.mock("./ai-plan.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ai-plan.tsx")>();
  const AiPlanSpy = (props: CapturedProps) => {
    planPropsSpy.instances.push(props);
    return actual.AiPlan(props as never);
  };
  return { ...actual, AiPlan: AiPlanSpy };
});

afterEach(cleanup);
// The draft registry is a module-level singleton (created by createAppState,
// read by AiPanel): reset it between tests so each render starts bare or with
// exactly what ITS test installed.
beforeEach(() => resetAiDraftRegistry());

// Solid 2 commits signal writes on the next flush. Firing an event is the test
// equivalent of a user interaction: dispatch it, then drain the reactive writes
// before asserting on the DOM (the same boundary the renderer uses).
const fire = new Proxy(fireEvent, {
  get(target, prop) {
    const handler = Reflect.get(target, prop);
    if (typeof handler !== "function") return handler;
    return (...args: unknown[]) => {
      const result = (handler as (...args: unknown[]) => unknown).apply(target, args);
      flush();
      return result;
    };
  },
});

/** The host half of the attached items, for a panel without an app state: the
 *  list of the conversation of `store`, in the registry the panel reads. */
function listHost(store: () => AiChatStore) {
  const registry = getAiDraftRegistry();
  return {
    items: () => registry.items(store().sessionId),
    land: (item: AiContextItem) => registry.addItem(store().sessionId, item),
    remove: (id: string) => registry.removeItem(store().sessionId, id),
  };
}

/** The host half of the inline-reference contract as AppShell wires it: the
 *  real app state's registry + pending slot, driven through the same
 *  `requestAiInlineReference` the ⌘I handler and the chips call. */
function inlineReferenceState(provider?: AIProvider) {
  const deps = {
    applyTheme: vi.fn(),
    convertAdoc: vi.fn(async () => ({ html: "", frontmatter: null })),
    convertMarkdown: vi.fn(async () => ({ html: "", frontmatter: null })),
    getStoredTheme: vi.fn<() => ThemeMode>(() => "system" as ThemeMode),
    ...(provider ? { createAIProvider: () => provider } : {}),
  };
  const { state, dispose } = createRoot((dispose) => ({
    state: createAppState(deps),
    dispose,
  }));
  flush();
  onTestFinished(dispose);
  return state;
}

function readyStore(reply = "hello there") {
  return createAiChatStore({
    getProvider: () => createMockProvider({ reply: () => reply, chunkDelayMs: 0 }),
  });
}

describe("AiPanel", () => {
  it("keeps a per-chat draft across a session change without reading inlineRefs in the effect callback", () => {
    const warn = vi.spyOn(console, "warn");
    const error = vi.spyOn(console, "error");
    try {
      const [store, setStore] = createSignal(readyStore());
      const first = store();
      const { container } = render(() => <AiPanel store={store()} providerLabel="Mock" />);
      const textarea = container.querySelector("textarea")!;
      textarea.value = "draft";
      fire.input(textarea);
      setStore(readyStore());
      flush();
      // MRK-104: the incoming (fresh) session starts empty — the outgoing
      // draft was PARKED under its store, not dropped.
      expect(textarea.value).toBe("");
      // Returning to the first session restores its draft.
      setStore(first);
      flush();
      expect(textarea.value).toBe("draft");
      expect(warn.mock.calls.flat().join(" ")).not.toMatch(/STRICT_READ_UNTRACKED[^\n]*inlineRefs/);
      expect(error.mock.calls.flat().join(" ")).not.toMatch(/PRIMITIVE_|REACTIVE_WRITE/);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("keeps each chat's own draft: two sessions never see each other's text", () => {
    const [store, setStore] = createSignal(readyStore());
    const first = store();
    const second = readyStore();
    const { container } = render(() => <AiPanel store={store()} providerLabel="Mock" />);
    const textarea = container.querySelector("textarea")!;
    textarea.value = "first chat draft";
    fire.input(textarea);
    setStore(second);
    flush();
    expect(textarea.value).toBe("");
    textarea.value = "second chat draft";
    fire.input(textarea);
    setStore(first);
    flush();
    expect(textarea.value).toBe("first chat draft");
    setStore(second);
    flush();
    expect(textarea.value).toBe("second chat draft");
  });

  it("an in-progress edit stays with its chat: the other chat has none, and it is back on return (MRK-238)", () => {
    const [store, setStore] = createSignal(
      createAiChatStore({
        getProvider: () => createMockProvider({ reply: () => "x", chunkDelayMs: 0 }),
        initialMessages: [
          { role: "user", content: "q1" },
          { role: "assistant", content: "a1" },
        ],
      }),
    );
    const first = store();
    const { baseElement } = render(() => <AiPanel store={store()} providerLabel="Mock" />);
    const ta = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    fire.click(baseElement.querySelector('[aria-label="Edit and resend"]')!);
    expect(baseElement.querySelector(".ai-editing-bar")).not.toBeNull();
    expect(ta.value).toBe("q1");
    setStore(readyStore());
    flush();
    // The edit belongs to the first chat: the second one shows nothing of it.
    expect(baseElement.querySelector(".ai-editing-bar")).toBeNull();
    const fresh = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    expect(fresh.value).toBe("");
    setStore(first);
    flush();
    const back = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    expect(back.value).toBe("q1");
    expect(baseElement.querySelector(".ai-editing-bar")).not.toBeNull();
    // It is an edit, not a draft: its × leaves nothing behind.
    fire.click(baseElement.querySelector(".ai-editing-bar button")!);
    expect(back.value).toBe("");
  });
  it("shows the empty state with no messages and no provider", () => {
    const store = createAiChatStore({ getProvider: () => null });
    const onOpenSettings = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel store={store} providerLabel={null} onOpenSettings={onOpenSettings} />
    ));
    expect(baseElement.querySelector('[data-slot="empty"]')).not.toBeNull();
    expect(baseElement.querySelector(".ai-message")).toBeNull();
    // No-provider variant: the Settings CTA stays, and no suggestions render.
    fire.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Summarize this document" })).toBeNull();
    // no provider/model yet → the model-picker pill shows the placeholder
    expect(baseElement.querySelector(".ai-mp-trigger")?.textContent).toContain("Select…");
  });

  // happy-dom has no layout, so the studio "stick to end" following is not
  // measurable here (the SDK measures at-end with zero metrics, exactly as in
  // ui/message-scroller.vtest.tsx). What is provable here: the conversation
  // renders inside MessageScroller under the style-mira root, and the
  // scroll-to-end button exists, labelled, inert while at the end.
  it("renders the conversation in a MessageScroller under style-mira, with an inert scroll-to-end button at the end", async () => {
    const store = readyStore("answer");
    const { baseElement } = render(() => <AiPanel store={store} providerLabel="Mock" />);
    expect(baseElement.querySelector(".ai-panel")!.classList.contains("style-mira")).toBe(true);
    expect(baseElement.querySelector('[data-slot="scroll-area"]')).not.toBeNull();
    expect(baseElement.querySelector('[data-slot="scroll-area-viewport"]')).not.toBeNull();
    expect(baseElement.querySelector('[data-slot="scroll-area-content"]')).not.toBeNull();
    const button = screen.getByRole("button", { name: /scroll to bottom|ir para o fim|ir al final/i });
    expect(button.getAttribute("data-slot")).toBe("message-scroller-button");
    expect(button.hasAttribute("data-visible")).toBe(false);
    expect(button.hasAttribute("inert")).toBe(true);

    await store.sendMessage("first");
    await waitFor(() => expect(store.messages()).toHaveLength(2));
    expect(baseElement.textContent).toContain("answer");
  });

  it("scrolls to the end on send, edit-and-resend and regenerate, but not while typing", async () => {
    scrollerSpy.controllers.length = 0;
    const store = createAiChatStore({
      getProvider: () => createMockProvider({ reply: () => "reply", chunkDelayMs: 0 }),
      initialMessages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
      ],
    });
    const { baseElement } = render(() => <AiPanel store={store} providerLabel="Mock" />);
    const controller = scrollerSpy.controllers.at(-1) as FakeScrollerController;
    expect(controller).toBeTruthy();
    const textarea = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    // Typing without sending never scrolls.
    fire.input(textarea, { target: { value: "new question" } });
    expect(controller.scrollToEnd).not.toHaveBeenCalled();
    // Sending from the composer scrolls to the end exactly once.
    fire.keyDown(textarea, { key: "Enter" });
    expect(controller.scrollToEnd).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(store.messages()).toHaveLength(4));
    // Regenerating the last reply scrolls too.
    controller.scrollToEnd.mockClear();
    fire.click(baseElement.querySelector('[aria-label="Regenerate"]')!);
    expect(controller.scrollToEnd).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(store.messages().at(-1)?.content).toBe("reply"));
    // Editing-and-resending a past turn scrolls; merely loading/typing the
    // edit does not.
    controller.scrollToEnd.mockClear();
    fire.click(baseElement.querySelectorAll('[aria-label="Edit and resend"]')[0]!);
    fire.input(textarea, { target: { value: "q1 edited" } });
    expect(controller.scrollToEnd).not.toHaveBeenCalled();
    fire.keyDown(textarea, { key: "Enter" });
    expect(controller.scrollToEnd).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(store.messages().at(-1)?.content).toBe("reply"));
    expect(store.messages().map((m) => m.content)).toEqual(["q1 edited", "reply"]);
  });

  it("leaves the Enter and Escape of an input method to the word, and sends on the next Enter (MRK-245)", async () => {
    const store = readyStore("hello there");
    const { baseElement } = render(() => <AiPanel store={store} providerLabel="Mock" />);
    const textarea = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    fire.input(textarea, { target: { value: "かきかけの質問" } });
    // The Enter that closes a composed word must not send half a text, and
    // the Escape of a candidate window must not take the draft away.
    fire.keyDown(textarea, { key: "Enter", isComposing: true });
    fire.keyDown(textarea, { key: "Process", keyCode: 229 });
    fire.keyDown(textarea, { key: "Escape", isComposing: true });
    flush();
    expect(store.messages()).toHaveLength(0);
    expect(textarea.value).toBe("かきかけの質問");
    fire.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(store.messages()[0]?.content).toBe("かきかけの質問"));
  });

  it("fills the composer from an empty-state suggestion without sending", () => {
    const store = readyStore();
    // MRK-105: one document in context, so the document suggestions render.
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        contextItems={[{ id: "f1", kind: "file", label: "doc.md", content: "x" }]}
        providerLabel="Mock"
      />
    ));
    expect(baseElement.querySelector('[data-slot="empty"]')).not.toBeNull();
    // The row wraps across the panel width instead of overflowing both edges
    // of the centred empty state (happy-dom has no layout; the classes are the proof).
    const group = screen.getByRole("group", { name: "Suggestions" });
    expect(group.className).toContain("w-full");
    expect(group.className).toContain("flex-wrap");
    fire.click(screen.getByRole("button", { name: "Summarize this document" }));
    const textarea = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    expect(textarea.value).toBe("Summarize this document");
    // Filling is not sending: nothing reached the store.
    expect(store.messages()).toHaveLength(0);
    expect(store.streaming()).toBe(false);
  });

  it("appends a suggestion to a non-empty draft on a new line instead of replacing it", async () => {
    const store = readyStore();
    // MRK-105: one document in context, so the document suggestions render.
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        contextItems={[{ id: "f1", kind: "file", label: "doc.md", content: "x" }]}
        providerLabel="Mock"
      />
    ));
    const ta = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    ta.value = "my own question draft";
    fire.input(ta);
    fire.click(screen.getByRole("button", { name: "Outline the main sections" }));
    // MRK-63: the unsent draft survives — the suggestion lands on a new
    // line after it instead of overwriting it.
    expect(ta.value).toBe("my own question draft\nOutline the main sections");
    // Filling is not sending: nothing reached the store.
    expect(store.messages()).toHaveLength(0);
    // The caret ends up at the end of the merged text.
    await waitFor(() => expect(ta.selectionStart).toBe(ta.value.length));
  });

  it("passes completed-turn reasoning/sources/incomplete to each AiMessage and no checkpoint restore to any turn", () => {
    messagePropsSpy.instances.length = 0;
    const store = createAiChatStore({
      getProvider: () => createMockProvider({ reply: () => "x", chunkDelayMs: 0 }),
      initialMessages: [
        { role: "user", content: "q1" },
        {
          role: "assistant",
          content: "a1",
          reasoning: "thinking hard",
          reasoningMs: 1234,
          sources: [{ id: "s1", url: "https://example.com/a", title: "A" }],
          incomplete: "pending",
        },
        { role: "user", content: "q2" },
        { role: "assistant", content: "a2" },
      ],
    });
    render(() => <AiPanel store={store} providerLabel="Mock" />);
    const byContent = (content: string) => messagePropsSpy.instances.find((p) => p.content === content);
    const a1 = byContent("a1")!;
    expect(a1.reasoning).toBe("thinking hard");
    expect(a1.reasoningMs).toBe(1234);
    expect(a1.sources).toEqual([{ id: "s1", url: "https://example.com/a", title: "A" }]);
    expect(a1.incomplete).toBe("pending");
    // The panel no longer offers a checkpoint restore on any turn.
    for (const content of ["q1", "a1", "q2", "a2"]) {
      expect(byContent(content)!.onRestoreCheckpoint).toBeUndefined();
    }
    expect(screen.queryByText("Checkpoint")).toBeNull();
  });

  it("scopes the mira radius tokens, button radius, composer tuck and selectable panel text in the CSS", () => {
    // happy-dom does not apply CSS; the stylesheet text is the proof here
    // (the same fs-read pattern as popover/editor-toolbar tests).
    const readStylesheet = (name: string): string => {
      const path = [
        resolve(process.cwd(), "src/styles", name),
        resolve(process.cwd(), "packages/ui/src/styles", name),
      ].find(existsSync)!;
      return readFileSync(path, "utf8").replace(/\s+/g, " ");
    };
    const aiElementsCss = readStylesheet("ai-elements.css");
    const indexCss = readStylesheet("index.css");
    // Mira tokens live only inside `.style-mira` (the `.style-mira {` opener
    // immediately precedes them in ai-elements.css).
    expect(aiElementsCss).toContain(
      ".style-mira { /* Mira theme radius tokens (solid-ui `global.css` derivations, without the docs preview overrides): the app tokens pin every derivation to the app `--radius` (2px), which would flatten the mira corners to squares. */ --radius: 0.625rem; --radius-sm: calc(var(--radius) - 4px); --radius-md: calc(var(--radius) - 2px); --radius-lg: var(--radius); --radius-xl: calc(var(--radius) + 4px); --radius-2xl: calc(var(--radius) * 1.8);"
    );
    expect(indexCss).toContain(
      '.style-mira [data-slot="button"]:not(.rounded-full) { border-radius: var(--radius-md); }'
    );
    expect(indexCss).toContain(
      ".ai-composer-box { position: relative; z-index: 1; background: hsl(var(--background)); }"
    );
    expect(indexCss).toContain("border-radius: 0 0 var(--radius-md) var(--radius-md);");
    expect(indexCss).toContain(".app .ai-panel .ai-markdown, .app .ai-panel .ai-markdown *, .app .ai-panel [data-slot=\"bubble-content\"], .app .ai-panel [data-slot=\"bubble-content\"] *, .app .ai-panel [data-slot=\"code-block-content\"], .app .ai-panel [data-slot=\"code-block-content\"] *, .app .ai-panel [data-slot=\"trace-collapsible-content-inner\"], .app .ai-panel [data-slot=\"trace-collapsible-content-inner\"] * { -webkit-user-select: text; user-select: text; }");
    // The standard scrollbar properties stay out of engines with
    // ::-webkit-scrollbar: once set there, WebKit draws the native (GTK
    // overlay) bar instead of the thin custom one.
    expect(indexCss).toContain("@supports not selector(::-webkit-scrollbar) { * { scrollbar-width: thin;");
    expect(indexCss).not.toMatch(/(?<!selector\(::-webkit-scrollbar\) \{ )\* \{ scrollbar-width/);
    // The input group draws the only focus ring: its control overrides go
    // through `.cn-input-group` so they outrank the `.cn-input`/`.cn-textarea`
    // focus ring of ai-elements-forms.css, which is imported later.
    const formsCss = readStylesheet("ai-elements-forms.css");
    expect(indexCss.indexOf('"./ai-elements.css"')).toBeLessThan(indexCss.indexOf('"./ai-elements-forms.css"'));
    expect(formsCss).toMatch(/\.cn-textarea \{ @apply [^}]*focus-visible:ring-2/);
    expect(aiElementsCss).toMatch(/\.cn-input-group \.cn-input-group-input \{ @apply [^}]*focus-visible:ring-0/);
    expect(aiElementsCss).toMatch(/\.cn-input-group \.cn-input-group-textarea \{ @apply [^}]*focus-visible:ring-0/);
    expect(aiElementsCss).not.toMatch(/[{}] \.cn-input-group-(input|textarea) \{/);
  });

  it("passes live reasoning, its start time and live sources to the streaming AiMessage (and streaming to AiPlan)", async () => {
    messagePropsSpy.instances.length = 0;
    planPropsSpy.instances.length = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = {
      chat: async function* () {
        yield { type: "reasoning-delta", text: "live thought " };
        yield { type: "source", id: "s1", url: "https://example.com/live", title: "Live" };
        await gate;
        yield { type: "text-delta", text: "answer" };
        yield { type: "done", usage: { inputTokens: 0, outputTokens: 0 } };
      },
      complete: async () => "",
      embed: async () => new Float32Array(),
    } as unknown as AIProvider;
    const store = createAiChatStore({ getProvider: () => provider });
    render(() => (
      <AiPanel store={store} providerLabel="Mock" planItems={[{ done: false, text: "step one" }]} />
    ));
    const sent = store.sendMessage("hi");
    await waitFor(() => {
      const live = messagePropsSpy.instances.find((p) => p.streaming === true);
      expect(live?.reasoning).toBe("live thought ");
      expect(typeof live?.reasoningStartedAt).toBe("number");
      expect(live?.sources).toEqual([{ id: "s1", url: "https://example.com/live", title: "Live" }]);
    });
    expect(planPropsSpy.instances[0]?.streaming).toBe(true);
    release();
    await sent;
    await waitFor(() => expect(store.messages()).toHaveLength(2));
    expect(planPropsSpy.instances[0]?.streaming).toBe(false);
  });

  it("shows the neutral select placeholder (never the provider name) when no model is selected", () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} providerLabel="Ollama" />);
    // No model chosen → a neutral "Select…" placeholder, never the dev/provider name.
    const label = baseElement.querySelector(".ai-mp-trigger")?.textContent;
    expect(label).toContain("Select…");
    expect(label).not.toContain("Ollama");
  });

  it("disables the embedded send button while the composer is empty", () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} providerLabel="Mock" />);
    const btn = screen.getByLabelText("Send") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it("shows the model picker (not the static chip) with the current model label", () => {
    const store = readyStore();
    const onSelectModel = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        modelGroups={[
          {
            id: "p",
            name: "Provider P",
            models: [
              { value: "p/m1", label: "Model 1" },
              { value: "p/m2", label: "Model 2" },
            ],
          },
        ]}
        currentModel="p/m1"
        onSelectModel={onSelectModel}
      />
    ));
    // The static "connected" chip is replaced by the OpenCode-style picker whose
    // trigger pill shows the current model's label.
    const trigger = baseElement.querySelector(".ai-mp-trigger") as HTMLElement;
    expect(trigger).not.toBeNull();
    expect(baseElement.querySelector(".ai-provider-chip")).toBeNull();
    expect(trigger.textContent).toContain("Model 1");
    // Open the popover and confirm the provider group + the other model show.
    fire.click(trigger);
    expect(screen.getByText("Provider P")).not.toBeNull();
    fire.click(screen.getByText("Model 2"));
    expect(onSelectModel).toHaveBeenCalledWith("p/m2");
  });

  it("renders context chips (active file + items) and remove fires the callbacks", () => {
    const store = readyStore();
    const onRemoveContext = vi.fn();
    const onDismissActiveFile = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        activeFileContext={{ label: "doc.md" }}
        contextItems={[{ id: "f1", kind: "file", label: "other.md", content: "x" }]}
        onRemoveContext={onRemoveContext}
        onDismissActiveFile={onDismissActiveFile}
      />
    ));
    const chips = baseElement.querySelectorAll(".ai-context-chip");
    expect(chips).toHaveLength(2);
    // Removing the active-file chip dismisses it (it re-appears on file switch).
    fire.click(baseElement.querySelector(".ai-context-chip-active .ai-context-chip-x") as HTMLElement);
    expect(onDismissActiveFile).toHaveBeenCalledTimes(1);
    // Removing an item chip drops it by id.
    const itemChip = [...chips].find((c) => !c.classList.contains("ai-context-chip-active"))!;
    fire.click(itemChip.querySelector(".ai-context-chip-x") as HTMLElement);
    expect(onRemoveContext).toHaveBeenCalledWith("f1");
  });

  it("shows the @-mention list, filters it by query, and fires onMention on click", () => {
    const store = readyStore();
    const onMention = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        mentionFiles={() => [
          { label: "alpha.md", path: "a/alpha.md", rootId: "r" },
          { label: "beta.md", path: "b/beta.md", rootId: "r" },
        ]}
        onMention={onMention}
      />
    ));
    const ta = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    ta.value = "@al";
    ta.setSelectionRange(3, 3);
    fire.input(ta);
    const items = baseElement.querySelectorAll(".ai-mention-item");
    expect(items).toHaveLength(1); // filtered to "alpha.md"
    expect(items[0]!.textContent).toContain("alpha.md");
    fire.mouseDown(items[0]!);
    expect(onMention).toHaveBeenCalledWith({ label: "alpha.md", path: "a/alpha.md", rootId: "r" });
    // The reference stays INLINE: the typed "@al" is replaced by the literal
    // "@alpha.md " token in the composer text, and the list closes.
    expect(ta.value).toBe("@alpha.md ");
    expect(baseElement.querySelectorAll(".ai-mention-item")).toHaveLength(0);
  });

  it("matches the @-mention filter against the row's relative path, not only the label", () => {
    const store = readyStore();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        mentionFiles={() => [
          { label: "alpha.md", path: "docs/alpha.md", rootId: "r" },
          { label: "beta.png", path: "media/beta.png", rootId: "r" },
          { kind: "dir", label: "media/", path: "media", rootId: "r" },
        ]}
      />
    ));
    const ta = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    // A path-shaped query lists the folder AND the file under that path —
    // the label-only filter hid every file whose path hint it named.
    ta.value = "@media/";
    ta.setSelectionRange(7, 7);
    fire.input(ta);
    let names = [...baseElement.querySelectorAll(".ai-mention-name")].map((n) => n.textContent);
    expect(names).toContain("beta.png"); // path "media/beta.png" matches
    expect(names).toContain("media/"); // the folder entry (label match)
    expect(names).not.toContain("alpha.md"); // "docs/alpha.md" does not match
    // The label still matches too (the pre-existing behavior).
    ta.value = "@beta";
    ta.setSelectionRange(5, 5);
    fire.input(ta);
    names = [...baseElement.querySelectorAll(".ai-mention-name")].map((n) => n.textContent);
    expect(names).toEqual(["beta.png"]);
  });

  it("offers folders (and the workspace root itself) in the @-mention list with a trailing slash", () => {
    const store = readyStore();
    const onMention = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        mentionFiles={() => [
          { label: "alpha.md", path: "a/alpha.md", rootId: "r" },
          { kind: "dir", label: "notes/", path: "notes", rootId: "r" },
          // The workspace root itself: path "" attaches the whole-root listing.
          { kind: "dir", label: "wksp/", path: "", rootId: "r" },
        ]}
        onMention={onMention}
      />
    ));
    const ta = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    ta.value = "@no";
    ta.setSelectionRange(3, 3);
    fire.input(ta);
    const items = baseElement.querySelectorAll(".ai-mention-item");
    expect(items).toHaveLength(1); // filtered to the "notes/" dir
    expect(items[0]!.querySelector(".ai-mention-name")?.textContent).toBe("notes/");
    // Selecting a dir fires onMention with the full dir entry (kind included),
    // so the host knows to attach a listing instead of file content. The
    // typed "@no" becomes the inline "@notes/ " token (folder labels already
    // carry the trailing slash).
    fire.mouseDown(items[0]!);
    expect(onMention).toHaveBeenCalledWith({ kind: "dir", label: "notes/", path: "notes", rootId: "r" });
    expect(ta.value).toBe("@notes/ ");
    // The root entry is mentionable too.
    ta.value = "@wk";
    ta.setSelectionRange(3, 3);
    fire.input(ta);
    const rootItems = baseElement.querySelectorAll(".ai-mention-item");
    expect(rootItems).toHaveLength(1);
    fire.mouseDown(rootItems[0]!);
    expect(onMention).toHaveBeenCalledWith({ kind: "dir", label: "wksp/", path: "", rootId: "r" });
  });

  it("renders a folder context chip (a mentioned directory's subtree listing)", () => {
    const store = readyStore();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        contextItems={[{ id: "folder:r:src", kind: "folder", label: "src/", content: "- src/a.md" }]}
      />
    ));
    const chip = baseElement.querySelector(".ai-context-chip");
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain("src/");
  });

  it("renders the context used by a sent user message", () => {
    const store = createAiChatStore({
      getProvider: () => createMockProvider({ reply: () => "", chunkDelayMs: 0 }),
      initialMessages: [
        {
          role: "user",
          content: "crie outro documento aqui",
          context: [
            {
              kind: "folder",
              label: "playwright/",
              path: "output/playwright",
              absolutePath: "/repo/output/playwright",
            },
          ],
        },
      ],
    });
    const { baseElement } = render(() => <AiPanel store={store} providerLabel="Mock" />);
    expect(baseElement.querySelector(".ai-message-context-used")?.textContent).toContain("Context");
    expect(baseElement.querySelector(".ai-message-context-chip")?.textContent).toBe("output/playwright");
    expect(baseElement.querySelector(".ai-message-context-chip")?.getAttribute("title")).toContain(
      "/repo/output/playwright",
    );
  });

  it("opens the context-usage card with an estimated breakdown", async () => {
    const store = readyStore();
    render(() => <AiPanel store={store} providerLabel="Mock" />);
    const trigger = screen.getByRole("button", { name: /context usage/i });
    fire.keyDown(document, { key: "Tab" });
    trigger.focus();
    fire.focus(trigger);
    fire.focusIn(trigger);
    fire.pointerEnter(trigger);
    fire.mouseEnter(trigger);
    flush();
    await waitFor(() => {
      expect(screen.getByText("Conversation")).not.toBeNull();
      expect(screen.getByText("Total (estimated)")).not.toBeNull();
      expect(screen.getByText("System prompt")).not.toBeNull();
    });
  });

  it("refreshes the context base when the card opens by keyboard focus", async () => {
    const tool = (name: string) => ({
      name,
      inputSchema: {},
      execute: async () => null,
    });
    let currentTools = [tool("alpha")];
    const getTools = vi.fn(async () => currentTools);
    const store = createAiChatStore({
      getProvider: () => createMockProvider({ reply: () => "", chunkDelayMs: 0 }),
      getTools,
    });
    render(() => <AiPanel store={store} providerLabel="Mock" />);
    await waitFor(() => {
      expect(getTools.mock.calls.length).toBeGreaterThan(0);
    });
    const callsBefore = getTools.mock.calls.length;
    // An MCP server connects mid-session: the tool set grows after mount.
    currentTools = [tool("alpha"), tool("beta"), tool("gamma")];
    const trigger = screen.getByRole("button", { name: /context usage/i });
    // Keyboard focus ONLY — no pointer/mouse events reach the trigger.
    fire.keyDown(document, { key: "Tab" });
    trigger.focus();
    fire.focus(trigger);
    fire.focusIn(trigger);
    flush();
    await waitFor(() => {
      expect(getTools.mock.calls.length).toBeGreaterThan(callsBefore);
    });
    await waitFor(() => {
      expect(screen.getByText("Tool definitions (3)")).not.toBeNull();
    });
  });

  it("composer textarea drops the inherited min-h-16", () => {
    const store = readyStore();
    const { baseElement } = render(() => (
      <AiPanel store={store} providerLabel="Mock" />
    ));
    const textarea = baseElement.querySelector(".ai-composer-input")!;
    expect(textarea.classList.contains("min-h-0")).toBe(true);
    expect(textarea.classList.contains("min-h-16")).toBe(false);
  });

  it("streams a reply on Enter, consolidates it, and hides the empty state", async () => {
    const store = readyStore("hello there");
    const { baseElement } = render(() => <AiPanel store={store} providerLabel="Mock" />);
    const textarea = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    fire.input(textarea, { target: { value: "hi" } });
    fire.keyDown(textarea, { key: "Enter" });

    await waitFor(() => {
      expect(baseElement.textContent).toContain("hello there");
    });
    expect(baseElement.querySelector('[data-slot="message"][data-align="end"]')).not.toBeNull();
    expect(baseElement.querySelector('[data-slot="message"][data-align="start"]')).not.toBeNull();
    expect(baseElement.querySelector('[data-slot="empty"]')).toBeNull();
    // composer cleared after send
    expect(textarea.value).toBe("");
  });

  it("renders a Tool line (name + source) for a message with tool activity", () => {
    const { baseElement } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[
          {
            toolCallId: "t1",
            toolName: "search_docs",
            source: "memory",
            status: "done",
          },
        ]}
      />
    ));
    expect(baseElement.textContent).toContain("Ran search_docs · memory");
    expect(baseElement.querySelector(".ai-tool-chip")).toBeNull();
  });

  it("a call to a server that is only named \"app\" says where it comes from", async () => {
    const lines = async (inApp?: true) => {
      const store = createAiChatStore({
        getProvider: () => ({
          async *chat() {
            yield { type: "tool-call", toolCallId: "t", toolName: "app__sync", source: "app", inApp, args: {} };
            yield { type: "tool-result", toolCallId: "t", toolName: "app__sync", result: "ok" };
            yield { type: "done" };
          },
          complete: async () => "",
          embed: async () => [],
        }),
      });
      await store.sendMessage("go");
      flush();
      const { baseElement, unmount } = render(() => <AiPanel store={store} />);
      const text = baseElement.querySelector('[data-slot="trace-title"]')!.textContent;
      unmount();
      return text;
    };
    expect(await lines()).toBe("Ran sync · app");
    expect(await lines(true)).toBe("Ran sync");
  });

  it("de-namespaces app tools and hides the redundant 'app' source", () => {
    const { baseElement } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[{ toolCallId: "t1", toolName: "app__read_active_doc", source: "app", status: "done" }]}
      />
    ));
    expect(baseElement.textContent).toContain("Read the active document");
    expect(baseElement.textContent).not.toContain("app__");
    // The "· app" source suffix is hidden for a call without the mark of the app
    // (kept by an older version).
    expect(baseElement.textContent).not.toContain("· app");
  });

  it("renders compact activity targets for file tools", () => {
    const { baseElement } = render(() => (
      <AiMessage
        role="assistant"
        content=""
        streaming
        tools={[
          {
            args: { path: "output/playwright/mermaid-example.md" },
            source: "app",
            status: "running",
            toolCallId: "t1",
            toolName: "app__create_file",
          },
        ]}
      />
    ));

    expect(baseElement.textContent).toContain(
      "Creating output/playwright/mermaid-example.md",
    );
  });

  it("expands a Tool line to show the result, and collapses on re-click", () => {
    const { baseElement } = render(() => (
      <AiMessage
        role="assistant"
        content="done"
        tools={[
          {
            toolCallId: "t1",
            toolName: "fs__list_directory",
            source: "fs",
            status: "done",
            result: "[DIR] diagramas\n[FILE] notes.md",
          },
        ]}
      />
    ));
    const trigger = baseElement.querySelector(
      '[data-slot="trace-collapsible-trigger"]',
    ) as HTMLButtonElement;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(baseElement.textContent).not.toContain("[DIR] diagramas");
    fire.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(baseElement.textContent).toContain("[DIR] diagramas");
    fire.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(baseElement.textContent).not.toContain("[DIR] diagramas");
  });

  it("shows a still-running tool as a running Tool line without args body", () => {
    const { baseElement } = render(() => (
      <AiMessage
        role="assistant"
        content=""
        tools={[
          {
            toolCallId: "t1",
            toolName: "e2e-echo__add",
            source: "e2e-echo",
            status: "running",
            args: { a: 17, b: 25 },
          },
        ]}
      />
    ));
    expect(baseElement.textContent).toContain("Running add · e2e-echo");
    // An input-available Tool line has no output body — args stay unshown
    // until the call settles.
    expect(baseElement.textContent).not.toContain('"a": 17');
  });

  it("intercepts reply links: opens http(s) externally and never navigates the webview", () => {
    const store = createAiChatStore({
      getProvider: () => null,
      initialMessages: [
        { role: "assistant", content: "see [site](https://example.com) and README.md" },
      ],
    });
    const onOpenExternal = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel store={store} providerLabel="Mock" onOpenExternal={onOpenExternal} />
    ));
    // Fuzzy linkify is off — the bare file name must not have become a link.
    const links = [...baseElement.querySelectorAll(".ai-markdown a")];
    expect(links).toHaveLength(1);
    // The click is cancelled (no webview navigation) and routed to the host.
    const notCancelled = fire.click(links[0]!);
    expect(notCancelled).toBe(false);
    expect(onOpenExternal).toHaveBeenCalledWith("https://example.com");
    // The middle button sends no `click`. The right one only opens a menu.
    const auxclick = (button: number) => new MouseEvent("auxclick", { bubbles: true, cancelable: true, button });
    expect(links[0]!.dispatchEvent(auxclick(1))).toBe(false);
    expect(onOpenExternal).toHaveBeenCalledTimes(2);
    links[0]!.dispatchEvent(auxclick(2));
    expect(onOpenExternal).toHaveBeenCalledTimes(2);
  });

  it("opens mailto: links of an answer the same way as a document, and no other scheme", () => {
    const store = createAiChatStore({
      getProvider: () => null,
      initialMessages: [
        { role: "assistant", content: "mail [ana](mailto:ana@example.test) or [phone](tel:+551199999999) or [ftp](ftp://example.test/a)" },
      ],
    });
    const onOpenExternal = vi.fn();
    const onNavigateDocument = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel store={store} providerLabel="Mock" onOpenExternal={onOpenExternal} onNavigateDocument={onNavigateDocument} />
    ));
    const link = (name: string) => [...baseElement.querySelectorAll<HTMLAnchorElement>(".ai-markdown a")]
      .find((one) => one.textContent === name)!;
    expect(fire.click(link("ana"))).toBe(false);
    expect(fire.click(link("phone"))).toBe(false);
    expect(fire.click(link("ftp"))).toBe(false);
    expect(onOpenExternal.mock.calls).toEqual([["mailto:ana@example.test"], ["tel:+551199999999"]]);
    expect(onNavigateDocument.mock.calls).toEqual([]);
  });

  it("routes document links from chat replies through workspace navigation", () => {
    const store = createAiChatStore({
      getProvider: () => null,
      initialMessages: [
        { role: "assistant", content: "see [doc](docs/architecture.adoc:18)" },
      ],
    });
    const onNavigateDocument = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        providerLabel="Mock"
        onNavigateDocument={onNavigateDocument}
      />
    ));

    const link = baseElement.querySelector(".ai-markdown a")!;
    const notCancelled = fire.click(link);
    expect(notCancelled).toBe(false);
    expect(onNavigateDocument).toHaveBeenCalledWith("docs/architecture.adoc", null);
  });

  it("routes absolute document links from chat replies through workspace navigation", () => {
    const store = createAiChatStore({
      getProvider: () => null,
      initialMessages: [
        {
          role: "assistant",
          content: "see [doc](/Users/djalmajr/Developer/djalmajr/markdraw/docs/README.md)",
        },
      ],
    });
    const onNavigateDocument = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        providerLabel="Mock"
        onNavigateDocument={onNavigateDocument}
      />
    ));

    const link = baseElement.querySelector(".ai-markdown a")!;
    fire.click(link);
    expect(onNavigateDocument).toHaveBeenCalledWith(
      "/Users/djalmajr/Developer/djalmajr/markdraw/docs/README.md",
      null,
    );
  });

  // The reply names the file as it is on the disk, in capitals too.
  it.each([
    ["guide.adoc:18", "guide.adoc", null],
    ["GUIDE.ADOC:18", "GUIDE.ADOC", null],
    ["guide.md:18:3", "guide.md", null],
    ["guide.adoc:18#part", "guide.adoc", "part"],
    ["docs/NOTE.MD", "docs/NOTE.MD", null],
    ["PAGE.HTML#part", "PAGE.HTML", "part"],
    ["guide.adoc#100%definido", "guide.adoc", "100%definido"],
    ["guide.adoc#li%C3%A7%C3%A3o", "guide.adoc", "lição"],
  ])("opens %s from a chat reply by its own name", (href, path, fragment) => {
    const store = createAiChatStore({
      getProvider: () => null,
      initialMessages: [{ role: "assistant", content: `see [file](${href})` }],
    });
    const onNavigateDocument = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel store={store} providerLabel="Mock" onNavigateDocument={onNavigateDocument} />
    ));

    fire.click(baseElement.querySelector(".ai-markdown a")!);
    expect(onNavigateDocument.mock.calls).toEqual([[path, fragment]]);
  });

  // The sanitizer already drops some of these: the click must not depend on it.
  it.each(["blob:x.HTML", "blob:guide.md:18", "tauri://localhost/guide.md:1", "C:/guide.MD:3", "javascript:guide.md", "asset:guide.adoc#part"])(
    "a chat reply that links to %s opens nothing",
    (href) => {
      const store = createAiChatStore({
        getProvider: () => null,
        initialMessages: [{ role: "assistant", content: "see [file](guide.md)" }],
      });
      const onNavigateDocument = vi.fn();
      const onOpenExternal = vi.fn();
      const { baseElement } = render(() => (
        <AiPanel store={store} providerLabel="Mock" onNavigateDocument={onNavigateDocument} onOpenExternal={onOpenExternal} />
      ));

      const link = baseElement.querySelector(".ai-markdown a")!;
      link.setAttribute("href", href);
      expect(fire.click(link)).toBe(false);
      expect([onNavigateDocument.mock.calls, onOpenExternal.mock.calls]).toEqual([[], []]);
    },
  );

  it("copies the message content to the clipboard via the hover copy action", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    // jsdom exposes `navigator.clipboard` as a getter-only accessor, so a plain
    // Object.assign throws — redefine the property instead.
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const { baseElement } = render(() => <AiMessage content="copy me" role="assistant" />);
    const btn = baseElement.querySelector('[aria-label="Copy"]') as HTMLButtonElement;
    expect(btn.getAttribute("aria-label")).toBe("Copy");
    fire.click(btn);
    expect(writeText).toHaveBeenCalledWith("copy me");
    // After the write resolves the button shows the transient "copied" state.
    await waitFor(() => {
      expect(btn.getAttribute("aria-label")).toBe("Copied");
    });
  });

  it("renders the waiting indicator for an empty streaming assistant turn", () => {
    const { baseElement } = render(() => <AiMessage content="" role="assistant" streaming />);

    expect(baseElement.querySelector('[data-slot="message"]')).not.toBeNull();
    expect(baseElement.querySelector(".ai-message-waiting")).not.toBeNull();
    expect([
      "Asking the cursor for patience",
      "Warming up the next sentence",
      "Rehearsing a dramatic pause",
      "Organizing imaginary notes",
      "Pretending to look busy",
      "Polishing the dots",
    ]).toContain(baseElement.querySelector(".ai-message-waiting-text")?.textContent);
    expect(baseElement.querySelector(".ai-message-waiting-dots")).not.toBeNull();
    expect(baseElement.querySelector('[aria-label="Copy"]')).toBeNull();
  });

  it("renders assistant markdown and keeps the waiting indicator while streaming text arrives", async () => {
    const { baseElement } = render(() => (
      <AiMessage content="partial answer" role="assistant" streaming />
    ));

    await waitFor(() => {
      expect(baseElement.querySelector(".ai-markdown")?.textContent).toContain("partial");
    });
    expect(baseElement.querySelector(".ai-message-waiting")).not.toBeNull();
    expect(baseElement.querySelector('[aria-label="Copy"]')).toBeNull();
  });

  it("shows retry only on the last assistant message and regenerates on click", async () => {
    const store = createAiChatStore({
      getProvider: () => createMockProvider({ reply: () => "fresh reply", chunkDelayMs: 0 }),
      initialMessages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
        { role: "assistant", content: "a2" },
      ],
    });
    const { baseElement } = render(() => <AiPanel store={store} providerLabel="Mock" />);
    // Every bubble gets a copy action, but only the LAST assistant turn is
    // retryable.
    expect(baseElement.querySelectorAll('[aria-label="Copy"]')).toHaveLength(4);
    const retries = baseElement.querySelectorAll('[aria-label="Regenerate"]');
    expect(retries).toHaveLength(1);
    const bubbles = baseElement.querySelectorAll('[data-slot="message"]');
    expect(bubbles[bubbles.length - 1]!.contains(retries[0]!)).toBe(true);
    // Clicking retry drops "a2" and streams a fresh reply in its place.
    fire.click(retries[0]!);
    await waitFor(() => {
      expect(store.messages().at(-1)).toEqual({ role: "assistant", content: "fresh reply" });
    });
    expect(store.messages()).toHaveLength(4);
    expect(store.messages().filter((t) => t.role === "user")).toHaveLength(2);
  });

  it("clicking a user turn's edit action loads it into the composer and shows the editing bar", () => {
    const store = createAiChatStore({
      getProvider: () => createMockProvider({ reply: () => "x", chunkDelayMs: 0 }),
      initialMessages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
        { role: "assistant", content: "a2" },
      ],
    });
    const { baseElement } = render(() => <AiPanel store={store} providerLabel="Mock" />);
    // Every USER bubble (and only those) offers the edit action.
    const edits = baseElement.querySelectorAll('[aria-label="Edit and resend"]');
    expect(edits).toHaveLength(2);
    fire.click(edits[0]!);
    const textarea = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    expect(textarea.value).toBe("q1");
    expect(baseElement.querySelector(".ai-editing-bar")).not.toBeNull();
  });

  it("submitting while editing calls editAndResend: the history truncates at the edited turn", async () => {
    const store = createAiChatStore({
      getProvider: () => createMockProvider({ reply: () => "edited reply", chunkDelayMs: 0 }),
      initialMessages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
        { role: "assistant", content: "a2" },
      ],
    });
    const { baseElement } = render(() => <AiPanel store={store} providerLabel="Mock" />);
    fire.click(baseElement.querySelectorAll('[aria-label="Edit and resend"]')[0]!);
    const textarea = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    fire.input(textarea, { target: { value: "q1 edited" } });
    fire.keyDown(textarea, { key: "Enter" });
    await waitFor(() => {
      expect(store.messages().at(-1)).toEqual({ role: "assistant", content: "edited reply" });
    });
    // Later turns dropped; the edited turn replaced the original.
    expect(store.messages()).toEqual([
      { role: "user", content: "q1 edited" },
      { role: "assistant", content: "edited reply" },
    ]);
    // The editing state cleared along with the composer.
    expect(baseElement.querySelector(".ai-editing-bar")).toBeNull();
    expect(textarea.value).toBe("");
  });

  it("the editing bar's X and Escape both cancel editing and empty the composer", () => {
    const store = createAiChatStore({
      getProvider: () => createMockProvider({ reply: () => "x", chunkDelayMs: 0 }),
      initialMessages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
      ],
    });
    const { baseElement } = render(() => <AiPanel store={store} providerLabel="Mock" />);
    const edit = baseElement.querySelector('[aria-label="Edit and resend"]') as HTMLElement;
    const textarea = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    // X dismisses.
    fire.click(edit);
    expect(textarea.value).toBe("q1");
    fire.click(baseElement.querySelector(".ai-editing-bar .ai-context-chip-x") as HTMLElement);
    expect(baseElement.querySelector(".ai-editing-bar")).toBeNull();
    expect(textarea.value).toBe("");
    // Escape dismisses too.
    fire.click(edit);
    expect(baseElement.querySelector(".ai-editing-bar")).not.toBeNull();
    fire.keyDown(textarea, { key: "Escape" });
    expect(baseElement.querySelector(".ai-editing-bar")).toBeNull();
    expect(textarea.value).toBe("");
    // History untouched by cancelled edits.
    expect(store.messages()).toHaveLength(2);
  });

  it("renders the usage stats span when an assistant message carries usage", () => {
    const { baseElement } = render(() => (
      <AiMessage content="done" role="assistant" usage={{ inputTokens: 1234, outputTokens: 800 }} />
    ));
    const span = baseElement.querySelector(".ai-msg-usage");
    expect(span).not.toBeNull();
    expect(span?.textContent).toBe("↑1.2k ↓800");
    // The title carries the raw counts.
    expect(span?.getAttribute("title")).toContain("1234");
    expect(span?.getAttribute("title")).toContain("800");
  });

  it("renders no usage span when the message has no usage", () => {
    const { baseElement } = render(() => <AiMessage content="done" role="assistant" />);
    expect(baseElement.querySelector(".ai-msg-usage")).toBeNull();
  });

  it("passes a turn's usage through to the message bubble", () => {
    const store = createAiChatStore({
      getProvider: () => null,
      initialMessages: [
        { role: "user", content: "q" },
        { role: "assistant", content: "a", usage: { inputTokens: 10, outputTokens: 20 } },
      ],
    });
    const { baseElement } = render(() => <AiPanel store={store} providerLabel="Mock" />);
    expect(baseElement.querySelector(".ai-msg-usage")?.textContent).toBe("↑10 ↓20");
  });

  it("hides the Plan/Build/Ask mode picker when onModeChange is absent", () => {
    const store = readyStore();
    render(() => <AiPanel store={store} providerLabel="Mock" />);
    expect(screen.queryByLabelText("Chat mode")).toBeNull();
  });

  it("renders the mode picker showing the active mode, and fires onModeChange on select", () => {
    const store = readyStore();
    const onModeChange = vi.fn();
    render(() => <AiPanel store={store} providerLabel="Mock" mode="plan" onModeChange={onModeChange} />);
    // The pill trigger shows the current mode's label.
    const trigger = screen.getByLabelText("Chat mode");
    expect(trigger.textContent).toContain("Plan");
    // Open the popover and pick Build, with modes ordered alphabetically.
    fire.click(trigger);
    const rows = [...document.querySelectorAll(".ai-mp-popover-compact .ai-mp-row-label")].map(
      (el) => el.textContent,
    );
    expect(rows).toEqual(["Ask", "Build", "Plan"]);
    fire.click(screen.getByText("Build"));
    expect(onModeChange).toHaveBeenCalledWith("build");
  });

  it("renders Ask as the active mode and fires onModeChange when selected", () => {
    const store = readyStore();
    const onModeChange = vi.fn();
    render(() => <AiPanel store={store} providerLabel="Mock" mode="ask" onModeChange={onModeChange} />);
    const trigger = screen.getByLabelText("Chat mode");
    expect(trigger.textContent).toContain("Ask");
    fire.click(trigger);
    fire.click(screen.getByText("Plan"));
    expect(onModeChange).toHaveBeenCalledWith("plan");
  });

  it("displayText transforms the rendered content but the store text stays untouched", async () => {
    // Display-only restore (omp#5): the chat shows real values while the
    // stored transcript keeps the scrubbed placeholders the provider saw.
    const store = createAiChatStore({
      getProvider: () =>
        createMockProvider({ reply: () => "token is [secret-1]", chunkDelayMs: 0 }),
      initialMessages: [
        { role: "user", content: "use [secret-1]" },
        { role: "assistant", content: "noted [secret-1]" },
      ],
    });
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        displayText={(text) => text.split("[secret-1]").join("sk-realvalue")}
        providerLabel="Mock"
      />
    ));
    // History messages render the restored value...
    expect(baseElement.textContent).toContain("noted sk-realvalue");
    expect(baseElement.textContent).not.toContain("secret-1");
    // ...while the store keeps the original placeholder text.
    expect(store.messages()[1]?.content).toBe("noted [secret-1]");
    // A streamed turn is transformed for display too, and consolidates into
    // the store with the original text.
    const ta = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    fire.input(ta, { target: { value: "go" } });
    fire.keyDown(ta, { key: "Enter" });
    await waitFor(() => {
      expect(store.messages().at(-1)).toEqual({ role: "assistant", content: "token is [secret-1]" });
    });
    expect(baseElement.textContent).toContain("token is sk-realvalue");
    expect(baseElement.textContent).not.toContain("secret-1");
  });

  it("expanded Tool output applies displayText (tool titles stay raw)", () => {
    // Tool args/results carry the placeholders the provider saw — the
    // expanded terminal block must show the restored values too.
    const store = createAiChatStore({
      getProvider: () => null,
      initialMessages: [
        {
          content: "done",
          role: "assistant",
          tools: [
            {
              result: "key: [secret-1]",
              status: "done",
              toolCallId: "t1",
              toolName: "app__read_file",
            },
          ],
        },
      ],
    });
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        displayText={(text) => text.split("[secret-1]").join("sk-realvalue")}
        providerLabel="Mock"
      />
    ));
    expect(baseElement.textContent).toContain("Read a file");
    const trigger = baseElement.querySelector(
      '[data-slot="trace-collapsible-trigger"]',
    ) as HTMLButtonElement;
    fire.click(trigger);
    expect(baseElement.textContent).toContain("key: sk-realvalue");
    expect(baseElement.textContent).not.toContain("[secret-1]");
  });
});

describe("AiPanel — @-mention workspace roots", () => {
  const ROOT: AiMentionEntry = { kind: "dir", label: "wksp/", path: "", rootId: "r1" };

  /** N files plus the root — appended LAST, mirroring app-shell's list, so
   *  these tests prove the popover reorders roots to the top. */
  function mentionEntries(fileCount: number): AiMentionEntry[] {
    const files: AiMentionEntry[] = Array.from({ length: fileCount }, (_, n) => ({
      kind: "file",
      label: `file-${n}.md`,
      path: `docs/file-${n}.md`,
      rootId: "r1",
    }));
    return [...files, ROOT];
  }

  function typeMention(baseElement: HTMLElement, value: string): HTMLTextAreaElement {
    const ta = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    ta.value = value;
    ta.setSelectionRange(value.length, value.length);
    fire.input(ta);
    return ta;
  }

  it("pins the root above the files on '@' even when files fill the 50-file cap", () => {
    const store = readyStore();
    const { baseElement } = render(() => (
      <AiPanel store={store} mentionFiles={() => mentionEntries(55)} />
    ));
    typeMention(baseElement, "@");
    const items = baseElement.querySelectorAll(".ai-mention-item");
    // 1 pinned root + the 50-file cap — the root is NOT subject to the cap.
    expect(items).toHaveLength(51);
    expect(items[0]!.classList.contains("ai-mention-root")).toBe(true);
    expect(items[0]!.querySelector(".ai-mention-name")?.textContent).toBe("wksp/");
    // Only the root row carries the workspace badge.
    expect(items[0]!.querySelector(".ai-mention-root-badge")?.textContent).toBe("workspace");
    expect(baseElement.querySelectorAll(".ai-mention-root-badge")).toHaveLength(1);
    // The 5 files behind the cap are announced by a line that is no option.
    const more = baseElement.querySelector(".ai-mention-more");
    expect(more?.textContent).toBe("5 more. Type to narrow the list.");
    expect(more?.getAttribute("role")).toBe("status");
    expect(more?.tagName).toBe("DIV");
  });

  it("shows up to 50 files and no overflow line at exactly 50", () => {
    const store = readyStore();
    const { baseElement } = render(() => (
      <AiPanel store={store} mentionFiles={() => mentionEntries(50)} />
    ));
    typeMention(baseElement, "@");
    expect(baseElement.querySelectorAll(".ai-mention-item")).toHaveLength(51);
    expect(baseElement.querySelector(".ai-mention-more")).toBeNull();
  });

  it("counts the folders in the limit, and keeps the row of the keyboard in view", () => {
    const scrolled: (string | null | undefined)[] = [];
    const spy = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      scrolled.push(this.querySelector(".ai-mention-name")?.textContent);
    });
    try {
      const { baseElement } = render(() => (
        <AiPanel
          store={readyStore()}
          mentionFiles={() => [...mentionEntries(55), { kind: "dir", label: "zzz/", path: "zzz", rootId: "r1" }]}
        />
      ));
      const active = () => baseElement.querySelector(".ai-mention-item-active .ai-mention-name")?.textContent;
      const ta = typeMention(baseElement, "@");
      expect(baseElement.querySelector(".ai-mention-more")?.textContent).toBe("6 more. Type to narrow the list.");
      fire.keyDown(ta, { key: "ArrowDown" });
      expect(active()).toBe("file-0.md");
      expect(scrolled.at(-1)).toBe("file-0.md");

      // The list goes under a mouse that is still: the row of the keyboard stays.
      const row = baseElement.querySelectorAll(".ai-mention-item")[5]!;
      fire.mouseEnter(row);
      fire.mouseMove(row);
      expect(active()).toBe("file-0.md");
      fire.mouseMove(row, { movementY: 2 });
      expect(active()).toBe("file-4.md");

      // Other words, and the first row is the one of the keyboard again.
      typeMention(baseElement, "@zzz");
      expect(baseElement.querySelector(".ai-mention-more")).toBeNull();
      expect(scrolled.at(-1)).toBe("zzz/");
    } finally {
      spy.mockRestore();
    }
  });

  it("hides roots that don't match a file-only query", () => {
    const store = readyStore();
    const { baseElement } = render(() => (
      <AiPanel store={store} mentionFiles={() => mentionEntries(3)} />
    ));
    typeMention(baseElement, "@file-1");
    const items = baseElement.querySelectorAll(".ai-mention-item");
    expect(items).toHaveLength(1);
    expect(items[0]!.classList.contains("ai-mention-root")).toBe(false);
    expect(baseElement.querySelectorAll(".ai-mention-root")).toHaveLength(0);
  });

  it("renders the dim rootLabel hint on entries that carry one", () => {
    const store = readyStore();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        mentionFiles={() => [
          { kind: "file", label: "alpha.md", path: "a/alpha.md", rootId: "r1", rootLabel: "wksp" },
          ROOT,
        ]}
      />
    ));
    typeMention(baseElement, "@al");
    const items = baseElement.querySelectorAll(".ai-mention-item");
    expect(items).toHaveLength(1);
    expect(items[0]!.querySelector(".ai-mention-root-hint")?.textContent).toBe("wksp");
    // The root entry itself carries no rootLabel — no hint on its row.
    typeMention(baseElement, "@");
    expect(baseElement.querySelector(".ai-mention-root .ai-mention-root-hint")).toBeNull();
  });

  it("Enter on index 0 inserts the pinned root mention", () => {
    const store = readyStore();
    const onMention = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel store={store} mentionFiles={() => mentionEntries(12)} onMention={onMention} />
    ));
    const ta = typeMention(baseElement, "@");
    fire.keyDown(ta, { key: "Enter" });
    expect(onMention).toHaveBeenCalledWith(ROOT);
    // The "@" becomes the inline root token, the list closes, nothing was sent.
    expect(ta.value).toBe("@wksp/ ");
    expect(baseElement.querySelectorAll(".ai-mention-item")).toHaveLength(0);
    expect(store.messages()).toHaveLength(0);
  });
});

describe("AiPanel — inline @-mention tokens (Cursor-style)", () => {
  const FILES: AiMentionEntry[] = [
    { label: "alpha.md", path: "a/alpha.md", rootId: "r" },
    { label: "beta.md", path: "b/beta.md", rootId: "r" },
  ];
  // Items carry path/rootId like the real host's addFileMention — the panel
  // matches and hides mention items by that identity, not by label.
  const ALPHA_ITEM: AiContextItem = {
    content: "ALPHA",
    id: "mention:r:a/alpha.md",
    kind: "file",
    label: "alpha.md",
    path: "a/alpha.md",
    rootId: "r",
  };
  const BETA_ITEM: AiContextItem = {
    content: "BETA",
    id: "mention:r:b/beta.md",
    kind: "file",
    label: "beta.md",
    path: "b/beta.md",
    rootId: "r",
  };
  // The SAME file name in two roots — the label-collision scenario the
  // identity matching exists for.
  const TWIN_FILES: AiMentionEntry[] = [
    { label: "notes.md", path: "a/notes.md", rootId: "r1", rootLabel: "wksp" },
    { label: "notes.md", path: "b/notes.md", rootId: "r2", rootLabel: "docs" },
  ];
  const TWIN_R1_ITEM: AiContextItem = {
    content: "R1",
    id: "mention:r1:a/notes.md",
    kind: "file",
    label: "notes.md",
    path: "a/notes.md",
    rootId: "r1",
  };
  const TWIN_R2_ITEM: AiContextItem = {
    content: "R2",
    id: "mention:r2:b/notes.md",
    kind: "file",
    label: "notes.md",
    path: "b/notes.md",
    rootId: "r2",
  };

  function typeText(baseElement: HTMLElement, value: string, caret?: number): HTMLTextAreaElement {
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    ta.value = value;
    const at = caret ?? value.length;
    ta.setSelectionRange(at, at);
    fire.input(ta);
    return ta;
  }

  function pickMention(baseElement: HTMLElement, index = 0): void {
    fire.mouseDown(baseElement.querySelectorAll(".ai-mention-item")[index]!);
  }

  /** Minimal AiChatStore stub so a test can control the sendMessage promise. */
  function stubStore(over: Partial<AiChatStore> = {}): AiChatStore {
    return {
      cancel: () => {},
      cancelQueued: () => {},
      removeQueuedFile: () => {},
      sendQueued: () => {},
      sentWith: () => undefined,
      followMove: () => {},
      recordedSentWith: () => undefined,
      clear: () => {},
      editAndResend: async () => {},
      error: () => null,
      listTools: async () => [],
      messages: () => [],
      providerReady: () => true,
      queued: () => [],
      reasoningStartedAt: () => null,
      requestSize: () => ({ context: 0, conversation: 0 }),
      restoreCheckpoint: () => {},
      retryLast: async () => {},
      sendMessage: async () => {},
      sessionId: "stub-session",
      streaming: () => false,
      streamingReasoning: () => "",
      streamingSources: () => [],
      streamingText: () => "",
      systemPrompt: () => undefined,
      toolActivity: () => [],
      ...over,
    };
  }

  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  }

  it("selecting a mention inserts '@label ' inline, highlights it, and fires onMention", () => {
    const store = readyStore();
    const onMention = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel store={store} mentionFiles={() => FILES} onMention={onMention} />
    ));
    const ta = typeText(baseElement, "@al");
    pickMention(baseElement);
    expect(onMention).toHaveBeenCalledWith(FILES[0]);
    expect(ta.value).toBe("@alpha.md ");
    // The backdrop renders the tracked token as a pill span.
    expect(baseElement.querySelector(".ai-inline-mention")?.textContent).toBe("@alpha.md");
  });

  it("deleting the token text removes the resolved context item", () => {
    const store = readyStore();
    const onRemoveContext = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        contextItems={[ALPHA_ITEM]}
        mentionFiles={() => FILES}
        onRemoveContext={onRemoveContext}
      />
    ));
    typeText(baseElement, "@al");
    pickMention(baseElement);
    // Breaking the token's literal string (one char deleted) untracks it.
    typeText(baseElement, "@alpha.m ");
    expect(onRemoveContext).toHaveBeenCalledWith("mention:r:a/alpha.md");
    expect(baseElement.querySelector(".ai-inline-mention")).toBeNull();
  });

  it("async orphan: a token deleted before its item lands removes the item on arrival", () => {
    const store = readyStore();
    const { items, land, remove } = listHost(() => store);
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        contextItems={items()}
        mentionFiles={() => FILES}
        onRemoveContext={remove}
      />
    ));
    typeText(baseElement, "@al");
    pickMention(baseElement);
    // The host is still reading the file — no item yet when the token dies.
    typeText(baseElement, "x");
    // The item lands late → it is not attached. The one after it is.
    land(ALPHA_ITEM);
    flush();
    expect(items()).toEqual([]);
    expect(baseElement.querySelectorAll(".ai-context-chip")).toHaveLength(0);
    land(ALPHA_ITEM);
    flush();
    expect(items()).toEqual([ALPHA_ITEM]);
  });

  it("the chips bar hides a tokened item but keeps a tree-added one showing", () => {
    const store = readyStore();
    const { baseElement } = render(() => (
      <AiPanel store={store} contextItems={[ALPHA_ITEM, BETA_ITEM]} mentionFiles={() => FILES} />
    ));
    // Both arrived without tokens (file-tree "Add to chat") — both show.
    expect(baseElement.querySelectorAll(".ai-context-chip")).toHaveLength(2);
    typeText(baseElement, "@al");
    pickMention(baseElement);
    // alpha.md is now represented by its inline token; beta.md keeps its chip.
    const chips = [...baseElement.querySelectorAll(".ai-context-chip")];
    expect(chips).toHaveLength(1);
    expect(chips[0]!.textContent).toContain("beta.md");
  });

  it("a mention whose item had not landed at park time is dropped, and re-resolved on restore", async () => {
    const [store, setStore] = createSignal(readyStore());
    const first = store();
    const { items, remove } = listHost(store);
    const landInFirst = () => getAiDraftRegistry().addItem(first.sessionId, { ...ALPHA_ITEM });
    // The host resolves the mention ASYNC — it has NOT landed when the
    // switch parks the draft (the first onMention call is still reading);
    // the re-resolve on restore (the second call) lands the item.
    let mentionCalls = 0;
    const onMention = vi.fn(() => {
      mentionCalls += 1;
      if (mentionCalls < 2) return;
      landInFirst();
    });
    const { baseElement } = render(() => (
      <AiPanel
        store={store()}
        contextItems={items()}
        mentionFiles={() => FILES}
        onMention={onMention}
        onRemoveContext={remove}
      />
    ));
    typeText(baseElement, "@al");
    pickMention(baseElement);
    expect(items()).toHaveLength(0);
    setStore(readyStore());
    flush();
    // The late arrival leaks neither into the other chat nor into its own,
    // where the draft is parked: the park refused it.
    landInFirst();
    flush();
    expect(items()).toHaveLength(0);
    expect(getAiDraftRegistry().items(first.sessionId)).toHaveLength(0);
    // Back to A: the draft rides back and the token is re-resolved through
    // the host (onMention fires a second time), its item landing again.
    setStore(first);
    flush();
    expect(onMention).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(items()).toHaveLength(1));
    expect(baseElement.querySelector(".ai-inline-mention")?.textContent).toBe("@alpha.md");
  });

  it("submit keeps tokens verbatim, reorders to textual order, and removes the items once the send took them", async () => {
    const send = deferred();
    const sendMessage = vi.fn(() => send.promise);
    const store = stubStore({ sendMessage });
    const onRemoveContext = vi.fn();
    const onReorderContext = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        contextItems={[ALPHA_ITEM, BETA_ITEM]}
        mentionFiles={() => FILES}
        onRemoveContext={onRemoveContext}
        onReorderContext={onReorderContext}
      />
    ));
    // alpha mentioned first, but its token ends up AFTER beta's in the text:
    typeText(baseElement, "@al");
    pickMention(baseElement);
    const ta = typeText(baseElement, "@be @alpha.md ", 3);
    pickMention(baseElement);
    expect(ta.value).toBe("@beta.md  @alpha.md ");
    fire.keyDown(ta, { key: "Enter" });
    // Sent text carries the tokens verbatim; the reorder (item IDS in
    // textual order) happened BEFORE the send so the preamble matches.
    expect(sendMessage).toHaveBeenCalledWith("@beta.md  @alpha.md ", {
      draft: expect.objectContaining({ text: "@beta.md  @alpha.md " }),
    });
    expect(onReorderContext).toHaveBeenCalledWith(["mention:r:b/beta.md", "mention:r:a/alpha.md"]);
    expect(onReorderContext.mock.invocationCallOrder[0]!).toBeLessThan(
      sendMessage.mock.invocationCallOrder[0]!,
    );
    // The message has its items: they leave the conversation right after the
    // send took them, not before, and not when the reply ends.
    expect(onRemoveContext.mock.calls.flat().sort()).toEqual([
      "mention:r:a/alpha.md",
      "mention:r:b/beta.md",
    ]);
    expect(onRemoveContext.mock.invocationCallOrder[0]!).toBeGreaterThan(
      sendMessage.mock.invocationCallOrder[0]!,
    );
    send.resolve();
    await send.promise;
    flush();
    expect(onRemoveContext).toHaveBeenCalledTimes(2);
  });

  it("a chat switch with a live token takes its item out of the context and the draft rides back on return (F1)", async () => {
    const [store, setStore] = createSignal(readyStore());
    const first = store();
    const { items, land, remove } = listHost(store);
    land(ALPHA_ITEM);
    const { baseElement } = render(() => (
      <AiPanel
        store={store()}
        contextItems={items()}
        mentionFiles={() => FILES}
        onRemoveContext={remove}
      />
    ));
    typeText(baseElement, "@al");
    pickMention(baseElement);
    const tokened = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!.value;
    expect(tokened).toContain("@alpha.md");
    setStore(readyStore());
    flush();
    // MRK-104 + F1: the switch parks the draft + token TOGETHER and the item
    // LEAVES the global context with them — it cannot surface in the other
    // chat's chips or ride its sends.
    expect(items()).toHaveLength(0);
    expect(getAiDraftRegistry().items(first.sessionId)).toHaveLength(0);
    expect(baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!.value).toBe("");
    setStore(first);
    flush();
    // The draft rides back with its token — pill and all — and the SAME item
    // object re-attaches to the context.
    expect(baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!.value).toBe(tokened);
    expect(baseElement.querySelector(".ai-inline-mention")?.textContent).toBe("@alpha.md");
    expect(items()).toEqual([ALPHA_ITEM]);
  });

  it("a label collision falls back to a path-qualified token for the second entry", () => {
    const store = readyStore();
    const twins: AiMentionEntry[] = [
      { label: "notes.md", path: "a/notes.md", rootId: "r1", rootLabel: "wksp" },
      { label: "notes.md", path: "b/notes.md", rootId: "r2", rootLabel: "docs" },
    ];
    const { baseElement } = render(() => <AiPanel store={store} mentionFiles={() => twins} />);
    typeText(baseElement, "@notes");
    pickMention(baseElement, 0);
    typeText(baseElement, "@notes.md @notes");
    pickMention(baseElement, 1);
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    expect(ta.value).toBe("@notes.md @docs/b/notes.md ");
  });

  it("a steering send takes its mention items with it until the queued turn runs (real store)", async () => {
    // One gated turn per chat() call, capturing the outgoing messages — the
    // test must prove the QUEUED turn has the mention content in its preamble,
    // though the item left the conversation when the message was sent.
    const gates: Array<() => void> = [];
    const outgoing: AIMessage[][] = [];
    const provider: AIProvider = {
      async *chat(messages) {
        outgoing.push([...messages]);
        await new Promise<void>((resolve) => gates.push(resolve));
        yield { type: "text-delta", text: "ok" };
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const store = createAiChatStore({
      getProvider: () => provider,
      getContext: ({ items }) => buildContextPreamble(items),
    });
    const { items, land, remove } = listHost(() => store);
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        contextItems={items()}
        mentionFiles={() => FILES}
        onMention={() => land(BETA_ITEM)}
        onRemoveContext={remove}
      />
    ));
    // Turn 1 streams (its gate stays closed)...
    const ta = typeText(baseElement, "hi");
    fire.keyDown(ta, { key: "Enter" });
    await waitFor(() => expect(gates).toHaveLength(1));
    // ...and a steering send with an @-mention queues while it does.
    typeText(baseElement, "@be");
    pickMention(baseElement);
    fire.keyDown(ta, { key: "Enter" });
    expect(store.queued().map((q) => q.text)).toEqual(["@beta.md"]);
    // The next message would not take the file: it is of the one that waits.
    expect(items()).toEqual([]);
    // Finish turn 1 → the queued turn runs WITH the mention content attached.
    gates[0]!();
    await waitFor(() => expect(gates).toHaveLength(2));
    expect(outgoing[1]!.at(-1)?.content).toContain("BETA");
    gates[1]!();
    await waitFor(() => expect(store.streaming()).toBe(false));
    expect(items()).toEqual([]);
  });

  it("twin labels: deleting one twin's token removes ITS item, not the other twin's", () => {
    const store = readyStore();
    const [items, setItems] = createSignal<AiContextItem[]>([TWIN_R1_ITEM, TWIN_R2_ITEM]);
    const onRemoveContext = vi.fn((id: string) =>
      setItems((prev) => prev.filter((i) => i.id !== id)),
    );
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        contextItems={items()}
        mentionFiles={() => TWIN_FILES}
        onRemoveContext={onRemoveContext}
      />
    ));
    // Mention both: the second twin gets the path-qualified collision token.
    typeText(baseElement, "@notes");
    pickMention(baseElement, 0);
    typeText(baseElement, "@notes.md @notes");
    pickMention(baseElement, 1);
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    expect(ta.value).toBe("@notes.md @docs/b/notes.md ");
    // Both twins tokened — both chips hidden.
    expect(baseElement.querySelectorAll(".ai-context-chip")).toHaveLength(0);
    // Deleting the SECOND twin's token must remove r2's item, never r1's.
    typeText(baseElement, "@notes.md ");
    expect(onRemoveContext).toHaveBeenCalledTimes(1);
    expect(onRemoveContext).toHaveBeenCalledWith("mention:r2:b/notes.md");
    expect(items()).toEqual([TWIN_R1_ITEM]);
    // r1's token is still live, so its chip stays hidden (not stranded gone).
    expect(baseElement.querySelectorAll(".ai-context-chip")).toHaveLength(0);
  });

  it("twin labels: a tokened twin hides only ITS chip — the untokened twin stays visible and removable", () => {
    const store = readyStore();
    const onRemoveContext = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        contextItems={[TWIN_R1_ITEM, TWIN_R2_ITEM]}
        mentionFiles={() => TWIN_FILES}
        onRemoveContext={onRemoveContext}
      />
    ));
    // Token only the r2 twin; r1 arrived without a token (tree "Add to chat").
    typeText(baseElement, "@notes");
    pickMention(baseElement, 1);
    const chips = baseElement.querySelectorAll(".ai-context-chip");
    expect(chips).toHaveLength(1);
    // The visible chip is r1's — its × removes r1, proving it never stranded.
    fire.click(chips[0]!.querySelector(".ai-context-chip-x")!);
    expect(onRemoveContext).toHaveBeenCalledWith("mention:r1:a/notes.md");
  });

  it("twin labels: an async-orphan removal only kills the dead token's twin when items land", () => {
    const store = readyStore();
    const { items, land, remove } = listHost(() => store);
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        contextItems={items()}
        mentionFiles={() => TWIN_FILES}
        onRemoveContext={remove}
      />
    ));
    // Mention the r2 twin and kill its token before the host lands any item.
    typeText(baseElement, "@notes");
    pickMention(baseElement, 1);
    typeText(baseElement, "x");
    // BOTH twins land in the same batch — only r2's is refused.
    land(TWIN_R1_ITEM);
    land(TWIN_R2_ITEM);
    flush();
    expect(items()).toEqual([TWIN_R1_ITEM]);
    expect(baseElement.querySelectorAll(".ai-context-chip")).toHaveLength(1);
  });
});

describe("AiPanel — inline selection tokens (host-requested item refs)", () => {
  const SEL_ITEM: AiContextItem = {
    content: "selected text",
    id: "selection:doc.md:10-20",
    kind: "selection",
    label: "doc.md:3-7",
    path: "doc.md",
  };
  const OTHER_SEL_ITEM: AiContextItem = {
    content: "other text",
    id: "selection:other.md:0-5",
    kind: "selection",
    label: "other.md:1-2",
    path: "other.md",
  };
  const ALPHA_FILE: AiMentionEntry = { label: "alpha.md", path: "a/alpha.md", rootId: "r" };
  const ALPHA_ITEM: AiContextItem = {
    content: "ALPHA",
    id: "mention:r:a/alpha.md",
    kind: "file",
    label: "alpha.md",
    path: "a/alpha.md",
    rootId: "r",
  };

  function typeText(baseElement: HTMLElement, value: string, caret?: number): HTMLTextAreaElement {
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    ta.value = value;
    const at = caret ?? value.length;
    ta.setSelectionRange(at, at);
    fire.input(ta);
    return ta;
  }

  /** Minimal AiChatStore stub so a test can control the sendMessage promise. */
  function stubStore(over: Partial<AiChatStore> = {}): AiChatStore {
    return {
      cancel: () => {},
      cancelQueued: () => {},
      removeQueuedFile: () => {},
      sendQueued: () => {},
      sentWith: () => undefined,
      followMove: () => {},
      recordedSentWith: () => undefined,
      clear: () => {},
      editAndResend: async () => {},
      error: () => null,
      listTools: async () => [],
      messages: () => [],
      providerReady: () => true,
      queued: () => [],
      reasoningStartedAt: () => null,
      requestSize: () => ({ context: 0, conversation: 0 }),
      restoreCheckpoint: () => {},
      retryLast: async () => {},
      sendMessage: async () => {},
      sessionId: "stub-session",
      streaming: () => false,
      streamingReasoning: () => "",
      streamingSources: () => [],
      streamingText: () => "",
      systemPrompt: () => undefined,
      toolActivity: () => [],
      ...over,
    };
  }

  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  }

  it("consumes a host inline reference without writing the source its own effect reads", ({ onTestFinished }) => {
    // The panel used to watch the request signal in an effect and clear it
    // through the ack, so the effect re-ran because of its own write
    // (Solid's EFFECT_WRITES_OWN_SOURCE: two flushes to settle, one frame
    // with the pre-write value). Consumption is explicit now.
    if (!OBSERVE) throw new Error("Solid's diagnostics runtime is required");
    const diagnostics = OBSERVE.diagnostics.capture();
    const releaseAttribution = attribution.enable({ log: false });
    onTestFinished(() => {
      diagnostics.stop();
      releaseAttribution();
    });
    const state = inlineReferenceState();
    const { baseElement } = render(() => (
      <AiPanel
        contextItems={[SEL_ITEM]}
        inlineReferenceHost={state.aiInlineReferenceHost}
        store={readyStore()}
      />
    ));
    flush();
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    flush();
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    expect(ta.value).toBe("@doc.md:3-7 ");
    const codes = diagnostics.events.map(({ code }) => code);
    expect(codes).not.toContain("EFFECT_WRITES_OWN_SOURCE");
    // The registry read must not be an untracked one either.
    expect(
      diagnostics.events.filter(
        (event) =>
          event.code === "STRICT_READ_UNTRACKED" && event.message.includes("inlineReferenceHost"),
      ),
    ).toEqual([]);
  });

  it("a host request inserts '@token ' inline, shows the pill, and focuses the composer", async () => {
    const store = readyStore();
    const state = inlineReferenceState();
    const { baseElement } = render(() => (
      <AiPanel contextItems={[SEL_ITEM]} inlineReferenceHost={state.aiInlineReferenceHost} store={store} />
    ));
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    flush();
    expect(ta.value).toBe("@doc.md:3-7 ");
    expect(baseElement.querySelector(".ai-inline-mention")?.textContent).toBe("@doc.md:3-7");
    await waitFor(() => {
      expect(document.activeElement).toBe(ta);
    });
    expect(ta.selectionStart).toBe("@doc.md:3-7 ".length);
  });

  it("a detached (zombie) panel ignores the inline reference so the visible one wins", () => {
    // Two AiPanel instances can be transiently alive — a detached one whose
    // effects still run. If the zombie consumed (and acked) the reference, the
    // visible panel would never insert the token (the chip would linger). The
    // isConnected guard makes a detached instance skip it.
    const store = readyStore();
    const state = inlineReferenceState();
    const { container } = render(() => (
      <AiPanel
        contextItems={[SEL_ITEM]}
        inlineReferenceHost={state.aiInlineReferenceHost}
        store={store}
      />
    ));
    flush();
    const ta = container.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    container.remove(); // the zombie's DOM is detached; its effects stay alive
    expect(ta.isConnected).toBe(false);
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    flush();
    // A detached instance neither inserts nor takes the reference — it stays
    // pending for the connected panel.
    expect(ta.value).toBe("");
    expect(state.aiInlineReferenceHost.takePending()).toEqual({
      itemId: SEL_ITEM.id,
      seq: 1,
      token: SEL_ITEM.label,
    });
  });

  it("inserts a separating space after non-whitespace (focused caret and unfocused append)", () => {
    const store = readyStore();
    const state = inlineReferenceState();
    const { baseElement } = render(() => (
      <AiPanel
        contextItems={[SEL_ITEM, OTHER_SEL_ITEM]}
        inlineReferenceHost={state.aiInlineReferenceHost}
        store={store}
      />
    ));
    flush();
    // The mount effect focuses the composer — the caret (end of the typed
    // text) follows non-whitespace, so the token gets a separating space.
    const ta = typeText(baseElement, "explain this");
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    flush();
    expect(ta.value).toBe("explain this @doc.md:3-7 ");
    // Unfocused: the stale caret is ignored — the next reference APPENDS
    // (already after whitespace here, so no doubled space).
    ta.blur();
    ta.setSelectionRange(0, 0);
    state.requestAiInlineReference(OTHER_SEL_ITEM.id, OTHER_SEL_ITEM.label);
    flush();
    expect(ta.value).toBe("explain this @doc.md:3-7 @other.md:1-2 ");
  });

  it("re-requesting the same item+token refocuses without duplicating the token", () => {
    const store = readyStore();
    const state = inlineReferenceState();
    const { baseElement } = render(() => (
      <AiPanel contextItems={[SEL_ITEM]} inlineReferenceHost={state.aiInlineReferenceHost} store={store} />
    ));
    flush();
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    // Two requests, each with its own seq from the host (it never replays).
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    flush();
    expect(ta.value).toBe("@doc.md:3-7 ");
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    flush();
    expect(ta.value).toBe("@doc.md:3-7 ");
    expect(baseElement.querySelectorAll(".ai-inline-mention")).toHaveLength(1);
  });

  it("a panel that MOUNTS with a pending request inserts it and drains the host", () => {
    // ⌘I with the chat tab closed: the host requests the reference, then
    // focusAiComposer creates the panel — the pending value must not be
    // swallowed as stale, and it must be gone once taken.
    const store = readyStore();
    const state = inlineReferenceState();
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    const { baseElement } = render(() => (
      <AiPanel
        contextItems={[SEL_ITEM]}
        inlineReferenceHost={state.aiInlineReferenceHost}
        store={store}
      />
    ));
    flush();
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    expect(ta.value).toBe("@doc.md:3-7 ");
    expect(state.aiInlineReferenceHost.takePending()).toBeNull();
  });

  it("deleting the token text removes the selection item by its ID", () => {
    const store = readyStore();
    const onRemoveContext = vi.fn();
    const state = inlineReferenceState();
    const { baseElement } = render(() => (
      <AiPanel
        contextItems={[SEL_ITEM]}
        inlineReferenceHost={state.aiInlineReferenceHost}
        store={store}
        onRemoveContext={onRemoveContext}
      />
    ));
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    flush();
    // Gluing a character onto the token breaks its boundary → untracked.
    typeText(baseElement, "@doc.md:3-7x");
    expect(onRemoveContext).toHaveBeenCalledWith("selection:doc.md:10-20");
    expect(baseElement.querySelector(".ai-inline-mention")).toBeNull();
  });

  it("the chips bar hides a tokened selection but keeps an untokened one showing", () => {
    const store = readyStore();
    const state = inlineReferenceState();
    const { baseElement } = render(() => (
      <AiPanel contextItems={[SEL_ITEM, OTHER_SEL_ITEM]} inlineReferenceHost={state.aiInlineReferenceHost} store={store} />
    ));
    expect(baseElement.querySelectorAll(".ai-context-chip")).toHaveLength(2);
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    flush();
    const chips = [...baseElement.querySelectorAll(".ai-context-chip")];
    expect(chips).toHaveLength(1);
    expect(chips[0]!.textContent).toContain("other.md:1-2");
  });

  it("submit keeps the token verbatim, reorders cross-kind item IDS in textual order, and removes both once the send took them", async () => {
    const send = deferred();
    const sendMessage = vi.fn(() => send.promise);
    const store = stubStore({ sendMessage });
    const onRemoveContext = vi.fn();
    const onReorderContext = vi.fn();
    const state = inlineReferenceState();
    const { baseElement } = render(() => (
      <AiPanel
        contextItems={[ALPHA_ITEM, SEL_ITEM]}
        inlineReferenceHost={state.aiInlineReferenceHost}
        mentionFiles={() => [ALPHA_FILE]}
        store={store}
        onRemoveContext={onRemoveContext}
        onReorderContext={onReorderContext}
      />
    ));
    // A mention token first, then the selection token appended after it —
    // locks the cross-kind textual ordering.
    typeText(baseElement, "@al");
    fire.mouseDown(baseElement.querySelector(".ai-mention-item")!);
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    flush();
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    expect(ta.value).toBe("@alpha.md @doc.md:3-7 ");
    fire.keyDown(ta, { key: "Enter" });
    expect(sendMessage).toHaveBeenCalledWith("@alpha.md @doc.md:3-7 ", {
      draft: expect.objectContaining({ text: "@alpha.md @doc.md:3-7 " }),
    });
    expect(onReorderContext).toHaveBeenCalledWith([
      "mention:r:a/alpha.md",
      "selection:doc.md:10-20",
    ]);
    // Both leave with the message, after the send took them.
    expect(onRemoveContext.mock.calls.flat()).toEqual([
      "mention:r:a/alpha.md",
      "selection:doc.md:10-20",
    ]);
    expect(onRemoveContext.mock.invocationCallOrder[0]!).toBeGreaterThan(
      sendMessage.mock.invocationCallOrder[0]!,
    );
    send.resolve();
    await send.promise;
    flush();
    expect(onRemoveContext).toHaveBeenCalledTimes(2);
  });

  it("submit commits the host's context reorder before the provider reads it", async () => {
    // The host owns the context array and writes it from onReorderContext.
    // Only the payload captured inside the submit handler proves the reorder
    // landed before the store resolved getContext for THIS send.
    const itemA: AiContextItem = { id: "selection:a", kind: "selection", label: "A", content: "A" };
    const itemB: AiContextItem = { id: "selection:b", kind: "selection", label: "B", content: "B" };
    const [items, setItems] = createSignal([itemB, itemA]);
    const state = inlineReferenceState();
    const outgoing: AIMessage[][] = [];
    const provider: AIProvider = {
      async *chat(messages) {
        outgoing.push([...messages]);
        yield { type: "text-delta", text: "reply" };
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const store = createAiChatStore({
      getProvider: () => provider,
      getContext: () => items().map((item) => item.label).join(","),
    });
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        contextItems={items()}
        inlineReferenceHost={state.aiInlineReferenceHost}
        onReorderContext={(ids) => setItems((prev) => ids.map((id) => prev.find((item) => item.id === id)!))}
      />
    ));
    state.requestAiInlineReference(itemA.id, itemA.label);
    flush();
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    ta.blur();
    state.requestAiInlineReference(itemB.id, itemB.label);
    flush();
    expect(ta.value).toBe("@A @B ");
    expect(items().map((item) => item.label)).toEqual(["B", "A"]);
    fire.keyDown(ta, { key: "Enter" });
    await waitFor(() => expect(outgoing).toHaveLength(1));
    expect(outgoing[0]!.at(-1)?.content).toBe("A,B\n\n@A @B");
  });

  it("a chat switch with a live selection token takes its item out of the context and back on return (F1)", async () => {
    const state = inlineReferenceState();
    const firstId = state.aiSessions.activeId()!;
    // The item goes through the REAL app state (addAiContext) and the panel
    // reads/mutates it through the real accessors — the registry
    // createAppState installed re-attaches on restore.
    state.addAiContext(SEL_ITEM);
    const { baseElement } = render(() => (
      <AiPanel
        contextItems={state.aiContextItems()}
        inlineReferenceHost={state.aiInlineReferenceHost}
        store={state.aiSessions.activeStore()}
        onRemoveContext={state.removeAiContext}
      />
    ));
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    flush();
    const tokened = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!.value;
    expect(tokened).toContain("@doc.md:3-7");
    state.aiSessions.createSession();
    flush();
    // MRK-104 + F1: the switch parks the draft + token and the item LEAVES
    // the global context with them (F1 variant: a selection token).
    expect(state.aiContextItems()).toHaveLength(0);
    expect(baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!.value).toBe("");
    state.aiSessions.activateSession(firstId);
    flush();
    expect(baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!.value).toBe(tokened);
    expect(state.aiContextItems()).toEqual([SEL_ITEM]);
  });

  it("closes an open @-mention list when the trigger fires, so Enter submits instead of selecting", () => {
    const sendMessage = vi.fn(async () => {});
    const store = stubStore({ sendMessage });
    const onMention = vi.fn();
    const state = inlineReferenceState();
    const { baseElement } = render(() => (
      <AiPanel
        contextItems={[SEL_ITEM]}
        inlineReferenceHost={state.aiInlineReferenceHost}
        mentionFiles={() => [ALPHA_FILE]}
        store={store}
        onMention={onMention}
      />
    ));
    const ta = typeText(baseElement, "@al");
    expect(baseElement.querySelectorAll(".ai-mention-item")).toHaveLength(1);
    // The insertion bypasses the textarea's input event — the popover belongs
    // to the pre-insertion "@al" text and must close, or its Enter handler
    // would run selectMention (a hidden, token-less mention) instead of send.
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    flush();
    expect(baseElement.querySelectorAll(".ai-mention-item")).toHaveLength(0);
    fire.keyDown(ta, { key: "Enter" });
    expect(onMention).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith("@al @doc.md:3-7 ", {
      draft: expect.objectContaining({ text: "@al @doc.md:3-7 " }),
    });
  });

  it("closes an open slash list when the trigger fires, so Enter submits instead of selecting", () => {
    const sendMessage = vi.fn(async () => {});
    const store = stubStore({ sendMessage });
    const state = inlineReferenceState();
    const { baseElement } = render(() => (
      <AiPanel
        contextItems={[SEL_ITEM]}
        inlineReferenceHost={state.aiInlineReferenceHost}
        slashCommands={[
          {
            description: "Summarize the conversation",
            name: "summarize",
            source: "project",
            template: "Summarize the conversation.",
          },
        ]}
        store={store}
      />
    ));
    const ta = typeText(baseElement, "/su");
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(1);
    // Left open, the stale list's Enter would run selectSlashCommand and wipe
    // the just-inserted token text while its ref stayed tracked.
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    flush();
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(0);
    fire.keyDown(ta, { key: "Enter" });
    // "/su" matches no command, so the text passes through with the token intact.
    expect(sendMessage).toHaveBeenCalledWith("/su @doc.md:3-7 ", {
      draft: expect.objectContaining({ text: "/su @doc.md:3-7 " }),
    });
  });

  it("the same token text for two DIFFERENT items dedupes the second with '-2'", () => {
    const store = readyStore();
    const onRemoveContext = vi.fn();
    const firstItem: AiContextItem = {
      content: "A",
      id: "excalidraw-selection:flow.excalidraw:e1",
      kind: "selection",
      label: "flow.excalidraw · 1 el",
    };
    const secondItem: AiContextItem = {
      content: "B",
      id: "excalidraw-selection:flow.excalidraw:e2",
      kind: "selection",
      label: "flow.excalidraw · 1 el-2",
    };
    const state = inlineReferenceState();
    const { baseElement } = render(() => (
      <AiPanel
        contextItems={[firstItem, secondItem]}
        inlineReferenceHost={state.aiInlineReferenceHost}
        store={store}
        onRemoveContext={onRemoveContext}
      />
    ));
    state.requestAiInlineReference(firstItem.id, "flow.excalidraw:sel");
    flush();
    state.requestAiInlineReference(secondItem.id, "flow.excalidraw:sel");
    flush();
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    expect(ta.value).toBe("@flow.excalidraw:sel @flow.excalidraw:sel-2 ");
    // Each token still maps to ITS item: deleting the deduped one removes
    // only the second item.
    typeText(baseElement, "@flow.excalidraw:sel ");
    expect(onRemoveContext).toHaveBeenCalledTimes(1);
    expect(onRemoveContext).toHaveBeenCalledWith("excalidraw-selection:flow.excalidraw:e2");
  });
});

describe("AiPanel — skill references", () => {
  const SKILLS: AiSkillEntry[] = [
    {
      description: "Create interactive UI prototypes",
      id: "skill:agile-proto",
      name: "agile-proto",
      scope: "global",
    },
    {
      description: "Use OpenAI documentation",
      id: "skill:openai-docs",
      name: "openai-docs",
      scope: "project",
    },
    {
      description: "Manages shadcn components",
      id: "skill:shadcn",
      name: "build-web-apps:shadcn",
      scope: "global",
    },
    {
      description: "Try to refute a claim",
      id: "skill:work-refute",
      name: "work-refute",
      scope: "global",
      slashCommands: ["work-refute"],
    },
  ];

  function typeIntoComposer(baseElement: HTMLElement, value: string): HTMLTextAreaElement {
    const ta = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    ta.value = value;
    ta.setSelectionRange(value.length, value.length);
    fire.input(ta);
    return ta;
  }

  it("shows the '$' skill list, filters by token, and inserts '$name ' on click", () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} skills={SKILLS} />);
    typeIntoComposer(baseElement, "use $proto");
    const items = baseElement.querySelectorAll(".ai-skill-item");
    expect(items).toHaveLength(1);
    expect(items[0]!.textContent).toContain("$agile-proto");
    expect(items[0]!.textContent).toContain("Create interactive UI prototypes");
    fire.mouseDown(items[0]!);
    const ta = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    expect(ta.value).toBe("use $agile-proto ");
    expect(baseElement.querySelectorAll(".ai-skill-item")).toHaveLength(0);
  });

  it("matches namespaced skills by suffix and inserts the full invocation token", () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} skills={SKILLS} />);
    const ta = typeIntoComposer(baseElement, "$shadcn");
    expect(baseElement.querySelectorAll(".ai-skill-item")).toHaveLength(1);
    fire.keyDown(ta, { key: "Enter" });
    expect(ta.value).toBe("$build-web-apps:shadcn ");
    expect(store.messages()).toHaveLength(0);
  });

  it("sends '$skill' as raw text so the orchestrator can inject the skill context", async () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} skills={SKILLS} />);
    const ta = typeIntoComposer(baseElement, "$openai-docs ");
    fire.keyDown(ta, { key: "Enter" });
    await waitFor(() => {
      expect(store.messages()[0]?.content).toBe("$openai-docs");
    });
  });

  it("shows declared skill slash commands in the '/' list and inserts '/name '", () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} skills={SKILLS} />);
    const ta = typeIntoComposer(baseElement, "/work");
    const items = baseElement.querySelectorAll(".ai-slash-item");
    expect(items).toHaveLength(1);
    expect(items[0]!.textContent).toContain("/work-refute");
    expect(items[0]!.textContent).toContain("skill");
    fire.keyDown(ta, { key: "Enter" });
    expect(ta.value).toBe("/work-refute ");
    expect(store.messages()).toHaveLength(0);
  });

  it("sends a skill slash invocation as raw text for the orchestrator", async () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} skills={SKILLS} />);
    const ta = typeIntoComposer(baseElement, "/work-refute check this plan");
    fire.keyDown(ta, { key: "Enter" });
    await waitFor(() => {
      expect(store.messages()[0]?.content).toBe("/work-refute check this plan");
    });
  });
});

describe("AiPanel — slash commands (omp#1)", () => {
  const SLASH_COMMANDS: SlashCommandDef[] = [
    {
      description: "Explain a topic",
      name: "explain",
      source: "builtin",
      template: "Explain this:\n\n$ARGUMENTS",
    },
    {
      description: "Summarize the conversation",
      name: "summarize",
      source: "project",
      template: "Summarize the conversation.",
    },
  ];

  function typeIntoComposer(baseElement: HTMLElement, value: string): HTMLTextAreaElement {
    const ta = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    ta.value = value;
    ta.setSelectionRange(value.length, value.length);
    fire.input(ta);
    return ta;
  }

  it("shows the list for a leading '/', filters by prefix, and inserts '/name ' on click", () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} slashCommands={SLASH_COMMANDS} />);
    typeIntoComposer(baseElement, "/");
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(2);
    const ta = typeIntoComposer(baseElement, "/ex");
    const items = baseElement.querySelectorAll(".ai-slash-item");
    expect(items).toHaveLength(1);
    expect(items[0]!.textContent).toContain("/explain");
    expect(items[0]!.textContent).toContain("Explain a topic");
    fire.mouseDown(items[0]!);
    // The typed "/ex" prefix is replaced by the full command + a trailing
    // space, and the list closes (focus stays in the composer).
    expect(ta.value).toBe("/explain ");
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(0);
  });

  it("only triggers when the slash is the very first character with no whitespace yet", () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} slashCommands={SLASH_COMMANDS} />);
    typeIntoComposer(baseElement, "hi /ex");
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(0);
    typeIntoComposer(baseElement, "/explain now");
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(0);
  });

  it("arrow keys move the highlight and Enter inserts the highlighted command", () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} slashCommands={SLASH_COMMANDS} />);
    const ta = typeIntoComposer(baseElement, "/");
    fire.keyDown(ta, { key: "ArrowDown" });
    expect(baseElement.querySelector(".ai-mention-item-active")?.textContent).toContain(
      "/summarize",
    );
    fire.keyDown(ta, { key: "Enter" });
    expect(ta.value).toBe("/summarize ");
    // Enter consumed by the list — nothing was sent.
    expect(store.messages()).toHaveLength(0);
  });

  it("Escape closes the list without touching the composer text", () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} slashCommands={SLASH_COMMANDS} />);
    const ta = typeIntoComposer(baseElement, "/su");
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(1);
    fire.keyDown(ta, { key: "Escape" });
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(0);
    expect(ta.value).toBe("/su");
  });

  it("submit expands $ARGUMENTS with the typed arguments", async () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} slashCommands={SLASH_COMMANDS} />);
    const ta = typeIntoComposer(baseElement, "/explain how panes work");
    fire.keyDown(ta, { key: "Enter" });
    await waitFor(() => {
      expect(store.messages()[0]?.content).toBe("Explain this:\n\nhow panes work");
    });
    expect(ta.value).toBe("");
  });

  it("a template without $ARGUMENTS gets free arguments appended after a blank line", async () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} slashCommands={SLASH_COMMANDS} />);
    const ta = typeIntoComposer(baseElement, "/summarize focus on risks");
    fire.keyDown(ta, { key: "Enter" });
    await waitFor(() => {
      expect(store.messages()[0]?.content).toBe(
        "Summarize the conversation.\n\nfocus on risks",
      );
    });
  });

  it("an unknown command passes through as raw text", async () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} slashCommands={SLASH_COMMANDS} />);
    const ta = typeIntoComposer(baseElement, "/nope do it");
    fire.keyDown(ta, { key: "Enter" });
    await waitFor(() => {
      expect(store.messages()[0]?.content).toBe("/nope do it");
    });
  });

  it("closes the open list when the store prop swaps (the incoming chat's own draft takes the composer)", async () => {
    const [store, setStore] = createSignal(readyStore());
    const { baseElement } = render(() => <AiPanel store={store()} slashCommands={SLASH_COMMANDS} />);
    typeIntoComposer(baseElement, "/");
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(2);
    // The panel is one instance fed the ACTIVE session's store — switching
    // chats must drop the outgoing draft's popover too, or it would keep
    // capturing Enter over the new chat's composer. The outgoing draft is
    // parked per chat (MRK-104); this incoming session is fresh, so its own
    // (empty) draft is what the composer shows.
    setStore(readyStore());
    flush();
    await waitFor(() => {
      expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(0);
    });
    const ta = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    expect(ta.value).toBe("");
  });

  it("closes the open list when the send button is clicked with a partial '/name' typed", async () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} slashCommands={SLASH_COMMANDS} />);
    typeIntoComposer(baseElement, "/su");
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(1);
    // The send button bypasses the textarea's input event — the popover must
    // not linger over the streaming reply.
    fire.click(screen.getByLabelText("Send"));
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(0);
    // "/su" matches no command, so it went through as raw text.
    await waitFor(() => {
      expect(store.messages()[0]?.content).toBe("/su");
    });
  });

  it("suppresses the '/' autocomplete while editing a turn (mentions stay active)", () => {
    const store = createAiChatStore({
      getProvider: () => createMockProvider({ reply: () => "x", chunkDelayMs: 0 }),
      initialMessages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
      ],
    });
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        mentionFiles={() => [{ label: "alpha.md", path: "a/alpha.md", rootId: "r" }]}
        slashCommands={SLASH_COMMANDS}
      />
    ));
    fire.click(baseElement.querySelector('[aria-label="Edit and resend"]')!);
    expect(baseElement.querySelector(".ai-editing-bar")).not.toBeNull();
    // The edit submit path never expands commands, so "/" must not offer them.
    typeIntoComposer(baseElement, "/");
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(0);
    // Mentions are context chips — orthogonal to the send path — and stay on.
    typeIntoComposer(baseElement, "@al");
    expect(baseElement.querySelectorAll(".ai-mention-item")).toHaveLength(1);
  });

  it("clicking edit with the slash list open closes it, and Enter submits the edit", async () => {
    const store = createAiChatStore({
      getProvider: () => createMockProvider({ reply: () => "edited reply", chunkDelayMs: 0 }),
      initialMessages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
      ],
    });
    const { baseElement } = render(() => <AiPanel store={store} slashCommands={SLASH_COMMANDS} />);
    const ta = typeIntoComposer(baseElement, "/su");
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(1);
    // startEditing bypasses the textarea's input event — the popover belongs
    // to the abandoned "/su" draft and must close, or its Enter handler would
    // replace the loaded "q1" draft with "/summarize " instead of submitting.
    fire.click(baseElement.querySelector('[aria-label="Edit and resend"]')!);
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(0);
    expect(ta.value).toBe("q1");
    // Later than a double press, which would not send it.
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 501);
    onTestFinished(() => clock.mockRestore());
    fire.keyDown(ta, { key: "Enter" });
    await waitFor(() => {
      expect(store.messages()).toEqual([
        { role: "user", content: "q1" },
        { role: "assistant", content: "edited reply" },
      ]);
    });
    // The draft that the edit took the place of is back (MRK-238).
    expect(ta.value).toBe("/su");
  });

  it("Shift+Enter with the slash list open falls through to newline (no selection)", () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} slashCommands={SLASH_COMMANDS} />);
    const ta = typeIntoComposer(baseElement, "/su");
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(1);
    // Not cancelled: the popover branch lets Shift+Enter reach the browser's
    // default newline insertion instead of selecting the highlighted command.
    const reachedDefault = fire.keyDown(ta, { key: "Enter", shiftKey: true });
    expect(reachedDefault).toBe(true);
    // No "/summarize " insertion happened, and nothing was sent.
    expect(ta.value).toBe("/su");
    expect(store.messages()).toHaveLength(0);
  });

  it("'@' mentions still work alongside slash commands (the lists never coexist)", () => {
    const store = readyStore();
    const onMention = vi.fn();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        mentionFiles={() => [{ label: "alpha.md", path: "a/alpha.md", rootId: "r" }]}
        slashCommands={SLASH_COMMANDS}
        onMention={onMention}
      />
    ));
    typeIntoComposer(baseElement, "@al");
    expect(baseElement.querySelectorAll(".ai-mention-item:not(.ai-slash-item)")).toHaveLength(1);
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(0);
    typeIntoComposer(baseElement, "/su");
    expect(baseElement.querySelectorAll(".ai-slash-item")).toHaveLength(1);
    expect(baseElement.querySelectorAll(".ai-mention-item:not(.ai-slash-item)")).toHaveLength(0);
    // The mention path still resolves end-to-end.
    typeIntoComposer(baseElement, "@al");
    fire.mouseDown(baseElement.querySelector(".ai-mention-item")!);
    expect(onMention).toHaveBeenCalledWith({ label: "alpha.md", path: "a/alpha.md", rootId: "r" });
  });
});

describe("AiPanel — joined commands (MRK-258)", () => {
  // $ARGUMENTS in the middle of the template: an argument that is kept inside
  // the command and one that falls after it do not read the same.
  const COMMANDS: SlashCommandDef[] = [
    { description: "Fix", name: "fix", source: "builtin", template: "Fix:\n\n$ARGUMENTS\n\nDone." },
    {
      description: "Fix all",
      name: "fix-all",
      source: "builtin",
      template: "Fix all:\n\n$ARGUMENTS\n\nDone all.",
    },
    { description: "Summarize", name: "summarize", source: "project", template: "Summarize." },
  ];

  /** A provider that holds every turn until the test releases its gate (or
   *  Stop aborts it), capturing the request that left for the model. */
  function heldStore() {
    const sent: string[] = [];
    const gates: Array<() => void> = [];
    const provider: AIProvider = {
      async *chat(messages, opts) {
        sent.push(messages.at(-1)!.content);
        await new Promise<void>((resolve) => {
          const done = (): void => resolve();
          gates.push(done);
          if (opts?.signal?.aborted) done();
          else opts?.signal?.addEventListener("abort", done, { once: true });
        });
        if (opts?.signal?.aborted) yield { type: "error", code: "aborted", message: "aborted" };
        else {
          yield { type: "text-delta", text: "ok" };
          yield { type: "done" };
        }
      },
      complete: async () => "",
      embed: async () => [],
    };
    return { sent, gates, store: createAiChatStore({ getProvider: () => provider }) };
  }

  function heldPanel() {
    const held = heldStore();
    const { baseElement, unmount } = render(() => <AiPanel store={held.store} slashCommands={COMMANDS} />);
    const ta = (): HTMLTextAreaElement =>
      baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    const type = (value: string): HTMLTextAreaElement => {
      const el = ta();
      el.value = value;
      el.setSelectionRange(value.length, value.length);
      fire.input(el);
      return el;
    };
    const send = (value: string): void => {
      fire.keyDown(type(value), { key: "Enter" });
    };
    const stop = (): void => {
      fire.click(screen.getByRole("button", { name: "Stop" }));
    };
    return { ...held, baseElement, ta, type, send, stop, unmount };
  }

  /** A reply on its way, `texts` queued, then Stop: the field shows them
   *  joined, raw, in order. */
  async function queueAndStop(
    h: ReturnType<typeof heldPanel>,
    texts: string[],
    joined: string,
  ): Promise<void> {
    h.send("start");
    await waitFor(() => expect(h.gates).toHaveLength(1));
    for (const text of texts) h.send(text);
    expect(h.store.queued()).toHaveLength(texts.length);
    h.stop();
    await waitFor(() => expect(h.ta().value).toBe(joined));
    await waitFor(() => expect(h.store.streaming()).toBe(false));
  }

  /** Types `value` over the field and sends it, then reads the request. */
  async function sendEdited(
    h: ReturnType<typeof heldPanel>,
    value: string,
    expected: string,
  ): Promise<void> {
    fire.keyDown(h.type(value), { key: "Enter" });
    await waitFor(() => expect(h.gates).toHaveLength(2));
    h.gates[1]!();
    await waitFor(() => expect(h.sent).toHaveLength(2));
    expect(h.sent[1]).toBe(expected);
  }

  it("E1: a changed command keeps its paragraphs, ending where the next part begins", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["/fix a\n\nb", "other"], "/fix a\n\nb\n\nother");
    await sendEdited(h, "/fix A\n\nb\n\nother", "Fix:\n\nA\n\nb\n\nDone.\n\nother");
  });

  it("E1: a changed second paragraph stays inside the command", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["/fix a\n\nb", "other"], "/fix a\n\nb\n\nother");
    await sendEdited(h, "/fix a\n\nB\n\nother", "Fix:\n\na\n\nB\n\nDone.\n\nother");
  });

  it("E1: a next part that is not letter for letter ends the command after as many paragraphs as it had", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["/fix a\n\nb", "other"], "/fix a\n\nb\n\nother");
    await sendEdited(h, "/fix A\n\nb\n\nOTHER", "Fix:\n\nA\n\nb\n\nDone.\n\nOTHER");
  });

  it("E1: a command grows to the next part when that part is there letter for letter", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["/fix a\n\nb", "other"], "/fix a\n\nb\n\nother");
    await sendEdited(h, "/fix A\n\nb\n\nc\n\nother", "Fix:\n\nA\n\nb\n\nc\n\nDone.\n\nother");
  });

  it.each([
    ["one paragraph less, and the next command changed too", ["/fix a\n\nb", "/summarize x"], "/fix A\n\n/summarize now", "Fix:\n\nA\n\nDone.\n\nSummarize.\n\nnow"],
    ["the next part has the words of a paragraph of the command", ["/fix a\n\nb", "b"], "/fix A\n\nb\n\nb", "Fix:\n\nA\n\nb\n\nDone.\n\nb"],
    ["a new command before, with the name of a later one", ["/summarize x", "/fix a"], "/fix new\n\n/summarize x\n\n/fix a", "Fix:\n\nnew\n\nDone.\n\nSummarize.\n\nx\n\nFix:\n\na\n\nDone."],
    ["a new command before messages and a later one of its name", ["first\n\nmore", "again", "/fix a\n\nb"], "/fix new\n\nfirst\n\nmore\n\nagain\n\n/fix a\n\nb", "Fix:\n\nnew\n\nDone.\n\nfirst\n\nmore\n\nagain\n\nFix:\n\na\n\nb\n\nDone."],
    ["a new command before one that changed", ["/fix a", "other"], "/summarize now\n\n/fix A\n\nother", "Summarize.\n\nnow\n\nFix:\n\nA\n\nDone.\n\nother"],
    ["the same command twice, and the first one changed", ["note", "/fix a\n\nb", "/fix a\n\nb"], "note\n\n/fix A\n\nb\n\n/fix a\n\nb", "note\n\nFix:\n\nA\n\nb\n\nDone.\n\nFix:\n\na\n\nb\n\nDone."],
    ["the parts in another order", ["/fix a\n\nb", "other"], "other\n\n/fix a\n\nb", "other\n\nFix:\n\na\n\nb\n\nDone."],
    ["a new command in the middle, and a message after it", ["note", "/fix a"], "note\n\n/fix new\n\nhello\n\n/fix a", "note\n\nFix:\n\nnew\n\nDone.\n\nhello\n\nFix:\n\na\n\nDone."],
    ["the next part changed, and the one after it did not", ["/fix a\n\nb", "other", "last"], "/fix A\n\nb\n\nOTHER\n\nlast", "Fix:\n\nA\n\nb\n\nDone.\n\nOTHER\n\nlast"],
  ])("E1: %s", async (_, parts, written, expected) => {
    const h = heldPanel();
    await queueAndStop(h, parts, parts.join("\n\n"));
    await sendEdited(h, written, expected);
  });

  it("E2: writing over the field forgets the parts, and a command there takes all of it", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["/fix x", "other"], "/fix x\n\nother");
    // Select all and type: the first keystroke leaves no joined name in the
    // field, so from there the text is a new one.
    h.type("/");
    await sendEdited(h, "/fix new\n\nmore", "Fix:\n\nnew\n\nmore\n\nDone.");
  });

  it("E2: an undo that brings the joined text back makes it joined again", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["/fix x", "/summarize y"], "/fix x\n\n/summarize y");
    h.type("/");
    h.type("/fix new\n\nmore");
    await sendEdited(h, "/fix x\n\n/summarize y", "Fix:\n\nx\n\nDone.\n\nSummarize.\n\ny");
  });

  it("E3: the parts keep their order", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["/summarize b", "/fix a"], "/summarize b\n\n/fix a");
    await sendEdited(h, "/summarize b\n\n/fix a", "Summarize.\n\nb\n\nFix:\n\na\n\nDone.");
  });

  it("E3: a command that begins like another is not the other", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["/fix a", "/fix-all b"], "/fix a\n\n/fix-all b");
    await sendEdited(h, "/fix A\n\n/fix-all B", "Fix:\n\nA\n\nDone.\n\nFix all:\n\nB\n\nDone all.");
  });

  it("E3: two commands with the same name each expand", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["/fix a", "/fix b"], "/fix a\n\n/fix b");
    await sendEdited(h, "/fix A\n\n/fix B", "Fix:\n\nA\n\nDone.\n\nFix:\n\nB\n\nDone.");
  });

  it("E3: a part taken out leaves the command with as many paragraphs as it had", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["/fix a\n\nb", "other"], "/fix a\n\nb\n\nother");
    await sendEdited(h, "/fix A\n\nb", "Fix:\n\nA\n\nb\n\nDone.");
  });

  it("E3: a new part goes before what the field already has", async () => {
    const h = heldPanel();
    h.send("start");
    await waitFor(() => expect(h.gates).toHaveLength(1));
    h.send("/fix a");
    expect(h.store.queued()).toHaveLength(1);
    h.type("mine");
    h.stop();
    await waitFor(() => expect(h.ta().value).toBe("/fix a\n\nmine"));
    await waitFor(() => expect(h.store.streaming()).toBe(false));
    await sendEdited(h, "/fix a\n\nmine", "Fix:\n\na\n\nDone.\n\nmine");
  });

  it("E3: a text with no command goes out as it was typed", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["hello\n\nworld", "other"], "hello\n\nworld\n\nother");
    await sendEdited(h, "hello\n\nworld\n\nother", "hello\n\nworld\n\nother");
  });

  it("E3: an unknown command goes out as it was typed", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["/nope a\n\nb", "other"], "/nope a\n\nb\n\nother");
    await sendEdited(h, "/nope a\n\nb\n\nother", "/nope a\n\nb\n\nother");
  });

  it("E3: an extra newline inside a command stays inside it", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["/fix a\n\nb", "other"], "/fix a\n\nb\n\nother");
    await sendEdited(h, "/fix A\n\n\nb\n\nother", "Fix:\n\nA\n\n\nb\n\nDone.\n\nother");
  });

  it("E3: the parts survive a chat change and come back with the joined text", async () => {
    const first = heldStore();
    const [store, setStore] = createSignal(first.store);
    const { baseElement } = render(() => <AiPanel store={store()} slashCommands={COMMANDS} />);
    const ta = (): HTMLTextAreaElement =>
      baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    const type = (value: string): HTMLTextAreaElement => {
      const el = ta();
      el.value = value;
      el.setSelectionRange(value.length, value.length);
      fire.input(el);
      return el;
    };
    const send = (value: string): void => {
      fire.keyDown(type(value), { key: "Enter" });
    };
    send("start");
    await waitFor(() => expect(first.gates).toHaveLength(1));
    send("/fix a\n\nb");
    send("other");
    expect(first.store.queued()).toHaveLength(2);
    fire.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(ta().value).toBe("/fix a\n\nb\n\nother"));
    await waitFor(() => expect(first.store.streaming()).toBe(false));
    setStore(readyStore());
    flush();
    expect(ta().value).toBe("");
    setStore(first.store);
    flush();
    expect(ta().value).toBe("/fix a\n\nb\n\nother");
    fire.keyDown(type("/fix A\n\nb\n\nother"), { key: "Enter" });
    await waitFor(() => expect(first.gates).toHaveLength(2));
    first.gates[1]!();
    await waitFor(() => expect(first.sent).toHaveLength(2));
    expect(first.sent[1]).toBe("Fix:\n\nA\n\nb\n\nDone.\n\nother");
  });

  it("E3: the parts survive the panel closing and coming back", async () => {
    const h = heldPanel();
    await queueAndStop(h, ["/fix a\n\nb", "other"], "/fix a\n\nb\n\nother");
    h.unmount();
    // Re-mounting the same store restores the parked draft.
    const again = render(() => <AiPanel store={h.store} slashCommands={COMMANDS} />);
    const ta = (): HTMLTextAreaElement =>
      again.baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    await waitFor(() => expect(ta().value).toBe("/fix a\n\nb\n\nother"));
    const el = ta();
    el.value = "/fix A\n\nb\n\nother";
    el.setSelectionRange(el.value.length, el.value.length);
    fire.input(el);
    fire.keyDown(el, { key: "Enter" });
    await waitFor(() => expect(h.gates).toHaveLength(2));
    h.gates[1]!();
    await waitFor(() => expect(h.sent).toHaveLength(2));
    expect(h.sent[1]).toBe("Fix:\n\nA\n\nb\n\nDone.\n\nother");
    again.unmount();
  });
});

describe("AiPanel — context-aware copy (MRK-56)", () => {
  function composerPlaceholderOf(baseElement: HTMLElement): string {
    return (baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement).placeholder;
  }

  it("promises no document when nothing is in context (placeholder + empty-state copy)", () => {
    const store = readyStore();
    const { baseElement } = render(() => <AiPanel store={store} providerLabel="Mock" />);
    expect(composerPlaceholderOf(baseElement)).toBe("Ask anything…");
    // The empty-state copy follows the same state: no promise of a document.
    expect(baseElement.querySelector('[data-slot="empty-title"]')?.textContent).toBe("Ask anything");
    expect(baseElement.querySelector('[data-slot="empty-description"]')?.textContent).toBe(
      "Chat with the assistant. Configure a provider to go live.",
    );
  });

  it("keeps the singular wording for exactly one document in context", () => {
    const store = readyStore();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        activeFileContext={{ label: "doc.md" }}
        sentContextItems={() => [
          { id: "active:doc.md", kind: "file", label: "doc.md", path: "doc.md", content: "doc" },
        ]}
        providerLabel="Mock"
      />
    ));
    expect(composerPlaceholderOf(baseElement)).toBe("Ask about this document…");
    expect(baseElement.querySelector('[data-slot="empty-title"]')?.textContent).toBe(
      "Ask anything about this document",
    );
  });

  it("uses the plural wording for several documents in context", () => {
    const store = readyStore();
    const { baseElement } = render(() => (
      <AiPanel
        store={store}
        activeFileContext={{ label: "doc.md" }}
        contextItems={[{ id: "f1", kind: "file", label: "other.md", content: "x" }]}
        sentContextItems={() => [
          { id: "active:doc.md", kind: "file", label: "doc.md", path: "doc.md", content: "doc" },
          { id: "f1", kind: "file", label: "other.md", content: "x" },
        ]}
        providerLabel="Mock"
      />
    ));
    expect(composerPlaceholderOf(baseElement)).toBe("Ask about these documents…");
    expect(baseElement.querySelector('[data-slot="empty-title"]')?.textContent).toBe(
      "Ask anything about these documents",
    );
  });

  it("counts from the chip row's source: a selection is not a document, and the copy reacts to context changes", () => {
    const store = readyStore();
    const [contextItems, setContextItems] = createSignal<AiContextItem[]>([
      { id: "s1", kind: "selection", label: "doc.md:3-7", content: "sel" },
    ]);
    const { baseElement } = render(() => (
      <AiPanel store={store} contextItems={contextItems()} providerLabel="Mock" />
    ));
    // A selection alone is a fragment, not a document: no promise.
    expect(composerPlaceholderOf(baseElement)).toBe("Ask anything…");
    // Attaching a document flips the copy live — same source as the chip row.
    setContextItems([
      { id: "s1", kind: "selection", label: "doc.md:3-7", content: "sel" },
      { id: "f1", kind: "file", label: "doc.md", content: "x", path: "doc.md" },
    ]);
    flush();
    expect(composerPlaceholderOf(baseElement)).toBe("Ask about this document…");
  });
});

describe("AiPanel — context-aware suggestions (MRK-105)", () => {
  // The workspace signal: the host only passes the mention list with a folder
  // open (app-shell.tsx), so the function being there means a workspace is
  // open — every open root contributes an entry to its list.
  const WORKSPACE: AiMentionEntry[] = [
    { kind: "dir", label: "ws/", path: "", rootId: "r" },
  ];
  const DOC: AiContextItem = {
    content: "doc",
    id: "f1",
    kind: "file",
    label: "doc.md",
    path: "doc.md",
    rootId: "r",
  };

  function suggestionButtons(): string[] {
    const group = screen.getByRole("group", { name: "Suggestions" });
    return Array.from(group.querySelectorAll("button")).map((b) =>
      (b.textContent ?? "").trim(),
    );
  }

  it("shows only the workspace TODO suggestion when no document is open", () => {
    const store = readyStore();
    render(() => (
      <AiPanel store={store} mentionFiles={() => WORKSPACE} providerLabel="Mock" />
    ));
    const names = suggestionButtons();
    expect(names).not.toContain("Summarize this document");
    expect(names).not.toContain("Outline the main sections");
    expect(names).toContain("Find open TODOs in the workspace");
  });

  it("shows no suggestions at all when no document and no workspace is open", () => {
    const store = readyStore();
    render(() => <AiPanel store={store} providerLabel="Mock" />);
    expect(screen.queryByRole("group", { name: "Suggestions" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Find open TODOs in the workspace" }),
    ).toBeNull();
  });

  it("keeps the three singular suggestions for exactly one document", () => {
    const store = readyStore();
    render(() => (
      <AiPanel
        store={store}
        contextItems={[DOC]}
        mentionFiles={() => WORKSPACE}
        providerLabel="Mock"
      />
    ));
    expect(suggestionButtons()).toEqual([
      "Summarize this document",
      "Outline the main sections",
      "Find open TODOs in the workspace",
    ]);
  });

  it("switches the document suggestions to plural for several documents", () => {
    const store = readyStore();
    render(() => (
      <AiPanel
        store={store}
        contextItems={[DOC, { ...DOC, id: "f2", label: "other.md", path: "other.md" }]}
        mentionFiles={() => WORKSPACE}
        providerLabel="Mock"
      />
    ));
    const names = suggestionButtons();
    expect(names).toContain("Summarize these documents");
    expect(names).toContain("Outline the main sections of these documents");
    expect(names).toContain("Find open TODOs in the workspace");
    expect(names).not.toContain("Summarize this document");
    expect(names).not.toContain("Outline the main sections");
  });

  // Review F1 (2026-12-19): the count must follow the documents the chat
  // actually sends — the set getContext builds (active + explicit items,
  // deduped by path) — not the visible chip list. These drive the real host
  // path: createAppState's addFileMention is the canonical channel shared by
  // the tree's "Add to chat" and @-mentions, and activeFileContext is the
  // chip the host hands the panel.
  const DOC_MENTION: AiMentionEntry = {
    kind: "file",
    label: "doc.md",
    path: "doc.md",
    rootId: "r",
  };

  function typeComposer(baseElement: HTMLElement, value: string): void {
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    ta.value = value;
    ta.setSelectionRange(value.length, value.length);
    fire.input(ta);
  }

  function pickFirstMention(baseElement: HTMLElement): void {
    fire.mouseDown(baseElement.querySelectorAll(".ai-mention-item")[0]!);
  }

  async function checkActiveVariantSentSet(name: string): Promise<void> {
    const provider = createMockProvider({ reply: () => "ok", chunkDelayMs: 0 });
    const state = inlineReferenceState(provider);
    const pane = state.paneManager.activePane();
    pane.setSelectedFile({ name, path: name, kind: "file" });
    pane.setSelectedRootId("r");
    pane.setEditorContent("");
    flush();
    state.addFileMention({ content: "other", label: "other.md", path: "other.md", rootId: "r" });
    flush();
    const { baseElement } = render(() => (
      <AiPanel
        store={state.aiSessions.activeStore()}
        activeFileContext={state.activeFileContext()}
        sentContextItems={state.sentContextItems}
        contextItems={state.aiContextItems()}
        mentionFiles={() => [
          ...WORKSPACE,
          { kind: "file", label: "other.md", path: "other.md", rootId: "r" },
        ]}
        providerLabel="Mock"
      />
    ));
    typeComposer(baseElement, "@other.md");
    pickFirstMention(baseElement);
    expect(baseElement.querySelectorAll(".ai-context-chip:not(.ai-context-chip-active)")).toHaveLength(0);
    expect(suggestionButtons()).toEqual([
      "Summarize this document",
      "Outline the main sections",
      "Find open TODOs in the workspace",
    ]);
    const store = state.aiSessions.activeStore();
    await store.sendMessage("hi");
    const userTurn = store.messages().find((t) => t.role === "user")!;
    expect((userTurn.context ?? []).map((i) => i.path)).toEqual(["other.md"]);
  }

  it("uses a singular suggestion for an empty Markdown active file and another mentioned file", async () => {
    await checkActiveVariantSentSet("empty.md");
  });

  it("uses a singular suggestion for an Excalidraw active file and another mentioned file", async () => {
    await checkActiveVariantSentSet("flow.excalidraw");
  });

  it("counts an @-mentioned file even though its chip hides behind the token (F1a)", () => {
    const state = inlineReferenceState();
    // No active file; the mention resolves through the host's canonical
    // channel, exactly like the tree's "Add to chat".
    state.addFileMention({ content: "doc", label: "doc.md", path: "doc.md", rootId: "r" });
    flush();
    const { baseElement } = render(() => (
      <AiPanel
        store={readyStore()}
        activeFileContext={state.activeFileContext()}
        sentContextItems={state.sentContextItems}
        contextItems={state.aiContextItems()}
        mentionFiles={() => [DOC_MENTION]}
        providerLabel="Mock"
      />
    ));
    // Mentioning doc.md tokenizes it: the chip hides behind the inline token,
    // but the file is attached and the chat sends it.
    typeComposer(baseElement, "@doc.md");
    pickFirstMention(baseElement);
    expect(baseElement.querySelectorAll(".ai-context-chip")).toHaveLength(0);
    // One sent document → the three singular suggestions (counting the chip
    // list instead left the count at 0 → the TODO suggestion only).
    expect(suggestionButtons()).toEqual([
      "Summarize this document",
      "Outline the main sections",
      "Find open TODOs in the workspace",
    ]);
  });

  it("counts the active document once when the tree adds the same file (F1b)", () => {
    const state = inlineReferenceState();
    const pane = state.paneManager.activePane();
    pane.setSelectedFile({ name: "doc.md", path: "doc.md", kind: "file" });
    pane.setSelectedRootId("r");
    pane.setEditorContent("# doc content");
    flush();
    // "Add to chat" on the already-open file: the active chip AND an explicit
    // chip exist. getContext drops the duplicate by path, so ONE document
    // goes out — the count must not double it.
    state.addFileMention({ content: "doc", label: "doc.md", path: "doc.md", rootId: "r" });
    flush();
    render(() => (
      <AiPanel
        store={readyStore()}
        activeFileContext={state.activeFileContext()}
        sentContextItems={state.sentContextItems}
        contextItems={state.aiContextItems()}
        mentionFiles={() => WORKSPACE}
        providerLabel="Mock"
      />
    ));
    expect(suggestionButtons()).toEqual([
      "Summarize this document",
      "Outline the main sections",
      "Find open TODOs in the workspace",
    ]);
  });

  it("stays plural when the attached file differs from the active one (F1c)", () => {
    const state = inlineReferenceState();
    const pane = state.paneManager.activePane();
    pane.setSelectedFile({ name: "doc.md", path: "doc.md", kind: "file" });
    pane.setSelectedRootId("r");
    pane.setEditorContent("# doc content");
    flush();
    state.addFileMention({ content: "other", label: "other.md", path: "other.md", rootId: "r" });
    flush();
    render(() => (
      <AiPanel
        store={readyStore()}
        activeFileContext={state.activeFileContext()}
        sentContextItems={state.sentContextItems}
        contextItems={state.aiContextItems()}
        mentionFiles={() => WORKSPACE}
        providerLabel="Mock"
      />
    ));
    // Active doc.md + explicit other.md: no duplicate → TWO documents.
    const names = suggestionButtons();
    expect(names).toContain("Summarize these documents");
    expect(names).toContain("Outline the main sections of these documents");
    expect(names).toContain("Find open TODOs in the workspace");
    expect(names).not.toContain("Summarize this document");
    expect(names).not.toContain("Outline the main sections");
  });

  it("does not count a folder as a document (F1d, folder rule)", () => {
    const state = inlineReferenceState();
    // getContext sends a folder as a kind="folder" listing block, never as a
    // document — only files count, so the document suggestions stay hidden.
    state.addFileMention({
      content: "- src/a.md",
      kind: "folder",
      label: "src/",
      path: "src",
      rootId: "r",
    });
    flush();
    render(() => (
      <AiPanel
        store={readyStore()}
        contextItems={state.aiContextItems()}
        mentionFiles={() => WORKSPACE}
        providerLabel="Mock"
      />
    ));
    const names = suggestionButtons();
    expect(names).not.toContain("Summarize this document");
    expect(names).not.toContain("Summarize these documents");
    expect(names).toContain("Find open TODOs in the workspace");
  });

  it("counts a file next to a folder as exactly one document", () => {
    const state = inlineReferenceState();
    state.addFileMention({
      content: "- src/a.md",
      kind: "folder",
      label: "src/",
      path: "src",
      rootId: "r",
    });
    state.addFileMention({ content: "doc", label: "doc.md", path: "doc.md", rootId: "r" });
    flush();
    render(() => (
      <AiPanel
        store={readyStore()}
        contextItems={state.aiContextItems()}
        mentionFiles={() => WORKSPACE}
        providerLabel="Mock"
      />
    ));
    expect(suggestionButtons()).toEqual([
      "Summarize this document",
      "Outline the main sections",
      "Find open TODOs in the workspace",
    ]);
  });

  it("counts an active chip as the open document whatever its extension (F1d, PDF-active variant)", () => {
    // The host's active-file memo only produces the chip for text documents
    // and Excalidraw scenes — images and PDFs never become activeFileContext
    // (create-app-state.ts, the activeFileContext memo) — so a lone open PDF
    // shows the no-document suggestions (the "no document is open" test
    // above). When a chip IS present the panel counts it as the one open
    // document whatever its extension: the kind gating lives in the app
    // state and the panel does not re-derive it.
    render(() => (
      <AiPanel
        store={readyStore()}
        activeFileContext={{ label: "spec.pdf", path: "spec.pdf" }}
        sentContextItems={() => [
          { id: "active:spec.pdf", kind: "file", label: "spec.pdf", path: "spec.pdf", content: "pdf" },
        ]}
        mentionFiles={() => WORKSPACE}
        providerLabel="Mock"
      />
    ));
    expect(suggestionButtons()).toEqual([
      "Summarize this document",
      "Outline the main sections",
      "Find open TODOs in the workspace",
    ]);
  });
});

describe("AiPanel — draft registry: context never leaks across chats, drafts outlive the pane (MRK-104, review F1/F3/F4)", () => {
  const FILES: AiMentionEntry[] = [
    { label: "alpha.md", path: "a/alpha.md", rootId: "r" },
  ];
  const ALPHA_ITEM: AiContextItem = {
    content: "ALPHA-CONTENT",
    id: "mention:r:a/alpha.md",
    kind: "file",
    label: "alpha.md",
    path: "a/alpha.md",
    rootId: "r",
  };
  const SEL_ITEM: AiContextItem = {
    content: "SEL-CONTENT",
    id: "selection:doc.md:10-20",
    kind: "selection",
    label: "doc.md:3-7",
    path: "doc.md",
  };

  function typeText(baseElement: HTMLElement, value: string, caret?: number): HTMLTextAreaElement {
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    ta.value = value;
    const at = caret ?? value.length;
    ta.setSelectionRange(at, at);
    fire.input(ta);
    return ta;
  }

  function pickMention(baseElement: HTMLElement, index = 0): void {
    fire.mouseDown(baseElement.querySelectorAll(".ai-mention-item")[index]!);
  }

  /** App state with a recording provider: the REAL aiSessions + the REAL
   *  getContext (create-app-state.ts) — the send path the F1 decision is
   *  about. createAppState installs the draft registry wired to addAiContext. */
  function draftAppState() {
    const outgoing: AIMessage[][] = [];
    const provider: AIProvider = {
      async *chat(messages) {
        outgoing.push([...messages]);
        yield { type: "text-delta", text: "ok" };
        yield { type: "done" };
      },
      async complete() {
        return "";
      },
      async embed() {
        return [];
      },
    };
    const deps = {
      applyTheme: vi.fn(),
      convertAdoc: vi.fn(async () => ({ html: "", frontmatter: null })),
      convertMarkdown: vi.fn(async () => ({ html: "", frontmatter: null })),
      getStoredTheme: vi.fn<() => ThemeMode>(() => "system" as ThemeMode),
      createAIProvider: () => provider,
    };
    const { state, dispose } = createRoot((d) => ({ state: createAppState(deps), dispose: d }));
    flush();
    onTestFinished(dispose);
    return { state, outgoing };
  }

  /** The host half of a mention: resolve + attach the item like the app's
   *  onAddFileMention does (synchronously in the test). */
  function mentionHost(state: ReturnType<typeof draftAppState>["state"]) {
    return (f: AiMentionEntry) =>
      state.addAiContext({
        id: `mention:${f.rootId}:${f.path}`,
        kind: f.kind === "dir" ? "folder" : "file",
        label: f.label,
        path: f.path,
        rootId: f.rootId,
        content: ALPHA_ITEM.content,
      });
  }

  it("F1(a): parking a draft in chat A takes its mention item out of the global context — B's chips and B's send never see it", async () => {
    const { state, outgoing } = draftAppState();
    // The app boots onto a usable chat (create-app-state AI-first default):
    // that boot session IS chat A — the panel is bound to its store.
    const aId = state.aiSessions.activeId()!;
    const { baseElement } = render(() => (
      <AiPanel
        store={state.aiSessions.activeStore()}
        contextItems={state.aiContextItems()}
        mentionFiles={() => FILES}
        onRemoveContext={state.removeAiContext}
        onMention={mentionHost(state)}
      />
    ));
    // Chat A: mention alpha.md — the host lands its item.
    typeText(baseElement, "@al");
    pickMention(baseElement);
    flush();
    expect(state.aiContextItems()).toHaveLength(1);
    // Switch to chat B: the switch parks A's draft AND its item.
    const bId = state.aiSessions.createSession();
    flush();
    expect(state.aiSessions.activeId()).toBe(bId);
    // F1: the item left the global context — B's chip bar shows no chip for
    // it, and aiContextItems (the source getContext reads for EVERY send,
    // create-app-state.ts) excludes it.
    expect(state.aiContextItems()).toHaveLength(0);
    expect(
      [...baseElement.querySelectorAll(".ai-context-chip")].some((c) =>
        c.textContent?.includes("alpha.md"),
      ),
    ).toBe(false);
    // B sends: the outgoing message carries no alpha content.
    const taB = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    taB.value = "hi from B";
    fire.input(taB);
    fire.keyDown(taB, { key: "Enter" });
    await waitFor(() => expect(outgoing).toHaveLength(1));
    expect(outgoing[0]!.at(-1)?.content).toContain("hi from B");
    expect(outgoing[0]!.at(-1)?.content).not.toContain("ALPHA-CONTENT");
    // F1(b): back to A — the draft rides back with its token AND the same
    // item re-attaches to the global context.
    state.aiSessions.activateSession(aId);
    flush();
    const taA = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    expect(taA.value).toContain("@alpha.md");
    expect(baseElement.querySelector(".ai-inline-mention")?.textContent).toBe("@alpha.md");
    expect(state.aiContextItems()).toEqual([ALPHA_ITEM]);
  });

  it("F1(c): a parked selection token's item leaves the context too — it comes back with the draft", () => {
    const { state } = draftAppState();
    const aId = state.aiSessions.activeId()!; // the boot session is chat A
    state.addAiContext(SEL_ITEM);
    const { baseElement } = render(() => (
      <AiPanel
        store={state.aiSessions.activeStore()}
        contextItems={state.aiContextItems()}
        inlineReferenceHost={state.aiInlineReferenceHost}
        onRemoveContext={state.removeAiContext}
      />
    ));
    state.requestAiInlineReference(SEL_ITEM.id, SEL_ITEM.label);
    flush();
    const tokened = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!.value;
    expect(tokened).toContain("@doc.md:3-7");
    const bId = state.aiSessions.createSession();
    flush();
    expect(state.aiSessions.activeId()).toBe(bId);
    // F1 variant (c): the selection token's item left the global context.
    expect(state.aiContextItems()).toHaveLength(0);
    state.aiSessions.activateSession(aId);
    flush();
    const ta = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    expect(ta.value).toBe(tokened);
    expect(state.aiContextItems()).toEqual([SEL_ITEM]);
  });

  it("MRK-104(d): unmounting the pane (Outline/References) parks the draft; remounting restores it with its items", () => {
    const store = readyStore();
    const { items, land, remove } = listHost(() => store);
    land(ALPHA_ITEM);
    const first = render(() => (
      <AiPanel
        store={store}
        contextItems={items()}
        mentionFiles={() => FILES}
        onRemoveContext={remove}
      />
    ));
    const ta = typeText(first.baseElement, "draft @al");
    pickMention(first.baseElement);
    const tokened = first.baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!.value;
    expect(tokened).toBe("draft @alpha.md ");
    // The pane unmounts with a live draft + token: parked, and F1 — the item
    // left the global context with them.
    first.unmount();
    flush();
    expect(items()).toHaveLength(0);
    // Back to the chat: the pane mounts, the draft (text + token) and the
    // SAME item come back.
    const second = render(() => (
      <AiPanel
        store={store}
        contextItems={items()}
        mentionFiles={() => FILES}
        onRemoveContext={remove}
      />
    ));
    flush();
    const ta2 = second.baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    expect(ta2.value).toBe(tokened);
    expect(second.baseElement.querySelector(".ai-inline-mention")?.textContent).toBe("@alpha.md");
    expect(items()).toEqual([ALPHA_ITEM]);
  });

  it("F3: a draft erased before an edit never rides back, also after leaving the chat during the edit", () => {
    const [store, setStore] = createSignal(
      createAiChatStore({
        getProvider: () => createMockProvider({ reply: () => "x", chunkDelayMs: 0 }),
        initialMessages: [
          { role: "user", content: "q1" },
          { role: "assistant", content: "a1" },
        ],
      }),
    );
    const first = store();
    const { baseElement } = render(() => <AiPanel store={store()} providerLabel="Mock" />);
    const composer = () =>
      baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    typeText(baseElement, "draft foo");
    setStore(readyStore());
    flush();
    setStore(first);
    flush();
    // The draft was parked on the way out and restored on the way back...
    expect(composer().value).toBe("draft foo");
    // ...then cleared, and a past turn loaded for editing...
    typeText(baseElement, "");
    fire.click(baseElement.querySelector('[aria-label="Edit and resend"]')!);
    expect(baseElement.querySelector(".ai-editing-bar")).not.toBeNull();
    // ...and the chat left WHILE EDITING: the edit is back (MRK-238), and
    // behind it there is no draft, so the erased one does not resurface.
    setStore(readyStore());
    flush();
    setStore(first);
    flush();
    expect(composer().value).toBe("q1");
    fire.click(baseElement.querySelector(".ai-editing-bar button")!);
    expect(composer().value).toBe("");
  });

  it("MRK-104/F4: closing a chat and reopening it from history restores its draft — keyed by session id, not by the store object", () => {
    const { state } = draftAppState();
    // The boot session (the app's AI-first default) is the chat being closed
    // and reopened — the panel is bound to its store from mount.
    const aId = state.aiSessions.activeId()!;
    const { baseElement } = render(() => (
      <AiPanel
        store={state.aiSessions.activeStore()}
        contextItems={state.aiContextItems()}
        mentionFiles={() => FILES}
        onRemoveContext={state.removeAiContext}
        onMention={mentionHost(state)}
      />
    ));
    typeText(baseElement, "remember me @al");
    pickMention(baseElement);
    flush();
    expect(state.aiContextItems()).toHaveLength(1);
    const storeBefore = state.aiSessions.activeStore();
    // Close the chat (teardown disposes its store) — the draft parks on the
    // switch to the no-chat store.
    state.aiSessions.closeSession(aId);
    flush();
    expect(state.aiSessions.activeId()).toBeNull();
    // Reopen from history: a NEW store object, the SAME conversation id.
    state.aiSessions.openFromHistory(aId);
    flush();
    const storeAfter = state.aiSessions.activeStore();
    expect(storeAfter).not.toBe(storeBefore);
    expect(storeAfter.sessionId).toBe(storeBefore.sessionId);
    const taBack = baseElement.querySelector<HTMLTextAreaElement>(".ai-composer-input")!;
    expect(taBack.value).toContain("remember me @alpha.md");
    expect(baseElement.querySelector(".ai-inline-mention")?.textContent).toBe("@alpha.md");
    expect(state.aiContextItems()).toEqual([ALPHA_ITEM]);
  });
});

describe("AiPanel — the mention list is made per mention (MRK-412)", () => {
  const ROOT: AiMentionEntry = { kind: "dir", label: "ws/", path: "", rootId: "r" };
  const ALPHA: AiMentionEntry = { kind: "file", label: "alpha.md", path: "a/alpha.md", rootId: "r" };

  function typeInto(baseElement: HTMLElement, value: string): void {
    const ta = baseElement.querySelector(".ai-composer-input") as HTMLTextAreaElement;
    ta.value = value;
    ta.setSelectionRange(value.length, value.length);
    fire.input(ta);
  }

  it("makes none with the chat on the screen and the tree changing, once for a mention of several letters", () => {
    const store = readyStore();
    const [files, setFiles] = createSignal<AiMentionEntry[]>([ROOT, ALPHA]);
    let made = 0;
    const mentionFiles = (): AiMentionEntry[] => {
      made += 1;
      return files();
    };
    const { baseElement } = render(() => <AiPanel store={store} mentionFiles={mentionFiles} />);
    // The chat is on the screen: the list was not made for that.
    expect(made).toBe(0);
    // The tree changes underneath it: still nothing to make.
    setFiles((list) => [...list, { kind: "file", label: "beta.md", path: "beta.md", rootId: "r" }]);
    flush();
    expect(made).toBe(0);
    // The mention starts: the list is made — once, not for each key.
    typeInto(baseElement, "@a");
    expect(made).toBe(1);
    typeInto(baseElement, "@al");
    typeInto(baseElement, "@alp");
    expect(made).toBe(1);
    expect(baseElement.querySelectorAll(".ai-mention-item").length).toBeGreaterThan(0);
    // The mention ends and the list is let go: the tree changing again makes
    // nothing, and the next mention makes it anew.
    typeInto(baseElement, "@alp done");
    expect(baseElement.querySelectorAll(".ai-mention-item")).toHaveLength(0);
    setFiles((list) => [...list, { kind: "file", label: "gamma.md", path: "gamma.md", rootId: "r" }]);
    flush();
    expect(made).toBe(1);
    typeInto(baseElement, "@g");
    expect(made).toBe(2);
    const rows = Array.from(baseElement.querySelectorAll(".ai-mention-item")).map(
      (row) => row.textContent ?? "",
    );
    expect(rows.some((row) => row.includes("gamma.md"))).toBe(true);
  });

  it("a file that appears while the mention is open is found, as before", () => {
    const store = readyStore();
    const [files, setFiles] = createSignal<AiMentionEntry[]>([ROOT]);
    const { baseElement } = render(() => <AiPanel store={store} mentionFiles={() => files()} />);
    typeInto(baseElement, "@ne");
    // Nothing of the workspace answers "ne": no row is shown.
    expect(baseElement.querySelectorAll(".ai-mention-item")).toHaveLength(0);
    // The watcher brings the file the person is typing for, mid-mention.
    setFiles((list) => [...list, { kind: "file", label: "new.md", path: "new.md", rootId: "r" }]);
    flush();
    const rows = Array.from(baseElement.querySelectorAll(".ai-mention-item")).map(
      (row) => row.textContent ?? "",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("new.md");
  });
});
