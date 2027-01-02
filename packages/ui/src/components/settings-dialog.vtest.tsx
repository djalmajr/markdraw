import { createSignal, flush, merge } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, getAllByRole, getByRole, queryAllByRole, render, screen, waitFor, within } from "@solidjs/testing-library";
import type { ByRoleMatcher } from "@testing-library/dom";
import { effectiveKeys, setStoredKeybinding } from "@markdraw/core/keybindings.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { MCP_ID_TAKEN, SettingsDialog, parseStoredSettingsSection } from "./settings-dialog.tsx";
import { ConfirmDialog } from "./confirm-dialog.tsx";
import { Toaster } from "./ui/toast.tsx";
import { toast } from "@ui-sdk/solid/toast";

afterEach(cleanup);

// MRK-86: the dialog remembers the last visited section in localStorage;
// start every test from the first-open state so persistence cannot leak
// between tests in this file.
const LAST_SECTION_KEY = "markdraw-settings-last-section";
beforeEach(() => {
  localStorage.removeItem(LAST_SECTION_KEY);
});

const PROVIDERS = [
  { id: "anthropic", name: "Anthropic", models: ["claude-sonnet-4-6"] },
  { id: "ollama", name: "Ollama (local)", models: [] },
];

function setup(overrides: Record<string, unknown> = {}) {
  const onTierChange = vi.fn();
  const onListModels = vi.fn(async () => ["m1", "m2"]);
  const onSaveProvider = vi.fn();
  // ConfirmDialog is mounted alongside (as the app shell does) so imperative
  // confirm() calls render a real in-DOM dialog the tests can interact with.
  const result = render(() => (
    <>
      <SettingsDialog
        open
        onClose={() => {}}
        aiProviders={PROVIDERS}
        selectedModel={null}
        indexingTier="lite"
        onTierChange={onTierChange}
        onListModels={onListModels as never}
        onSaveProvider={onSaveProvider as never}
        {...overrides}
      />
      <ConfirmDialog />
    </>
  ));
  return { ...result, onTierChange, onListModels, onSaveProvider };
}

describe("SettingsDialog", () => {
  it("renders the vertical nav and opens on the AI section (Manage models)", () => {
    const { baseElement } = setup();
    expect(baseElement.querySelectorAll('[role="tab"]').length).toBe(8);
    // The AI section opens on the OpenCode-style Manage models view.
    expect(baseElement.querySelector(".settings-models-search")).not.toBeNull();
    expect(baseElement.querySelector(".settings-provider-list")).toBeNull();
  });

  function openCatalog(baseElement: HTMLElement): void {
    fireEvent.click(baseElement.querySelector(".settings-models-search .ai-mp-icon-btn") as HTMLElement);
    flush();
  }

  it("switches sections via the nav rail", () => {
    const { baseElement } = setup();
    const indexingTab = [...baseElement.querySelectorAll('[role="tab"]')].find((t) =>
      /indexing/i.test(t.textContent ?? ""),
    );
    fireEvent.click(indexingTab!);
    flush();
    expect(baseElement.querySelector(".settings-tiers")).not.toBeNull();
  });

  it("connect flow: catalog → provider → Continue fires onConnectProvider", () => {
    const onConnectProvider = vi.fn();
    const { baseElement } = setup({ onConnectProvider });
    openCatalog(baseElement);
    // The catalog lists the providers + a Custom entry.
    const row = [...baseElement.querySelectorAll(".settings-catalog-row")].find((r) =>
      /Anthropic/.test(r.textContent ?? ""),
    )!;
    fireEvent.click(row);
    flush();
    // The per-provider sub-page has a single API-key field + Continue.
    const keyInput = baseElement.querySelector('input[type="password"]') as HTMLInputElement;
    fireEvent.input(keyInput, { target: { value: "sk-x" } });
    flush();
    const cont = [...baseElement.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "Continue",
    )!;
    fireEvent.click(cont);
    flush();
    expect(onConnectProvider).toHaveBeenCalledWith({ providerId: "anthropic", apiKey: "sk-x" });
  });

  it("catalog → back returns to Manage models", () => {
    const { baseElement } = setup();
    openCatalog(baseElement);
    expect(baseElement.querySelector(".settings-catalog")).not.toBeNull();
    fireEvent.click(baseElement.querySelector(".settings-back") as HTMLElement);
    flush();
    expect(baseElement.querySelector(".settings-models-search")).not.toBeNull();
  });

  it("Manage models: renders per-model toggles and fires onToggleModel", () => {
    const onToggleModel = vi.fn();
    const { baseElement } = setup({
      allModels: [
        { id: "openai", name: "OpenAI", models: [{ value: "openai/gpt-4o", label: "GPT-4o" }] },
      ],
      hiddenModels: [],
      onToggleModel,
    });
    const row = [...baseElement.querySelectorAll(".settings-models-row")].find((r) =>
      /GPT-4o/.test(r.textContent ?? ""),
    );
    expect(row).not.toBeUndefined();
    const sw = row!.querySelector('[role="switch"]') as HTMLElement;
    fireEvent.click(sw);
    flush();
    expect(onToggleModel).toHaveBeenCalledWith("openai/gpt-4o");
  });

  it("Manage models: a provider header toggle flips all its models", () => {
    const onToggleModel = vi.fn();
    const { baseElement } = setup({
      allModels: [
        {
          id: "openai",
          name: "OpenAI",
          models: [
            { value: "openai/a", label: "A" },
            { value: "openai/b", label: "B" },
          ],
        },
      ],
      hiddenModels: [],
      onToggleModel,
    });
    const group = [...baseElement.querySelectorAll(".settings-models-group")].find((g) =>
      /OpenAI/i.test(g.textContent ?? ""),
    )!;
    fireEvent.click(group.querySelector('[role="switch"]') as HTMLElement);
    flush();
    // All visible → the group toggle hides every model.
    expect(onToggleModel).toHaveBeenCalledWith("openai/a");
    expect(onToggleModel).toHaveBeenCalledWith("openai/b");
  });

  it("Manage models: the edit icon opens the provider sub-page; Remove provider confirms then fires onRemoveProvider", async () => {
    const onRemoveProvider = vi.fn();
    const onToggleModel = vi.fn();
    const { baseElement } = setup({
      allModels: [
        {
          // Merged group: two provider ids behind one base name — remove must
          // receive BOTH (each model ref carries its own "provider/" prefix).
          id: "OpenCode Go",
          name: "OpenCode Go",
          models: [
            { value: "opencode-go/big-model", label: "Big Model" },
            { value: "opencode-go-chat/chat-model", label: "Chat Model" },
          ],
        },
        { id: "openai", name: "OpenAI", models: [{ value: "openai/gpt-4o", label: "GPT-4o" }] },
      ],
      hiddenModels: [],
      onRemoveProvider,
      onToggleModel,
    });
    // The header carries no remove button — just the name label, an edit
    // pencil, and the group toggle.
    expect(
      baseElement.querySelectorAll('.settings-models-group button[aria-label="Remove provider"]')
        .length,
    ).toBe(0);
    // The name is a plain label; the explicit pencil opens the sub-page.
    expect(baseElement.querySelectorAll("button.settings-models-group-name").length).toBe(0);
    const editBtn = [
      ...baseElement.querySelectorAll("button.ai-mp-icon-btn"),
    ].find((b) => /Edit provider: OpenCode Go/i.test(b.getAttribute("aria-label") ?? "")) as HTMLElement;
    fireEvent.click(editBtn);
    flush();
    // Navigating via the pencil must not flip the group toggle.
    expect(onToggleModel).not.toHaveBeenCalled();
    // Provider sub-page: connect controls + the separated destructive action.
    expect(baseElement.querySelector('input[type="password"]')).not.toBeNull();
    const removeBtn = [...baseElement.querySelectorAll("button.settings-danger-btn")].find(
      (b) => (b.textContent ?? "").trim() === "Remove provider",
    ) as HTMLElement;
    expect(removeBtn).not.toBeUndefined();
    fireEvent.click(removeBtn);
    flush();
    // The real ConfirmDialog (mounted by setup) opens in the DOM; confirm it.
    const confirmBtn = await waitFor(() => {
      const found = [...baseElement.querySelectorAll("button")].find(
        (b) => (b.textContent ?? "").trim() === "Confirm",
      );
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    fireEvent.click(confirmBtn);
    flush();
    await waitFor(() => {
      expect(onRemoveProvider).toHaveBeenCalledWith(["opencode-go", "opencode-go-chat"]);
    });
    // After removal the view returns to Manage models.
    await waitFor(() => {
      expect(baseElement.querySelector(".settings-models-search")).not.toBeNull();
    });
  });

  it("Manage models: the search box filters the list", () => {
    const { baseElement } = setup({
      allModels: [
        {
          id: "openai",
          name: "OpenAI",
          models: [
            { value: "openai/gpt", label: "GPT-4o" },
            { value: "openai/o1", label: "o1" },
          ],
        },
      ],
      hiddenModels: [],
      onToggleModel: vi.fn(),
    });
    const search = baseElement.querySelector(".settings-models-search input") as HTMLInputElement;
    fireEvent.input(search, { target: { value: "gpt" } });
    flush();
    const rows = [...baseElement.querySelectorAll(".settings-models-row")].map((r) => r.textContent ?? "");
    expect(rows.some((t) => /GPT-4o/.test(t))).toBe(true);
    expect(rows.some((t) => /o1/.test(t))).toBe(false);
  });

  it("Custom provider: catalog → Custom → fills the form and submits", () => {
    const onSaveCustomProvider = vi.fn();
    const { baseElement } = setup({ onSaveCustomProvider });
    openCatalog(baseElement);
    const customRow = [...baseElement.querySelectorAll(".settings-catalog-row")].find((r) =>
      /custom provider/i.test(r.textContent ?? ""),
    )!;
    fireEvent.click(customRow);
    flush();
    const custom = baseElement.querySelector(".settings-custom") as HTMLElement;
    expect(custom).not.toBeNull();
    const inputs = custom.querySelectorAll("input");
    fireEvent.input(inputs[0]!, { target: { value: "myprov" } }); // id
    flush();
    fireEvent.input(inputs[2]!, { target: { value: "https://api.x/v1" } }); // baseURL
    flush();
    fireEvent.input(inputs[4]!, { target: { value: "m1" } }); // model id
    flush();
    fireEvent.input(inputs[5]!, { target: { value: "Model One" } }); // model name
    flush();
    const submit = [...custom.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "Add provider",
    )!;
    fireEvent.click(submit);
    flush();
    expect(onSaveCustomProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "myprov",
        baseURL: "https://api.x/v1",
        models: [{ id: "m1", name: "Model One" }],
      }),
    );
  });

  it("selecting a tier calls onTierChange", () => {
    const { baseElement, onTierChange } = setup();
    const indexingTab = [...baseElement.querySelectorAll('[role="tab"]')].find((t) =>
      /indexing/i.test(t.textContent ?? ""),
    );
    fireEvent.click(indexingTab!);
    flush();
    const offCard = [...baseElement.querySelectorAll('[role="radio"]')].find((c) =>
      /^Off/.test(c.textContent ?? ""),
    );
    fireEvent.click(offCard!);
    flush();
    expect(onTierChange).toHaveBeenCalledWith("off");
  });

  it("Editor section: renders the editor toggles and fires their change handlers", () => {
    const onWrapTextChange = vi.fn();
    const { baseElement } = setup({ wrapText: true, onWrapTextChange });
    const editorTab = [...baseElement.querySelectorAll('[role="tab"]')].find((t) =>
      /^Editor/.test(t.textContent ?? ""),
    );
    fireEvent.click(editorTab!);
    flush();
    // The placeholder is gone — the section now carries the mirrored toolbar
    // toggles. Find the "Wrap text" row and flip its switch (currently on) →
    // the handler fires with false.
    const wrapRow = [...baseElement.querySelectorAll(".settings-row")].find((r) =>
      /Wrap text/.test(r.textContent ?? ""),
    );
    expect(wrapRow).not.toBeUndefined();
    const wrapSwitch = wrapRow!.querySelector('[role="switch"]') as HTMLElement;
    fireEvent.click(wrapSwitch);
    flush();
    expect(onWrapTextChange).toHaveBeenCalledWith(false);
  });

  function openMcpSection(baseElement: HTMLElement) {
    const mcpTab = [...baseElement.querySelectorAll('[role="tab"]')].find((t) =>
      /MCP/i.test(t.textContent ?? ""),
    );
    fireEvent.click(mcpTab!);
    flush();
  }

  function openSkillsSection(baseElement: HTMLElement) {
    const skillsTab = [...baseElement.querySelectorAll('[role="tab"]')].find((t) =>
      /Skills/i.test(t.textContent ?? ""),
    );
    fireEvent.click(skillsTab!);
    flush();
  }

  it("renders discovered skills and opens a detail sub-page", () => {
    const longDescription =
      "Review changes before shipping with enough detail to require opening the skill detail page.";
    const { baseElement } = setup({
      skills: [
        {
          id: "skill:review",
          name: "review",
          description: longDescription,
          slashCommands: ["work-review"],
          scope: "project",
          sources: [
            {
              tool: "claude",
              scope: "global",
              path: "/home/.claude/skills/review/SKILL.md",
              active: false,
            },
            {
              tool: "codex",
              scope: "project",
              path: "/repo/.codex/skills/review/SKILL.md",
              active: true,
            },
          ],
        },
      ],
    });
    openSkillsSection(baseElement);
    expect(baseElement.textContent).toContain("Agent skills");
    expect(baseElement.textContent).not.toContain("settings_skills_title");
    expect(baseElement.textContent).not.toContain("settings_skills_desc");
    const card = baseElement.querySelector(".settings-mcp-card") as HTMLElement;
    expect(card.textContent).toContain("review");
    expect(card.textContent).toContain(longDescription);
    expect(card.textContent).toContain("Preferred source Codex");
    expect(baseElement.querySelectorAll(".settings-mcp-tool-chip")).toHaveLength(2);
    expect(card.tagName).toBe("BUTTON");

    fireEvent.click(card);
    flush();
    expect(baseElement.textContent).toContain(longDescription);
    expect(baseElement.textContent).toContain("Slash commands");
    expect(baseElement.textContent).toContain("/work-review");
    expect(baseElement.textContent).toContain("/repo/.codex/skills/review/SKILL.md");

    fireEvent.click(baseElement.querySelector(".settings-back") as HTMLElement);
    flush();
    expect(baseElement.textContent).toContain("Agent skills");
  });

  function openAddForm(baseElement: HTMLElement) {
    fireEvent.click(baseElement.querySelector(".settings-mcp-new-row") as HTMLElement);
    flush();
  }

  it("renders the MCP add-server form (id field + transport select)", () => {
    const { baseElement } = setup();
    openMcpSection(baseElement);
    openAddForm(baseElement);
    // id field is the first settings input in the form
    expect(baseElement.querySelector(".settings-input.ai-composer-input")).not.toBeNull();
    // transport select uses the Kobalte listbox trigger
    expect(baseElement.querySelector('[aria-haspopup="listbox"]')).not.toBeNull();
  });

  it("the add form is collapsed until the New MCP Server row is clicked", () => {
    const { baseElement } = setup();
    openMcpSection(baseElement);
    expect(baseElement.querySelector(".settings-input.ai-composer-input")).toBeNull();
    const newRow = baseElement.querySelector(".settings-mcp-new-row") as HTMLElement;
    expect(newRow.textContent).toContain("New MCP Server");
    fireEvent.click(newRow);
    flush();
    expect(baseElement.querySelector(".settings-input.ai-composer-input")).not.toBeNull();
  });

  it("the add view replaces the list (AI-style sub-page) and back returns discarding the draft", () => {
    const { baseElement } = setup();
    openMcpSection(baseElement);
    openAddForm(baseElement);
    // Sub-page: the list/new-row give way to the form + back header.
    expect(baseElement.querySelector(".settings-mcp-new-row")).toBeNull();
    const idInput = baseElement.querySelector(
      ".settings-input.ai-composer-input",
    ) as HTMLInputElement;
    fireEvent.input(idInput, { target: { value: "draft-id" } });
    flush();
    fireEvent.click(baseElement.querySelector(".settings-back") as HTMLElement);
    flush();
    // Back on the list view; reopening shows a clean form (draft discarded).
    expect(baseElement.querySelector(".settings-mcp-new-row")).not.toBeNull();
    openAddForm(baseElement);
    const reopened = baseElement.querySelector(
      ".settings-input.ai-composer-input",
    ) as HTMLInputElement;
    expect(reopened.value).toBe("");
  });

  it("filling id + selecting http transport + Add calls onSaveMcpServer with the right shape", async () => {
    const onSaveMcpServer = vi.fn();
    const { baseElement } = setup({ onSaveMcpServer });
    openMcpSection(baseElement);
    openAddForm(baseElement);
    const idInput = baseElement.querySelector(
      ".settings-input.ai-composer-input",
    ) as HTMLInputElement;
    fireEvent.input(idInput, { target: { value: "search" } });
    flush();
    // open the transport Select and pick "http" (pointerdown drives Kobalte)
    const trigger = baseElement.querySelector('[aria-haspopup="listbox"]') as HTMLElement;
    fireEvent.pointerDown(trigger, { pointerType: "mouse", button: 0 });
    flush();
    const httpOption = await waitFor(() => {
      const found = [...baseElement.querySelectorAll('[role="option"]')].find(
        (o) => (o.textContent ?? "").trim() === "http",
      );
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    fireEvent.pointerDown(httpOption, { pointerType: "mouse", button: 0 });
    flush();
    fireEvent.pointerUp(httpOption, { pointerType: "mouse", button: 0 });
    flush();
    fireEvent.click(httpOption);
    flush();
    // url field appears for http transport
    const urlInput = await waitFor(() => {
      const inputs = [
        ...baseElement.querySelectorAll(".settings-input.ai-composer-input"),
      ] as HTMLInputElement[];
      const found = inputs.find((i) => i.placeholder === "https://…");
      expect(found).toBeTruthy();
      return found as HTMLInputElement;
    });
    fireEvent.input(urlInput, { target: { value: "https://mcp.example.com" } });
    flush();
    const addBtn = [...baseElement.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "Add server",
    );
    fireEvent.click(addBtn!);
    flush();
    await waitFor(() => {
      expect(onSaveMcpServer).toHaveBeenCalledWith({
        id: "search",
        enabled: true,
        isNew: true,
        transport: "http",
        url: "https://mcp.example.com",
      });
    });
  });

  it("Remove on a listed server calls onRemoveMcpServer with its id", () => {
    const onRemoveMcpServer = vi.fn();
    const { baseElement } = setup({
      onRemoveMcpServer,
      mcpServers: [
        {
          id: "memory",
          name: "Memory",
          transport: "stdio",
          enabled: true,
          connected: true,
          toolCount: 3,
        },
      ],
    });
    openMcpSection(baseElement);
    const removeBtn = baseElement.querySelector(
      '.settings-mcp-card button[aria-label="Remove"]',
    ) as HTMLElement;
    fireEvent.click(removeBtn);
    flush();
    expect(onRemoveMcpServer).toHaveBeenCalledWith("memory");
  });

  it("Authorize on a discovered MCP server calls onAuthorizeMcpServer with its id", () => {
    const onAuthorizeMcpServer = vi.fn();
    const { baseElement } = setup({
      onAuthorizeMcpServer,
      mcpServers: [
        {
          id: "discovered:memory",
          name: "memory-personal",
          transport: "http",
          enabled: true,
          connected: false,
          requiresAuth: true,
          url: "https://memory.example/mcp",
          discovered: { tools: ["claude", "codex"], scope: "global" },
        },
      ],
    });
    openMcpSection(baseElement);
    const authorize = [...baseElement.querySelectorAll("button")].find((button) =>
      /Authorize/.test(button.textContent ?? ""),
    ) as HTMLElement;
    fireEvent.click(authorize);
    flush();
    expect(onAuthorizeMcpServer).toHaveBeenCalledWith("discovered:memory");
  });

  it("a pending discovered server offers Allow and Don't allow", async () => {
    const onApproveMcpServer = vi.fn();
    const onDenyMcpServer = vi.fn();
    const { baseElement } = setup({
      onApproveMcpServer,
      onDenyMcpServer,
      mcpServers: [{
        id: "discovered:mem", name: "mem", transport: "http", enabled: true, connected: false,
        url: "https://m/mcp", decision: "pending",
        discovered: { tools: ["claude"], scope: "global" },
      }],
    });
    openMcpSection(baseElement);
    const buttons = [...baseElement.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Allow");
    expect(buttons).toContain("Don't allow");
    fireEvent.click([...baseElement.querySelectorAll("button")].find((b) => b.textContent === "Allow")!);
    flush();
    expect(onApproveMcpServer).toHaveBeenCalledWith("discovered:mem");
    await new Promise((resolve) => setTimeout(resolve, 10));
    flush();
    fireEvent.click([...baseElement.querySelectorAll("button")].find((b) => b.textContent === "Don't allow")!);
    flush();
    expect(onDenyMcpServer).toHaveBeenCalledWith("discovered:mem");
  });

  it("a denied discovered server can be allowed again; an allowed one can be taken back", () => {
    const onApproveMcpServer = vi.fn();
    const onRevokeMcpServer = vi.fn();
    const { baseElement } = setup({
      onApproveMcpServer,
      onRevokeMcpServer,
      mcpServers: [
        { id: "discovered:denied", name: "denied", transport: "http", enabled: true, connected: false, url: "https://d/mcp", decision: "denied", discovered: { tools: ["claude"], scope: "global" } },
        { id: "discovered:ok", name: "ok", transport: "http", enabled: true, connected: true, url: "https://o/mcp", decision: "allowed", discovered: { tools: ["codex"], scope: "project" } },
      ],
    });
    openMcpSection(baseElement);
    const allow = [...baseElement.querySelectorAll("button")].find((b) => b.textContent === "Allow")!;
    fireEvent.click(allow);
    flush();
    expect(onApproveMcpServer).toHaveBeenCalledWith("discovered:denied");
    const revoke = [...baseElement.querySelectorAll("button")].find((b) => b.textContent === "Take back")!;
    fireEvent.click(revoke);
    flush();
    expect(onRevokeMcpServer).toHaveBeenCalledWith("discovered:ok");
  });

  it("a stdio server card renders the name and the mono command subtitle", () => {
    const { baseElement } = setup({
      mcpServers: [
        {
          id: "memory",
          name: "Memory",
          transport: "stdio",
          enabled: true,
          connected: true,
          toolCount: 2,
          command: "bunx",
          args: ["@modelcontextprotocol/server-memory"],
        },
      ],
    });
    openMcpSection(baseElement);
    const card = baseElement.querySelector(".settings-mcp-card") as HTMLElement;
    expect(card.querySelector(".settings-mcp-card-name")?.textContent).toBe("Memory");
    expect(card.querySelector(".settings-mcp-cmd")?.textContent).toBe(
      "bunx @modelcontextprotocol/server-memory",
    );
    // Avatar shows the first letter of the name, with the status dot inside.
    const avatar = card.querySelector(".settings-mcp-avatar") as HTMLElement;
    expect(avatar.textContent).toContain("M");
    expect(avatar.querySelector(".settings-mcp-status-dot-connected")).not.toBeNull();
  });

  describe("Manage models — refresh por provider", () => {
    const allModels = [
      {
        id: "openai",
        name: "OpenAI",
        models: [{ value: "openai/gpt-5", label: "GPT-5" }],
      },
    ];
    const cacheInfo = {
      openai: { fetchedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString() },
    };

    it("mostra o ícone só para grupos conectados com fonte, com rótulo e tooltip", () => {
      const { baseElement } = setup({
        allModels: [
          ...allModels,
          {
            id: "anthropic",
            name: "Anthropic",
            models: [{ value: "anthropic/claude", label: "Claude" }],
          },
        ],
        refreshableProviders: ["openai"],
        modelCacheInfo: cacheInfo,
      });
      const icons = baseElement.querySelectorAll("[data-group-refresh]");
      expect(icons.length).toBe(1);
      const icon = icons[0] as HTMLElement;
      expect(icon.getAttribute("data-group-refresh")).toBe("openai");
      expect(icon.getAttribute("aria-label")).toContain("Refresh models");
      expect(icon.getAttribute("aria-label")).toContain("Updated:");
      expect(icon.getAttribute("title")).toBe(icon.getAttribute("aria-label"));
    });

    it("o clique passa todos os ids do grupo (OpenCode Go)", () => {
      const onRefreshModels = vi.fn(async () => {});
      const { baseElement } = setup({
        allModels: [
          {
            id: "opencode",
            name: "OpenCode Go",
            models: [
              { value: "opencode-go/claude", label: "Claude" },
              { value: "opencode-go-chat/glm", label: "GLM" },
            ],
          },
        ],
        refreshableProviders: ["opencode-go", "opencode-go-chat"],
        onRefreshModels: onRefreshModels as never,
      });
      fireEvent.click(baseElement.querySelector("[data-group-refresh]") as HTMLElement);
      flush();
      expect(onRefreshModels).toHaveBeenCalledTimes(1);
      expect(onRefreshModels).toHaveBeenCalledWith(["opencode-go", "opencode-go-chat"]);
    });

    it("gira enquanto atualiza e mostra erro curto sem detalhe técnico", async () => {
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const onRefreshModels = vi.fn(() => pending);
      const { baseElement } = setup({
        allModels,
        refreshableProviders: ["openai"],
        onRefreshModels: onRefreshModels as never,
      });
      const icon = baseElement.querySelector("[data-group-refresh]") as HTMLElement;
      fireEvent.click(icon);
      flush();
      expect(icon.querySelector("svg.animate-spin")).not.toBeNull();
      expect(icon.hasAttribute("disabled")).toBe(true);
      finish();
      await waitFor(() => expect(icon.querySelector("svg.animate-spin")).toBeNull());
      expect(baseElement.querySelector(".ai-refresh-error")).toBeNull();

      // Segundo clique: falha com um erro que tenta carregar uma chave.
      onRefreshModels.mockImplementationOnce(() =>
        Promise.reject(new Error("Authorization Bearer SECRET-TOKEN failed")),
      );
      fireEvent.click(icon);
      await waitFor(() => expect(baseElement.querySelector(".ai-refresh-error")).not.toBeNull());
      const error = baseElement.querySelector(".ai-refresh-error") as HTMLElement;
      expect(error.textContent).toContain("Could not update the model list.");
      expect(error.textContent).not.toContain("SECRET-TOKEN");
      expect(icon.querySelector("svg.animate-spin")).toBeNull();
    });

    it("o botão de texto Refresh da sub-página usa o mesmo handler", () => {
      const onRefreshModels = vi.fn(async () => {});
      const { baseElement } = setup({
        allModels,
        refreshableProviders: ["openai"],
        onRefreshModels: onRefreshModels as never,
      });
      const edit = [...baseElement.querySelectorAll(".settings-models-group button")].find((b) =>
        (b.getAttribute("aria-label") ?? "").startsWith("Edit provider"),
      ) as HTMLElement;
      fireEvent.click(edit);
      flush();
      const textButton = [...baseElement.querySelectorAll("button")].find(
        (b) => (b.textContent ?? "").trim() === "Refresh models",
      ) as HTMLElement;
      expect(textButton).not.toBeUndefined();
      fireEvent.click(textButton);
      flush();
      expect(onRefreshModels).toHaveBeenCalledWith(["openai"]);
    });
  });

  it("tool chips collapse past 6 and expand via Show more / Show less", () => {
    const tools = ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"];
    const { baseElement } = setup({
      mcpServers: [
        {
          id: "search",
          transport: "http",
          enabled: true,
          connected: true,
          toolCount: tools.length,
          tools,
          url: "https://mcp.example.com",
        },
      ],
    });
    openMcpSection(baseElement);
    expect(baseElement.querySelectorAll(".settings-mcp-tool-chip").length).toBe(6);
    const toggle = baseElement.querySelector(".settings-mcp-show-toggle") as HTMLElement;
    expect(toggle.textContent).toContain("Show more (2)");
    fireEvent.click(toggle);
    flush();
    expect(baseElement.querySelectorAll(".settings-mcp-tool-chip").length).toBe(8);
    expect(toggle.textContent).toContain("Show less");
    fireEvent.click(toggle);
    flush();
    expect(baseElement.querySelectorAll(".settings-mcp-tool-chip").length).toBe(6);
  });

  describe("Servidor MCP do Markdraw — máscara de segredos", () => {
    function maskSwitch(baseElement: HTMLElement): HTMLElement {
      return getByRole(baseElement, "switch", { name: "Mask secrets", hidden: true });
    }

    function confirmDialog(baseElement: HTMLElement): HTMLElement | null {
      return (
        [...baseElement.querySelectorAll('[data-slot="alert-dialog-content"]')].find((el) =>
          (el.textContent ?? "").includes("Turn off secret masking?"),
        ) ?? null
      );
    }

    function deferredSetter() {
      let resolve!: () => void;
      const setter = vi.fn(
        (_value: boolean) =>
          new Promise<void>((r) => {
            resolve = r;
          }),
      );
      return { setter, resolve: () => resolve() };
    }

    it("começa mascarado e separa o servidor externo dos servidores do assistente", () => {
      const { baseElement } = setup();
      openMcpSection(baseElement);
      expect(baseElement.textContent).toContain("Markdraw MCP server");
      expect(baseElement.textContent).toContain("MCP servers");
      expect(maskSwitch(baseElement).getAttribute("aria-checked")).toBe("true");
      expect(baseElement.querySelector('[role="status"]')).toBeNull();
    });

    it("mostra o estado salvo falso e o aviso permanente", () => {
      const { baseElement } = setup({
        mcpServerMaskSecrets: false,
        onSetMcpServerMaskSecrets: vi.fn(async () => {}),
      });
      openMcpSection(baseElement);
      expect(maskSwitch(baseElement).getAttribute("aria-checked")).toBe("false");
      expect(baseElement.querySelector('[role="status"]')?.textContent).toBe(
        "Secret masking is off",
      );
    });

    it("desligar chama o handler sem diálogo próprio: a confirmação é a nativa", async () => {
      const setter = vi.fn(async () => {});
      const { baseElement } = setup({
        mcpServerMaskSecrets: true,
        onSetMcpServerMaskSecrets: setter,
      });
      openMcpSection(baseElement);
      fireEvent.click(maskSwitch(baseElement));
      flush();
      expect(confirmDialog(baseElement)).toBeNull();
      await waitFor(() => {
        expect(setter).toHaveBeenCalledWith(false);
      });
    });

    it("desligar só vale quando a promessa resolve, com o controle desabilitado no meio", async () => {
      const { setter, resolve } = deferredSetter();
      const { baseElement } = setup({
        mcpServerMaskSecrets: true,
        onSetMcpServerMaskSecrets: setter,
      });
      openMcpSection(baseElement);
      fireEvent.click(maskSwitch(baseElement));
      flush();
      await waitFor(() => {
        expect(setter).toHaveBeenCalledWith(false);
      });
      expect(maskSwitch(baseElement).getAttribute("aria-checked")).toBe("true");
      const pending = maskSwitch(baseElement);
      expect(
        pending.hasAttribute("disabled") || pending.getAttribute("aria-disabled") === "true",
      ).toBe(true);
      expect(baseElement.querySelector('[role="status"]')).toBeNull();
      resolve();
      await waitFor(() => {
        expect(maskSwitch(baseElement).getAttribute("aria-checked")).toBe("false");
      });
      expect(baseElement.querySelector('[role="status"]')?.textContent).toBe(
        "Secret masking is off",
      );
    });

    it("cancelar o diálogo nativo (resultado declined) mantém a chave ligada, sem erro", async () => {
      for (const reason of ["declined", new Error("declined")]) {
        const setter = vi.fn(async () => {
          throw reason;
        });
        const { baseElement } = setup({
          mcpServerMaskSecrets: true,
          onSetMcpServerMaskSecrets: setter,
        });
        openMcpSection(baseElement);
        fireEvent.click(maskSwitch(baseElement));
        flush();
        await waitFor(() => {
          expect(setter).toHaveBeenCalledWith(false);
        });
        await waitFor(() => {
          const control = maskSwitch(baseElement);
          expect(control.hasAttribute("disabled") || control.getAttribute("aria-disabled") === "true").toBe(false);
        });
        expect(maskSwitch(baseElement).getAttribute("aria-checked")).toBe("true");
        expect(baseElement.querySelector('[role="alert"]')).toBeNull();
        expect(baseElement.querySelector('[role="status"]')).toBeNull();
        cleanup();
      }
    });

    it("ligar não pede confirmação e espera a promessa", async () => {
      const { setter, resolve } = deferredSetter();
      const { baseElement } = setup({
        mcpServerMaskSecrets: false,
        onSetMcpServerMaskSecrets: setter,
      });
      openMcpSection(baseElement);
      fireEvent.click(maskSwitch(baseElement));
      flush();
      expect(setter).toHaveBeenCalledWith(true);
      expect(confirmDialog(baseElement)).toBeNull();
      expect(maskSwitch(baseElement).getAttribute("aria-checked")).toBe("false");
      resolve();
      await waitFor(() => {
        expect(maskSwitch(baseElement).getAttribute("aria-checked")).toBe("true");
      });
      expect(baseElement.querySelector('[role="status"]')).toBeNull();
    });

    it("uma falha real volta ao estado anterior e mostra erro curto", async () => {
      const setter = vi.fn(async () => {
        throw new Error("ipc failed");
      });
      const { baseElement } = setup({
        mcpServerMaskSecrets: true,
        onSetMcpServerMaskSecrets: setter,
      });
      openMcpSection(baseElement);
      fireEvent.click(maskSwitch(baseElement));
      flush();
      await waitFor(() => {
        expect(baseElement.querySelector('[role="alert"]')?.textContent).toBe(
          "Could not change secret masking.",
        );
      });
      expect(maskSwitch(baseElement).getAttribute("aria-checked")).toBe("true");
      expect(baseElement.querySelector('[role="status"]')).toBeNull();
    });
  });
});

function openAppearance(baseElement: HTMLElement): void {
  const tab = [...baseElement.querySelectorAll('[role="tab"]')].find((t) =>
    /appearance/i.test(t.textContent ?? ""),
  );
  fireEvent.click(tab!);
  flush();
}

function withPlatform<T>(platform: string, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(navigator, "platform");
  Object.defineProperty(navigator, "platform", { configurable: true, value: platform });
  try {
    return run();
  } finally {
    if (original) Object.defineProperty(navigator, "platform", original);
    else Reflect.deleteProperty(navigator, "platform");
  }
}

describe("SettingsDialog — tray icon toggle", () => {
  const PLATFORMS = [
    {
      name: "macOS",
      platform: "MacIntel",
      label: "Show icon in the menu bar",
      description: "Without the icon, closing the window hides it and Markdraw stays in the Dock.",
    },
    {
      name: "Windows",
      platform: "Win32",
      label: "Show icon in the notification area",
      description: "Without the icon, closing the window minimizes it.",
    },
    {
      name: "Linux",
      platform: "Linux x86_64",
      label: "Show icon in the system tray",
      description: "Without the icon, closing the window minimizes it.",
    },
  ];

  it("is hidden when the host does not pass the props (extension)", () => {
    const { baseElement } = setup();
    openAppearance(baseElement);
    expect(baseElement.textContent).not.toContain("Show icon in");
    expect(baseElement.querySelector('[data-slot="field-label"]')).toBeNull();
  });

  for (const item of PLATFORMS) {
    it(`uses the ${item.name} label and calls the handler`, () => {
      const onShowTrayIconChange = vi.fn();
      withPlatform(item.platform, () => {
        const { baseElement } = setup({
          showTrayIcon: true,
          onShowTrayIconChange,
        });
        openAppearance(baseElement);
        expect(baseElement.textContent).toContain("Window");
        expect(baseElement.textContent).toContain(item.label);
        expect(baseElement.textContent).toContain(item.description);
        const fieldLabel = [...baseElement.querySelectorAll<HTMLLabelElement>('[data-slot="field-label"]')]
          .find((element) => element.textContent?.trim() === item.label);
        expect(fieldLabel).toBeDefined();
        const control = baseElement.querySelector<HTMLElement>(
          `[role="switch"][id="${fieldLabel!.getAttribute("for")}"]`,
        );
        expect(control).not.toBeNull();
        expect(control!.getAttribute("aria-checked")).toBe("true");
        fireEvent.click(control!);
        flush();
        expect(onShowTrayIconChange).toHaveBeenCalledWith(false);
      });
    });
  }

  it("keeps the accessible name and description associated across locale changes", () => {
    withPlatform("MacIntel", () => {
      try {
        switchLocale("en");
        flush();
        const { baseElement } = setup({ showTrayIcon: true, onShowTrayIconChange: vi.fn() });
        openAppearance(baseElement);
        const labelElement = baseElement.querySelector<HTMLLabelElement>('[data-slot="field-label"]')!;
        const description = baseElement.querySelector<HTMLElement>('[data-slot="field-description"]')!;
        const control = baseElement.querySelector<HTMLElement>(
          `[role="switch"][id="${labelElement.getAttribute("for")}"]`,
        )!;
        expect(labelElement.control).toBe(control);
        expect(control.getAttribute("aria-labelledby")).toBe(labelElement.id);
        expect(control.getAttribute("aria-describedby")).toBe(description.id);
        expect(labelElement.textContent).toContain("Show icon in the menu bar");

        for (const [locale, labelText, descriptionText] of [
          ["pt-BR", "Mostrar ícone na barra de menus", "Sem o ícone, fechar a janela a esconde e o Markdraw continua no Dock."],
          ["es", "Mostrar icono en la barra de menús", "Sin el icono, cerrar la ventana la oculta y Markdraw sigue en el Dock."],
        ] as const) {
          switchLocale(locale);
          flush();
          expect(labelElement.textContent).toContain(labelText);
          expect(description.textContent).toContain(descriptionText);
          expect(control.getAttribute("aria-labelledby")).toBe(labelElement.id);
          expect(control.getAttribute("aria-describedby")).toBe(description.id);
          expect(control.getAttribute("aria-label")).toBeNull();
        }
      } finally {
        switchLocale("en");
        flush();
      }
    });
  });
});

describe("SettingsDialog last visited section (MRK-86)", () => {
  function navTab(baseElement: HTMLElement, name: RegExp): HTMLElement {
    const tab = [...baseElement.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) =>
      name.test(t.textContent ?? ""),
    );
    expect(tab, `nav tab matching ${name}`).toBeDefined();
    return tab!;
  }

  it("parseStoredSettingsSection maps missing or unknown values to the first section", () => {
    // The fallback contract: corrupt/renamed/older values never crash the
    // dialog — they behave like a first-ever open.
    expect(parseStoredSettingsSection(null)).toBe("ai");
    expect(parseStoredSettingsSection(undefined)).toBe("ai");
    expect(parseStoredSettingsSection("")).toBe("ai");
    expect(parseStoredSettingsSection("bogus")).toBe("ai");
    expect(parseStoredSettingsSection("Keybindings")).toBe("ai");
    // Known sections round-trip.
    expect(parseStoredSettingsSection("keybindings")).toBe("keybindings");
    expect(parseStoredSettingsSection("about")).toBe("about");
  });

  it("first open (nothing stored) starts on the AI section", () => {
    const { baseElement } = setup();
    expect(navTab(baseElement, /^AI assistant$/).getAttribute("aria-selected")).toBe("true");
    expect(baseElement.querySelector(".settings-models-search")).not.toBeNull();
  });

  it("reopening the dialog restores the last visited section", () => {
    const first = setup();
    fireEvent.click(navTab(first.baseElement, /keybindings/i));
    flush();
    // The choice is persisted under the app's preference key.
    expect(localStorage.getItem(LAST_SECTION_KEY)).toBe("keybindings");
    cleanup();
    // Second open: the shell unmounts the dialog on close, so the mount
    // re-initializes the section signal — from the stored value now.
    const second = setup();
    expect(navTab(second.baseElement, /keybindings/i).getAttribute("aria-selected")).toBe("true");
    expect(navTab(second.baseElement, /^AI assistant$/).getAttribute("aria-selected")).toBe("false");
    // The keybindings section is fronted, not the AI section's models view.
    expect(second.baseElement.querySelector(".settings-models-search")).toBeNull();
  });

  it("an unknown stored section falls back to the AI section", () => {
    // Late/corrupt arrival: a value from an older app or a tampered store.
    localStorage.setItem(LAST_SECTION_KEY, "not-a-section");
    const { baseElement } = setup();
    expect(navTab(baseElement, /^AI assistant$/).getAttribute("aria-selected")).toBe("true");
    expect(baseElement.querySelector(".settings-models-search")).not.toBeNull();
  });

  it("a request for a page counts once, and also while the dialog is open", () => {
    localStorage.setItem(LAST_SECTION_KEY, "keybindings");
    const [request, setRequest] = createSignal<{ section: "mcp" } | undefined>({ section: "mcp" });
    // As the app: the same request is there for each dialog that opens.
    const host = () => ({ get sectionRequest() { return request(); }, onSectionShown: () => { setRequest(undefined); } });
    const selected = (dialog: HTMLElement) => dialog.querySelector('[role="tab"][aria-selected="true"]')!.textContent;
    const first = setup(host());
    flush();
    expect(selected(first.baseElement)).toBe("MCP servers");
    fireEvent.click(navTab(first.baseElement, /^About$/));
    flush();
    setRequest({ section: "mcp" });
    flush();
    expect(selected(first.baseElement)).toBe("MCP servers");
    cleanup();
    const second = setup(host());
    flush();
    expect(selected(second.baseElement)).toBe("About");
  });

  it("an explicit initialSection still overrides the stored section", () => {
    localStorage.setItem(LAST_SECTION_KEY, "keybindings");
    const { baseElement } = setup({ initialSection: "about" });
    expect(navTab(baseElement, /^About$/).getAttribute("aria-selected")).toBe("true");
  });
});

describe("SettingsDialog About commit row (MRK-89)", () => {
  function openAbout(baseElement: HTMLElement): void {
    const aboutTab = [...baseElement.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) =>
      /about/i.test(t.textContent ?? ""),
    );
    expect(aboutTab).toBeDefined();
    fireEvent.click(aboutTab!);
    flush();
  }

  it("hides the commit row when the build injected no SHA", () => {
    // No define → no key on import.meta.env → the row is not rendered at all.
    const { baseElement } = setup();
    openAbout(baseElement);
    expect(baseElement.querySelector(".settings-prose")).not.toBeNull();
    expect(baseElement.textContent).not.toMatch(/commit/i);
  });

  it("shows the injected build commit in the About section", () => {
    vi.stubEnv("__MARKDRAW_BUILD_COMMIT__", "abc1234");
    try {
      const { baseElement } = setup();
      openAbout(baseElement);
      expect(baseElement.textContent).toMatch(/commit/i);
      expect(baseElement.querySelector(".settings-prose code")?.textContent).toBe("abc1234");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("SettingsDialog names and language (MRK-230, MRK-232)", () => {
  type Locale = "en" | "pt-BR" | "es";
  const LOCALES: Locale[] = ["en", "pt-BR", "es"];
  const speak = (locale: Locale) => {
    switchLocale(locale);
    flush();
  };
  beforeEach(() => speak("en"));
  afterEach(() => {
    cleanup();
    speak("en");
  });

  const SECTIONS = ["ai", "mcp", "skills", "indexing", "editor", "appearance", "keybindings", "about"] as const;
  type Section = (typeof SECTIONS)[number];

  const everything = (initialSection: Section) => ({
    initialSection,
    aiProviders: [
      { id: "openai", name: "OpenAI", models: ["gpt"] },
      { id: "claude-cli", name: "Claude CLI", models: ["c"], connectMode: "cli-subscription" },
    ],
    // One provider twice (key and subscription), with the same model.
    allModels: [
      { id: "openai", name: "OpenAI", origin: "api", models: [{ value: "openai/gpt", label: "GPT" }] },
      { id: "openai-cli", name: "OpenAI", origin: "subscription", models: [{ value: "openai-cli/gpt", label: "GPT" }] },
    ],
    refreshableProviders: ["openai", "openai-cli"],
    embeddingModelGroups: [{ id: "openai", name: "OpenAI", models: [{ value: "openai/embed", label: "Embed 3" }] }],
    embeddingSelectedModel: "openai/embed",
    onSelectEmbeddingModel: vi.fn(),
    onSaveCustomProvider: vi.fn(),
    onRemoveProvider: vi.fn(),
    onRefreshModels: vi.fn(),
    onShowTrayIconChange: vi.fn(),
    showTrayIcon: true,
    onOpenExternal: vi.fn(),
    onShowReleaseNotes: vi.fn(),
    onSetMcpServerMaskSecrets: vi.fn(async () => {}),
    platform: "other",
    mcpServers: [
      { id: "files", name: "Files", transport: "stdio", command: "node", connected: true, enabled: true, toolCount: 0 },
      // The same name as the other one, in the same group of the list.
      { id: "files-2", name: "Files", transport: "stdio", command: "node", connected: true, enabled: true, toolCount: 0 },
      {
        id: "found", transport: "stdio", command: "node", connected: false, enabled: true, toolCount: 0,
        discovered: { tools: ["claude"], scope: "project" },
      },
    ],
    skills: [{
      id: "s", name: "review", scope: "project", slashCommands: ["r"],
      sources: [
        { tool: "codex", scope: "project", path: "/r", active: true },
        { tool: "claude", scope: "global", path: "/g", active: false },
      ],
    }],
  });
  const open = (section: Section) => {
    const view = setup(everything(section));
    return screen.getAllByRole("alertdialog").find((d) => view.baseElement.contains(d))!;
  };
  const click = (element: Element | null | undefined) => {
    expect(element).toBeTruthy();
    fireEvent.click(element!);
    flush();
  };

  /** Pages of a section that a click opens. */
  const PAGES: [string, Section, (dialog: HTMLElement) => void][] = [
    ...SECTIONS.map((s): [string, Section, (dialog: HTMLElement) => void] => [s, s, () => {}]),
    ["ai: list of providers", "ai", (d) => click(getByRole(d, "button", { name: "Connect provider" }))],
    ["ai: a provider", "ai", (d) => click(getAllByRole(d, "button", { name: "Edit provider: OpenAI" })[0])],
    ["ai: custom provider", "ai", (d) => {
      click(getByRole(d, "button", { name: "Connect provider" }));
      click(getByRole(d, "button", { name: "Custom provider" }));
      click(getByRole(d, "button", { name: "Add model" }));
    }],
    ["mcp: new server", "mcp", (d) => click(d.querySelector(".settings-mcp-new-row"))],
    ["mcp: edit a server", "mcp", (d) => click(getAllByRole(d, "button", { name: "Edit" })[0])],
    ["skills: a skill", "skills", (d) => click(d.querySelector(".settings-skill-card"))],
  ];

  /** The names of the elements of a role. The hidden field that a select keeps
   *  for a form is out: nobody hears it. */
  const namesOf = (dialog: HTMLElement, role: ByRoleMatcher) => {
    const names: [Element, string][] = [];
    queryAllByRole(dialog, role, { name: (name, element) => names.push([element, name]) > 0 });
    return names.filter(([element]) => !element.closest('[aria-hidden="true"]'));
  };
  /** What a person hears of each control: its group, when it has one, and its name. */
  const heard = (dialog: HTMLElement) => {
    const groups = new Map(namesOf(dialog, "group"));
    return [
      ...groups.values(),
      ...(["button", "switch", "combobox", "radio", "radiogroup", "textbox", "tab"] as const).flatMap((role) =>
        namesOf(dialog, role).map(([element, name]) => {
          const group = groups.get(element.closest('[role="group"]')!);
          return group === undefined ? name : `${group} > ${name}`;
        })),
    ];
  };

  it.each(PAGES)("no two controls are heard the same way: %s", (_name, section, go) => {
    setStoredKeybinding("app.settings", { mac: ["⌘", "1"], other: ["Ctrl", "1"] });
    setStoredKeybinding("help.shortcuts", { mac: ["⌘", "2"], other: ["Ctrl", "2"] });
    try {
      const dialog = open(section);
      go(dialog);
      for (const locale of LOCALES) {
        speak(locale);
        const all = heard(dialog);
        expect(all.length).toBeGreaterThan(SECTIONS.length);
        expect(all.filter((name, i) => all.indexOf(name) !== i), locale).toEqual([]);
      }
    } finally {
      localStorage.removeItem("markdraw-keybindings");
    }
  });

  it("tells the servers of one name, the providers of one name and the models of a form apart", () => {
    const names = (dialog: HTMLElement) => namesOf(dialog, "group").map(([, name]) => name);
    expect(names(open("mcp"))).toEqual(["Files (files)", "Files (files-2)", "found"]);
    cleanup();
    expect(names(open("ai"))).toEqual(["OpenAI · API", "OpenAI · Subscription"]);
  });

  it("the form of a provider keeps its fields and what was typed when the language changes", () => {
    const dialog = open("ai");
    click(getByRole(dialog, "button", { name: "Connect provider" }));
    click(getByRole(dialog, "button", { name: "Custom provider" }));
    click(getByRole(dialog, "button", { name: "Add model" }));
    const type = (field: HTMLElement, value: string) => {
      fireEvent.input(field, { target: { value } });
      flush();
      return field;
    };
    const model = (name: string) => within(getByRole(dialog, "group", { name }));
    const provider = type(getByRole(dialog, "textbox", { name: "Display name" }), "Mine");
    const first = type(model("Model 1").getByRole("textbox", { name: "Model ID" }), "small");
    const second = type(model("Model 2").getByRole("textbox", { name: "Model display name" }), "Large one");
    for (const [locale, name, group, id, shown, remove] of [
      ["pt-BR", "Nome de exibição", "Modelo", "ID do modelo", "Nome de exibição do modelo", "Remover modelo"],
      ["es", "Nombre visible", "Modelo", "ID del modelo", "Nombre visible del modelo", "Quitar modelo"],
      ["en", "Display name", "Model", "Model ID", "Model display name", "Remove model"],
    ] as const) {
      speak(locale);
      expect(getByRole(dialog, "textbox", { name })).toBe(provider);
      expect(provider).toHaveProperty("value", "Mine");
      expect(model(`${group} 1`).getByRole("textbox", { name: id })).toBe(first);
      expect(first).toHaveProperty("value", "small");
      expect(model(`${group} 2`).getByRole("textbox", { name: shown })).toBe(second);
      expect(second).toHaveProperty("value", "Large one");
      expect(model(`${group} 2`).getByRole("button", { name: remove })).toBeTruthy();
    }
    // The second row becomes the first one, with its text.
    click(model("Model 1").getByRole("button", { name: "Remove model" }));
    expect(queryAllByRole(dialog, "group", { name: /^Model/ }).length).toBe(1);
    expect(model("Model 1").getByRole("textbox", { name: "Model display name" })).toHaveProperty("value", "Large one");
  });

  it.each(PAGES)("every control has a name: %s", (_name, section, go) => {
    const dialog = open(section);
    go(dialog);
    let controls = 0;
    for (const role of ["button", "switch", "combobox", "radio", "radiogroup", "textbox", "tab"] as const) {
      const names = namesOf(dialog, role);
      controls += names.length;
      expect(names.filter(([, name]) => name === "").map(([element]) => element.outerHTML), role).toEqual([]);
    }
    expect(controls).toBeGreaterThan(SECTIONS.length);
    // A password field has no role: its name is the text it points to.
    for (const field of dialog.querySelectorAll('input[type="password"]')) {
      expect(dialog.querySelector(`[id="${field.getAttribute("aria-labelledby")}"]`)?.textContent).toBe(
        "API key (stored in OS keychain)",
      );
    }
  });

  // Role and name in English, Portuguese and Spanish.
  type Named = [string, string, string, string];
  const REPEATED = ["OpenAI", "GPT", "Files", "Edit provider: OpenAI", "Editar provedor: OpenAI", "Editar proveedor: OpenAI"];
  it.each([
    ["editor", () => {}, [
      ["switch", "Wrap text", "Quebrar linha", "Ajustar texto"],
      ["switch", "Line numbers", "Números de linha", "Números de línea"],
      ["switch", "Show invisibles", "Mostrar invisíveis", "Mostrar invisibles"],
      ["switch", "Sync scroll", "Rolagem sincronizada", "Desplazamiento sincronizado"],
      ["combobox", "Indentation", "Indentação", "Indentación"],
      ["combobox", "Indent size", "Tamanho da indentação", "Tamaño de indentación"],
    ]],
    ["appearance", () => {}, [
      ["combobox", "Theme", "Tema", "Tema"],
      ["combobox", "Document font", "Fonte do documento", "Fuente del documento"],
      ["combobox", "Font size", "Tamanho da fonte", "Tamaño de fuente"],
    ]],
    ["indexing", () => {}, [
      ["radiogroup", "Workspace indexing", "Indexação do workspace", "Indexación del workspace"],
      ["radio", "Off", "Desligado", "Desactivado"],
      ["radio", "Fast", "Rápido", "Rápido"],
      ["radio", "Complete", "Completo", "Completo"],
      [
        "button",
        "Provider for meaning-based search Embed 3",
        "Provedor para busca por significado Embed 3",
        "Proveedor para búsqueda por significado Embed 3",
      ],
    ]],
    ["ai", () => {}, [
      ["textbox", "Search models…", "Buscar modelos…", "Buscar modelos…"],
      ["switch", "Streaming responses (beta)", "Respostas em streaming (beta)", "Respuestas en streaming (beta)"],
      ["switch", "OpenAI", "OpenAI", "OpenAI"],
      ["switch", "GPT", "GPT", "GPT"],
      ["button", "Edit provider: OpenAI", "Editar provedor: OpenAI", "Editar proveedor: OpenAI"],
      ["button", "Close", "Fechar", "Cerrar"],
    ]],
    ["ai", (d) => {
      click(getByRole(d, "button", { name: "Connect provider" }));
      click(getByRole(d, "button", { name: "Custom provider" }));
    }, [
      ["textbox", "Provider ID", "ID do provedor", "ID del proveedor"],
      ["textbox", "Display name", "Nome de exibição", "Nombre visible"],
      ["textbox", "Base URL", "Base URL", "Base URL"],
      ["group", "Model 1", "Modelo 1", "Modelo 1"],
      ["textbox", "Model ID", "ID do modelo", "ID del modelo"],
      ["textbox", "Model display name", "Nome de exibição do modelo", "Nombre visible del modelo"],
      ["navigation", "Breadcrumb", "Trilha de navegação", "Ruta de navegación"],
    ]],
    ["mcp", () => {}, [
      ["switch", "Mask secrets", "Mascarar segredos", "Enmascarar secretos"],
      ["switch", "Import MCP servers from OpenCode", "Importar servidores MCP do OpenCode", "Importar servidores MCP de OpenCode"],
      ["switch", "Files", "Files", "Files"],
    ]],
    ["mcp", (d) => click(d.querySelector(".settings-mcp-new-row")), [
      ["textbox", "ID", "ID", "ID"],
      ["textbox", "Name (optional)", "Nome (opcional)", "Nombre (opcional)"],
      ["combobox", "Transport", "Transporte", "Transporte"],
      ["textbox", "Command", "Comando", "Comando"],
      ["textbox", "Arguments (space-separated)", "Argumentos (separados por espaço)", "Argumentos (separados por espacios)"],
    ]],
    ["keybindings", () => {}, [
      ["button", "Settings Ctrl+,", "Configurações Ctrl+,", "Ajustes Ctrl+,"],
    ]],
  ] as [Section, (dialog: HTMLElement) => void, Named[]][])("names in the three languages: %s (%#)", (section, go, rows) => {
    const dialog = open(section);
    go(dialog);
    for (const locale of ["en", "pt-BR", "es", "en"] as const) {
      speak(locale);
      for (const row of rows) {
        const name = row[1 + LOCALES.indexOf(locale)]!;
        // The provider and the server that come twice are told apart by their group.
        const times = REPEATED.includes(name) ? 2 : 1;
        expect(queryAllByRole(dialog, row[0], { name }).length, `${locale}: ${row[0]} "${name}"`).toBe(times);
      }
    }
  });

  it("names the fields of an http server", () => {
    const view = setup({
      ...everything("mcp"),
      mcpServers: [{ id: "web", transport: "http", url: "https://x", connected: false, enabled: true, toolCount: 0 }],
    });
    click(getByRole(view.baseElement, "button", { name: "Edit" }));
    for (const name of ["URL", "Headers (one per line, Key: Value)"]) {
      expect(getByRole(view.baseElement, "textbox", { name })).toBeTruthy();
    }
  });

  it("describes a tier by its text, apart from the name", () => {
    const dialog = open("indexing");
    const radio = getByRole(dialog, "radio", { name: "Fast" });
    const description = dialog.querySelector(`[id="${radio.getAttribute("aria-describedby")}"]`);
    expect(description?.textContent).toContain("quickly finds notes");
  });

  it("the captions of the skills and of a discovered server follow the language, open and opened again", () => {
    const caption = (dialog: HTMLElement) => dialog.querySelector(".settings-mcp-badge")!.textContent;
    const chips = (dialog: HTMLElement) =>
      [...dialog.querySelectorAll(".settings-mcp-tool-chip")].map((c) => c.textContent);
    const expected = {
      en: ["Preferred source Codex · project", ["Codex · project", "Claude · global"], "Discovered via Claude · project"],
      "pt-BR": ["Fonte preferida Codex · projeto", ["Codex · projeto", "Claude · global"], "Descoberto via Claude · projeto"],
      es: ["Fuente preferida Codex · proyecto", ["Codex · proyecto", "Claude · global"], "Descubierto vía Claude · proyecto"],
    } as const;
    for (const section of ["skills", "mcp"] as const) {
      const check = (dialog: HTMLElement, locale: Locale) => {
        const [preferred, tools, discovered] = expected[locale];
        expect(caption(dialog)).toBe(section === "skills" ? preferred : discovered);
        if (section === "skills") expect(chips(dialog)).toEqual(tools);
      };
      const dialog = open(section);
      for (const locale of ["pt-BR", "es", "pt-BR", "en", "pt-BR"] as const) {
        speak(locale);
        check(dialog, locale);
      }
      cleanup();
      const again = open(section);
      check(again, "pt-BR");
      speak("en");
      check(again, "en");
      cleanup();
    }
  });

  it("the groups and the rows of Keybindings follow the language, open and opened again", () => {
    const groups = (dialog: HTMLElement) => [...dialog.querySelectorAll(".settings-kb-group-title")].map((g) => g.textContent);
    const rows = (dialog: HTMLElement) => [...dialog.querySelectorAll(".settings-kb-desc")].map((d) => d.textContent);
    const expected = {
      en: [["Tabs", "Navigation", "AI", "Help"], "New tab"],
      "pt-BR": [["Abas", "Navegação", "IA", "Ajuda"], "Nova aba"],
      es: [["Pestañas", "Navegación", "IA", "Ayuda"], "Nueva pestaña"],
    } as const;
    const check = (dialog: HTMLElement, locale: Locale) => {
      expect([...groups(dialog)].sort()).toEqual([...expected[locale][0]].sort());
      expect(rows(dialog)).toContain(expected[locale][1]);
    };
    const dialog = open("keybindings");
    for (const locale of ["en", "pt-BR", "es", "pt-BR", "en", "pt-BR"] as const) {
      speak(locale);
      check(dialog, locale);
    }
    cleanup();
    const again = open("keybindings");
    check(again, "pt-BR");
    speak("en");
    check(again, "en");
  });

  it("an error on the screen follows the language", async () => {
    const dialogView = setup({
      ...everything("mcp"),
      onSetMcpServerMaskSecrets: vi.fn(async () => { throw new Error("disk"); }),
    });
    const alert = () => dialogView.baseElement.querySelector('[role="alert"]')?.textContent;
    click(getByRole(dialogView.baseElement, "switch", { name: "Mask secrets" }));
    await waitFor(() => expect(alert()).toBe("Could not change secret masking."));
    speak("pt-BR");
    expect(alert()).toBe("Não foi possível alterar a máscara de segredos.");
  });
});

const press = (key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  document.activeElement!.dispatchEvent(event);
  flush();
  return event;
};
const tap = (element: HTMLElement) => {
  element.focus();
  fireEvent.click(element);
  flush();
};

describe("SettingsDialog groups by keyboard (MRK-201)", () => {
  const stops = (role: "tab" | "radio") =>
    screen.getAllByRole(role).filter((el) => el.tabIndex === 0).map((el) => el.textContent);

  it("the tabs move with the arrows, Home and End, as one stop of Tab", () => {
    setup();
    const list = screen.getByRole("tablist", { name: "Settings" });
    expect(list.getAttribute("aria-orientation")).toBe("vertical");
    screen.getByRole("tab", { name: "AI assistant" }).focus();
    for (const [key, name] of [
      ["ArrowDown", "MCP servers"], ["End", "About"], ["ArrowUp", "Keybindings"], ["Home", "AI assistant"],
    ] as const) {
      press(key);
      const tab = screen.getByRole("tab", { name, selected: true });
      expect(document.activeElement, key).toBe(tab);
      expect(screen.getAllByRole("tab", { selected: true })).toHaveLength(1);
      expect(stops("tab")).toEqual([name]);
      const panel = screen.getByRole("tabpanel", { name });
      expect(tab.getAttribute("aria-controls")).toBe(panel.id);
    }
    expect(localStorage.getItem("markdraw-settings-last-section")).toBe("ai");
  });

  it("the options of Indexing move with the arrows, as one stop of Tab", () => {
    const [tier, setTier] = createSignal("lite");
    const onTierChange = vi.fn((value: string) => void setTier(value));
    setup({ initialSection: "indexing", get indexingTier() { return tier(); }, onTierChange });
    screen.getByRole("radio", { name: "Fast" }).focus();
    for (const [key, name] of [
      ["ArrowDown", "Complete"], ["ArrowDown", "Off"], ["ArrowUp", "Complete"], ["ArrowUp", "Fast"],
    ] as const) {
      press(key);
      expect(document.activeElement, key).toBe(screen.getByRole("radio", { name, checked: true }));
      expect(screen.getAllByRole("radio", { checked: true })).toHaveLength(1);
      expect(stops("radio")).toHaveLength(1);
    }
    expect(onTierChange.mock.calls.map(([value]) => value)).toEqual(["full", "off", "full", "lite"]);
    press("Home");
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Off", checked: true }));
    press("End");
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Complete", checked: true }));
  });

  it("the arrows skip Complete when it is not available", () => {
    const onTierChange = vi.fn();
    setup({ initialSection: "indexing", embeddingCapable: false, onTierChange });
    screen.getByRole("radio", { name: "Fast" }).focus();
    press("ArrowDown");
    expect(onTierChange.mock.calls).toEqual([["off"]]);
  });
});

describe("SettingsDialog keybinding conflicts (MRK-91)", () => {
  beforeEach(() => localStorage.removeItem("markdraw-keybindings"));
  afterEach(() => localStorage.removeItem("markdraw-keybindings"));

  const start = () => setup({ initialSection: "keybindings", platform: "other" });
  const row = (command: string) => screen.getByRole("button", { name: new RegExp(`^${command} `) });
  const record = (command: string, key: string, code: string, init: KeyboardEventInit = { ctrlKey: true }) => {
    tap(row(command));
    return press(key, { code, ...init });
  };
  const keys = (id: string) => effectiveKeys(id, "other").join("+");

  it("says which command has the combination and changes nothing", () => {
    start();
    record("Show keyboard shortcuts", "l", "KeyL");
    expect(screen.getByRole("alert").textContent).toBe("Already used by “Open AI chat”.");
    expect(keys("help.shortcuts")).toBe("Ctrl+/");
    expect(keys("ai.openChat")).toBe("Ctrl+L");
  });

  it("Use here takes it, and the row of the other command shows that it has none", () => {
    start();
    record("Show keyboard shortcuts", "l", "KeyL");
    tap(screen.getByRole("button", { name: "Use here Show keyboard shortcuts" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(row("Show keyboard shortcuts").textContent).toBe("Ctrl+L");
    expect(row("Open AI chat").textContent).toBe("—");
    expect(keys("help.shortcuts")).toBe("Ctrl+L");
    expect(keys("ai.openChat")).toBe("");
    expect(effectiveKeys("ai.openChat", "mac")).toEqual(["⌘", "L"]);
  });

  it("Cancel leaves both as they were", () => {
    start();
    record("Show keyboard shortcuts", "l", "KeyL");
    tap(screen.getByRole("button", { name: "Cancel Show keyboard shortcuts" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(row("Show keyboard shortcuts").textContent).toBe("Ctrl+/");
    expect(row("Open AI chat").textContent).toBe("Ctrl+L");
    expect(localStorage.getItem("markdraw-keybindings")).toBeNull();
  });

  it("Use here, Cancel and Reset leave the focus on the row", () => {
    start();
    for (const answer of ["Cancel", "Use here"]) {
      record("Show keyboard shortcuts", "l", "KeyL");
      tap(screen.getByRole("button", { name: `${answer} Show keyboard shortcuts` }));
      expect(document.activeElement, answer).toBe(row("Show keyboard shortcuts"));
    }
    tap(screen.getByRole("button", { name: "Reset to default Show keyboard shortcuts" }));
    expect(document.activeElement).toBe(row("Show keyboard shortcuts"));
  });

  it("a free combination, and its own one, are taken without a question", () => {
    start();
    record("Show keyboard shortcuts", "j", "KeyJ");
    expect(keys("help.shortcuts")).toBe("Ctrl+J");
    record("Show keyboard shortcuts", "j", "KeyJ");
    expect(keys("help.shortcuts")).toBe("Ctrl+J");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("on a Dvorak keyboard it is the letter that the key types, and not its place (MRK-430)", () => {
    start();
    record("Show keyboard shortcuts", "g", "KeyU");
    expect(keys("help.shortcuts")).toBe("Ctrl+G");
    // The place of the W, which closes a tab and cannot change hands on other keyboards.
    record("Show keyboard shortcuts", ",", "KeyW");
    expect(screen.getByRole("alert").textContent).toBe("Already used by “Settings”.");
  });

  it("Reset to default says the same when another command has the default", () => {
    setStoredKeybinding("ai.openChat", { mac: ["⌘", "J"], other: ["Ctrl", "J"] });
    setStoredKeybinding("help.shortcuts", { mac: ["⌘", "L"], other: ["Ctrl", "L"] });
    start();
    tap(screen.getByRole("button", { name: "Reset to default Open AI chat" }));
    expect(screen.getByRole("alert").textContent).toBe("Already used by “Show keyboard shortcuts”.");
    expect(keys("ai.openChat")).toBe("Ctrl+J");
    tap(screen.getByRole("button", { name: "Use here Open AI chat" }));
    expect(keys("ai.openChat")).toBe("Ctrl+L");
    expect(keys("help.shortcuts")).toBe("");
    expect(row("Show keyboard shortcuts").textContent).toBe("—");
  });

  it.each([
    ["Save (auto-save runs 1s after the last edit)", "s", "KeyS", { ctrlKey: true }],
    ["Open Folder", "o", "KeyO", { ctrlKey: true }],
    ["New File", "n", "KeyN", { ctrlKey: true }],
    ["Toggle Reader / Zen mode (hide chrome, center preview)", "F11", "F11", {}],
    ["Close tab", "w", "KeyW", { ctrlKey: true }],
    ["Find in preview", "f", "KeyF", { ctrlKey: true }],
    ["New Folder", "N", "KeyN", { ctrlKey: true, shiftKey: true }],
  ] as const)("a combination that cannot change hands is refused: %s", (command, key, code, init) => {
    start();
    record("Show keyboard shortcuts", key, code, init);
    expect(screen.getByRole("alert").textContent?.toLowerCase()).toBe(`already used by “${command.toLowerCase()}”, which cannot change.`);
    expect(screen.queryByRole("button", { name: /^Use here/ })).toBeNull();
    expect(keys("help.shortcuts")).toBe("Ctrl+/");
  });

  it("a duplicate stored by an older version is said on the command that does nothing", () => {
    setStoredKeybinding("help.shortcuts", { mac: ["⌘", "L"], other: ["Ctrl", "L"] });
    start();
    expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["Already used by “Open AI chat”."]);
    tap(screen.getByRole("button", { name: "Use here Show keyboard shortcuts" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(keys("ai.openChat")).toBe("");
    expect(keys("help.shortcuts")).toBe("Ctrl+L");
  });

  it.each([["Ctrl+N", ["Ctrl", "N"], "New File"], ["F11", ["F11"], "Toggle Reader / Zen mode (hide chrome, center preview)"]] as const)(
    "a fixed combination stored by an older version is said on its row: %s",
    (_name, stored, command) => {
      setStoredKeybinding("ai.openChat", { mac: [...stored], other: [...stored] });
      start();
      expect(screen.getAllByRole("alert").map((a) => a.textContent?.toLowerCase())).toEqual([
        `already used by “${command.toLowerCase()}”, which cannot change.`,
      ]);
      tap(screen.getByRole("button", { name: "Reset to default Open AI chat" }));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(row("Open AI chat").textContent).toBe("Ctrl+L");
    },
  );

  it("the recorder moves to another row, and only that one records", () => {
    start();
    tap(row("Open AI chat"));
    tap(row("Show keyboard shortcuts"));
    expect(screen.getAllByText("Press a key…")).toHaveLength(1);
    press("j", { code: "KeyJ", ctrlKey: true });
    expect(keys("help.shortcuts")).toBe("Ctrl+J");
    expect(keys("ai.openChat")).toBe("Ctrl+L");
    expect(press("k", { code: "KeyK", ctrlKey: true }).defaultPrevented).toBe(false);
  });

  it("the recorder ends with the screen", () => {
    start();
    tap(row("Open AI chat"));
    cleanup();
    expect(press("j", { code: "KeyJ", ctrlKey: true }).defaultPrevented).toBe(false);
    expect(keys("ai.openChat")).toBe("Ctrl+L");
  });

  it("the key that pressed the button is not recorded while it is down", () => {
    start();
    tap(row("Open AI chat"));
    press("Enter", { code: "Enter", repeat: true });
    expect(screen.getAllByText("Press a key…")).toHaveLength(1);
    expect(keys("ai.openChat")).toBe("Ctrl+L");
  });
});

describe("SettingsDialog id of an MCP server (MRK-247)", () => {
  const FILES = { id: "files", name: "Files", transport: "stdio", command: "node", connected: true, enabled: true, toolCount: 0 };

  function openForm(overrides: Record<string, unknown> = {}) {
    const [servers, setServers] = createSignal<unknown[]>([FILES]);
    const onSaveMcpServer = vi.fn(async () => {});
    setup(merge({ initialSection: "mcp", get mcpServers() { return servers(); }, onSaveMcpServer }, overrides));
    return { onSaveMcpServer, setServers };
  }
  const add = () => tap(screen.getByRole("button", { name: /New MCP Server/ }));
  const type = (name: string, value: string) => {
    fireEvent.input(screen.getByRole("textbox", { name }), { target: { value } });
    flush();
  };
  const id = () => screen.getByRole("textbox", { name: "ID" });
  const submit = () => screen.getByRole("button", { name: "Add server" }) as HTMLButtonElement;
  const TAKEN = "A server with this ID already exists. Choose another ID.";

  it("refuses at the field an id that exists, and writes nothing", () => {
    const { onSaveMcpServer } = openForm();
    add();
    type("Command", "run");
    type("ID", " files ");
    expect(screen.getByRole("alert").textContent).toBe(TAKEN);
    expect(id().getAttribute("aria-invalid")).toBe("true");
    expect(id().getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
    expect(submit().disabled).toBe(true);
    fireEvent.click(submit());
    flush();
    expect(onSaveMcpServer).not.toHaveBeenCalled();
  });

  it("compares the ids as the app keeps them: another case is another server", async () => {
    const { onSaveMcpServer } = openForm();
    add();
    type("Command", "run");
    type("ID", "Files");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(id().getAttribute("aria-invalid")).toBeNull();
    tap(submit());
    expect(onSaveMcpServer.mock.calls).toEqual([
      [{ id: "Files", enabled: true, isNew: true, transport: "stdio", command: "run" }],
    ]);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "ID" })).toBeNull());
  });

  it("accepts the id once its server was removed meanwhile", () => {
    const { setServers } = openForm();
    add();
    type("Command", "run");
    type("ID", "files");
    expect(submit().disabled).toBe(true);
    setServers([]);
    flush();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(submit().disabled).toBe(false);
  });

  it("the host finds the id in the file: the form stays, with the reason", async () => {
    const onSaveMcpServer = vi.fn(() => Promise.reject(MCP_ID_TAKEN));
    openForm({ onSaveMcpServer });
    add();
    type("Command", "run");
    type("ID", "by-hand");
    tap(submit());
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(TAKEN));
    expect(id()).toHaveProperty("value", "by-hand");
    expect(screen.getByRole("textbox", { name: "Command" })).toHaveProperty("value", "run");
    type("ID", "other");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(submit().disabled).toBe(false);
  });

  /** A host whose writes end when the test says. */
  function slowHost(overrides: Record<string, unknown> = {}) {
    const ends: { ok: () => void; taken: () => void }[] = [];
    const onSaveMcpServer = vi.fn((_server: unknown) => new Promise<void>((resolve, reject) => {
      ends.push({ ok: resolve, taken: () => reject(MCP_ID_TAKEN) });
    }));
    const view = openForm(merge({ onSaveMcpServer }, overrides));
    return { ...view, onSaveMcpServer, ends };
  }
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    flush();
  };
  const fill = (server: string) => {
    add();
    type("Command", "run");
    type("ID", server);
  };

  it("a second press while the write runs saves nothing more", async () => {
    const { ends, onSaveMcpServer } = slowHost();
    fill("one");
    const button = submit();
    tap(button);
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    flush();
    expect(onSaveMcpServer).toHaveBeenCalledTimes(1);
    ends[0]!.ok();
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "ID" })).toBeNull());
  });

  it("the end of a slow save leaves alone a form opened after it, and that one saves too", async () => {
    const { ends, onSaveMcpServer } = slowHost();
    fill("one");
    tap(submit());
    tap(screen.getByRole("button", { name: "Back" }));
    fill("two");
    ends[0]!.ok();
    await settle();
    expect(id()).toHaveProperty("value", "two");
    expect(screen.getByRole("textbox", { name: "Command" })).toHaveProperty("value", "run");
    tap(submit());
    expect(onSaveMcpServer.mock.calls.map(([server]) => (server as { id: string }).id)).toEqual(["one", "two"]);
    ends[1]!.ok();
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "ID" })).toBeNull());
  });

  it("the first end does not free or close a second form that is saving", async () => {
    const { ends } = slowHost();
    fill("one");
    tap(submit());
    tap(screen.getByRole("button", { name: "Back" }));
    fill("two");
    tap(submit());
    ends[0]!.ok();
    await settle();
    expect(id()).toHaveProperty("value", "two");
    expect(submit().disabled).toBe(true);
    ends[1]!.ok();
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "ID" })).toBeNull());
  });

  it("editing keeps the id, and says nothing about it", () => {
    const { onSaveMcpServer } = openForm();
    tap(screen.getByRole("button", { name: "Edit" }));
    expect(id()).toHaveProperty("readOnly", true);
    expect(screen.queryByRole("alert")).toBeNull();
    type("Command", "other");
    tap(screen.getByRole("button", { name: "Save" }));
    expect(onSaveMcpServer.mock.calls).toEqual([
      [{ id: "files", name: "Files", enabled: true, transport: "stdio", command: "other" }],
    ]);
  });

  it("shows the id of the servers of one name, and only of them", () => {
    openForm({ mcpServers: [FILES, { ...FILES, id: "files-2" }, { ...FILES, id: "alone", name: "Alone" }] });
    expect(screen.getAllByText(/^ID: /).map((el) => el.textContent)).toEqual(["ID: files", "ID: files-2"]);
  });

  it("a write that fails for another reason says why in the form, keeps the typed values, and the button works again", async () => {
    const onSaveMcpServer = vi.fn(async () => {}).mockRejectedValueOnce(new Error("disk full"));
    openForm({ onSaveMcpServer });
    fill("one");
    tap(submit());
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("The server could not be saved: disk full"));
    expect(id()).toHaveProperty("value", "one");
    expect(submit().disabled).toBe(false);
    tap(submit());
    expect(onSaveMcpServer).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "ID" })).toBeNull());
  });

  it("a failure that comes after its form was left is said once, outside the form", async () => {
    render(() => <Toaster />);
    const ends: { ok: () => void; fail: () => void }[] = [];
    const onSaveMcpServer = vi.fn((_server: unknown) => new Promise<void>((resolve, reject) => {
      ends.push({ ok: resolve, fail: () => reject(new Error("disk full")) });
    }));
    openForm({ onSaveMcpServer });
    fill("one");
    tap(submit());
    tap(screen.getByRole("button", { name: "Back" }));
    fill("two");
    ends[0]!.fail();
    await waitFor(() => expect(screen.getByText("The server could not be saved: disk full")).toBeTruthy());
    expect(id()).toHaveProperty("value", "two");
    toast.dismiss();
    flush();
  });

  // Last: the announcer of the toasts, an empty alert, stays on the page.
  it("a refusal that comes after its form was left is said outside the form", async () => {
    render(() => <Toaster />);
    const { ends } = slowHost();
    fill("one");
    tap(submit());
    tap(screen.getByRole("button", { name: "Back" }));
    fill("two");
    ends[0]!.taken();
    await waitFor(() => expect(screen.getByText(`one: ${TAKEN}`)).toBeTruthy());
    expect(id()).toHaveProperty("value", "two");
    expect(id().getAttribute("aria-invalid")).toBeNull();
    // The list of toasts outlives this screen.
    toast.dismiss();
    flush();
  });

  it.each(["another tab", "Settings closed"])("a refusal that comes after the form was left is said: %s", async (how) => {
    render(() => <Toaster />);
    const [open, setOpen] = createSignal(true);
    const { ends } = slowHost({ get open() { return open(); } });
    fill("one");
    tap(submit());
    if (how === "another tab") tap(screen.getByRole("tab", { name: "Skills" }));
    else {
      setOpen(false);
      flush();
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    }
    ends[0]!.taken();
    await waitFor(() => expect(screen.getByText(`one: ${TAKEN}`)).toBeTruthy());
    toast.dismiss();
    flush();
  });
});


describe("SettingsDialog skill descriptions as plain text (K1)", () => {
  const skill = {
    id: "skill:figma",
    name: "figma-use",
    description:
      "**MANDATORY prerequisite** for `figma-use`: read [the docs](https://example.test) and say \\\"hi\\\". Use snake_case_name.",
    slashCommands: [],
    scope: "project" as const,
    sources: [{ tool: "claude" as const, scope: "global" as const, path: "/x/SKILL.md", active: true }],
  };

  it("the card and the detail show plain text, no markers or link syntax", () => {
    const { baseElement } = setup({ skills: [skill] });
    const skillsTab = [...baseElement.querySelectorAll('[role="tab"]')].find((t) => /Skills/i.test(t.textContent ?? ""));
    fireEvent.click(skillsTab!);
    flush();
    const preview = baseElement.querySelector(".settings-skill-description-preview") as HTMLElement;
    expect(preview.textContent).toBe(
      'MANDATORY prerequisite for figma-use: read the docs and say "hi". Use snake_case_name.',
    );
    expect(preview.textContent).not.toContain("**");
    expect(preview.textContent).not.toContain("`");
    expect(preview.textContent).not.toContain("https://");
    fireEvent.click(baseElement.querySelector(".settings-mcp-card") as HTMLElement);
    flush();
    const detail = baseElement.querySelector(".settings-skill-description") as HTMLElement;
    expect(detail.textContent).toBe(preview.textContent);
    expect(detail.querySelector("a")).toBeNull();
    expect(detail.querySelector("code")).toBeNull();
    expect(detail.querySelector("strong")).toBeNull();
  });
});

describe("SettingsDialog MCP focus (MRK-439)", () => {
  // A browser drops the focus inside a node that is moved in the page;
  // happy-dom does not. Wrap insertBefore/appendChild so a move of a node
  // that is already in the page blurs the focus inside it to the body, as
  // a browser does, and run every test below under that behaviour.
  const originalInsertBefore = Node.prototype.insertBefore;
  const originalAppendChild = Node.prototype.appendChild;
  beforeEach(() => {
    Node.prototype.insertBefore = function <T extends Node>(this: Node, newChild: T, refChild: Node | null): T {
      const focusedInside = newChild.isConnected &&
        (document.activeElement === newChild || newChild.contains(document.activeElement));
      const result = originalInsertBefore.call(this, newChild, refChild) as T;
      if (focusedInside) document.body.focus();
      return result;
    };
    Node.prototype.appendChild = function <T extends Node>(this: Node, newChild: T): T {
      const focusedInside = newChild.isConnected &&
        (document.activeElement === newChild || newChild.contains(document.activeElement));
      const result = originalAppendChild.call(this, newChild) as T;
      if (focusedInside) document.body.focus();
      return result;
    };
  });
  afterEach(() => {
    Node.prototype.insertBefore = originalInsertBefore;
    Node.prototype.appendChild = originalAppendChild;
  });

  type McpServer = Record<string, unknown> & { id: string; name: string; enabled: boolean; connected: boolean };
  const server = (id: string, overrides: Record<string, unknown> = {}): McpServer => ({
    id,
    name: id,
    transport: "stdio",
    command: "run",
    connected: true,
    enabled: true,
    toolCount: 0,
    ...overrides,
  });

  function openServers(initial: McpServer[], overrides: Record<string, unknown> = {}) {
    const [servers, setServers] = createSignal<McpServer[]>(initial);
    const onToggleMcpServer = vi.fn((id: string, enabled: boolean) =>
      setServers((prev) => prev.map((s) => (s.id === id ? { ...s, enabled, connected: false } : s))),
    );
    const onRemoveMcpServer = vi.fn((id: string) =>
      setServers((prev) => prev.filter((s) => s.id !== id)),
    );
    setup(merge({
      initialSection: "mcp",
      get mcpServers() { return servers(); },
      onToggleMcpServer,
      onRemoveMcpServer,
    }, overrides));
    return { setServers, onToggleMcpServer, onRemoveMcpServer };
  }

  const card = (id: string) => screen.getByRole("group", { name: id });
  const cardSwitch = (id: string) => within(card(id)).getByRole("switch") as HTMLElement;
  const cardEdit = (id: string) => within(card(id)).getByRole("button", { name: "Edit" }) as HTMLElement;
  const cardRemove = (id: string) => within(card(id)).getByRole("button", { name: "Remove" }) as HTMLElement;
  const newRow = () => screen.getByRole("button", { name: /New MCP Server/ }) as HTMLElement;

  // happy-dom has no native button activation: a keydown on a focused native
  // button followed by its click models the browser's keyup click.
  function pressKeyOn(element: HTMLElement, key: string): void {
    element.focus();
    fireEvent.keyDown(element, { key });
    flush();
    fireEvent.click(element);
    flush();
  }

  it("S1: Space on a switch keeps the focus on that switch when it moves group, and a second Space undoes it", () => {
    const { onToggleMcpServer } = openServers([server("one")]);
    const sw = cardSwitch("one");
    pressKeyOn(sw, " ");
    expect(onToggleMcpServer.mock.calls).toEqual([["one", false]]);
    // The card remounts on a group change in the old nested-For layout, which
    // happy-dom leaves focused on the detached node; a browser drops focus
    // to the body. Asserting isConnected catches both.
    expect(sw.isConnected).toBe(true);
    expect(document.activeElement).toBe(sw);
    expect(sw.getAttribute("aria-checked")).toBe("false");
    pressKeyOn(sw, " ");
    expect(onToggleMcpServer.mock.calls).toEqual([["one", false], ["one", true]]);
    expect(sw.isConnected).toBe(true);
    expect(document.activeElement).toBe(sw);
  });

  it("S1: Enter on a switch of a disabled server keeps the focus when it moves group", () => {
    const { onToggleMcpServer } = openServers([server("one", { enabled: false, connected: false })]);
    const sw = cardSwitch("one");
    pressKeyOn(sw, "Enter");
    expect(onToggleMcpServer.mock.calls).toEqual([["one", true]]);
    expect(sw.isConnected).toBe(true);
    expect(document.activeElement).toBe(sw);
  });

  it("S1: a toggle that answers with an error keeps the card and the focus", async () => {
    openServers([server("one")], {
      onToggleMcpServer: vi.fn(() => Promise.reject(new Error("host down"))),
    });
    const sw = cardSwitch("one");
    pressKeyOn(sw, " ");
    flush();
    expect(sw.isConnected).toBe(true);
    expect(document.activeElement).toBe(sw);
    expect(sw.getAttribute("aria-checked")).toBe("true");
  });

  it("S1: a mouse click on a switch moves no focus that was not there", () => {
    const { onToggleMcpServer } = openServers([server("one")]);
    const row = newRow();
    row.focus();
    fireEvent.click(cardSwitch("one"));
    flush();
    expect(onToggleMcpServer).toHaveBeenCalledWith("one", false);
    expect(document.activeElement).toBe(row);
  });

  it("S1: the focus stays on the switch when the host answers late", async () => {
    const ends: Array<() => void> = [];
    const { setServers } = openServers([server("one")], {
      onToggleMcpServer: vi.fn(() => new Promise<void>((resolve) => ends.push(resolve))),
    });
    const sw = cardSwitch("one");
    pressKeyOn(sw, " ");
    expect(sw.isConnected).toBe(true);
    expect(document.activeElement).toBe(sw);
    ends[0]!();
    setServers([{ ...server("one"), enabled: false, connected: false }]);
    flush();
    expect(sw.isConnected).toBe(true);
    expect(document.activeElement).toBe(sw);
  });

  it("S2: a server that falls by itself keeps the focus on the same control of its card", () => {
    const { setServers } = openServers([server("one"), server("two")]);
    const sw = cardSwitch("one");
    sw.focus();
    setServers([server("one", { connected: false, error: "boom" }), server("two")]);
    flush();
    expect(sw.isConnected).toBe(true);
    expect(document.activeElement).toBe(sw);
  });

  it("S2: a group change leaves the focus untouched when it was outside the card", () => {
    const { setServers } = openServers([server("one"), server("two")]);
    // Focus a card control first, then move away: the memory of the card
    // must not pull the focus back when the list changes.
    cardSwitch("one").focus();
    const row = newRow();
    row.focus();
    setServers([server("one", { connected: false }), server("two")]);
    flush();
    expect(document.activeElement).toBe(row);
  });

  it("S2: a group change does not bring the focus back to a card that the person left for an empty place", () => {
    const { setServers } = openServers([server("one"), server("two")]);
    const sw = cardSwitch("one");
    sw.focus();
    // A press on an empty place: nothing else takes the focus.
    sw.blur();
    expect(document.activeElement).toBe(document.body);
    setServers([server("one", { connected: false }), server("two")]);
    flush();
    expect(document.activeElement).toBe(document.body);
  });

  it("S2: a group change keeps the focus on the edit button of the same card", () => {
    const { setServers } = openServers([server("one"), server("two")]);
    const edit = cardEdit("two");
    edit.focus();
    setServers([server("one"), server("two", { connected: false })]);
    flush();
    expect(edit.isConnected).toBe(true);
    expect(document.activeElement).toBe(edit);
  });

  it("S3: after Add, the focus goes to the new card's edit button when the server shows up late", async () => {
    const ends: Array<() => void> = [];
    const onSaveMcpServer = vi.fn(() => new Promise<void>((resolve) => ends.push(resolve)));
    const { setServers } = openServers([server("files")], { onSaveMcpServer });
    tap(newRow());
    fireEvent.input(screen.getByRole("textbox", { name: "ID" }), { target: { value: "new-one" } });
    flush();
    fireEvent.input(screen.getByRole("textbox", { name: "Command" }), { target: { value: "run" } });
    flush();
    tap(screen.getByRole("button", { name: "Add server" }) as HTMLElement);
    ends[0]!();
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "ID" })).toBeNull());
    // The host has not listed the server yet; the focus must wait, then land.
    setServers([server("files"), server("new-one")]);
    flush();
    expect(document.activeElement).toBe(cardEdit("new-one"));
    expect((document.activeElement as HTMLElement).isConnected).toBe(true);
  });

  it("S3: after Add, the focus that the dialog took goes to the card when the server shows up", async () => {
    const { setServers } = openServers([server("files")], { onSaveMcpServer: vi.fn(async () => {}) });
    tap(newRow());
    fireEvent.input(screen.getByRole("textbox", { name: "ID" }), { target: { value: "new-one" } });
    flush();
    fireEvent.input(screen.getByRole("textbox", { name: "Command" }), { target: { value: "run" } });
    flush();
    tap(screen.getByRole("button", { name: "Add server" }) as HTMLElement);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "ID" })).toBeNull());
    // As in the app: the button that had the focus is gone, and the dialog takes it.
    const dialog = screen.getByRole("alertdialog");
    dialog.focus();
    expect(document.activeElement).toBe(dialog);
    setServers([server("files"), server("new-one")]);
    flush();
    expect(document.activeElement).toBe(cardEdit("new-one"));
  });

  it("S3: after saving an edit, the focus goes to that card's edit button", async () => {
    const onSaveMcpServer = vi.fn(async () => {});
    openServers([server("one")], { onSaveMcpServer });
    tap(cardEdit("one"));
    fireEvent.input(screen.getByRole("textbox", { name: "Command" }), { target: { value: "other" } });
    flush();
    tap(screen.getByRole("button", { name: "Save" }) as HTMLElement);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Command" })).toBeNull());
    expect(document.activeElement).toBe(cardEdit("one"));
  });

  it("S3: a focus moved by the person before the server shows up is not stolen", async () => {
    const ends: Array<() => void> = [];
    const onSaveMcpServer = vi.fn(() => new Promise<void>((resolve) => ends.push(resolve)));
    const { setServers } = openServers([server("files")], { onSaveMcpServer });
    tap(newRow());
    fireEvent.input(screen.getByRole("textbox", { name: "ID" }), { target: { value: "new-one" } });
    flush();
    fireEvent.input(screen.getByRole("textbox", { name: "Command" }), { target: { value: "run" } });
    flush();
    tap(screen.getByRole("button", { name: "Add server" }) as HTMLElement);
    ends[0]!();
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "ID" })).toBeNull());
    const row = newRow();
    row.focus();
    setServers([server("files"), server("new-one")]);
    flush();
    expect(document.activeElement).toBe(row);
  });

  it("S3: the back arrow gives the focus back to what opened the form", () => {
    openServers([server("one")]);
    tap(newRow());
    fireEvent.click(screen.getByRole("button", { name: "Back" }) as HTMLElement);
    flush();
    expect(document.activeElement).toBe(newRow());
    tap(cardEdit("one"));
    fireEvent.click(screen.getByRole("button", { name: "Back" }) as HTMLElement);
    flush();
    expect(document.activeElement).toBe(cardEdit("one"));
  });

  it("S4: removing a server moves the focus to the same control of the next card", () => {
    openServers([server("one"), server("two"), server("three")]);
    const sw = cardSwitch("one");
    sw.focus();
    fireEvent.click(cardRemove("one"));
    flush();
    expect(document.activeElement).toBe(cardSwitch("two"));
  });

  it("S4: removing the last card moves the focus to the same control of the previous card", () => {
    openServers([server("one"), server("two"), server("three")]);
    const edit = cardEdit("three");
    edit.focus();
    fireEvent.click(cardRemove("three"));
    flush();
    expect(document.activeElement).toBe(cardEdit("two"));
  });

  it("S4: removing the only card moves the focus to New MCP server", () => {
    openServers([server("one")]);
    const sw = cardSwitch("one");
    sw.focus();
    fireEvent.click(cardRemove("one"));
    flush();
    expect(document.activeElement).toBe(newRow());
  });

  it("S4: removing a server leaves the focus alone when it was outside the card", () => {
    openServers([server("one"), server("two")]);
    const row = newRow();
    row.focus();
    fireEvent.click(cardRemove("one"));
    flush();
    expect(document.activeElement).toBe(row);
  });

  it("E2: with three servers, a card passing over another keeps the focus in both ways", () => {
    // one and two are available, three is disabled: disabling two moves its
    // card below three, enabling it moves it back above three.
    const { onToggleMcpServer } = openServers([
      server("one", { connected: false }),
      server("two", { connected: false }),
      server("three", { connected: false, enabled: false }),
    ]);
    const sw = cardSwitch("two");
    pressKeyOn(sw, " ");
    expect(onToggleMcpServer.mock.calls).toEqual([["two", false]]);
    expect(document.activeElement).toBe(sw);
    expect(sw.getAttribute("aria-checked")).toBe("false");
    pressKeyOn(sw, " ");
    expect(onToggleMcpServer.mock.calls).toEqual([["two", false], ["two", true]]);
    expect(document.activeElement).toBe(sw);
    expect(sw.getAttribute("aria-checked")).toBe("true");
  });

  it("E2: a server that falls over another keeps the focus on its switch", () => {
    const { setServers } = openServers([
      server("one"),
      server("two"),
      server("three", { connected: false, enabled: false }),
    ]);
    const sw = cardSwitch("two");
    sw.focus();
    setServers([
      server("one"),
      server("two", { connected: false, error: "boom" }),
      server("three", { connected: false, enabled: false }),
    ]);
    flush();
    expect(document.activeElement).toBe(sw);
  });

  it("E5: the back arrow goes to New MCP server when the edited server left the list", () => {
    const { setServers } = openServers([server("one")]);
    tap(cardEdit("one"));
    setServers([]);
    flush();
    expect(() => fireEvent.click(screen.getByRole("button", { name: "Back" }) as HTMLElement)).not.toThrow();
    flush();
    expect(document.activeElement).toBe(newRow());
  });
});
