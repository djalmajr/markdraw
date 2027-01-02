import { createEffect, createMemo, createSignal, flush, For, onCleanup, onSettled, Show, untrack } from "solid-js";
import { createConverter } from "@markdraw/core/converter.ts";
import ConvertWorker from "@markdraw/core/convert-worker.ts?worker";
import type { IndexedFile } from "@markdraw/core/file-index.ts";
import type { Command } from "@markdraw/core/command-palette.ts";
import type { RecentFile } from "@markdraw/core/recent-files.ts";
import { makeTabId, type TabState } from "@markdraw/core/tabs.ts";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "./lib/chaos-invoke.ts";
import { dragOnceMoved, installHyprlandMaximize } from "./lib/hyprland-maximize.ts";
import {
  attachFromSelectionSources,
  createPaletteSelectionOrigin,
  selectionShortcutOrigin,
} from "./lib/selection-shortcut.ts";
import { captureMcpState, listenForMcpState, type McpStateRequest } from "./lib/mcp-live-state.ts";
import { frontApprovalOnArrival } from "./lib/approval-arrival.ts";
import { createMcpApprovalQueue, type McpApprovalRequest } from "@markdraw/ui/components/mcp-approval-dialog.tsx";
import { AiToolApproval } from "@markdraw/ui/components/ai-tool-approval.tsx";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { createAppState, holdsDocument, type FileToCopy, type FragmentSource } from "@markdraw/ui/composables/create-app-state.ts";
import { createPaneManager } from "@markdraw/ui/composables/create-pane-manager.ts";
import { createFileTreeExpansion } from "@markdraw/ui/composables/create-file-tree-expansion.ts";
import { createSessionRestore, documentRootId, type PaneStore } from "@markdraw/ui/composables/create-pane-store.ts";
import { exportChatArtifact, savePlanArtifact } from "./lib/ai-artifacts.ts";
import { createMockProvider } from "@markdraw/ai/mock-provider.ts";
import type { AIConfig, MCPServerConfig, UserAIConfig } from "@markdraw/ai/config-schema.ts";
import type { AIProvider, AITool } from "@markdraw/ai/types.ts";
import { resolveModel } from "@markdraw/ai/resolve-model.ts";
import { reasoningLevelsFor } from "@markdraw/ai/reasoning.ts";
import {
  fetchModelsDevReasoning,
  modelsDevReasoningFor,
  type ModelsDevReasoningIndex,
} from "@markdraw/ai/models-dev.ts";
import { resolveCredential } from "@markdraw/ai/resolve-credential.ts";
import { createProvider as createAiProvider } from "@markdraw/ai/adapter.ts";
import { createSecretVault } from "@markdraw/ai/secret-vault.ts";
import { withBuiltins } from "@markdraw/ai/builtin-providers.ts";
import { isCliProviderKind } from "@markdraw/ai/cli-providers.ts";
import { createCliHost, probeCliSubscription } from "./lib/cli-agent.ts";
import {
  getStoredAiEngine,
  getStoredAiModel,
  setStoredAiModel,
  getStoredAiEmbeddingModel,
  setStoredAiEmbeddingModel,
  getStoredAiReasoning,
  setStoredAiReasoning,
  getStoredAiStreaming,
  setStoredAiStreaming,
  type AIReasoningEffort,
  getStoredHiddenModels,
  setStoredHiddenModels,
  getStoredConnectedSubscriptions,
  setStoredConnectedSubscriptions,
  getStoredIndexingTier,
  setStoredIndexingTier,
  type IndexingTier,
} from "@markdraw/core/ai-prefs.ts";
import { providerCanEmbed } from "@markdraw/ai/config-schema.ts";
import { createWorkspaceIndexer } from "@markdraw/ui/composables/create-workspace-indexer.ts";
import {
  aiIndexDelete,
  aiIndexSearch,
  aiIndexStaleness,
  aiIndexStatus,
  aiIndexSync,
  type EmbeddingMeta,
} from "./lib/ai-index.ts";
import { fetchModels, isOpenAiChatModelId } from "@markdraw/ai/model-catalog.ts";
import {
  loadAIConfig,
  loadUserAIConfig,
  mutateUserAIConfig,
  applyMcpServerChange,
  type McpServerChange,
  type McpServerInput,
} from "./lib/ai-config.ts";
import { withProviderSelection } from "./lib/ai-provider-merge.ts";
import { readModelCache } from "./lib/model-cache.ts";
import {
  canRefreshProvider,
  publicJsonFetcher,
  refreshModelsFromUi,
  refreshModelsOnConnect,
  refreshStaleProviders,
  staleProviderIds,
  type ModelRefreshContext,
} from "./lib/model-refresh.ts";
import { buildMcpTools } from "@markdraw/ai/mcp-tools.ts";
import {
  createMcpBridge,
  authorizeMcpServer,
  connectEnabledServers,
  connectMcpServer,
  disconnectMcpServer,
  listMcpServers,
  onMcpListChange,
  type McpServerStatus,
} from "./lib/ai-mcp.ts";
import {
  discoveredDecision,
  discoverMcpServers,
  getImportOpenCodeMcps,
  isDiscoveredApproved,
  serverIdentity,
  setImportOpenCodeMcps,
  toMcpServerConfig,
  type DiscoveredEntry,
} from "./lib/mcp-discovery.ts";
import { createMcpGestureQueue } from "./lib/mcp-gesture-queue.ts";
import { createMcpDiscoveryController, type ListedServer } from "./lib/mcp-discovery-controller.ts";
import {
  buildSkillContextForPrompt,
  dedupeSkills,
  discoverSkills,
  type DiscoveredSkillEntry,
} from "./lib/skill-discovery.ts";
import {
  buildInProcessTools,
  mergeChatTools,
  type ExcalidrawGenerateOutcome,
  type ExcalidrawGenerateRequest,
  type ExcalidrawMermaidOutcome,
  type ExcalidrawMermaidRequest,
  type ExcalidrawTargetFileOutcome,
  resolveWorkspacePath,
} from "./lib/ai-tools.ts";
// Spec-based diagram generation (host-side, DOM-free): build + validate + merge
// into the open project's .excalidraw files.
import { generate } from "@markdraw/diagram/generate.ts";
import { sceneIntoFile, sceneToFile } from "@markdraw/diagram/scene.ts";
import { loadCustomInstructions, loadSlashCommands } from "./lib/ai-commands.ts";
import {
  buildMemoryScopesInstruction,
  loadMemoryScopes,
  type MemoryScope,
} from "./lib/ai-memory-scopes.ts";
import { createGenerationGuard } from "./lib/generation-guard.ts";
import type { CustomInstructions, SlashCommandDef } from "@markdraw/ai/slash-commands.ts";
import { deleteApiKey, getApiKey, setApiKey } from "./lib/ai-credentials.ts";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { providerHttpFetch } from "./lib/ai-engine-options.ts";
import { modelRefOnConnect } from "./lib/ai-default-model.ts";
import type { TabStore } from "@markdraw/ui/composables/create-tab-store.ts";
import { AppShell, toggleTocPanel } from "@markdraw/ui/components/app-shell.tsx";
import type { EditorApi } from "@markdraw/ui/components/editor.tsx";
import { findShortcut } from "@markdraw/core/keybindings.ts";
import * as m from "@markdraw/i18n";
import { switchLocale, useLocale, locales as i18nLocales } from "@markdraw/i18n/solid";
import { getStoredTheme, applyTheme } from "./main.tsx";
import { eventPaths, FileWatcher } from "./lib/watcher.ts";
import { markTold, refusalName, untoldRefusals } from "./lib/watch-refused.ts";
import { buildWatchRequest, nextWatchRequest, watchOpenedPaths, withoutFocused } from "./lib/watch-request.ts";
import { createFileLoader, isOnDisk, pathMatcher } from "./lib/file-loader.ts";
import { createNavigation } from "./lib/navigation.ts";
import { createOpenInDefaultApp, type OpenDefaultRefusal } from "./lib/open-default.ts";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { createFolder, runColdStart, groupUnsavedRootTabs, type UnsavedRootTab } from "./lib/folder.ts";
import {
  capturedPaneStillHoldsTab,
  formatUnsavedTabList,
  runPaneTabsCloseGesture,
  scratchHasContent,
  type UnsavedTab,
} from "./lib/close-unsaved-tabs.ts";
import { createFileAutosave, type AutosaveTarget } from "./lib/file-autosave.ts";
import { createOwnWrites } from "./lib/external-reload.ts";
import { createTabActions } from "./lib/tab-actions.ts";
import {
  ExcalidrawFrame,
  type ExcalidrawWriteInput,
  type Scene as ExcalidrawSceneData,
} from "./components/excalidraw-frame.tsx";
import { createDrawingCanvases } from "./components/drawing-canvases.ts";
import { drawingFiles, withOpenDrawings } from "./components/drawing-files.ts";
import { createDrawingNotices } from "./components/drawing-notice.ts";
import { writeGeneratedDrawing } from "./components/generate-drawing.ts";
import { chatReadFailureToast, fileKind, fileManagerLabel, hasTextBuffer, isChatReadableFile, isSupportedFile } from "@markdraw/core/utils.ts";
import { nameRefusalOf } from "@markdraw/core/entry-name.ts";
import { isListedInTree } from "@markdraw/core/file-type-visibility.ts";
import { createExternalOpenToastReporter } from "./lib/external-open-toast.ts";
import type { ExternalOpenResult } from "./lib/external-open.ts";
import { dedupeTokenLabel, excalidrawSceneToOutline, excalidrawSelectionToContext } from "@markdraw/ui/composables/ai-context.ts";
import { createAnchorNavigation } from "./lib/anchor-navigation.ts";
import { createWorkspaceIndices, supportedFilesOf } from "./lib/workspace-indices.ts";
import { createAiChatFiles } from "@markdraw/ui/composables/create-ai-chat-files.ts";
import { createDir, createFile, readFileByPath, readFileContent, readTree, saveFileDialog, writeFile } from "./lib/fs.ts";
import { extractPdfText } from "./lib/pdf-text.ts";
import { imagePath } from "./lib/image-address.ts";
import { createBlobAddresses, fetchMediaBytes, fileAddress, routeMediaAsset, routeMediaPlayback } from "./lib/media-asset.ts";
import { documentMediaFiles, type MediaRoute } from "@markdraw/ui/lib/document-media.ts";
import type { WorkspaceSymbol } from "@markdraw/core/workspace-symbols.ts";
import { focusPane } from "@markdraw/ui/components/pane-focus.ts";
import { ANSWERS_BEHIND_THE_VIEWER, viewerOnScreen } from "@markdraw/ui/components/palette-focus.tsx";
import { appShortcutAllowed, confirm, confirmThree, isConfirmOpen, onConfirmSettled } from "@markdraw/ui/components/confirm-dialog.tsx";
import { savedFileIndexTarget } from "./lib/index-target.ts";
import { SCRATCH_ROOT_ID, isScratchPath, makeScratchEntry, type ScratchKind } from "./lib/scratch.ts";
import { createFilesToOpen } from "./lib/files-to-open.ts";
import { keepSessionClosed, takeSafeOpening } from "./lib/safe-opening.ts";
import { createUnsavedBack } from "./lib/unsaved-back.ts";
import { createPendingOpenFiles } from "./lib/pending-open-files.ts";
import { setupTauriDnd } from "./lib/dnd.ts";
import { checkCrashRecoveries } from "./lib/crash-recovery.ts";
import { setupAppMenu } from "./lib/menu.ts";
import { createQuit } from "./lib/quit.ts";
import { getChatFileStorage, type ChatProblem } from "./lib/chat-files.ts";
import { listenToSystemQuit, tellUnsaved } from "./lib/system-quit.ts";
import { draftQuestion, drawingSaveFailure, quitQuestion, updateQuestion } from "./lib/unsaved-dialogs.ts";
import { createTrayPreferenceSync, setupTray, showWindow } from "./lib/tray-native.ts";
import { decideCloseAction } from "./lib/window-close.ts";
import {
  ALL_WINDOW_CAPABILITIES,
  captionButtonsInset,
  hidesNativeMenuBar,
  usesCustomWindowFrame,
  type WindowCapabilities,
} from "./lib/window-frame.ts";
import { exit } from "@tauri-apps/plugin-process";
import {
  _devSetDownloadProgress,
  _devSetPendingUpdate,
  checkForAppUpdates,
  dismissUpdate,
  isUpdating,
  useDownloadProgress,
  useUpdate,
} from "./lib/updater.ts";
const RELEASES_INDEX_URL =
  "https://github.com/djalmajr/markdraw/releases";
import { UpdateAvailableDialog } from "@markdraw/ui/components/update-available-dialog.tsx";
import { showToast } from "@markdraw/ui/components/ui/toast.tsx";
import { setSecretFinder } from "@markdraw/ui/lib/held-address.ts";
import { ChatAddressGuard } from "@markdraw/ui/components/ai-message.tsx";
import { commandKeys } from "@markdraw/ui/components/palette-keys.tsx";
import { askCloseAllWorkspaces, focusAfterClosing } from "@markdraw/ui/components/file-tree.tsx";
import { selectedCreatePlace, setOpenedFolder } from "@markdraw/ui/components/file-tree-selection.ts";
import { MCP_ID_TAKEN } from "@markdraw/ui/components/settings-dialog.tsx";
import { createEntryHandler } from "./lib/create-entry.ts";
import { CHANGED_ELSEWHERE } from "./lib/file-on-disk.ts";
import { createSaveFailures, folderOpenFailureText, isRefusedFolder, NO_ANSWER, openCopiesWhere, saveDraft, saveFailureReasonText, saveFailureText, saveTextAs, type SaveAsDeps, type SaveFailures } from "./lib/save-failure.ts";
import { findInFiles } from "./lib/fs.ts";
import { WindowControls } from "./components/window-controls.tsx";
// Capture-to-Figma button is hidden for now (per request). Re-enable by
// restoring this import and its render site below.
// import { FigmaCaptureButton } from "./components/figma-capture-button.tsx";
import { openUrl } from "@tauri-apps/plugin-opener";

const { convertAdoc, convertMarkdown } = createConverter(() => new ConvertWorker());

// Providers that talk to a localhost server and need no API key — they count
// as "connected" without a keychain or config credential.
const LOCAL_PROVIDER_IDS = new Set(["ollama", "lmstudio"]);

const cliHost = createCliHost();

// Skeleton written when app__excalidraw_write targets a file that doesn't
// exist yet. The frame's loader would boot an empty scene from "" too (its
// JSON.parse catch), but a 0-byte file isn't a valid .excalidraw — the
// skeleton keeps the file well-formed even if the guest never saves.
const EMPTY_EXCALIDRAW_SCENE =
  '{"type":"excalidraw","version":2,"source":"markdraw","elements":[]}';

/** The accelerator of a menu item never reaches handleKeyDown: it has the same gate. */
function gatedByViewer<A extends unknown[]>(fn: (...args: A) => unknown): (...args: A) => void {
  return (...args: A) => {
    if (!viewerOnScreen()) void fn(...args);
  };
}

export function App() {
  // AI provider catalog (ai.json merged over builtins). Starts with builtins so
  // a provider is resolvable before the async load completes; refreshed onMount.
  const [aiConfig, setAiConfig] = createSignal<AIConfig>(withBuiltins({}));
  // Hydrated from getVersion() below; buildEngineOptions uses it for the
  // OpenCode Go user agent, so the signal must exist before any provider build.
  const [appVersion, setAppVersion] = createSignal<string>("");

  // MCP (Model Context Protocol) client. The Rust manager (src-tauri/ai_mcp.rs)
  // owns connections for both transports; this bridge drives tool discovery and
  // `mcpStatuses` mirrors live connection state for the settings UI.
  const mcpBridge = createMcpBridge();
  const [mcpStatuses, setMcpStatuses] = createSignal<McpServerStatus[]>([]);
  // Tool names grouped by server id — feeds the settings card tool chips.
  const [mcpTools, setMcpTools] = createSignal<Record<string, string[]>>({});
  // MCP servers discovered from other agent tools (Claude/Codex/OpenCode), deduped
  // + hashed. Global ones auto-connect; project ones wait for approval.
  const [discoveredMcp, setDiscoveredMcp] = createSignal<DiscoveredEntry[]>([]);
  const [discoveredSkills, setDiscoveredSkills] = createSignal<DiscoveredSkillEntry[]>([]);
  // OpenCode has no first-class provider, so its discovery rides this toggle.
  const [importOpenCode, setImportOpenCode] = createSignal(getImportOpenCodeMcps());

  // Secret scrubbing, session-scoped: one vault per app run keeps the
  // `[secret-<nonce>-N]` placeholders stable, so inbound tool args and the chat
  // display can restore the real values. `aiSecrets.guard` is the gate: every
  // provider is built inside it, so whatever text goes to one is scrubbed.
  // The scrubs at the places that read a file stay: they see all of its text,
  // before anything is cut.
  const aiSecrets = createSecretVault();
  setSecretFinder(aiSecrets.around);
  const scrubAi = aiSecrets.scrub;
  const restoreAi = aiSecrets.restore;
  /** Chat DISPLAY transform: restore, then label any placeholder the
   *  session-scoped map can no longer resolve (rehydrated chats from a
   *  previous run) as an expired secret instead of rendering it raw. Tool-args
   *  restore stays `restoreAi` — there a stale placeholder must keep failing
   *  its find-match (fail-safe), not silently morph into a label.
   *  Inside an address the placeholder stays: a click, or a load, sends it. */
  const displayAi = (text: string): string =>
    aiSecrets.show(text, { lost: m.ai_secret_expired() });
  /** The same for a file made of an answer (a plan, an exported chat). Nothing
   *  resolves a placeholder there later, so one in an address has a label. */
  const fileTextAi = (text: string): string =>
    aiSecrets.show(text, { lost: m.ai_secret_expired(), inAddress: m.ai_secret_hidden() });

  /** Engine options read fresh per provider build: provider HTTP always goes
   *  through the Rust transport (`providerHttpFetch` — the Tauri HTTP plugin
   *  fetch only reaches its capability allow list, so custom-provider base URLs
   *  would fail); the streaming toggle only picks streamed vs buffered
   *  generation (`streaming` below). Reasoning "default" omits the option
   *  entirely (the model uses its own default effort). The Go user agent uses
   *  the same appVersion signal as the About dialog. */
  function buildEngineOptions(
    kind?: string,
  ): Parameters<typeof createAiProvider>[3] {
    const reasoning: AIReasoningEffort = getStoredAiReasoning();
    const version = appVersion();
    const base = {
      fetch: providerHttpFetch(getStoredAiStreaming()),
      streaming: getStoredAiStreaming(),
      userAgent: version ? `Markdraw/${version}` : "Markdraw",
      ...(reasoning !== "default" ? { reasoningEffort: reasoning } : {}),
    };
    if (kind && isCliProviderKind(kind as never)) {
      return { ...base, cliHost };
    }
    return base;
  }

  // Build the active provider from ai-prefs + config + keychain. With no model
  // configured, DEV falls back to the mock (AI surfaces stay testable without
  // keys); release returns null so the panel shows the honest no-provider
  // state instead of a "Mock (dev)" model answering with fake text.
  function buildAIProvider(): AIProvider | null {
    // Read aiConfig() UNCONDITIONALLY so providerReady() (which calls this inside
    // the empty-state <Show>) subscribes to config changes even when no model is
    // stored yet. With the `modelId ? … : null` short-circuit below, a null
    // modelId on first render would skip the aiConfig() read entirely — the Show
    // then captures NO reactive dependency and freezes on the no-provider state
    // until a fresh component re-evaluates (the "only on first open, a new tab
    // fixes it" bug). Every model-selection path bumps aiConfig, so depending on
    // it keeps the empty state in sync.
    const config = aiConfig();
    const modelId = getStoredAiModel();
    const resolved = modelId ? resolveModel(config, modelId) : null;
    if (!resolved) return import.meta.env.DEV ? aiSecrets.guard(createMockProvider()) : null;
    // If the user put the key in ai.json (config), use it directly and skip the
    // keychain — avoids touching the OS keychain when it isn't the source.
    const hasConfigKey = !!resolved.provider.options?.apiKey;
    const engineId = isCliProviderKind(resolved.provider.kind)
      ? resolved.provider.kind
      : getStoredAiEngine();
    const provider = createAiProvider(
      engineId,
      resolved,
      () =>
        isCliProviderKind(resolved.provider.kind)
          ? Promise.resolve(undefined)
          : resolveCredential(
              resolved.providerId,
              resolved.provider,
              hasConfigKey
                ? {}
                : { keychain: (id) => getApiKey(id).then((k) => k ?? undefined) },
            ),
      // Route provider HTTP through Rust to avoid the webview CORS wall.
      // CLI subscription providers use cli_agent.rs instead (cliHost).
      buildEngineOptions(resolved.provider.kind),
    );
    return aiSecrets.guard(provider);
  }

  /** Build an embedder for the "Complete" index from the separately-selected
   *  embedding model (independent of the chat model). Null when none is chosen
   *  or the provider can't embed — the indexer then stays keyword-only. Always
   *  the ai-sdk engine (the only one that implements embeddings). */
  function buildEmbeddingProvider():
    | { embed: (texts: string[]) => Promise<number[][]>; meta: EmbeddingMeta }
    | null {
    const modelId = getStoredAiEmbeddingModel();
    const resolved = modelId ? resolveModel(aiConfig(), modelId) : null;
    if (!resolved || !providerCanEmbed(resolved.provider)) return null;
    const dim = resolved.provider.embeddingModels?.[resolved.modelId]?.dim ?? 0;
    if (dim <= 0) return null;
    const hasConfigKey = !!resolved.provider.options?.apiKey;
    const provider = createAiProvider(
      "ai-sdk",
      resolved,
      () =>
        resolveCredential(
          resolved.providerId,
          resolved.provider,
          hasConfigKey ? {} : { keychain: (id) => getApiKey(id).then((k) => k ?? undefined) },
        ),
      buildEngineOptions(resolved.provider.kind),
    );
    return {
      meta: { provider: resolved.providerId, model: resolved.modelId, dim },
      embed: aiSecrets.guard(provider).embed,
    };
  }

  async function computeSha(content: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  /** Provider chip label: real "Provider · model" when configured; the mock
   *  only ever shows in DEV — release renders the localized "no provider". */
  const aiProviderLabel = (): string | null => {
    // aiConfig() read unconditionally for the same reactivity reason as
    // buildAIProvider — a null modelId must not skip the dependency.
    const config = aiConfig();
    const modelId = getStoredAiModel();
    const resolved = modelId ? resolveModel(config, modelId) : null;
    // The picker trigger shows the selected MODEL's friendly name — resolved from
    // the full config, so it stays correct even when that model's provider isn't
    // currently connected (it just won't appear in the popover until it is).
    if (resolved) return resolved.model.name ?? resolved.modelId;
    return import.meta.env.DEV ? "Mock (dev)" : null;
  };

  const state = createAppState({
    paneManager: createPaneManager({
      onTabSelected: (pane, tab) => { void tabActions.selectTab(pane, tab); },
    }),
    documentNotice: (pane) => saveFailures.noticeOf(pane) ?? drawingNoticeOf(pane),
    applyTheme,
    convertAdoc,
    convertMarkdown,
    getStoredTheme,
    printPage: () => invoke("print_webview"),
    // Every system prints the page of a frame now: on a Mac, where WKWebView
    // gives `window.print()` to a delegate that wry does not have, the page is
    // opened again in a paper window of its own (`print_page.rs`).
    printsFrames: true,
    pagePaper: navigator.platform.startsWith("Mac")
      ? {
          prepare: (address, waitMs) =>
            invoke("page_print_prepare", { address, waitMs }) as Promise<"loaded" | "missing">,
          run: () => invoke<void>("page_print_run"),
          cancel: () => invoke<void>("page_print_cancel"),
        }
      : undefined,
    saveFileCopy,
    // Real engine driven by ai-prefs + keychain, with a mock fallback (DJA-11F).
    createAIProvider: () => buildAIProvider(),
    // Tools for the chat tool-calling loop: in-process app tools + MCP servers.
    getAITools,
    // Workspace custom instructions (.markdraw/instructions.md) plus, when an
    // MCP server is connected, the ai-memory scopes from the open roots'
    // `.ai-memory.toml` — appended so the model queries the right project(s).
    getCustomInstructions: () => {
      const base = aiInstructions();
      const note = mcpStatuses().some((s) => s.connected)
        ? buildMemoryScopesInstruction(aiMemoryScopes())
        : null;
      if (!note) return base ?? undefined;
      return base
        ? { ...base, text: `${base.text}\n\n${note}` }
        : { mode: "append" as const, text: note };
    },
    getSkillContext: (request) =>
      buildSkillContextForPrompt(discoveredSkills(), request.userMessage, { scrub: scrubAi }),
    // What the approval card shows of the arguments of a tool.
    displayToolArgs: aiSecrets.approvalArgs,
    scrubSelection: aiSecrets.scrubPiece,
    // Plan mode persists each produced plan under the workspace's .markdraw/plans.
    onPlanComplete: handlePlanComplete,
    // The rows of the files that a reply created or changed.
    locateChatFile: (path, inApp) => chatFiles.locate(restoreAi(path), inApp),
    openChatFile: (file) => { void chatFiles.open(file); },
    // The open document of a message that waited, when it was closed since.
    // Its folder can be open by another path: the root id IS the absolute path.
    readChatDocument: async ({ path, rootId, saved }) => {
      const file = `${rootId}/${path}`;
      const isInside = (root: string) => file.startsWith(root.endsWith("/") ? root : `${root}/`);
      if (!saved && !Array.from(rootPaths().values()).some(isInside)) throw new Error("the folder is closed");
      return scrubAi(await readFileContent(file));
    },
    // Chat tab "Export" → native Save As, defaulting to .markdraw/chats.
    onExportChat: handleExportChat,
  });

  const chatFiles = createAiChatFiles({
    roots: () => rootPaths(),
    resolveToolPath: (path) => {
      const resolved = resolveWorkspacePath(Array.from(rootPaths().values()), path);
      return "error" in resolved ? null : { rootPath: resolved.root.path, path: resolved.rel };
    },
    // Any other read error (a binary file, a permission) is told by the loader.
    isGone: async ({ rootPath, path }) => {
      try {
        await readFileContent(`${rootPath}/${path}`);
        return false;
      } catch (e) {
        return /os error (?:2|3|20)\b/i.test(String(e));
      }
    },
    openFile: (path, rootId) =>
      tabActions.openFile(
        { kind: "file", name: path.slice(path.lastIndexOf("/") + 1), path },
        rootId,
      ),
    onGone: (path) =>
      showToast({ title: m.ai_message_file_gone(), description: path, duration: 4000 }),
    onFolderClosed: (path) =>
      showToast({ title: m.ai_message_file_folder_closed(), description: path, duration: 4000 }),
  });

  // Load the AI config (ai.json merged with builtins) once at startup, then
  // connect any enabled MCP servers so their tools are ready for the first turn.
  // `selected` keeps a dropped model resolvable only during THIS session; what
  // carries it across launches is the refresh keeping its old definition in
  // the cache (there is no `previous` config to pass at boot).
  onSettled(() => {
    void (async () => {
      try {
        const selected = getStoredAiModel();
        const cfg = await loadAIConfig(undefined, selected ? [selected] : []);
        setAiConfig(cfg);
        await connectEnabledServers(cfg.mcp);
        await refreshMcpStatuses();
      } catch {
        // keep the builtins-only config
      }
      // Independent of config-load success — the builtins-only fallback still
      // needs its keychain probe so connected providers surface in the pickers.
      await refreshConnectedProviders();
      // Background model-list refresh: stale/never-fetched connected providers
      // only, one at a time. No error toast — the old list stays usable.
      const stale = staleProviderIds(refreshableProviderIds(), readModelCache());
      if (stale.length > 0) {
        void refreshStaleProviders(stale, modelRefreshContext())
          .then((result) => {
            if (result.refreshed.length === 0) return;
            return reloadAiConfigAndProviders().then(() => syncModelCacheInfo());
          })
          .catch(() => {});
      }
      // (MCP discovery from connected tools runs via a reactive effect keyed on
      // the open roots + provider connectivity — see below.)
      // A previously-saved "Complete" tier downgrades to "Fast" when no embedding
      // provider is connected (the Full card is gated, but the stored choice may
      // predate a disconnect).
      if (indexingTier() === "full" && !embeddingCapable()) {
        setIndexingTier("lite");
        setStoredIndexingTier("lite");
      }
    })();
  });

  // ── Settings modal (DJA-15) ────────────────────────────────────────────
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  // The pending-servers notice asks for the MCP page, also while the settings
  // are open. The dialog gives the request back as soon as it shows the page,
  // so the next plain open goes to the last visited one.
  const [settingsSectionRequest, setSettingsSectionRequest] = createSignal<
    { section: "mcp" } | undefined
  >(undefined);
  function openSettingsMcp(): void {
    setSettingsSectionRequest({ section: "mcp" });
    setSettingsOpen(true);
  }
  const [indexingTier, setIndexingTier] = createSignal<IndexingTier>(
    getStoredIndexingTier(),
  );
  // Streaming-responses beta toggle. Read fresh by buildAIProvider each turn, so
  // flipping it takes effect on the next message (no provider rebuild needed).
  const [aiStreaming, setAiStreaming] = createSignal(getStoredAiStreaming());
  // Reasoning effort — same read-fresh pattern (buildEngineOptions).
  const [aiReasoning, setAiReasoning] = createSignal<AIReasoningEffort>(getStoredAiReasoning());
  // models.dev reasoning catalog — the SECONDARY source for the effort picker
  // (its `reasoning` boolean) when a model isn't in the ported OpenCode table
  // (reasoning.ts). Fetched once in the background via the Tauri HTTP plugin
  // (dodges webview CORS); a failure is non-fatal — the table covers every
  // built-in model on its own.
  const [modelsDevIndex, setModelsDevIndex] = createSignal<ModelsDevReasoningIndex | null>(null);
  // Timestamps of the versioned model cache — feeds the refresh tooltips and is
  // re-read after every manual/background refresh (localStorage isn't reactive).
  function readModelCacheInfo(): Record<string, { fetchedAt?: string; source?: string }> {
    const cache = readModelCache();
    return Object.fromEntries(
      Object.entries(cache).map(([id, entry]) => [
        id,
        { fetchedAt: entry.fetchedAt, source: entry.source },
      ]),
    );
  }
  // Seeded at creation: writing a signal in the component body would throw
  // REACTIVE_WRITE_IN_OWNED_SCOPE and halt the reactive system (Solid 2).
  const [modelCacheInfo, setModelCacheInfo] = createSignal(readModelCacheInfo());
  function syncModelCacheInfo(): void {
    setModelCacheInfo(readModelCacheInfo());
  }
  onSettled(() => {
    void fetchModelsDevReasoning(tauriFetch)
      .then(setModelsDevIndex)
      .catch((err: unknown) => {
        // Non-fatal: the OpenCode table covers every built-in model on its own;
        // only models OUTSIDE it (the fallback) lose their picker. Log rather
        // than swallow, so a blocked request (e.g. an HTTP-scope regression —
        // models.dev must be allow-listed in capabilities/default.json) is
        // observable instead of silently disabling the fallback forever.
        console.warn("[markdraw] models.dev reasoning catalog unavailable:", err);
      });
  });

  const aiProviders = createMemo(() =>
    Object.entries(aiConfig().provider).map(([id, p]) => ({
      id,
      name: p.name,
      models: Object.keys(p.models),
      kind: p.kind,
      connectMode: isCliProviderKind(p.kind) ? ("cli-subscription" as const) : ("api-key" as const),
      connectGroup: p.connectGroup,
      // Live model list can be re-fetched (openai-compatible endpoint with a
      // baseURL, e.g. OpenRouter / Ollama / OpenCode Zen) → show "Refresh models".
      // `curatedModels` opts a baseURL provider OUT (OpenCode Go: hand-maintained
      // split the live /models can't reproduce). CLI kinds are curated implicitly.
      fetchable: !isCliProviderKind(p.kind) && !!p.options?.baseURL && !p.curatedModels,
    })),
  );

  // Which provider ids are CONNECTED — local (no key needed), key in ai.json,
  // or key in the OS keychain. The keychain check is async, so this is a signal
  // refreshed on mount and after every connect/disconnect rather than a memo.
  // It gates the model groups (chat picker + Manage models): a builtin with
  // hardcoded models but no credential must not surface as pickable.
  const [connectedProviders, setConnectedProviders] = createSignal<Record<string, boolean>>({});
  // Masked preview of each connected provider's stored key (prefix…suffix), so
  // the connect input shows "a key is set" instead of looking empty. Computed
  // from the value already cached by refreshConnectedProviders — no extra
  // keychain read (no OS prompt). NEVER the full secret.
  const [maskedApiKeys, setMaskedApiKeys] = createSignal<Record<string, string>>({});
  // Persisted set of explicitly-connected CLI subscriptions (claude-sub /
  // codex-sub). A subscription has no keychain key, so its connection is
  // remembered here instead of being re-probed (a real model call!) on every
  // launch. Kept separate from API connectivity, which derives from the keychain.
  const [connectedSubscriptions, setConnectedSubscriptions] = createSignal<Set<string>>(
    new Set(getStoredConnectedSubscriptions()),
  );
  function persistConnectedSubscription(id: string, connected: boolean): void {
    setConnectedSubscriptions((cur) => {
      const next = new Set(cur);
      if (connected) next.add(id);
      else next.delete(id);
      setStoredConnectedSubscriptions([...next]);
      return next;
    });
  }
  /** Prefix…suffix preview of a secret — enough to recognize it, never the key. */
  function maskApiKey(key: string): string {
    if (key.length <= 10) return "•".repeat(8);
    return `${key.slice(0, 6)}…${key.slice(-4)}`;
  }
  async function refreshConnectedProviders(config = aiConfig()): Promise<void> {
    const next: Record<string, boolean> = {};
    const masked: Record<string, string> = {};
    for (const [id, p] of Object.entries(config.provider)) {
      try {
        if (isCliProviderKind(p.kind)) {
          // No startup probe: a subscription is connected only if the user
          // explicitly connected it (persisted). The probe runs on connect, so
          // we never spend a model call — or hang on a missing CLI — at launch.
          next[id] = connectedSubscriptions().has(id);
        } else if (LOCAL_PROVIDER_IDS.has(id) || !!p.options?.apiKey) {
          next[id] = true;
        } else {
          // getApiKey hits the keychain at most once per session (cached), then
          // serves the value for free — so masking adds no extra OS prompt.
          const key = await getApiKey(id);
          next[id] = key !== null;
          if (key) masked[id] = maskApiKey(key);
        }
      } catch {
        // A keychain read / CLI probe can fail (OS prompt dismissed, item
        // locked, binary missing). Mark the provider NOT connected so the model
        // picker shows it disabled rather than a misleading "connected" badge.
        // The per-provider try/catch is the real fix: one failure no longer
        // aborts the whole refresh and wipes every OTHER provider too.
        next[id] = false;
      }
    }
    setConnectedProviders(next);
    setMaskedApiKeys(masked);
  }

  async function reloadAiConfigAndProviders(): Promise<void> {
    const selected = getStoredAiModel();
    const config = await loadAIConfig(aiConfig(), selected ? [selected] : []);
    setAiConfig(config);
    await refreshConnectedProviders(config);
  }

  /** Effective catalog, live credentials and the current selection for every
   *  refresh path (startup, button and connect). `modelDefinition` reads the
   *  config BEFORE a refresh overwrites it, so the selected model's name and
   *  limits can be kept in the new cache entry. */
  function modelRefreshContext(
    apiKeyFor?: (id: string) => string | null | Promise<string | null>,
  ): ModelRefreshContext {
    return {
      providers: aiConfig().provider,
      apiKeyFor: apiKeyFor ?? ((id) => getApiKey(id)),
      selectedModel: getStoredAiModel(),
      modelDefinition: (id, modelId) => aiConfig().provider[id]?.models[modelId],
      // models.dev's api.json (~6.7 MB) goes through the plugin's own client: the
      // native `ai_http_get_json` caps the body at 4 MiB and answers `too_large`.
      sources: { fetchPublicJson: publicJsonFetcher(tauriFetch) },
    };
  }

  /** Connected providers whose models can actually be refreshed (the UI shows
   *  the icon only for these; a subscription that isn't connected is never
   *  touched at startup). */
  const refreshableProviderIds = createMemo(() =>
    Object.entries(aiConfig().provider)
      .filter(([id, provider]) => connectedProviders()[id] && canRefreshProvider(id, provider))
      .map(([id]) => id),
  );

  // Model picker shown in the chat composer footer. Reads `aiConfig()` so it
  // re-derives when the selection changes (selectAiModel bumps the config).
  const aiCurrentModel = createMemo<string>(() => {
    aiConfig();
    return getStoredAiModel() ?? "";
  });
  // Reasoning-effort levels the ACTIVE model exposes — drives the composer's
  // effort picker (empty ⇒ no picker, e.g. Qwen/Grok/Antigravity expose none).
  // Sourced from the ported OpenCode table (reasoning.ts), with an explicit
  // `model.reasoning` from ai.json overriding it and models.dev as the boolean
  // fallback for models the table doesn't recognise. Empty when the model can't
  // be resolved (no picker until the live catalog has it).
  const aiReasoningLevels = createMemo<AIReasoningEffort[]>(() => {
    const resolved = resolveModel(aiConfig(), aiCurrentModel());
    if (!resolved) return [];
    // CLI subscription engines (claude/codex/grok/antigravity) don't forward the
    // effort to their binary, so hide the picker there even when the model would
    // expose levels — showing a control that does nothing would mislead. (It also
    // suppresses Antigravity models that already bake the level into their name.)
    if (isCliProviderKind(resolved.provider.kind)) return [];
    const index = modelsDevIndex();
    const modelsDev = index
      ? modelsDevReasoningFor(index, resolved.providerId, resolved.modelId)
      : null;
    return reasoningLevelsFor(resolved.modelId, {
      modelsDev,
      override: resolved.model.reasoning,
    });
  });
  // The stored effort is global; clamp it to the active model. If the model
  // doesn't offer the current level — including when it exposes NO picker (empty
  // levels) — snap to "default" so a stale effort isn't sent to a model that
  // doesn't support it; otherwise keep the current level.
  createEffect(
    () => ({ levels: aiReasoningLevels(), current: untrack(aiReasoning) }),
    ({ levels, current }) => {
      if (levels.includes(current)) return;
      const next: AIReasoningEffort =
        levels.length === 0 || levels.includes("default") ? "default" : levels[0]!;
      if (next === current) return;
      setAiReasoning(next);
      setStoredAiReasoning(next);
    },
  );
  // Every CONNECTED provider's models grouped by provider (drives Settings →
  // Manage models and the chat picker). Providers whose display name shares a base — e.g.
  // "OpenCode Go" (kind: anthropic) and "OpenCode Go (chat)" (kind:
  // openai-compatible), two entries for the same backend — are MERGED into one
  // group; each model's `value` keeps its own provider id so routing/`kind`
  // stays correct.
  // Group names ascending; within a group, model NAMES ascending but VERSIONS
  // descending (newest first) — "GLM-5.1" before "GLM-5", "Kimi K2.7" before
  // "K2.6". Tokenise each label into text/number runs: text compared ascending,
  // numbers descending.
  const compareModelLabel = (a: string, b: string): number => {
    const ta = a.match(/\d+(?:\.\d+)?|\D+/g) ?? [a];
    const tb = b.match(/\d+(?:\.\d+)?|\D+/g) ?? [b];
    const n = Math.min(ta.length, tb.length);
    for (let i = 0; i < n; i += 1) {
      const sa = ta[i]!;
      const sb = tb[i]!;
      if (/^\d/.test(sa) && /^\d/.test(sb)) {
        const d = parseFloat(sb) - parseFloat(sa); // versions: newest first
        if (d !== 0) return d;
      } else {
        const c = sa.localeCompare(sb, undefined, { sensitivity: "base" }); // names ascending
        if (c !== 0) return c;
      }
    }
    return ta.length - tb.length; // base before a longer variant (e.g. "…Pro")
  };
  const sortModelGroups = (
    groups: {
      id: string;
      name: string;
      origin?: "subscription" | "api";
      models: { value: string; label: string }[];
    }[],
  ): {
    id: string;
    name: string;
    origin?: "subscription" | "api";
    models: { value: string; label: string }[];
  }[] =>
    groups
      .map((g) => ({ ...g, models: [...g.models].sort((a, b) => compareModelLabel(a.label, b.label)) }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));

  const aiModelGroupsAll = createMemo<
    { id: string; name: string; origin?: "subscription" | "api"; models: { value: string; label: string }[] }[]
  >(
    () => {
      const groups = new Map<
        string,
        { id: string; name: string; origin?: "subscription" | "api"; models: { value: string; label: string }[] }
      >();
      const connected = connectedProviders();
      for (const [pid, p] of Object.entries(aiConfig().provider)) {
        // Connected providers only — `aiModelGroups` (chat picker) derives from
        // this memo, so the filter covers both it and Manage models.
        if (!connected[pid]) continue;
        const models = Object.entries(p.models).map(([mid, mdl]) => ({
          value: `${pid}/${mid}`,
          label: mdl.name ?? mid,
        }));
        if (models.length === 0) continue;
        // Drop a trailing parenthetical variant suffix ("(chat)") to find the base.
        const base = p.name.replace(/\s*\([^)]*\)\s*$/, "").trim() || p.name;
        const existing = groups.get(base);
        if (existing) existing.models.push(...models);
        // Origin (subscription vs API) is consistent within a base group — its
        // providers are all CLI kinds or all API kinds — so the picker/Manage
        // header can label it. Taken from the first provider of the group.
        else
          groups.set(base, {
            id: base,
            name: base,
            origin: isCliProviderKind(p.kind) ? "subscription" : "api",
            models,
          });
      }
      return sortModelGroups([...groups.values()]);
    },
  );
  // Embedding-capable, connected providers grouped for the embedding-model
  // picker (Complete tier). Only OpenAI / openai-compatible with declared
  // embedding models qualify (see providerCanEmbed).
  const embeddingModelGroups = createMemo<{ id: string; name: string; models: { value: string; label: string }[] }[]>(
    () => {
      const connected = connectedProviders();
      const groups: { id: string; name: string; models: { value: string; label: string }[] }[] = [];
      for (const [pid, p] of Object.entries(aiConfig().provider)) {
        if (!connected[pid] || !providerCanEmbed(p)) continue;
        const models = Object.entries(p.embeddingModels ?? {}).map(([mid, mdl]) => ({
          value: `${pid}/${mid}`,
          label: mdl.name ?? mid,
        }));
        if (models.length > 0) groups.push({ id: pid, name: p.name, models });
      }
      return sortModelGroups(groups);
    },
  );
  /** Whether the "Complete" tier can run — at least one embedding provider connected. */
  const embeddingCapable = createMemo(() => embeddingModelGroups().length > 0);
  // Selected embedding model ("provider/model"), independent of the chat model.
  const embeddingSelectedModel = createMemo<string | null>(() => {
    aiConfig();
    return getStoredAiEmbeddingModel();
  });
  function selectEmbeddingModel(ref: string): void {
    setStoredAiEmbeddingModel(ref);
    setAiConfig((c) => ({ ...c })); // bump so the pickers/memos re-derive
  }
  // Models the user hid via "Manage models" — filtered out of the chat picker.
  const [hiddenModels, setHiddenModels] = createSignal<string[]>(getStoredHiddenModels());
  function toggleHiddenModel(ref: string): void {
    setHiddenModels((cur) => {
      const next = cur.includes(ref) ? cur.filter((r) => r !== ref) : [...cur, ref];
      setStoredHiddenModels(next);
      return next;
    });
  }
  // What the chat picker shows: all groups minus the hidden models.
  const aiModelGroups = createMemo(() => {
    const hidden = new Set(hiddenModels());
    const groups = aiModelGroupsAll()
      .map((g) => ({ ...g, models: g.models.filter((mdl) => !hidden.has(mdl.value)) }))
      .filter((g) => g.models.length > 0);
    // Always surface the ACTIVE model in the picker — even if its provider isn't
    // connected (or the model is hidden) — so the popover reflects what the
    // trigger shows and the current selection is never invisible/unhighlighted.
    // Resolved from the full config; added once when missing from the groups.
    const current = aiCurrentModel();
    const present = groups.some((g) => g.models.some((mdl) => mdl.value === current));
    if (current && !present) {
      const resolved = resolveModel(aiConfig(), current);
      if (resolved) {
        const base =
          resolved.provider.name.replace(/\s*\([^)]*\)\s*$/, "").trim() || resolved.provider.name;
        groups.unshift({
          id: base,
          name: base,
          origin: isCliProviderKind(resolved.provider.kind) ? "subscription" : "api",
          models: [{ value: current, label: resolved.model.name ?? resolved.modelId }],
        });
      }
    }
    return groups;
  });
  /** Context window (tokens) of the active model — drives the composer's
   *  context-usage ring. Undefined when the model config has no `limit`. */
  const aiContextLimit = createMemo<number | undefined>(() => {
    const ref = aiCurrentModel();
    if (!ref.includes("/")) return undefined;
    const providerId = ref.slice(0, ref.indexOf("/"));
    const modelId = ref.slice(ref.indexOf("/") + 1);
    return aiConfig().provider[providerId]?.models[modelId]?.limit?.context;
  });
  /** Quick model switch from the composer footer (same provider). Persists the
   *  selection and bumps the config so the picker/label refresh. */
  function selectAiModel(modelRef: string): void {
    setStoredAiModel(modelRef);
    setAiConfig((c) => ({ ...c }));
  }

  async function listAiModels(providerId: string, apiKey: string): Promise<string[]> {
    const provider = aiConfig().provider[providerId];
    const baseURL = provider?.options?.baseURL;
    if (!baseURL) return Object.keys(provider?.models ?? {});
    const list = await fetchModels(
      baseURL,
      apiKey || undefined,
      provider?.options?.headers,
      providerHttpFetch(getStoredAiStreaming()) as unknown as typeof globalThis.fetch,
    );
    const ids = list.map((mdl) => mdl.id);
    // OpenAI's /v1/models also lists embeddings, audio, image and legacy models.
    // The chat-only rule lives in the shared reader, not duplicated here.
    if (provider?.kind === "openai") return ids.filter(isOpenAiChatModelId);
    return ids;
  }

  async function saveAiProvider(opts: {
    providerId: string;
    apiKey: string;
    modelId: string;
  }): Promise<void> {
    const { providerId, apiKey, modelId } = opts;
    // The shared read-modify-write validates the file BEFORE the keychain is
    // touched and re-reads it after the key is stored, so a sibling edit made
    // while the keychain was pending is merged instead of clobbered; only the
    // selected model is merged into the provider entry, so a custom provider's
    // kind/name/options and hand-added sibling models stay. Keys never touch
    // ai.json.
    await mutateUserAIConfig((user) => withProviderSelection(user, providerId, modelId), {
      afterValidate: async () => {
        if (apiKey) await setApiKey(providerId, apiKey); // key → OS keychain only
      },
    });
    setStoredAiModel(`${providerId}/${modelId}`);
    await reloadAiConfigAndProviders();
  }

  /** Add a custom OpenAI-compatible provider to ai.json (+ key → keychain).
   *  Keys never touch ai.json; sibling config (other providers, MCP) survives. */
  async function saveCustomProvider(input: {
    id: string;
    name: string;
    baseURL: string;
    apiKey: string;
    models: { id: string; name: string }[];
  }): Promise<void> {
    const id = input.id.trim();
    if (!id) throw new Error("Provider ID is required.");
    const models: Record<string, { name: string }> = {};
    for (const mdl of input.models) {
      const mid = mdl.id.trim();
      if (mid) models[mid] = { name: mdl.name.trim() || mid };
    }
    // Shared read-modify-write: validation before the key is stored, and the
    // merge lands on the file as it is AFTER the keychain await.
    await mutateUserAIConfig(
      (user) => ({
        ...user,
        provider: {
          ...(user.provider ?? {}),
          [id]: {
            kind: "openai-compatible",
            name: input.name.trim() || id,
            options: { baseURL: input.baseURL.trim() },
            models,
          },
        },
      }),
      {
        afterValidate: async () => {
          if (input.apiKey) await setApiKey(id, input.apiKey); // key → OS keychain only
        },
      },
    );
    await reloadAiConfigAndProviders();
    // First provider connected with no resolvable stored model: select a
    // model so the chat goes live instead of sitting empty. The ids the
    // form submitted are the user's declared models and win over the
    // provider's (possibly refreshed) model cache.
    const defaultModel = modelRefOnConnect({
      config: aiConfig(),
      storedModel: getStoredAiModel(),
      providerId: id,
      chatPickerGroups: aiModelGroups(),
      hiddenModels: hiddenModels(),
      declaredModelIds: input.models.map((m) => m.id.trim()).filter(Boolean),
    });
    if (defaultModel) {
      setStoredAiModel(defaultModel);
      setAiConfig((c) => ({ ...c })); // bump so the picker/label refresh
    }
  }

  /** First model fetch on connect: the same orchestrator as Refresh, with the
   *  just-typed key. A failed source never fails the connection — the embedded
   *  list stays usable — and a successful one already writes the enriched
   *  cache (names/limits), not just bare ids.
   *
   *  The settings Connect flow calls this once per id of the group; the
   *  orchestrator fetches once for ids that share a source (OpenCode Go's two
   *  API shapes), so one search updates both. */
  async function fetchModelsOnConnect(providerId: string, apiKey: string): Promise<void> {
    if (canRefreshProvider(providerId, aiConfig().provider[providerId])) {
      try {
        const result = await refreshModelsOnConnect(
          providerId,
          modelRefreshContext((id) => (id === providerId && apiKey ? apiKey : getApiKey(id))),
        );
        if (result.refreshed.length > 0) syncModelCacheInfo();
      } catch {
        // Already connected; a broken source must not undo the connection.
      }
    }
    await reloadAiConfigAndProviders();
  }

  /** Connect a built-in provider: store its key (keychain) or remember the CLI
   *  subscription, then fetch its models through the shared orchestrator when
   *  it has a dynamic source. Used by the per-provider connect sub-page. */
  async function connectProvider(input: { providerId: string; apiKey: string }): Promise<void> {
    const { providerId, apiKey } = input;
    const provider = aiConfig().provider[providerId];
    if (provider && isCliProviderKind(provider.kind)) {
      const probe = await probeCliSubscription(provider.kind);
      if (!probe.ok) {
        throw new Error(probe.error ?? "CLI subscription not available");
      }
      persistConnectedSubscription(providerId, true); // remember across launches
    } else if (apiKey) {
      await setApiKey(providerId, apiKey);
    }
    await fetchModelsOnConnect(providerId, apiKey);
    // First provider connected with no resolvable stored model: select a
    // model so the chat goes live instead of sitting empty. Models the user
    // declared for this provider in ai.json (raw user config, not the merged
    // catalog with its refreshed cache) win over the picker order; an
    // unreadable user config just falls through to the picker.
    let declaredModelIds: string[] | undefined;
    try {
      const user = await loadUserAIConfig();
      declaredModelIds = Object.keys(user.provider?.[providerId]?.models ?? {});
    } catch {
      declaredModelIds = undefined;
    }
    const defaultModel = modelRefOnConnect({
      config: aiConfig(),
      storedModel: getStoredAiModel(),
      providerId,
      chatPickerGroups: aiModelGroups(),
      hiddenModels: hiddenModels(),
      declaredModelIds,
    });
    if (defaultModel) {
      setStoredAiModel(defaultModel);
      setAiConfig((c) => ({ ...c })); // bump so the picker/label refresh
    }
  }

  /** Disconnect a provider group ("Remove provider" in Manage models). Receives
   *  EVERY id behind a merged base name (connect set the key on each, so each
   *  is cleared). Custom providers — present in the raw user config with
   *  kind+name — are also dropped from ai.json; built-ins keep their catalog
   *  entry and merely lose the credential (the connected filter hides them). */
  /** Refresh one or several providers through the shared orchestrator. The
   *  OpenCode Go pair is deduplicated there; a failed source leaves its cache
   *  entry untouched. A partial failure still reloads the writes that DID land
   *  and then raises the fixed short error the settings UI displays. */
  async function refreshModels(providerIds: string | string[]): Promise<void> {
    const ids = Array.isArray(providerIds) ? providerIds : [providerIds];
    await refreshModelsFromUi(ids, modelRefreshContext(), async () => {
      await reloadAiConfigAndProviders();
      syncModelCacheInfo();
    });
  }

  async function removeProvider(ids: string[]): Promise<void> {
    // Shared read-modify-write: an unreadable ai.json refuses the removal
    // before any keychain entry is deleted, and the provider map is rebuilt from
    // the file as it is after those deletions.
    await mutateUserAIConfig(
      (user) => {
        const provider = { ...(user.provider ?? {}) };
        let changed = false;
        for (const id of ids) {
          const up = provider[id];
          if (up?.kind && up.name) {
            delete provider[id];
            changed = true;
          }
        }
        // Nothing to drop in ai.json: no write at all.
        return changed ? { ...user, provider } : null;
      },
      {
        afterValidate: async () => {
          for (const id of ids) await deleteApiKey(id);
          // Drop any persisted subscription connection too (no keychain key).
          for (const id of ids) persistConnectedSubscription(id, false);
        },
      },
    );
    // A selection pointing at the removed provider would resolve to a dead
    // model — clear it so the chat shows the honest no-provider state.
    const selected = getStoredAiModel();
    const selectedProvider = selected?.includes("/")
      ? selected.slice(0, selected.indexOf("/"))
      : null;
    if (selectedProvider && ids.includes(selectedProvider)) setStoredAiModel(null);
    await reloadAiConfigAndProviders();
  }

  // ── MCP servers + in-process tools (chat tool-calling) ─────────────────
  /** Tools the chat may call: in-process app tools (active doc / workspace,
   *  edits via Accept/Reject) plus every connected MCP server's tools. */
  async function getAITools(): Promise<AITool[]> {
    const inProcess = buildInProcessTools({
      // Reuses the file-tree's root-validated Rust commands (reject ../ and
      // absolute paths, refuse overwrite); the tree refreshes via the watcher.
      // Reads are scrubbed so file content reaches the model with `[secret-N]`
      // placeholders; restoreSecretsIn below maps them back before writes.
      fs: {
        createDir,
        createFile,
        readFileRelative: async (root, relative) => {
          const content = await readFileByPath(root, relative);
          return content === null ? null : scrubAi(content);
        },
        writeFileAbs: writeFile,
      },
      getActiveDoc: () => scrubAi(state.editorContent()),
      getActiveDocPath: () => state.selectedFile()?.path ?? null,
      // Same frame-handle path ⌘I uses (drawingCanvases.active) — null when the
      // active view isn't a mounted `.excalidraw`, so the read tool falls back.
      getActiveExcalidrawOutline: async () => {
        const api = drawingCanvases.active();
        const file = state.paneManager.activePane().selectedFile();
        if (!api || !file) return null;
        return excalidrawSceneToOutline(await api.getScene(), file.name);
      },
      getWorkspaceRoots: () => Array.from(rootPaths().values()),
      proposeEdit: proposeAiEdit,
      restoreSecretsIn: restoreAi,
      scrubSecretsIn: scrubAi,
      wasSeen: aiSecrets.wasSeen,
      // Live plan (app__update_plan): full-list replace into app state, null
      // clears the card. UI-state only — the tool runs without approval.
      updatePlan: (items) => (items === null ? state.clearAiPlan() : state.setAiPlanItems(items)),
      applyExcalidrawMermaid,
      generateExcalidrawDiagram,
      // MRK-328: an edit of a drawing by the assistant takes its turn on the
      // file through the queue of the drawing files, as every action on the
      // file does; a generation that starts meanwhile waits.
      holdDrawingWrite: drawingFiles.holdQuiet,
      // Workspace-indexing search: Off → grep; Fast → keyword index; Complete →
      // hybrid (embed the query, fuse with vectors). See app__search_workspace.
      getIndexingTier: () => indexingTier(),
      indexSearch: async (root, query, tier, queryVector) => {
        const hits = await aiIndexSearch({
          rootPath: root,
          query,
          tier,
          queryVector,
          embedding: buildEmbeddingProvider()?.meta ?? undefined,
          limit: 20,
        });
        return hits.map((h) => ({ path: h.path, line: h.bestChunkLine, text: h.snippet }));
      },
      embedQuery: async (query) => {
        const src = buildEmbeddingProvider();
        if (!src) return null;
        try {
          const [v] = await src.embed([query]);
          return v ?? null;
        } catch {
          return null;
        }
      },
    });
    let mcp: AITool[] = [];
    try {
      mcp = await buildMcpTools(mcpBridge);
    } catch {
      mcp = [];
    }
    // Tools go UNWRAPPED: the engine enforces the Accept/Reject gate now
    // (ChatOptions.onApprovalRequest, threaded via createAppState below).
    // Wrapping here too would double-gate every prompt-tier call.
    return mergeChatTools(inProcess, mcp);
  }

  /** Persist a Plan-mode result to `<root>/.markdraw/plans/plan-<stamp>.md`.
   *  Plan turns quote scrubbed `[secret-N]` placeholders, so the artifact
   *  writer restores them before disk. No-op (logged) when no folder is open. */
  async function handlePlanComplete(content: string): Promise<void> {
    const root = Array.from(rootPaths().values())[0];
    if (!root) {
      console.warn("[plan] no workspace open — plan not saved");
      return;
    }
    try {
      const path = await savePlanArtifact(
        { restoreSecrets: fileTextAi, createFile, writeFile },
        root,
        content,
      );
      console.info(`[plan] saved ${path}`);
    } catch (e) {
      console.error("[plan] failed to save:", e);
      const isOutside = nameRefusalOf(e, "").reason === "outside";
      showToast({
        title: m.ai_plan_not_saved(),
        description: isOutside ? m.ai_plan_outside() : m.ai_plan_in_chat(),
        variant: "error",
        duration: 8000,
      });
    }
  }

  /** Export a chat transcript via a native Save As dialog, defaulting to
   *  `<root>/.markdraw/chats/<slug>-<stamp>.md` (the dir is created on demand).
   *  Store turns keep `[secret-N]` placeholders by design — the artifact
   *  writer restores them so the file matches the displayed transcript. */
  async function handleExportChat(payload: { title: string; markdown: string }): Promise<void> {
    const root = Array.from(rootPaths().values())[0] ?? null;
    try {
      const path = await exportChatArtifact(
        {
          restoreSecrets: fileTextAi,
          saveFileDialog,
          writeFile,
        },
        root,
        payload,
      );
      if (path) console.info(`[export] chat saved ${path}`);
    } catch (e) {
      console.error("[export] failed to save chat:", e);
    }
  }

  /** Asks for a place, beside the file at first, and copies it there as it is on
   *  the disk by then. */
  async function saveFileCopy({ rootId, path, name }: FileToCopy): Promise<void> {
    const root = rootPaths().get(rootId);
    if (!root) return;
    const defaultDir = `${root}/${path}`.slice(0, -name.length - 1);
    const target = await saveFileDialog(defaultDir, name);
    if (!target) return;
    try {
      await invoke("save_file_copy", { root, relativePath: path, target });
    } catch (error) {
      console.error("Failed to save a copy:", error);
      const { step, message } = error as { step?: "read" | "write"; message?: string };
      const title = step === "read"
        ? m.dnd_open_failed({ name })
        // A copy leaves no text behind to speak of.
        : saveFailureText(folder.getPathName(target), message ?? error, navigator.platform).replace(m.save_failed_text_kept(), "").trimEnd();
      showToast({ title, variant: "error", duration: 8000 });
    }
  }

  /** The imperative editor handle of the active pane, or undefined when the
   *  active pane isn't a text editor (preview/diagram). */
  function activeEditorApi(): EditorApi | undefined {
    const pane = state.paneManager.activePane() as { editorApi?: EditorApi } | null;
    return pane?.editorApi;
  }

  /** Apply an AI-proposed find→replace edit optimistically and overlay a
   *  Cursor-style inline diff the user can Keep/Undo. Resolves immediately to a
   *  short status the model sees (the review happens after, in the editor). */
  function proposeAiEdit(edit: { find: string; replace: string }): Promise<string> {
    const api = activeEditorApi();
    if (!api) {
      return Promise.resolve("No active editor is available to apply the edit.");
    }
    return Promise.resolve(state.editForAssistant(() => api.proposeDiff(edit.find, edit.replace)).message);
  }

  // Two reads can answer in another order than they were asked: the last one is right.
  const mcpListGuard = createGenerationGuard();
  onMcpListChange(() => void refreshMcpStatuses());
  async function refreshMcpStatuses(): Promise<void> {
    const isLatest = mcpListGuard.begin();
    try {
      const statuses = await listMcpServers();
      if (!isLatest()) return;
      setMcpStatuses(statuses);
      const grouped: Record<string, string[]> = {};
      for (const tool of await mcpBridge.listTools()) {
        (grouped[tool.server] ??= []).push(tool.name);
      }
      if (!isLatest()) return;
      setMcpTools(grouped);
    } catch {
      // best-effort UI state
    }
  }

  /** Gestures on one server run in order; different servers run in parallel. */
  const mcpGestures = createMcpGestureQueue();

  // Discovery and the answers to it live in the controller, which only
  // starts connections — the end of one and the status read happen in
  // refreshMcpStatuses, outside the gesture queue.
  let discoveredController: ReturnType<typeof createMcpDiscoveryController> | undefined;
  async function refreshDiscoveredMcp(): Promise<void> {
    await discoveredController?.refresh();
  }
  async function approveDiscoveredMcp(id: string): Promise<void> {
    await discoveredController?.allow(id);
    await refreshMcpStatuses();
  }
  async function denyDiscoveredMcp(id: string): Promise<void> {
    await discoveredController?.deny(id);
    await refreshMcpStatuses();
  }
  async function revokeDiscoveredMcp(id: string): Promise<void> {
    await discoveredController?.revoke(id);
    await refreshMcpStatuses();
  }

  const skillDiscoveryGuard = createGenerationGuard();
  async function refreshDiscoveredSkills(): Promise<void> {
    const isLatest = skillDiscoveryGuard.begin();
    const roots = Array.from(rootPaths().values());
    try {
      const raw = await discoverSkills(roots, ["claude", "codex", "opencode"]);
      const entries = dedupeSkills(raw);
      if (isLatest()) setDiscoveredSkills(entries);
    } catch (e) {
      console.warn("[skills] discovery failed:", e);
      if (isLatest()) setDiscoveredSkills([]);
    }
  }

  function toggleImportOpenCode(on: boolean): void {
    setImportOpenCode(on);
    setImportOpenCodeMcps(on);
  }
  const [rootPaths, setRootPaths] = createSignal<Map<string, string>>(new Map());
  const PENDING_NOTICED_KEY = "markdraw-mcp-pending-noticed";
  const LISTED_MCP_KEY = "markdraw-mcp-listed";
  discoveredController = createMcpDiscoveryController({
    discover: discoverMcpServers,
    existingIdentities: () => new Set((aiConfig().mcp ?? []).map(serverIdentity)),
    roots: () => Array.from(rootPaths().values()),
    providerKinds: () =>
      Object.fromEntries(Object.entries(aiConfig().provider).map(([id, p]) => [id, p.kind])),
    connected: () => connectedProviders(),
    importOpenCode: () => importOpenCode(),
    connect: connectMcpServer,
    disconnect: disconnectMcpServer,
    listStatuses: listMcpServers,
    onEntries: setDiscoveredMcp,
    onBump: () => setDiscoveredMcp((d) => [...d]),
    notice: (count) => {
      showToast({
        title: count === 1
          ? m.settings_mcp_pending_notice_one()
          : m.settings_mcp_pending_notice({ count }),
        action: { label: m.settings_mcp_pending_open(), onAction: openSettingsMcp },
        duration: 10000,
      });
    },
    seenPending: {
      load: () => {
        try { return JSON.parse(localStorage.getItem(PENDING_NOTICED_KEY) ?? "[]") as string[]; }
        catch { return []; }
      },
      save: (hashes) => {
        try { localStorage.setItem(PENDING_NOTICED_KEY, JSON.stringify(hashes)); }
        catch { /* the notice may repeat on the next discovery */ }
      },
    },
    getEntries: () => discoveredMcp(),
    queue: mcpGestures,
    // Of this run of the app: it stays when the page loads again, and goes with the window.
    listed: {
      load: () => {
        try { return JSON.parse(sessionStorage.getItem(LISTED_MCP_KEY) ?? "[]") as ListedServer[]; }
        catch { return []; }
      },
      save: (servers) => {
        try { sessionStorage.setItem(LISTED_MCP_KEY, JSON.stringify(servers)); }
        catch { /* only a server that leaves its file during a reload stays */ }
      },
    },
  });
  const [mcpServerMaskSecrets, setMcpServerMaskSecrets] = createSignal(true);
  const mcpApprovals = createMcpApprovalQueue((response) => invoke("mcp_approval_respond", { response }));
  // Approvals render inside the AI panel now: a request that arrives while
  // the panel is hidden (or another tab is fronted) would wait invisibly
  // with the tool call blocked behind it. Front the active conversation
  // with the same action ⌘L uses (focusAiComposer), unhide the panel, and
  // undo whatever covers it at arrival (modal Settings, reader mode).
  // Runs only when a new pending request arrives, never re-runs while the
  // same request waits, so it cannot close a dialog opened afterwards.
  // A request of another conversation shows the panel too, for the mark on its
  // tab, but nobody is moved to that conversation.
  function frontApproval(pending: boolean, fromAnotherChat: boolean): void {
    frontApprovalOnArrival(
      {
        hasPendingApproval: pending,
        settingsOpen: settingsOpen(),
        readerMode: state.readerMode(),
        fromAnotherChat,
      },
      {
        closeSettings: () => setSettingsOpen(false),
        exitReaderMode: () => state.setReaderMode(false),
        showPanel: () => state.setTocVisible(true),
        focusComposer: () => state.focusAiComposer(),
      },
    );
  }
  createEffect(
    () => mcpApprovals.current(),
    (pending) => frontApproval(!!pending, false),
  );
  createEffect(
    () => state.aiApprovals.lastArrived(),
    (request) =>
      frontApproval(
        !!request,
        request?.conversationId !== untrack(() => state.aiSessions.activeId()),
      ),
  );
  let mcpSettingsChanged = false;
  async function updateMcpServerMaskSecrets(maskSecrets: boolean): Promise<void> {
    mcpSettingsChanged = true;
    await invoke("mcp_server_set_settings", { settings: { maskSecrets } });
    setMcpServerMaskSecrets(maskSecrets);
  }
  onSettled(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const register = (promise: Promise<() => void>) => {
      void promise.then((unlisten) => {
        if (disposed) unlisten();
        else unlisteners.push(unlisten);
      }).catch(() => {});
    };
    register(listenForMcpState(
      (event, handler) => listen<McpStateRequest>(event, handler),
      (kind) => captureMcpState(state.paneManager, rootPaths(), document, kind),
      invoke,
    ));
    register(listen<McpApprovalRequest>("mcp-approval-request", ({ payload }) => mcpApprovals.enqueue(payload)));
    register(listen<{ id: string; outcome: "expired" | "cancelled" }>("mcp-approval-resolved", ({ payload }) => mcpApprovals.resolve(payload.id)));
    void invoke<{ maskSecrets: boolean }>("mcp_server_get_settings").then((settings) => {
      if (!disposed && !mcpSettingsChanged) setMcpServerMaskSecrets(settings.maskSecrets);
    }).catch(() => {});
    return () => {
      disposed = true;
      for (const unlisten of unlisteners) unlisten();
    };
  });
  // Re-discover whenever the open roots, provider connectivity, or the OpenCode
  // toggle change. Fires once on mount too (empty connectivity → no-op until the
  // keychain probe lands), and is latest-wins via the guard inside.
  createEffect(
    () => {
      rootPaths();
      aiConfig();
      connectedProviders();
      return importOpenCode();
    },
    () => { void untrack(() => refreshDiscoveredMcp()); },
  );

  /** Persist ONE change to the MCP server list into ai.json, preserving sibling
   *  sections. The list is never built here: the serialized helper applies the
   *  change over the file it re-reads inside the write queue, so a gesture made
   *  while another write (the keychain of a provider save) is pending is not
   *  computed from the stale config the caller saw. Returns the server as it
   *  stands after the write — `undefined` when the server is gone or the change
   *  no longer applied — which decides the connection effect. */
  async function persistMcpServers(
    change: McpServerChange,
    refuses: (user: UserAIConfig) => boolean = () => false,
  ): Promise<MCPServerConfig | undefined> {
    let server: MCPServerConfig | undefined;
    await mutateUserAIConfig((user) => {
      if (refuses(user)) return null;
      const result = applyMcpServerChange(user, change);
      if (result === null) return null;
      server = result.server;
      return result.config;
    });
    const selected = getStoredAiModel();
    setAiConfig(await loadAIConfig(aiConfig(), selected ? [selected] : []));
    return server;
  }

  /** Surface a refused ai.json write from the MCP paths with no error slot
   *  (remove/toggle are fire-and-forget from the card). Any failure is told
   *  once here; the save form handles its own errors inline instead. */
  function reportMcpWriteFailure(e: unknown, kind: "remove" | "toggle"): void {
    const reason = e instanceof Error ? e.message : String(e);
    showToast({
      title: kind === "remove"
        ? m.settings_mcp_remove_failed({ reason })
        : m.settings_mcp_toggle_failed({ reason }),
      variant: "error",
      duration: 8000,
    });
  }

  async function saveMcpServer({ isNew, ...input }: McpServerInput & { isNew?: boolean }): Promise<void> {
    return mcpGestures.enqueue(input.id, async () => {
      let server: MCPServerConfig | undefined;
      let idTaken = false;
      // A edição preserva os cabeçalhos já gravados dentro da fila, e não a
      // partir do `aiConfig()` que a UI tinha ao abrir o formulário.
      // A write failure propagates to the form, which shows it and keeps the
      // typed values; it is told exactly once, there.
      server = await persistMcpServers({ kind: "upsert", input }, (user) => {
        // The file can have a server that the list on the screen does not.
        idTaken = !!isNew && (user.mcp ?? []).some((s) => s.id === input.id);
        return idTaken;
      });
      if (idTaken) throw MCP_ID_TAKEN;
      // The form waits for the write, not for the connection, which starts here and
      // not in a turn of its own: a gesture that came meanwhile would go before it.
      if (server) connectSavedMcpServer(server);
    });
  }

  /** Start the connection effect only: the call registers the gesture, so
   *  the queue moves on while the connection is still being made. */
  function connectSavedMcpServer(server: MCPServerConfig): void {
    if (server.enabled !== false) {
      void connectMcpServer(server).catch((e) =>
        console.warn(`[mcp] connect failed for "${server.id}":`, e));
    } else {
      void disconnectMcpServer(server.id).catch(() => {});
    }
  }

  // Last interactive-authorize error per server id (consent denied, registration
  // failed, callback timeout…). Surfaced on the card only while it still needs
  // auth; cleared on a fresh attempt and auto-hidden once the server connects.
  const [mcpAuthErrors, setMcpAuthErrors] = createSignal<Map<string, string>>(new Map());

  /** Kick off the interactive OAuth flow for an OAuth-gated server (Rust opens
   *  the browser), then refresh so the now-connected server shows its tools. A
   *  failed flow surfaces its reason on the card instead of failing silently. */
  async function authorizeMcpServerById(id: string): Promise<void> {
    let login: Promise<void> | undefined;
    await mcpGestures.enqueue(id, () => {
      const explicit = (aiConfig().mcp ?? []).find((s) => s.id === id);
      const discovered = explicit ? undefined : discoveredMcp().find((s) => s.id === id);
      // A discovered server with no recorded "yes" must not connect, even
      // via the sign-in flow.
      if (discovered && !isDiscoveredApproved(discovered)) return;
      const server = explicit ?? (discovered ? toMcpServerConfig(discovered) : undefined);
      if (!server) return;
      setMcpAuthErrors((m) => {
        const next = new Map(m);
        next.delete(id);
        return next;
      });
      // Start only: the login can take minutes, and the next gesture does not wait
      // for it. The card does, below: one login at a time.
      login = authorizeMcpServer(server).then(() => {}, (e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        setMcpAuthErrors((m) => new Map(m).set(id, message));
        console.warn(`[mcp] authorize failed for "${id}":`, e);
      });
    });
    await login;
    await refreshMcpStatuses();
  }

  async function removeMcpServer(id: string): Promise<void> {
    await mcpGestures.enqueue(id, async () => {
      try {
        await persistMcpServers({ kind: "remove", id });
      } catch (e) {
        reportMcpWriteFailure(e, "remove");
        return;
      }
      void disconnectMcpServer(id).catch(() => {});
    });
    await refreshMcpStatuses();
  }

  async function toggleMcpServer(id: string, enabled: boolean): Promise<void> {
    await mcpGestures.enqueue(id, async () => {
      let server: MCPServerConfig | undefined;
      try {
        server = await persistMcpServers({ kind: "setEnabled", id, enabled });
      } catch (e) {
        reportMcpWriteFailure(e, "toggle");
        return;
      }
      if (server) connectSavedMcpServer(server);
    });
    await refreshMcpStatuses();
  }

  /** View model for the settings MCP list: persisted config + live status. */
  const mcpServersView = createMemo(() => {
    const statuses = new Map(mcpStatuses().map((s) => [s.id, s]));
    const openRoots = new Set(rootPaths().values());
    const explicit = (aiConfig().mcp ?? []).map((s) => {
      const st = statuses.get(s.id);
      return {
        id: s.id,
        name: s.name,
        transport: s.transport,
        enabled: s.enabled !== false,
        connected: st?.connected ?? false,
        requiresAuth: st?.requiresAuth ?? false,
        // Only show an authorize error while the server still needs auth — once
        // it connects, requiresAuth flips false and the message auto-clears.
        error: st?.requiresAuth ? mcpAuthErrors().get(s.id) : undefined,
        toolCount: st?.toolCount ?? 0,
        tools: mcpTools()[s.id],
        command: s.command,
        args: s.args,
        url: s.url,
        headers: s.headers,
      };
    });
    // Discovered (read-only) servers from other tools, with their source badge
    // and — for unapproved project servers — a pending-approval flag.
    const discovered = discoveredMcp().filter((e) =>
      e.scope === "global" || (!!e.root && openRoots.has(e.root)),
    ).map((e) => {
      const st = statuses.get(e.id);
      const decision = discoveredDecision(e);
      return {
        id: e.id,
        name: e.name,
        transport: e.transport,
        enabled: true,
        connected: st?.connected ?? false,
        requiresAuth: st?.requiresAuth ?? false,
        toolCount: st?.toolCount ?? 0,
        tools: mcpTools()[e.id],
        command: e.command,
        args: e.args,
        url: e.url,
        discovered: {
          tools: [...new Set(e.sources.map((s) => s.tool))],
          scope: e.scope,
        },
        pendingApproval: decision === "pending",
        decision,
      };
    });
    return [...explicit, ...discovered];
  });

  const skillsView = createMemo(() =>
    {
      const openRoots = new Set(rootPaths().values());
      return discoveredSkills()
        .filter((skill) =>
          skill.scope === "global" || (!!skill.root && openRoots.has(skill.root)),
        )
        .map((skill) => ({
          id: skill.id,
          name: skill.name,
          description: skill.description,
          slashCommands: skill.slashCommands,
          scope: skill.scope,
          sources: skill.sources,
        }));
    },
  );

  // TabStore lives inside each PaneStore (see `createPaneStore`). The
  // host treats whichever pane is currently active as the "default"
  // tab store — read/write operations route there. As panes change
  // focus or split open, this accessor naturally flips with them.
  // Wrapped as a function (not a captured const) so the activePane
  // dependency stays reactive inside Solid effects.
  const tabStore = (): TabStore => state.paneManager.activePane().tabs;

  // File-backed slash commands + custom instructions (omp#1). Reloaded
  // whenever the primary workspace root changes — the project-level files
  // live under <root>/.markdraw; builtin + global commands survive with no
  // root open. Both loaders are best-effort and never throw. The guard makes
  // resolutions latest-wins: rapid root switches (or popover-open refreshes)
  // may settle out of order, and a stale load must not clobber a fresh one.
  const [aiSlashCommands, setAiSlashCommands] = createSignal<SlashCommandDef[]>([]);
  const [aiInstructions, setAiInstructions] = createSignal<CustomInstructions | null>(null);
  // ai-memory scopes from every open root's `.ai-memory.toml` (multi-workspace).
  const [aiMemoryScopes, setAiMemoryScopes] = createSignal<MemoryScope[]>([]);
  const aiCommandsGuard = createGenerationGuard();
  function reloadAiCommands(): void {
    const allRoots = Array.from(rootPaths().values());
    const root = allRoots[0] ?? null;
    const isLatest = aiCommandsGuard.begin();
    void loadSlashCommands(root).then((commands) => {
      if (isLatest()) setAiSlashCommands(commands);
    });
    void loadCustomInstructions(root).then((instructions) => {
      if (isLatest()) setAiInstructions(instructions);
    });
    // Memory scoping reads ALL roots (not just the primary), so a query can
    // span every open workspace that carries an `.ai-memory.toml`.
    void loadMemoryScopes(allRoots).then((scopes) => {
      if (isLatest()) setAiMemoryScopes(scopes);
    });
  }
  // The compute phase reads rootPaths() (as reloadAiCommands does synchronously),
  // the effect phase starts the reload.
  createEffect(
    () => rootPaths(),
    () => untrack(() => reloadAiCommands()),
  );
  createEffect(
    () => rootPaths(),
    () => { void untrack(() => refreshDiscoveredSkills()); },
  );

  // Quick Open (Cmd/Ctrl+P) overlay visibility — owned here so the keyboard
  // handler can toggle it without round-tripping through AppShell.
  const [quickOpenVisible, setQuickOpenVisible] = createSignal(false);
  // Shortcuts help (Cmd/Ctrl+/ + toolbar menu item) — same pattern.
  const [shortcutsHelpVisible, setShortcutsHelpVisible] = createSignal(false);
  const [aboutOpen, setAboutOpen] = createSignal(false);
  // Command palette (Cmd/Ctrl+Shift+P).
  const [commandPaletteVisible, setCommandPaletteVisible] = createSignal(false);
  // The palette has no keystroke of its own, so it cannot tell which surface a
  // selection command means. Remember the focused surface when it OPENS (the
  // palette takes the focus afterwards) and run `ai.inlineAction` with that
  // surface's selection — the editor's remembered range only when the editor
  // held the focus, else the preview's DOM selection.
  const commandPaletteSelection = createPaletteSelectionOrigin();
  // Symbol palette (Cmd/Ctrl+Shift+O).
  const [symbolPaletteVisible, setSymbolPaletteVisible] = createSignal(false);
  // Workspace-wide symbol palette (Cmd/Ctrl+T). Shares the
  // open-only mutual-exclusion with the other overlays — the local
  // symbol palette is a sibling, not a sub-mode.
  const [workspaceSymbolPaletteVisible, setWorkspaceSymbolPaletteVisible] = createSignal(false);
  // Find in Files (Cmd/Ctrl+Shift+F).
  const [findInFilesVisible, setFindInFilesVisible] = createSignal(false);

  const imageBlobs = createBlobAddresses();
  createEffect(() => [...rootPaths().values()], (open) => {
    const outside = (path: string) => !open.some((root) => path.startsWith(`${root}/`));
    imageBlobs.dropWhere(outside);
    // The bytes of a video or a sound of a closed folder go back too.
    documentMediaFiles.dropWhere(outside);
  });

  // File watcher (watches current file + includes for content changes).
  // Also fires for our own autosave writes, so the refresh keeps unsaved edits.
  const ownWrites = createOwnWrites();
  const watcher = new FileWatcher((eventPaths) => {
    void refreshWatchedFiles(eventPaths, "focused");
  });
  async function refreshWatchedFiles(eventPaths: readonly string[], source: "focused" | "recursive") {
    const isChanged = pathMatcher(eventPaths).matches;
    drawingFiles.changedOnDisk(isChanged);
    void imageBlobs.renewWhere(isChanged);
    void documentMediaFiles.renewWhere(isChanged);
    try {
      await loader.handleWatcherChange(eventPaths, source, (pane, tabId, changedElsewhere) => {
        if (changedElsewhere && state.paneManager.activePane() === pane) reindexActiveFile();
        if (tabId) tabActions.updateLoadedTabCache(pane, tabId);
      });
    } catch {
      // File likely deleted — the dir watcher will refresh the tree
      // and the tab will show an error until clicked away
    }
  }

  // Create modules: loader -> navigation -> folder -> dnd
  const loader = createFileLoader({
    rootPaths, state, watcher, ownWrites, lookAtDisk: (path) => { void folder.lookAtDisk(path); },
    reading: (path) => folder.reading(path),
  });

  /** For what opens a folder: it selects the folder, and the tree hears of it
   *  also when that folder was the selected one already. */
  const folderOpenerState: typeof state = {
    ...state,
    setSelectedRootId: ((rootId: string | null) => {
      setOpenedFolder(rootId);
      return state.setSelectedRootId(rootId);
    }) as typeof state.setSelectedRootId,
  };

  const navigation = createNavigation({
    loadFileContent: loader.loadFileContent,
    rootPaths,
    state,
    tabStore,
    onActivateTab: (tabId, paneId) => {
      const index = state.paneManager.panes().findIndex((pane) => pane.paneId === paneId);
      void handleActivateTab(tabId, index >= 0 ? index : undefined);
    },
    onOpenHistoryTab: (entry, rootId) => { void tabActions.openFile(entry, rootId, true, false); },
    onOpenFile: (entry, rootId, pinned, pushHistory) => tabActions.openFile(entry, rootId, pinned, pushHistory),
    // A link that cannot be followed is told by the navigation itself ("File
    // not found", with the path): the folder of it asks for no notice of its
    // own (MRK-397).
    onOpenFolder: (path) => folder.openFolderPath(path, { tell: false }),
    confirm,
  });

  /** A file Markdraw does not show opens in the program of the system.
   *  The refusal notice names the file as text and offers "Show in
   *  folder" with the words the tree already uses for the manager. */
  const openInDefaultApp = createOpenInDefaultApp({
    invoke: (cmd, args) => invoke(cmd, args),
    rootPaths,
    confirm,
    notify: (refusal: OpenDefaultRefusal) => {
      const { name } = refusal;
      const title = refusal.reason === "not_there" ? m.open_default_not_there({ name })
        : refusal.reason === "not_a_file" ? m.open_default_not_a_file({ name })
        : refusal.reason === "type" ? m.open_default_type({ name })
        : refusal.reason === "network" ? m.open_default_network({ name })
        : refusal.reason === "no_program" ? m.open_default_no_program({ name })
        : m.open_default_failed({ name });
      showToast({
        title,
        variant: "error",
        duration: 8000,
        // Only for a file the disk was looked at: a refused server or a
        // file that is not there gets no button that contacts it.
        ...(refusal.reveal && refusal.path
          ? {
              action: {
                label: fileManagerLabel(typeof navigator !== "undefined" ? navigator.userAgent : "", {
                  finder: m.tree_reveal_finder(),
                  explorer: m.tree_reveal_explorer(),
                  "file-manager": m.tree_reveal_file_manager(),
                }),
                onAction: () => { void revealItemInDir(refusal.path!).catch(() => {}); },
              },
            }
          : {}),
      });
    },
  });

  const tabActions = createTabActions({
    rootPaths,
    state,
    syncWatcher: loader.syncWatcher,
    loadTabContent: loader.loadTabContent,
    loadFileContent: loader.loadFileContent,
    cameBack: (pane, tab) => unsavedBack.cameBack(pane, tab),
  });
  // MRK-108: closing a workspace takes its tabs with it. When any of them is
  // unsaved, ask for the whole gesture — the list names every tab the close
  // would take (every current pane's), grouped by workspace when more than one
  // is closing, and it comes back again after the writes for as long as any of
  // them is still or newly dirty (folder.ts runUnsavedCloseGesture's final
  // scan). "Save and close" writes every listed tab before any root closes
  // (folder.ts writeUnsavedTabs); "Discard" closes without saving; "Cancel"
  // (dismissing the dialog included) closes nothing.
  async function confirmUnsavedRootClose(
    tabs: readonly UnsavedRootTab[],
  ): Promise<"confirm" | "deny" | "cancel"> {
    // MRK-108 F6: groups key on the root IDENTITY (id/path), not the name —
    // two roots both named "notes" show as two groups, labelled with the
    // distinguishing path when the names collide (folder.ts
    // groupUnsavedRootTabs reads the path from `rootPaths`). MRK-135: inside
    // a group the list is `formatUnsavedTabList`'s — one entry per file
    // identity, same-named files labelled with their parent folder — so two
    // `notes.md` of one workspace read distinctly and a twin lists once.
    const groups = groupUnsavedRootTabs(tabs, (rootId) => rootPaths().get(rootId));
    const multiple = groups.length > 1;
    const list = groups
      .map((group) => (multiple ? `${group.label}: ${group.files}` : group.files))
      .join(" · ");
    return confirmThree({
      title: m.tree_close_unsaved_title(),
      description: `${m.tree_close_unsaved_tabs()} ${list}`,
      confirmLabel: m.tree_close_unsaved_save_and_close(),
      denyLabel: m.tree_close_unsaved_discard(),
      cancelLabel: m.dialog_cancel(),
    });
  }

  /** MRK-131: the tab bar's bulk close asks with the SAME dialog as the
   *  workspace close. F4: EVERY listed tab gets an entry and same-named
   *  files get a distinguishing label (formatUnsavedTabList) — never a
   *  dedupe by name. */
  async function confirmUnsavedTabsClose(
    tabs: readonly UnsavedTab[],
  ): Promise<"confirm" | "deny" | "cancel"> {
    return confirmThree({
      title: m.tree_close_unsaved_title(),
      description: `${m.tree_close_unsaved_tabs()} ${formatUnsavedTabList(tabs)}`,
      confirmLabel: m.tree_close_unsaved_save_and_close(),
      denyLabel: m.tree_close_unsaved_discard(),
      cancelLabel: m.dialog_cancel(),
    });
  }

  const saveAsDeps: SaveAsDeps = {
    pick: (defaultName) => saveFileDialog(null, defaultName),
    write: writeFile,
    tell: (title) => showToast({ title, variant: "error", duration: 8000 }),
    platform: navigator.platform,
  };
  const drawingNoticeOf = createDrawingNotices({
    rootPathOf: (rootId) => rootPaths().get(rootId),
    confirmDrop: (name) => confirm({
      title: m.save_changed_drawing_drop_title(),
      description: m.save_changed_drawing_drop_description({ name }),
      confirmLabel: m.save_changed_drawing_drop_confirm(),
      variant: "destructive",
    }),
    saveAs: saveAsDeps,
  });
  const saveFailures: SaveFailures = createSaveFailures({
    panes: () => state.paneManager.panes(),
    rootPathOf: (rootId) => folder.rootPathOf(rootId),
    saveTab: (tab, caller) => folder.saveTab(tab, caller),
    keepText: (tab) => folder.keepText(tab),
    useDiskText: (tab) => folder.useDiskText(tab),
    isInTrash: (tab) => folder.isInTrash(tab),
    editOrder: (tab) => editOrder(tab),
    saveAs: saveAsDeps,
  });

  const [workspaceSymbols, setWorkspaceSymbols] = createSignal<readonly WorkspaceSymbol[]>([]);
  const indices = createWorkspaceIndices({
    readFile: readFileContent,
    publish: ({ backlinks, symbols }) => {
      state.setBacklinkIndex(backlinks);
      setWorkspaceSymbols(symbols);
    },
  });

  // One truth for opened folders: the tree's expansion store. The host
  // sends its open paths to `read_dir` on every read, so a folder that
  // is expanded on the screen is never `unread` once the read ends, and
  // a collapsed one is never in the list.
  const fileTreeExpansion = createFileTreeExpansion();
  const folder = createFolder({
    rootPaths,
    setRootPaths,
    state: folderOpenerState,
    watcher,
    openedFolders: (rootId) => fileTreeExpansion.openPaths(rootId),
    saveFailures,
    confirmDropText: (name) => confirm({
      title: m.save_changed_drop_title(),
      description: m.save_changed_drop_description({ name }),
      confirmLabel: m.save_changed_drop_confirm(),
      variant: "destructive",
    }),
    // MRK-108 round 2: the request flow's gesture closes the snapshot roots'
    // tabs in every current pane itself, synchronously with its final scan
    // (folder.ts closeSnapshotRootTabs). This hook sweeps a DIRECT close's
    // tabs; the pane it is handed is a hint only — without one the host falls
    // back to the pane active when the close publishes.
    onRootClosed: (rootId, pane) => tabActions.closeRootTabs(rootId, pane),
    onWrote: indices.saved,
    onDocumentsBack: (paths) => { void refreshWatchedFiles(paths, "recursive"); },
    onFileRenamed: tabActions.renameOpenTab,
    onTrashed: tabActions.closeTrashedTabs,
    confirmUnsavedRootClose,
    onRootCloseSaveFailed: (error, tab) => {
      // The root whose tab could not be saved stays open; name the file so
      // the user knows what to retry (folder.ts requestCloseRoot/All).
      console.error("Failed to save before closing the workspace:", error);
      tellCloseFailure(m.tree_close_unsaved_save_failed({ name: tab.fileName }), error, tab);
    },
    onRootCloseRefused: (error, rootId) => {
      // The registry refused the close, so the folder stays open. One
      // message for the gesture: the Close All loop stops at the first
      // refusal (folder.ts handleCloseRoot).
      console.error("Could not close workspace: MCP authorization update failed", error);
      showToast({ title: m.tree_close_refused({ name: folder.getPathName(rootId) }), variant: "error", duration: 8000 });
    },
    // MRK-397: a folder the person chose that does not open says why, once,
    // with its name and the reason in plain words (folder.ts openRootPath);
    // a folder that was open and did not answer a reading says it in the
    // words of a reading, not of an opening.
    onRootOpenFailed: (error, rootId, again) => {
      showToast({
        title: again
          ? m.folder_read_again_failed({ name: folder.getPathName(rootId) })
          : m.folder_open_failed({ name: folder.getPathName(rootId) }),
        description: folderOpenFailureText(error, navigator.platform),
        variant: "error",
        duration: 8000,
      });
    },
    // Every way a folder opens publishes through here, so the check
    // for a save a crash left without its name runs on each of them.
    onRootOpened: (root) => {
      void checkCrashRecoveries(root, { isOpen: (id) => rootPaths().has(id), refresh: folder.refreshRoot });
    },
  });

  function toggleShowHiddenEntries() {
    const includeHiddenEntries = !state.showHiddenEntries();
    state.setShowHiddenEntries(includeHiddenEntries);
    return folder.refreshAllRoots({ includeHiddenEntries, told: true });
  }

  setupTauriDnd({
    addRoot: folder.openFolderPath,
    openFile: (entry, rootId, pinned, pushHistory) => tabActions.openFile(entry, rootId, pinned, pushHistory),
    state,
  });

  // Dev-only: expose APIs so the MCP bridge can drive workspaces and toggles
  // from outside (avoids the native open-dialog when AI agents test the app).
  if (import.meta.env.DEV) {
    (window as unknown as { __DEV__?: Record<string, unknown> }).__DEV__ = {
      openFolder: folder.openFolderPath,
      startCreate: (parentPath: string, rootId: string, kind: "file" | "folder") =>
        state.setCreatingAt({ parentPath, rootId, kind }),
      toggleShowAllFiles: () => state.setShowAllFiles((v) => !v),
      toggleShowAllDirs: () => state.setShowAllDirs((v) => !v),
      toggleShowHidden: toggleShowHiddenEntries,
      getState: () => ({
        showAllFiles: state.showAllFiles(),
        showAllDirs: state.showAllDirs(),
        showHidden: state.showHiddenEntries(),
        roots: state.rootsList().map((r) => ({ id: r.id, entries: r.entries.length })),
      }),
      // Drive the move-tab handler directly. Useful for E2E that
      // can't reliably synthesize a Kobalte ContextMenu click.
      moveTab: tabActions.moveTab,
      simulatePendingUpdate: (version: string, currentVersion: string, notes: string) =>
        _devSetPendingUpdate({
          version,
          currentVersion,
          notes,
          install: async () => { console.log("[__DEV__] would install"); },
        }),
      simulateDownloadProgress: (
        phase: "downloading" | "installing",
        downloaded: number,
        total: number | null,
        speed: number,
      ) => _devSetDownloadProgress({ phase, downloaded, total, speed }),
      clearDownloadProgress: () => _devSetDownloadProgress(null),
    };

    // memlab soak hooks (DJA-38). The scenario dispatches synthetic
    // events that drive the edit + fs-change path the way the user's
    // keystrokes would, so memlab can compare baseline vs end-of-run
    // heap and detect retention regressions. We register the
    // listeners once per mounted app (no add/remove on each iteration —
    // that would muddy the very leak signal we're trying to measure) and
    // take them out with it: `window` would keep the whole app alive.
    const simulateEdit = (event: Event) => {
      const detail = (event as CustomEvent<{ iter: number; content: string }>).detail;
      const pane = state.paneManager.activePane();
      // Push content through the same code path the editor uses, so
      // the convert pipeline runs, signal subscribers fire, and the
      // fs-change watcher's listeners are exercised.
      pane.setEditorContent(detail.content);
      pane.tabs.updateActiveTabContent({ editorContent: detail.content });
    };
    const resetEdit = () => {
      const pane = state.paneManager.activePane();
      pane.setEditorContent("");
      pane.tabs.updateActiveTabContent({ editorContent: "" });
    };
    window.addEventListener("e2e:simulate-edit", simulateEdit);
    window.addEventListener("e2e:reset", resetEdit);
    onCleanup(() => {
      window.removeEventListener("e2e:simulate-edit", simulateEdit);
      window.removeEventListener("e2e:reset", resetEdit);
    });
  }

  // Toggle auto-refresh (only when roots are open)
  createEffect(
    () => ({ hasRoots: rootPaths().size > 0, autoRefresh: state.autoRefresh() }),
    ({ hasRoots, autoRefresh }) => {
      if (!hasRoots) return;
      if (autoRefresh) {
        watcher.start();
      } else {
        watcher.stop();
      }
    },
  );

  // Watch workspace directories for file tree changes (rename/delete/create).
  // The page tells Rust what it already knows: the options, the closed
  // folders open in the tree, and every document open in a tab (also parked
  // ones, which the focused content watcher cannot see).
  const toldWatchRefusals = new Set<string>();
  // C3/D9: only these memos read the tree, and only into folders on the way
  // to an expanded one. Typing never touches them.
  const openedForWatch = createMemo(() => watchOpenedPaths(
    state.rootsList(),
    (rootId) => rootPaths().get(rootId),
    (rootId) => fileTreeExpansion.openPaths(rootId),
  ));
  const documentsForWatch = createMemo(() => state.paneManager.panes().flatMap((pane) =>
    pane.tabs.tabs().flatMap((tab) => {
      const root = tab.rootId ? rootPaths().get(tab.rootId) : undefined;
      return tab.filePath && root ? [`${root}/${tab.filePath}`] : [];
    }),
  ));
  let lastWatchKey: string | undefined;
  createEffect(
    () => buildWatchRequest({
      paths: Array.from(rootPaths().values()),
      includeHiddenEntries: state.showHiddenEntries(),
      respectGitignore: state.respectGitignore(),
      opened: openedForWatch(),
      documents: documentsForWatch(),
    }),
    (wanted) => {
      // The key is kept where the request is sent: what is computed can be
      // computed again before it, and the request would be lost.
      const next = nextWatchRequest(lastWatchKey, wanted);
      if (!next) return;
      lastWatchKey = next.key;
      const req = next.request;
      if (req.paths.length === 0) {
        void invoke("stop_watching_dirs");
        return;
      }
      void invoke<string[]>("watch_dirs", {
        paths: req.paths,
        includeHiddenEntries: req.includeHiddenEntries,
        respectGitignore: req.respectGitignore,
        opened: req.opened,
        documents: req.documents,
      })
        .then((refused) => {
          const fresh = untoldRefusals(refused ?? [], toldWatchRefusals, req.paths);
          markTold(fresh, toldWatchRefusals);
          for (const path of fresh) {
            showToast({ title: m.tree_watch_refused({ name: refusalName(path) }), duration: 8000 });
          }
        })
        .catch(() => {});
    },
  );

  onSettled(() => {
    const pendingPaths = new Set<string>();
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    // Parked documents inside a closed folder arrive on their own event:
    // `fs-change` belongs to the focused content watcher alone, so a save of
    // the document in front is handled once, not twice.
    const unlistenClosedDocs = listen("fs-closed-doc-change", (event) => {
      const pane = state.paneManager.activePane();
      const tab = pane?.tabs.getActiveTab();
      const root = tab?.rootId ? rootPaths().get(tab.rootId) : undefined;
      // The content watcher tells the indices nothing.
      tellIndices(eventPaths(event.payload));
      const paths = withoutFocused(eventPaths(event.payload), root && tab?.filePath
        ? [tab.filePath, ...(tab.includePaths ?? [])].map((path) => `${root}/${path}`)
        : []);
      if (paths.length === 0) return;
      void refreshWatchedFiles(paths, "recursive");
      void navigation.lookAtHistory(folder.changedIn(paths).names);
    });
    const unlisten = listen<{ paths: string[] }>("fs-tree-change", (event) => {
      // The focused content watcher cannot see changes to parked documents.
      void refreshWatchedFiles(event.payload.paths, "recursive");
      tellIndices(event.payload.paths);
      for (const changed of event.payload.paths) pendingPaths.add(changed);
      // Debounce — batch rapid events into a single refresh per root
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        const paths = [...pendingPaths];
        pendingPaths.clear();
        const changed = folder.changedIn(paths);
        void folder.refreshChangedRoots(paths, changed.rootIds);
        // The tree says nothing of a file that it does not list.
        void navigation.lookAtHistory(changed.names);
      }, 300);
    });
    return () => {
      clearTimeout(refreshTimer);
      void unlisten.then((fn) => fn());
      void unlistenClosedDocs.then((fn) => fn());
    };
  });

  const mayAutosave = (target: AutosaveTarget) => leaving.mayAutosave(target) && !unsavedBack.keepsFromAutosave(target);
  const autosave = async (target: AutosaveTarget) => { if (mayAutosave(target)) await folder.handleEditorSave(target); };
  const { editOrder } = createFileAutosave(state, autosave, reindexTab, {
    writes: ownWrites,
    rootPath: (rootId) => (rootId ? rootPaths().get(rootId) : undefined),
  }, (target) => !mayAutosave(target) || folder.keepsFromAutosave(target), folder.handleTabMoved);
  onCleanup(() => { void watcher.destroy(); });

  // Hyprland: the toolbar and the welcome screen move the window only once
  // the pointer moves (see `dragOnceMoved`).
  let hyprlandTitleBar = false;
  const startDragging = () => getCurrentWindow().startDragging();
  onSettled(() => {
    let disposed = false;
    let remove = () => {};
    void invoke<boolean>("hyprland_window_control").then((active) => {
      if (!active || disposed) return;
      hyprlandTitleBar = true;
      remove = installHyprlandMaximize(window, invoke, startDragging);
    });
    return () => { disposed = true; remove(); };
  });

  // Caption buttons the compositor acts on (custom-frame platforms only).
  const [windowCaps, setWindowCaps] = createSignal<WindowCapabilities>(ALL_WINDOW_CAPABILITIES);

  // Chat files (MRK-264): the toast for a chat that could not be read or
  // saved, once per run; and the flush every way out of the app waits for.
  const chatStorageFiles = getChatFileStorage();
  const showChatProblem = (problem: ChatProblem) => {
    if (problem.kind === "load") {
      const names = problem.unreadable.join(", ");
      const description = problem.unreadable.length
        ? m.chat_files_load_failed_unreadable({
            names: problem.unreadableMore > 0 ? `${names} ${m.chat_files_load_failed_more({ count: problem.unreadableMore })}` : names,
          })
        : undefined;
      showToast({
        title: m.chat_files_load_failed(),
        description,
        variant: "error",
        duration: 8000,
      });
    } else {
      showToast({ title: m.chat_files_write_failed(), variant: "error", duration: 8000 });
    }
  };
  // What the load found before there was a screen is told now.
  onSettled(() => { chatStorageFiles?.setProblemReporter(showChatProblem); });
  // A reload of the page first saves what waits, as closing a chat does.
  const flushChatsForUnload = () => {
    state.aiSessions.flushAll();
    void chatStorageFiles?.flush();
  };
  onSettled(() => {
    window.addEventListener("pagehide", flushChatsForUnload);
    window.addEventListener("beforeunload", flushChatsForUnload);
    return () => {
      window.removeEventListener("pagehide", flushChatsForUnload);
      window.removeEventListener("beforeunload", flushChatsForUnload);
    };
  });

  const leaving = createQuit({
    panes: () => state.paneManager.panes(),
    activePane: () => state.paneManager.activePane(),
    editOrder,
    scratchHasContent: paneScratchHasContent,
    drawingOf: (tab) => drawingOf(tab),
    rootPathOf: (rootId) => rootPaths().get(rootId),
    rootNameOf: folder.getPathName,
    waiting: () => unsavedBack.waiting(),
    disk: folder.documentDisk,
    ask: async (losses, reason) => {
      const question = reason === "update" ? updateQuestion(losses) : quitQuestion(losses);
      const accepted = await confirm({ ...question, variant: "destructive" });
      // The question named a text that only the notice opens.
      if (!accepted) showSafeNotice?.();
      return accepted;
    },
    isDialogOpen: isConfirmOpen,
    showWindow,
    isInstalling: () => useDownloadProgress()?.phase === "installing",
    exit,
    chats: {
      flush: async (limitMs) => {
        state.aiSessions.flushAll();
        await chatStorageFiles?.flush(limitMs);
      },
    },
  });
  onSettled(() => listenToSystemQuit(leaving));

  // No system tray in dev — keeps the dev instance from cluttering the menu
  // bar / colliding with a running prod build (which owns the real tray).
  // Close-to-tray only hides the window once the tray icon exists: without
  // it (setup failed, e.g. a Linux session with no StatusNotifierItem
  // host) a hidden window could not be brought back.
  let trayAvailable = false;
  const traySync = createTrayPreferenceSync({
    isDev: !!import.meta.env.DEV,
    isTrayAvailable: () => trayAvailable,
    setup: () => setupTray({
      onOpenFolder: folder.handleOpenFolder,
      hideWindow: () => traySync.hideWindow(),
      onQuit: leaving.quit,
    }),
    onAvailabilityChange: (available) => { trayAvailable = available; },
    onError: (e) => console.warn("Failed to set up tray:", e),
  });
  createEffect(() => state.showTrayIcon(), (showTrayIcon) => {
    void traySync.sync(showTrayIcon);
  });

  // The words of the export in the native menu, which are set once it is there;
  // Save follows the active document, off when the key would do nothing (MRK-73).
  const [exportMenuItem, setExportMenuItem] = createSignal<Awaited<ReturnType<typeof setupAppMenu>> | null>(null);
  createEffect(
    () => ({
      items: exportMenuItem(),
      text: (useLocale(), state.exportSavesCopy() ? m.save_failed_copy() : m.menu_export_pdf()),
    }),
    ({ items, text }) => {
      items?.exportItem.setText(text).catch((e) => console.error("Failed to change the app menu:", e));
    },
  );

  // Native app menu (macOS menu bar, Windows/Linux window menu) and tray icon.
  // Both are fire-and-forget; errors are logged but don't break the app.
  onSettled(() => {
    // macOS traffic lights sit in the top-left corner of the overlay title
    // bar. Reserve space so toolbar controls don't overlap them.
    // On Windows and Linux the custom WindowControls (min/max/close) are drawn
    // in the top-right — reserve space for them.
    if (navigator.platform.startsWith("Mac")) {
      document.documentElement.style.setProperty("--toolbar-frame-inset-left", "78px");
    } else if (usesCustomWindowFrame(navigator.platform)) {
      // Custom caption buttons, 46×32 each (matches Win11 native). The bar
      // grows to hold them: 32px plus its 1px bottom border.
      const applyCaptionInset = (caps: WindowCapabilities) =>
        document.documentElement.style.setProperty("--toolbar-frame-inset-right", captionButtonsInset(caps));
      applyCaptionInset(windowCaps());
      document.documentElement.style.setProperty("--toolbar-frame-min-h", "33px");
      // Drop the buttons the compositor won't act on (Linux tiling compositors
      // don't minimize); everything else reports all of them.
      invoke<WindowCapabilities>("window_capabilities")
        .then((caps) => {
          setWindowCaps(caps);
          applyCaptionInset(caps);
        })
        .catch((e) => console.error("Failed to read window capabilities:", e));
    }

    // MRK-131: a native menu item (or its OS accelerator, e.g. CmdOrCtrl+W)
    // never reaches handleKeyDown, so it is gated here the same way — no app
    // command runs behind an open confirmation.
    const gated = <A extends unknown[]>(fn: (...args: A) => unknown) =>
      (...args: A) => {
        if (!appShortcutAllowed()) return;
        void fn(...args);
      };
    void setupAppMenu({
      onOpenFolder: gated(folder.handleOpenFolder),
      exportPdfState: {
        handleExportPdf: async () => {
          if (appShortcutAllowed()) await state.handleExportPdf();
        },
      },
      onCheckForUpdates: gated(() => checkForAppUpdates(false)),
      onCloseTab: gated(gatedByViewer(() => {
        const activeTab = tabStore().activeTabId();
        if (activeTab) handleCloseTab(activeTab);
      })),
      onEditorMode: gated(gatedByViewer((m: "edit" | "split" | "preview") => state.setEditorMode(m))),
      onToggleSidebar: gated(() => state.setSidebarVisible((v) => !v)),
      // MRK-80: same single implementation as the toolbar button — front the
      // Outline tab (opening it when closed) instead of only flipping the
      // panel, whose default tab is the AI chat.
      onToggleToc: gated(() => toggleTocPanel(state)),
      onThemeChange: gated((mode: string) => state.handleThemeChange(mode)),
      // The find of the document would take the keyboard to a field behind a viewer.
      onFind: gated(gatedByViewer(() => state.triggerPreviewFind())),
      // Save changes no document, tab or pane: it answers with a viewer open too.
      onSave: gated(saveActiveDocument),
      // Not gated: `quit` itself never opens a question over another dialog.
      onQuit: () => { void leaving.quit(); },
    })
      .then((items) => {
        setExportMenuItem(items);
        return hidesNativeMenuBar(navigator.platform) ? invoke("hide_window_menu") : undefined;
      })
      .catch((e) => console.error("Failed to set up app menu:", e));

    // Close-to-tray: clicking the window X hides instead of quitting
    // by default. The user can flip the `closeBehavior` preference to
    // `"quit"` via the toolbar to make X / Cmd+W actually terminate.
    // Cmd+Q always quits regardless (the "Quit" item of the native menu).
    //
    // `decideCloseAction` is the pure form of this decision so the
    // rule can be unit-tested without a Tauri runtime.
    const win = getCurrentWindow();
    void win.onCloseRequested(async (event) => {
      // Dev has no tray to restore a hidden window, so X always quits cleanly
      // instead of hiding-to-tray (which would trap the dev window).
      const action = import.meta.env.DEV
        ? "exit"
        : decideCloseAction({
            closeBehavior: state.closeBehavior(),
            trayAvailable,
            platform: navigator.platform,
            isUpdating: isUpdating(),
          });
      event.preventDefault();
      if (action === "exit") {
        // User picked "Quit app". Tauri's default close-window
        // flow on macOS only destroys the WINDOW — the process
        // keeps running with no UI. `quit` exits explicitly so the
        // gesture matches the user's intent on every platform.
        await leaving.quit();
        return;
      }
      // Apply the keep-open action against the tray state inside the queue.
      await traySync.hideWindow();
    });
  });

  /** A draft just written to a file, which opens in its place. */
  interface SavedDraft {
    pane: PaneStore;
    tab: TabState;
    /** Before the file is on the screen, in the tab `tabId`. */
    onOpening: (tabId: string) => void;
    /** Before the draft goes back on the screen. */
    onBack: () => void;
  }

  // ── File open via OS file associations ──────────────────────────────────
  // Handles both cold start (argv) and already-running (single-instance event).
  // With `draft` the file is that draft, just saved: it opens in the pane of the
  // draft, and the draft goes back on the screen if it cannot.
  // Tells if the file is on the screen, or ready to be, and why the app does not
  // show it at all: its type, or a tree without it.
  async function openFileByAbsolutePath(absolutePath: string, draft?: SavedDraft): Promise<ExternalOpenResult> {
    const normalized = absolutePath.replace(/\\/g, "/").replace(/(?<=[^/:])\/+$/, "");
    // A folder opens as a workspace, as one that is dropped on the window.
    // One the system does not let the app read says so itself, with its name
    // and the reason (MRK-397): the batch of outside files adds nothing.
    if (!draft) {
      const probe = await readTree(normalized).then(() => null, (error) => error);
      if (probe === null || isRefusedFolder(normalized.slice(normalized.lastIndexOf("/") + 1), probe, navigator.platform)) {
        return (await folder.openFolderPath(normalized)) || "told";
      }
    }
    const lastSlash = normalized.lastIndexOf("/");
    if (lastSlash < 0) return draft ? false : "unreadable";
    const dirPath = normalized.slice(0, lastSlash);
    const fileName = normalized.slice(lastSlash + 1);
    // The tree's rule, with "Show All Files" as it stands.
    if (!isListedInTree(fileName, state.showAllFiles())) return "type";

    const found = await findInWorkspaces(normalized, dirPath);
    if (typeof found === "string") return draft ? (found === "hidden" ? "hidden" : false) : found;
    const { entry, rootId } = found;

    // The split may have closed during the dialog or while the folder was read.
    const pane = draft && state.paneManager.panes().includes(draft.pane) ? draft.pane : state.paneManager.activePane();
    const before = pane.tabs.findTabByFile(entry.path, rootId);
    const saved = Symbol();
    draft?.onOpening(before?.id ?? makeTabId(rootId, entry.path));
    if (draft && before) {
      // It was open, and has the text from before this save until it is read.
      pane.tabs.updateTabContent(before.id, { diskChange: saved });
      flush();
    }
    // Fixed, as with a double click in the tree: the next one of the same request does
    // not take its place.
    await tabActions.openFile(entry, rootId, true, true, pane);
    flush();
    const tab = pane.tabs.findTabByFile(entry.path, rootId);
    if (tab && !tab.needsLoad && tab.diskChange !== saved) return true;
    if (draft && tab && pane.tabs.activeTabId() !== tab.id) {
      // The person went to another tab before the end of the read, which was
      // dropped: the file is read when its tab is used. Not when the disk refuses.
      if ("text" in await folder.documentDisk.read(normalized)) return true;
      flush();
      // It was read after all, or the person is there and sees the refusal.
      const now = pane.tabs.getTab(tab.id);
      if (now && !now.needsLoad && now.diskChange !== saved) return true;
      if (!before && now && pane.tabs.activeTabId() !== now.id) {
        state.withoutNavHistory(() => pane.tabs.closeTabsWithoutReopen([now.id]));
      }
      return false;
    }
    if (draft && tab && pane.tabs.activeTabId() === tab.id) {
      if (!before) state.withoutNavHistory(() => pane.tabs.closeTabsWithoutReopen([tab.id]));
      draft.onBack();
      // The draft came back with the page: showing it again is not a gesture (MRK-202).
      state.withoutNavHistory(() => { tabActions.activateTab(pane, draft.tab.id); });
    }
    return draft ? false : "unreadable";
  }

  /** The entry of a file, in the open workspace it is in (the innermost one), or
   *  in its own folder, opened as a workspace. "hidden": read, but the tree does
   *  not have it. "missing": the disk says there is no file. "unreadable": the
   *  folder or the file could not be read. */
  async function findInWorkspaces(path: string, dirPath: string) {
    // Another program may have taken it away.
    const notListed = async (): Promise<"hidden" | "missing" | "unreadable"> => {
      const found = await folder.documentDisk.read(path);
      return "text" in found ? "hidden" : found.missing ? "missing" : "unreadable";
    };
    const prefix = (root: string) => (root.endsWith("/") ? root : `${root}/`);
    const rootId = Array.from(rootPaths().keys())
      .filter((root) => path.startsWith(prefix(root)))
      .sort((a, b) => b.length - a.length)[0];
    if (rootId !== undefined) {
      const inside = path.slice(prefix(rootId).length);
      let entry = state.findEntryByPath(inside, rootId);
      if (!entry) {
        // Newer than the tree, which the watcher may still be about to read.
        const wasRead = await folder.refreshRoot(rootId);
        entry = state.findEntryByPath(inside, rootId);
        if (!entry && !wasRead && rootId === dirPath) return "unreadable";
      }
      if (entry) return { entry, rootId };
      // Hidden or ignored there: only a workspace of its own can show it.
      if (rootId === dirPath) return await notListed();
    }
    // The outside open answers for the file — the batch reporter tells a
    // refused one once for the batch: the folder of it asks for no notice
    // (MRK-397). Three files of one unreadable folder are one notice.
    if (!(await folder.openFolderPath(dirPath, { tell: false }))) return "unreadable";
    const entryNow = () => state.findEntryByPath(path.slice(dirPath.length + 1), dirPath);
    let entry = entryNow();
    if (!entry) {
      // Another open of the folder may have read it before the file was there.
      if (!(await folder.refreshRoot(dirPath))) return "unreadable";
      entry = entryNow();
    }
    return entry ? { entry, rootId: dirPath } : await notListed();
  }

  const externalRefusals = createExternalOpenToastReporter();

  // Cold start (also a webview reload, e.g. Vite HMR in dev): reopen the saved
  // roots, settle the tab session, then honor a file argument. The sequence is
  // `runColdStart`; the tab restores it settles are `sessionRestores` below.
  onSettled(() => {
    void runColdStart({
      restoreOpenRoots: () => folder.restoreOpenRoots(),
      giveBackUnsaved: async () => {
        const kept = await unsavedBack.kept;
        if (safeOpening || !kept) return;
        void unsavedBack.open(false).then((unsaved) => {
          if (unsaved === 0 && !kept.cameBack) return;
          showToast({
            title: m.window_back_title(),
            description: unsaved > 0 ? m.window_back_unsaved() : m.window_back_stopped(),
            duration: 8000,
          });
        }).catch(() => console.error("Failed to give the unsaved text back"));
      },
      settleSession: () => {
        const keep = folder.savedRootIds();
        for (const { pane, restore } of sessionRestores) activateRestoredTab(pane, restore.settle(keep));
      },
      openStartupFiles: async () => {
        // One of them may be the file that ends the page: the notice names them.
        if (safeOpening) return;
        for (const path of await filesToOpen.startup()) pendingOpenFiles.request(path);
      },
    }).then(async () => {
      // The safe page settles first the ones that it only names.
      await closedFilesTold;
      // Sent while the page was dead: through the one queue, in order.
      for (const { path } of await filesToOpen.sent()) {
        pendingOpenFiles.request(path);
      }
    }).catch((error: unknown) => console.error("Failed to open the files sent to the app:", error));
  });

  const filesToOpen = createFilesToOpen(async (path) => {
    externalRefusals.record(path, await openFileByAbsolutePath(path));
  });
  const pendingOpenFiles = createPendingOpenFiles({
    open: filesToOpen.open,
    isDialogOpen: isConfirmOpen,
    onQuiet: () => externalRefusals.flush(),
  });

  // Already running: single-instance plugin forwards file path via event
  onSettled(() => {
    const unlisten = listen<string>("open-file", (event) => pendingOpenFiles.request(event.payload));
    const stopReplay = onConfirmSettled(() => void pendingOpenFiles.replay());
    return () => { void unlisten.then((fn) => fn()); stopReplay(); };
  });

  // Hydrate the About dialog's version string. Pulled from
  // @tauri-apps/api/app at runtime instead of bundling at build time so
  // we don't have to rebuild the frontend just to update the displayed
  // version on a hot-reloaded dev session.
  onSettled(() => {
    void getVersion().then(setAppVersion).catch(() => {});
  });

  // Release notes open the public GitHub Releases page in the browser — that's
  // the single source of truth (the former in-app history dialog was removed).
  function openReleaseNotes(): void {
    void openUrl(RELEASES_INDEX_URL);
  }

  // In production, block the native WebView context menu (Reload / Inspect
  // Element). Kobalte's ContextMenu triggers call preventDefault() before this
  // listener fires, so custom menus (file tree, etc.) keep working.
  onSettled(() => {
    if (!import.meta.env.PROD) return;
    const handler = (e: Event) => { if (!e.defaultPrevented) e.preventDefault(); };
    document.addEventListener("contextmenu", handler);
    return () => document.removeEventListener("contextmenu", handler);
  });

  // Check for app updates a few seconds after boot — silent so any network
  // hiccup or "you're up to date" doesn't interrupt the user. The manual
  // menu item still surfaces feedback. Not in a development or test build: it is
  // older than the last release, and the offer would cover the screen.
  onSettled(() => {
    if (import.meta.env.DEV) return;
    const updateTimer = window.setTimeout(() => {
      void checkForAppUpdates(true);
    }, 3000);
    return () => window.clearTimeout(updateTimer);
  });

  async function handleWindowDragStart(event?: MouseEvent) {
    if (hyprlandTitleBar && event) dragOnceMoved(window, event, startDragging);
    else await startDragging();
  }

  async function handleWindowTitleDoubleClick() {
    await invoke("toggle_maximize_instant");
  }

  async function handleOpenRecentFolder(path: string) {
    const opened = await folder.openFolderPath(path);
    if (!opened) {
      state.handleRemoveRecentFolder(path);
    }
  }

  /** The address of an image that the document of `pane` shows. Dot components
   *  go through the confined byte read as a `blob:` URL, never through `asset:`. */
  function resolveImageSrc(src: string, pane: PaneStore): string | Promise<string | null> | null {
    const file = pane.selectedFile();
    const root = rootPaths().get(documentRootId(pane) ?? "");
    if (!file || !root) return null;
    const path = imagePath(src, file.path);
    if (path === null) return null;
    const route = routeMediaAsset(root, path);
    if (route.kind === "asset") return route.url;
    return imageBlobs.get(`${root}/${path}`, route.load);
  }

  /** The address of an audio or video that the document of `pane` shows. Web
   *  addresses, `data:` and `blob:` stay as written. A dot component, and any
   *  file on a Linux whose player will not take the address of the app, goes
   *  as a `play` route: the button reads it through the confined command. */
  function resolveMediaSrc(src: string, pane: PaneStore): MediaRoute | null {
    const file = pane.selectedFile();
    const rootId = documentRootId(pane) ?? "";
    const root = rootPaths().get(rootId);
    if (!file || !root) return null;
    const path = imagePath(src, file.path);
    if (path === null) return null;
    const fragment = /#.*$/s.exec(src)?.[0] ?? "";
    const leave = () => { void openInDefaultApp.open({ path, rootId }); };
    const route = routeMediaPlayback(root, path);
    if (route.kind === "address") return { ...route, openInDefaultApp: leave };
    return { ...route, fragment, openInDefaultApp: leave };
  }

  /**
   * Resolve a workspace-relative file path into a Tauri asset URL for the
   * builtin media viewer (images/PDF). Unlike `resolveImageSrc`, the path is
   * already workspace-relative (it's the selected file's own path), so no
   * directory walking is needed — just join it onto the root.
   */
  function resolveFileSrc(rootId: string, relativePath: string): string | null {
    const rootPath = rootPaths().get(rootId);
    if (!rootPath) return null;
    return fileAddress(`${rootPath}/${relativePath}`);
  }

  /**
   * Blob route for the media viewer: a file whose path has a dot component
   * (`.docs/img.png`, or a root such as `~/.notes`) is refused by the asset
   * protocol scope, so it is read through the confined `read_file_bytes_confined`
   * command (which only serves OPEN roots) and shown from a `blob:` URL.
   * Null for every other path: `resolveFileSrc` keeps serving those.
   */
  function resolveFileBlob(rootId: string, relativePath: string): (() => Promise<Blob>) | null {
    const rootPath = rootPaths().get(rootId);
    if (!rootPath) return null;
    const route = routeMediaAsset(rootPath, relativePath);
    return route.kind === "blob" ? route.load : null;
  }

  // Folder-rooted HTML preview host: registers the previewed file's directory
  // with the Rust `markdraw-preview://` scheme (isolated origin → real SPA
  // rendering) and pushes the live editor buffer as an overlay. See
  // src-tauri/src/html_preview.rs for the isolation model.
  const htmlPreviewHost = {
    // Each served directory has an origin of its own, with the token in the
    // host. WebView2 can't navigate bare custom schemes, so on Windows the
    // scheme is a part of the host too. `register` answers with the same
    // address, and that one is used.
    docOrigin: (token: string) =>
      navigator.platform.startsWith("Win")
        ? `http://markdraw-preview.${token}.preview.localhost`
        : `markdraw-preview://${token}`,
    rootPath: (rootId: string) => rootPaths().get(rootId),
    async register(rootId: string, fileRelPath: string) {
      // `rootPath` tells when to register again.
      const rootPath = untrack(() => rootPaths().get(rootId));
      if (!rootPath) return null;
      // The Rust side picks the serving directory (the file's own dir for a
      // self-rooted SPA, the workspace folder for a relative document) by
      // inspecting the entry on disk, and returns the entry path relative to it.
      try {
        return await invoke<{ token: string; entryRel: string; ownRoot: boolean; origin?: string }>(
          "html_preview_register",
          { root: rootPath, rel: fileRelPath },
        );
      } catch {
        return null;
      }
    },
    setOverlay: (token: string, relPath: string, content: string) =>
      invoke("html_preview_set_overlay", { token, relPath, content }) as Promise<void>,
    clearOverlay: (token: string, relPath: string) =>
      invoke("html_preview_clear_overlay", { token, relPath }) as Promise<void>,
  };

  const drawings = withOpenDrawings({ folder });

  // The mounted Excalidraw frames, so ⌘I / the AI write tool act on the ACTIVE
  // pane's diagram even with split panes. Each <ExcalidrawFrame> adds itself.
  const drawingCanvases = createDrawingCanvases({
    activePane: state.paneManager.activePaneIndex,
    activePath: activeExcalidrawAbsPath,
  });
  const [suppressedExcalidrawSaves, setSuppressedExcalidrawSaves] = createSignal<Set<string>>(new Set());
  // Per-file reload nonces: bumping one forces its open <ExcalidrawFrame> to
  // re-read from disk (after the host rewrites the backing file).
  const [excalidrawReloadTokens, setExcalidrawReloadTokens] = createSignal<Map<string, number>>(new Map());

  function bumpExcalidrawReload(absPath: string): void {
    setExcalidrawReloadTokens((previous) => {
      const next = new Map(previous);
      next.set(absPath, (next.get(absPath) ?? 0) + 1);
      return next;
    });
  }

  function absoluteWorkspacePath(rootId: string, filePath: string): string | null {
    const root = rootPaths().get(rootId);
    return root ? `${root}/${filePath}` : null;
  }

  function setExcalidrawSavesSuppressed(paths: readonly string[], suppressed: boolean): void {
    if (paths.length === 0) return;
    setSuppressedExcalidrawSaves((previous) => {
      const next = new Set(previous);
      for (const path of paths) {
        if (suppressed) next.add(path);
        else next.delete(path);
      }
      return next;
    });
  }

  // Surface a failed Excalidraw disk save. Persistence is fire-and-forget, so a
  // rejected `write_file` (a locked file, missing permissions, a path the OS
  // refuses) would otherwise drop the user's edits with no error anywhere — the
  // "I drew on a new file but nothing saved" report. De-duped per path so a
  // persistently-failing file alerts once per session, not on every write.
  const excalidrawSaveErrorsAlerted = new Set<string>();
  function handleExcalidrawSaveError(filePath: string, message: string): void {
    // Not after "Keep mine", which is an answer the person waits for.
    if (excalidrawSaveErrorsAlerted.has(filePath) && !drawingFiles.isHeld(filePath)) return;
    excalidrawSaveErrorsAlerted.add(filePath);
    let isAnswered = false;
    let stop = () => {};
    // The end of the question before this message is still being told now.
    queueMicrotask(() => { stop = onConfirmSettled(() => { isAnswered = true; }); });
    void confirm(drawingSaveFailure(filePath, message)).finally(() => {
      stop();
      // Another question took its place: nobody closed it, so it is told again.
      if (isAnswered || !isConfirmOpen()) return;
      excalidrawSaveErrorsAlerted.delete(filePath);
      drawingFiles.tellAgain(filePath);
    });
  }

  // Only one dialog shows: a failure waits for the answer of the one that is open.
  createEffect(isConfirmOpen, (open) => {
    if (!open) return;
    const speak = drawingFiles.silence();
    return () => speak();
  });

  /** "Save and close" could not write `tab`, which stays open. The text of a file has
   *  a notice with the reason; a drawing has none, so the message says it. */
  function tellCloseFailure(title: string, error: unknown, tab: UnsavedTab): void {
    let description: string | undefined;
    if (fileKind(tab.fileName) === "excalidraw") {
      description = saveFailureReasonText(error, navigator.platform);
      // The first message of a failure is this one. That the disk is slow, or has the
      // change of somebody else, is not one.
      const told = error instanceof Error ? error.message : String(error);
      if (told !== NO_ANSWER && told !== CHANGED_ELSEWHERE) excalidrawSaveErrorsAlerted.add(tab.path);
    } else if (saveFailures.reportClose(error, tab)) {
      return;
    }
    showToast({ title, description, variant: "error", duration: 8000 });
  }

  /** Absolute path of the `.excalidraw` shown in the ACTIVE pane, or null when
   *  the active view isn't a `.excalidraw`. */
  function activeExcalidrawAbsPath(): string | null {
    const pane = state.paneManager.activePane();
    const file = pane.selectedFile();
    const rootId = documentRootId(pane);
    if (!file || fileKind(file.name) !== "excalidraw" || !rootId) return null;
    return absoluteWorkspacePath(rootId, file.path);
  }

  // ⌘I over an open `.excalidraw`: attach the current diagram selection to the
  // chat as a context chip. Returns false (→ caller falls back to the editor
  // text selection) when the active view isn't an Excalidraw with a selection.
  async function addExcalidrawSelectionToChat(): Promise<boolean> {
    const api = drawingCanvases.active();
    if (!api) return false;
    const file = state.paneManager.activePane().selectedFile();
    if (!file) return false;
    const read = state.beginAiRead({ kind: "selection", label: file.name, path: file.path });
    const scene = await api.getScene().catch(() => null);
    // A password can have its name in a part of the drawing that is not selected.
    scrubAi(excalidrawSceneToOutline(scene, file.name) ?? "");
    const item = excalidrawSelectionToContext(scene, file);
    if (!item) {
      read.drop();
      return false;
    }
    // Diagram text elements can carry pasted keys — scrub like any other chip.
    // A message sent meanwhile took it: the next one gets no reference.
    if (!read.land({ ...item, content: scrubAi(item.content) })) return true;
    // The person went to another chat meanwhile: its field gets no reference.
    if (!state.aiContextItems().some(({ id }) => id === item.id)) return true;
    // Inline composer token: the chip label ("name · N el") reads poorly as a
    // token, so the reference uses the short "<file>:sel" form instead.
    state.requestAiInlineReference(
      item.id,
      dedupeTokenLabel(`${file.name}:sel`, state.aiContextItems()),
    );
    return true;
  }

  /** Render a Mermaid diagram into an Excalidraw file (the AI write tool).
   *  No target (or the target IS the active diagram) → draw on the active
   *  frame, as before. Any other target is created on disk when missing,
   *  opened through the file tree's own load path (handleLoadFileWithTab, so
   *  panes/tabs behave normally), and drawn on once its guest frame is ready.
   *  Always returns a structured result the model can read — never throws. */
  async function applyExcalidrawMermaid(
    input: ExcalidrawMermaidRequest,
  ): Promise<ExcalidrawMermaidOutcome> {
    const write: ExcalidrawWriteInput = { mermaid: input.mermaid, mode: input.mode };
    const fail = (
      error: string,
      file?: ExcalidrawTargetFileOutcome,
    ): ExcalidrawMermaidOutcome => ({
      ok: false,
      mode: input.mode,
      added: 0,
      removed: 0,
      error,
      ...(file ? { file } : {}),
    });
    const target = input.target;
    if (!target) {
      const api = drawingCanvases.active();
      if (!api) {
        return fail(
          "No Excalidraw diagram is open. Pass `path` to target a workspace file directly, " +
            "or ask the user to open a .excalidraw file first.",
        );
      }
      return api.applyMermaid(write);
    }
    // rootPaths keys equal the absolute root paths (openFolderPath sets the
    // map up that way), so the resolved root doubles as the rootId the
    // tree/loader APIs expect.
    const rootId = target.root;
    let created = false;
    let opened = false;
    if (activeExcalidrawAbsPath() !== target.absPath) {
      if ((await readFileByPath(target.root, target.rel)) === null) {
        try {
          // Host-authored skeleton through the normal fs primitives:
          // create_file validates the path and makes parent dirs; the content
          // carries no model text, so no scrub/restore round-trip applies.
          await createFile(target.root, target.rel);
          await writeFile(target.absPath, EMPTY_EXCALIDRAW_SCENE);
        } catch (e) {
          return fail(
            `Could not create ${target.rel}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        created = true;
      }
      let entry = state.findEntryByPath(target.rel, rootId);
      if (!entry) {
        // A just-created (or externally created) file may not be in the tree
        // yet — refresh the root before giving up.
        await folder.refreshRoot(rootId);
        entry = state.findEntryByPath(target.rel, rootId);
      }
      if (!entry || entry.kind !== "file") {
        return fail(
          `Could not open ${target.rel}: the file is not visible in the workspace tree.`,
          { created, opened, path: target.absPath },
        );
      }
      await tabActions.openForAssistant(entry, rootId);
      opened = true;
    }
    const api = await drawingCanvases.ready(target.absPath);
    if (!api) {
      const did = created ? "was created and opened" : opened ? "was opened" : "is already open";
      return fail(
        `The file ${did}, but its Excalidraw canvas did not become ready in time. ` +
          "The user can retry the same call.",
        { created, opened, path: target.absPath },
      );
    }
    const result = await api.applyMermaid(write);
    // Target was already the active diagram and nothing was created/opened:
    // exactly today's payload.
    if (!created && !opened) return result;
    return { ...result, file: { created, opened, path: target.absPath } };
  }

  /** Build a diagram from a declarative spec (the @markdraw/diagram format) and
   *  write it into a workspace `.excalidraw` file. Generation is DOM-free and
   *  runs here on the host; the file on disk is the source of truth, so we never
   *  touch the guest's converter. The validation gate blocks broken diagrams
   *  (overlaps, arrows through boxes) before anything reaches disk. The file is
   *  created if missing, then opened (fresh frame loads from disk) or, when it
   *  is already open, reloaded in place — with saves suppressed across the
   *  rewrite so the reload can't flush stale edits over the new content. */
  async function generateExcalidrawDiagram(
    input: ExcalidrawGenerateRequest,
  ): Promise<ExcalidrawGenerateOutcome> {
    const { spec, mode, target } = input;

    // Build + gate. Spec-shape errors come back as `issues`; geometric/semantic
    // errors come back as the validation report's errors.
    const built = generate(spec);
    if (!built.ok) return { ok: false, error: "Invalid diagram spec.", issues: built.issues };
    if (!built.report.ok) {
      return {
        ok: false,
        error: "Diagram failed validation — fix the layout and retry.",
        issues: built.report.errors.map((e) => `[${e.code}] ${e.message}`),
      };
    }

    // A change still on its way to the file goes first, so `append` sees it and
    // it cannot land after the new content. If the disk refuses it or is slow,
    // `append` takes it from memory, and it stays there until the new content is
    // written.
    // Then saves of the (possibly open) target stay suppressed until the reload.
    await drawingFiles.saveFile(target.absPath);
    setExcalidrawSavesSuppressed([target.absPath], true);
    const written = await writeGeneratedDrawing(
      target,
      { appState: built.scene.appState, elements: built.elements },
      mode,
      { createFile, readFileByPath, writeFile },
    );
    if (!written.ok) {
      setExcalidrawSavesSuppressed([target.absPath], false);
      drawingFiles.handBack(target.absPath);
      return written;
    }
    const { created } = written;
    let opened = false;

    // Make the result visible: open the file if it isn't the active diagram,
    // then force a disk reload so an already-mounted frame picks up the rewrite.
    if (activeExcalidrawAbsPath() !== target.absPath) {
      let entry = state.findEntryByPath(target.rel, target.root);
      if (!entry) {
        await folder.refreshRoot(target.root);
        entry = state.findEntryByPath(target.rel, target.root);
      }
      if (!entry || entry.kind !== "file") {
        setExcalidrawSavesSuppressed([target.absPath], false);
        return {
          ok: false,
          error: `Wrote ${target.rel}, but it is not visible in the workspace tree.`,
          file: { created, opened, path: target.absPath },
        };
      }
      await tabActions.openForAssistant(entry, target.root);
      opened = true;
    }
    bumpExcalidrawReload(target.absPath);

    // Let the canvas settle, then re-enable persistence.
    await drawingCanvases.ready(target.absPath);
    setExcalidrawSavesSuppressed([target.absPath], false);

    return { ok: true, elements: written.elements, file: { created, opened, path: target.absPath } };
  }

  async function handleOpenRecentFile(recentFile: RecentFile) {
    // The tab stays temporary, so the list is told here, before any wait.
    state.pushRecentFile({
      entry: { kind: "file", name: recentFile.name, path: recentFile.path },
      rootName: recentFile.rootName,
      rootPath: recentFile.rootPath,
    });
    const opened = await folder.openFolderPath(recentFile.rootPath);
    setOpenedFolder(null); // the person opens the file, not its folder
    if (!opened) {
      state.handleRecentFileFailed(recentFile.rootPath, recentFile.path);
      state.handleRemoveRecentFolder(recentFile.rootPath);
      return;
    }

    const listed = state.findEntryByPath(recentFile.path, recentFile.rootPath);
    const rootPath = rootPaths().get(recentFile.rootPath);
    // Hidden or ignored is not deleted: the disk tells.
    const entry = listed ?? (rootPath && await isOnDisk(rootPath, recentFile.path) !== false
      ? { kind: "file" as const, name: recentFile.name, path: recentFile.path }
      : null);
    if (entry?.kind !== "file") {
      state.handleRecentFileFailed(recentFile.rootPath, recentFile.path);
      return;
    }

    await handleLoadFileWithTab(entry, recentFile.rootPath);
  }

  // ── Workspace indices (backlinks + symbols + anchors) ─────────────
  createEffect(
    () => ({ roots: state.rootsList(), paths: rootPaths() }),
    ({ roots, paths }) => indices.setTree(roots, paths),
  );
  createEffect(
    () => state.paneManager.panes().flatMap((pane) => pane.tabs.tabs()).map(({ filePath, rootId }) => ({ path: filePath, rootId })),
    (documents) => indices.setTabs(documents),
  );

  // The trees tell what is in the folders: what they do not list is looked for on
  // the disk when it is new, not when the buttons are drawn. A change on the disk
  // looks again (`fs-tree-change`).
  createEffect(
    () => [state.roots(), state.navStack()],
    () => { void navigation.lookAtHistory(); },
  );

  const handleUnresolvedFragment = createAnchorNavigation({
    getState: indices.anchorState,
    getActivePane: state.paneManager.activePane,
    navigate: navigation.handleNavigate,
  });

  /** "Reload document": re-reads the open file from the disk, and the
   *  references, the symbols and the titles of that file with it — also
   *  when the system said nothing about the change. A text that was not
   *  saved is not lost without a question: the person is asked, and the
   *  loader only adopts the disk when the buffer is clean. */
  async function reloadActiveDocument() {
    const pane = state.paneManager.activePane();
    const entry = pane.selectedFile();
    const tab = pane.tabs.getActiveTab();
    const rootId = documentRootId(pane);
    const rootPath = rootId ? rootPaths().get(rootId) : undefined;
    if (!entry || entry.kind !== "file" || !tab || !rootPath) return;
    const absolute = `${rootPath}/${entry.path}`;
    // The person can change the tab or the document while a question is
    // open or the file is read: the text of one file must never land in
    // another, so the pane and the tab are read again after each await.
    const sameDocument = () => {
      const nowPane = state.paneManager.activePane();
      const nowTab = nowPane.tabs.getActiveTab();
      return nowPane === pane && nowTab?.id === tab.id && nowTab.rootId === rootId
        && nowTab.filePath === entry.path && nowPane.selectedFile()?.path === entry.path;
    };
    const dirty = pane.editorContent() !== pane.savedContent();
    const dirtyText = pane.editorContent();
    if (dirty) {
      const confirmed = await confirm({
        title: m.toolbar_reload_unsaved_title(),
        description: m.toolbar_reload_unsaved_description(),
        confirmLabel: m.toolbar_reload_document(),
        variant: "destructive",
      });
      if (!confirmed || !sameDocument()) return;
    }
    // The loader keeps the buffer while it is dirty, and says nothing
    // when the file cannot be read. Read it here first: a failure is
    // told, and a dirty buffer takes the disk text so the reload
    // below adopts it. Text typed during the reading stays.
    let diskText: string;
    try {
      diskText = await readFileContent(absolute);
    } catch {
      if (sameDocument()) showToast({ title: m.toolbar_reload_document(), description: m.toolbar_reload_failed(), variant: "error", duration: 4000 });
      return;
    }
    if (!sameDocument()) return;
    if (dirty && pane.editorContent() === dirtyText) {
      pane.setEditorContent(diskText);
      pane.setSavedContent(diskText);
    }
    const currentPane = state.paneManager.activePane();
    const currentTab = currentPane.tabs.getActiveTab();
    const currentEntry = currentPane.selectedFile();
    if (currentPane !== pane || currentTab?.id !== tab.id || currentEntry?.path !== entry.path || !currentTab || !currentEntry) return;
    tellIndices([absolute]);
    await loader.loadTabContent(currentPane, currentEntry, currentTab, false, true);
  }

  // ── Workspace index (Fast/Complete tiers, DJA-15) ─────────────────────────
  // Enumerate → hash only what the page has not seen → sha-diff → chunk →
  // embed (Complete) → push to the per-root Rust index. The page remembers the
  // shas it indexed, so a tree change costs reads only for new or forgotten
  // files; the watcher's `changedOnDisk` forgets content changes that leave
  // the file list alone.
  const workspaceIndexer = createWorkspaceIndexer({
    getRoots: () => Array.from(rootPaths().values()),
    listSupportedFiles: async (rootAbs) => {
      const entry = [...rootPaths().entries()].find(([, abs]) => abs === rootAbs);
      return entry ? supportedFilesOf(state.rootsList(), entry[0]) : [];
    },
    readFile: (rootAbs, path) => readFileContent(`${rootAbs}/${path}`),
    computeSha,
    staleness: (root, entries) => aiIndexStaleness(root, entries),
    sync: (input) => aiIndexSync(input),
    remove: (root, paths) => aiIndexDelete(root, paths),
    dropRoot: (root) => aiIndexDelete(root),
    getIndexStatus: (root) => aiIndexStatus(root),
    getTier: () => indexingTier(),
    getEmbedding: () => buildEmbeddingProvider(),
  });
  /** These files or folders changed on the disk. Each index remembers what it read, the
   *  one of the chat too: the only way to tell one of them is to tell them all. */
  function tellIndices(paths: readonly string[]): void {
    indices.changedOnDisk(paths);
    const changed = folder.changedIn(paths);
    const rootIds = new Map([...rootPaths()].map(([rootId, abs]) => [abs, rootId] as const));
    void workspaceIndexer.changedOnDisk((root, path) => {
      const rootId = rootIds.get(root);
      return rootId !== undefined && changed.names({ path, rootId });
    }, folder.placesOf(paths));
  }
  // The sha of a file does not tell if the index has its vectors: after a change of tier
  // or of model the indexer asks the store. The first run only reads what is new.
  createEffect(
    () => {
      rootPaths(); // re-index when the open roots change
      state.rootsList(); // ...and when their trees change (watcher adds a file)
      return `${indexingTier()}|${embeddingSelectedModel() ?? ""}`;
    },
    (key, lastKey) => {
      void untrack(() => {
        if (lastKey === undefined || key === lastKey) return workspaceIndexer.reindexAll();
        const [tier, lastTier] = [key.slice(0, key.indexOf("|")), lastKey.slice(0, lastKey.indexOf("|"))];
        // A model change while vectors are unused touches nothing.
        if (tier === lastTier && tier !== "full") return;
        return workspaceIndexer.rebuildAll();
      });
    },
  );
  /** Re-index the active document after it's saved (called from the autosave
   *  debounce). Cheap — the staleness diff re-embeds only the changed file.
   *  Skips scratch docs, unsupported files, and the Off tier. */
  function reindexActiveFile(): void {
    if (indexingTier() === "off") return;
    const target = savedFileIndexTarget(state.paneManager.activePane(), rootPaths());
    if (target) void workspaceIndexer.reindexFile(target.root, target.path);
  }

  /** After an autosave, whose tab may be in the background. */
  function reindexTab({ pane, tabId }: AutosaveTarget): void {
    if (indexingTier() === "off") return;
    const tab = pane.tabs.getTab(tabId);
    const root = tab && rootPaths().get(tab.rootId);
    if (root && isSupportedFile(tab.filePath)) void workspaceIndexer.reindexFile(root, tab.filePath);
  }

  // ── Tab session restore ──────────────────────────────────────────────────
  // The saved session is read once, here, before any root reopens (the tab
  // store rewrites that key while folders are still opening). Each root's tabs
  // open in the background the first time the root is open in this session; the
  // activation is decided after the whole initial batch is known, so a later
  // root never steals focus from the user's current tab.
  // Every pane restores its own saved session: each reads it here, before any
  // write, and opens its tabs as their roots become available, focused or not.
  const safeOpening = takeSafeOpening();
  /** By absolute path (the id of a folder is its path), the name to show. */
  const closedFiles = new Map<string, string>();
  const sessionRestores = untrack(() => state.paneManager.panes()).map((pane) => {
    if (safeOpening) {
      const restore = keepSessionClosed(pane);
      for (const { rootId, filePath } of restore.files) closedFiles.set(`${rootId}/${filePath}`, filePath);
      return { pane, restore };
    }
    return {
      pane,
      restore: createSessionRestore(
        pane,
        (filePath, rootId) => state.findEntryByPath(filePath, rootId),
        async (filePath, rootId) => {
          const rootPath = rootPaths().get(rootId);
          return rootPath !== undefined && await isOnDisk(rootPath, filePath) === false;
        },
        () => state.paneManager.panes(),
      ),
    };
  });
  let closedFilesTold: Promise<void> = Promise.resolve();
  /** On the safe page: shows its notice again, if the person closed it and it still
   *  has a text to open. */
  let showSafeNotice: (() => void) | undefined;
  /** The safe page does not open what an earlier page was asked to open: the
   *  notice names it with the tabs. What no page tried was sent while the page
   *  was dead, and does open. */
  async function tellClosedFiles(): Promise<void> {
    const sent = await filesToOpen.sent();
    // Only the ones the app would open: a refused type is told by its
    // notice, not named here.
    const asked = [
      ...(await filesToOpen.startup()).filter((path) => isListedInTree(path, state.showAllFiles())),
      ...sent.filter(({ tried }) => tried).map(({ path }) => path),
    ];
    for (const path of [...new Set(asked)]) {
      filesToOpen.settle(path);
      if (!closedFiles.has(path)) closedFiles.set(path, path);
    }
  }
  if (safeOpening) {
    onSettled(() => {
      closedFilesTold = tellClosedFiles()
        .catch((error: unknown) => console.error("Failed to read the files sent to the app:", error))
        .then(() => unsavedBack.kept)
        .then(() => {
          let isShown = false;
          const show = () => {
            isShown = true;
            showToast({
              title: m.safe_opening_title(),
              description: closedFiles.size > 0
                ? m.safe_opening_files({ files: [...new Set(closedFiles.values())].join(", ") })
                : m.safe_opening_no_files(),
              variant: "warning",
              duration: Infinity,
              // The text may be what ends the page: only the person opens it.
              action: unsavedBack.count() > 0
                ? {
                    label: m.safe_opening_unsaved(),
                    onAction: () => {
                      unsavedBack.open(true).catch(() => console.error("Failed to give the unsaved text back"));
                    },
                  }
                : undefined,
              onDismiss: () => { isShown = false; },
            });
          };
          show();
          showSafeNotice = () => {
            if (!isShown && unsavedBack.count() > 0) show();
          };
        });
    });
  }
  // The roots those sessions use are parked before the folders write a list.
  folder.adoptSessionRoots(sessionRestores.flatMap(({ restore }) => restore.rootIds()));

  /** Activate in the pane that owns the tab; the focus stays where it is. The
   *  tab came back with the session, not with a gesture of the person: it does
   *  not enter the history of "Go back" (MRK-202). */
  function activateRestoredTab(pane: PaneStore, id: string | null) {
    if (!id) return;
    // Let the session batch publish before the regular activation handler
    // resolves the tab and loads the selected file.
    queueMicrotask(() => {
      state.withoutNavHistory(() => {
        if (state.paneManager.panes().includes(pane)) void tabActions.activateTab(pane, id);
      });
    });
  }

  createEffect(
    // React to rootPaths changing (roots being opened)
    () => rootPaths(),
    (paths) => untrack(() => {
      if (paths.size === 0) return;
      for (const { pane, restore } of sessionRestores) {
        activateRestoredTab(pane, restore.rootsChanged(paths.keys()));
      }
    }),
  );

  // ── The unsaved text of a page that ended by itself (Linux) ─────────────
  const unsavedBack = createUnsavedBack({
    state,
    rootPathOf: (rootId) => folder.rootPathOf(rootId),
    isRootOpen: (rootId) => rootPaths().has(rootId),
    adoptClosedRoot: folder.adoptClosedRoot,
    lookAtReturned: folder.lookAtReturned,
    activateTab: (pane, tabId) => state.withoutNavHistory(() => tabActions.activateTab(pane, tabId)),
    drafts: {
      isOnDisk: (pane, tab) => {
        draftsVersion();
        const saved = tab.id === pane.tabs.activeTabId() ? pane.savedContent() : tab.savedContent;
        const inFile = savedDrafts.get(tab.filePath);
        // Asked at each key: a drawing is only put into words when there is a file.
        if (inFile === undefined && saved === "") return false;
        const work = drawingOf(tab) ?? scratchContent(tab, pane);
        return work === inFile || (saved !== "" && work === saved);
      },
      sceneOf: (tab) => (fileKind(tab.fileName) === "excalidraw" ? scratchScenes.get(tab.filePath) : undefined),
      setScene: (path, scene) => setScratchScene(path, JSON.parse(scene) as ExcalidrawSceneData),
      recoveredPath: (name) => tabActions.recoveredPath(name),
    },
    drawings: drawingFiles,
    onDrawingError: (path, message) => handleExcalidrawSaveError(path, message),
  });

  // Snapshot active tab before app hides (close-to-tray)
  onSettled(() => {
    const win = getCurrentWindow();
    const unlisten = win.onFocusChanged((focused) => {
      if (!focused.payload) {
        tabStore().snapshotActiveTab();
        tabStore().persistSession();
      }
    });
    return () => { void unlisten.then((fn) => fn()); };
  });

  // ── Tab handlers ────────────────────────────────────────────────────────

  /** Single click: load file in the active tab (replacing its content). */
  function handleLoadFileWithTab(entry: import("@markdraw/core/types.ts").FSEntry, rootId: string) {
    return tabActions.openFile(entry, rootId);
  }

  /** Inline create commit from the file tree: creates the entry on disk, then
   *  opens a new file. Rejects with the refusal, which the name field shows. */
  const handleCreate = createEntryHandler({
    folder,
    findEntry: state.findEntryByPath,
    open: handleLoadFileWithTab,
  });

  /** Start an inline create in the place selected in the file tree (folder →
   *  inside it; file → its sibling dir) and open the inline input via
   *  `creatingAt`. With nothing selected there, or the tree hidden, the open
   *  file tells the place. It only names a directory of its own root: with
   *  another folder selected, the new entry goes to the top of that folder. */
  function startInlineCreate(kind: "file" | "folder") {
    const place = selectedCreatePlace();
    if (place) {
      state.setCreatingAt({ ...place, kind });
      return;
    }
    const rootId = state.selectedRootId();
    if (!rootId) return;
    const sel = documentRootId(state.paneManager.activePane()) === rootId ? state.selectedFile() : null;
    let parentPath = "";
    if (sel) {
      parentPath = sel.kind === "directory"
        ? sel.path
        : sel.path.includes("/")
          ? sel.path.slice(0, sel.path.lastIndexOf("/"))
          : "";
    }
    state.setCreatingAt({ parentPath, rootId, kind });
  }

  /** Open in New Tab / middle-click / file-tree double-click. The
   *  resulting tab is **pinned** — these are the explicit "I want
   *  this around" gestures. If the file is already open in this
   *  pane, activate + pin in place rather than duplicating (VSCode
   *  semantics). */
  function handleOpenInNewTab(entry: import("@markdraw/core/types.ts").FSEntry, rootId: string) {
    return tabActions.openFile(entry, rootId, true);
  }

  /** Build a folder @-mention's content from the in-memory workspace tree:
   *  every descendant file as a workspace-relative forward-slash path (capped
   *  so a huge folder can't blow the prompt budget), plus a hint pointing the
   *  model at `app__read_file`. `path: ""` lists the whole root. Returns null
   *  when the root/subtree is gone (stale entry). */
  function joinWorkspacePath(rootPath: string | undefined, path: string): string | undefined {
    if (!rootPath) return undefined;
    return path ? `${rootPath}/${path}` : rootPath;
  }

  function buildFolderListing(rootId: string, path: string, label: string): string | null {
    const FOLDER_MENTION_CAP = 200;
    type Entry = import("@markdraw/core/types.ts").FSEntry;
    const collect = (entries: Entry[], out: string[]): void => {
      for (const entry of entries) {
        if (entry.kind === "file") out.push(entry.path);
        else if (entry.children) collect(entry.children, out);
      }
    };
    const findSubtree = (entries: Entry[], target: string): Entry[] | null => {
      for (const entry of entries) {
        if (entry.kind !== "directory") continue;
        if (entry.path === target) return entry.children ?? [];
        // The trailing "/" guards sibling prefix collisions ("src" vs "src-old").
        if (target.startsWith(`${entry.path}/`)) {
          return entry.children ? findSubtree(entry.children, target) : null;
        }
      }
      return null;
    };
    const root = state.rootsList().find((r) => r.id === rootId);
    if (!root) return null;
    const subtree = path === "" ? root.entries : findSubtree(root.entries, path);
    if (!subtree) return null;
    const paths: string[] = [];
    collect(subtree, paths);
    const lines = paths.slice(0, FOLDER_MENTION_CAP).map((p) => `- ${p}`);
    if (paths.length > FOLDER_MENTION_CAP) lines.push(`- (+${paths.length - FOLDER_MENTION_CAP} more)`);
    if (lines.length === 0) lines.push("- (no files)");
    const folderPath = path === "" ? root.name : path;
    const rootPath = rootPaths().get(rootId);
    const absoluteFolderPath = joinWorkspacePath(rootPath, path);
    const createHint =
      path === ""
        ? `Create new files at workspace-relative paths in this workspace${absoluteFolderPath ? ` (${absoluteFolderPath})` : ""}.`
        : `Create new files under ${path}/ in this workspace${absoluteFolderPath ? ` (${absoluteFolderPath})` : ""}. Do not use another folder with the same basename.`;
    return (
      `Folder listing of ${label}:\n` +
      `Workspace-relative path: ${folderPath}\n` +
      (rootPath ? `Workspace root: ${rootPath}\n` : "") +
      (absoluteFolderPath ? `Absolute path: ${absoluteFolderPath}\n` : "") +
      `Files:\n${lines.join("\n")}\n\n` +
      `Use app__read_file with one of these paths to read a specific file. ${createHint}`
    );
  }

  /** Read a mentioned PDF for the chat context. PDFs aren't UTF-8 text, so
   *  instead of `readFileContent` the bytes come through the Tauri asset
   *  protocol (`fetchMediaBytes`) and run through `extractPdfText` (page-capped, `[page N]`
   *  markers). Failures — encrypted, malformed, scanned-image-only documents
   *  — yield an explanatory note so the chip is never silently empty. */
  async function buildPdfMentionContent(absolutePath: string, label: string): Promise<string> {
    try {
      // Dot-folder PDFs inside an opened root are outside the asset scope:
      // `fetchMediaBytes` reads those through the confined command.
      const bytes = await fetchMediaBytes(absolutePath, Array.from(rootPaths().values()));
      const text = await extractPdfText(bytes);
      // Ignore the structural `[page N]` / `[truncated: …]` markers; if no
      // real text remains, the PDF is scanned images or empty — say so
      // instead of attaching a blob of bare markers.
      const hasText = text.split("\n").some((line) => {
        const trimmed = line.trim();
        return trimmed !== "" && !/^\[(?:page \d+|truncated: .*)\]$/.test(trimmed);
      });
      if (!hasText) {
        return `PDF text of ${label}:\n(no extractable text — the PDF may be scanned images or empty)`;
      }
      return `PDF text of ${label}:\n${text}`;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return `PDF text of ${label}:\n(could not extract text: ${reason} — the PDF may be encrypted or corrupted)`;
    }
  }

  /** Resolve a file or folder as a chat context chip (file-tree "Add to
   *  chat" / @-mention). Files carry their text (PDFs via pdf.js text
   *  extraction); `kind: "dir"` entries carry a subtree listing so the model
   *  can pick files to read. Either way the reference registers through the
   *  same `state.addFileMention` chip path (deduped by id; the chip's ×
   *  removes it). */
  async function addFileMention(
    file: { kind?: "dir" | "file"; label: string; path: string; rootId: string },
  ) {
    // The file is for this chat, also when another one is on the screen by the
    // time it was read, and for the messages sent in it meanwhile.
    const read = state.beginAiRead(
      { kind: file.kind === "dir" ? "folder" : "file", label: file.label, path: file.path, rootId: file.rootId },
      file,
    );
    const rootPath = rootPaths().get(file.rootId);
    const absolutePath = joinWorkspacePath(rootPath, file.path);
    if (file.kind === "dir") {
      const content = buildFolderListing(file.rootId, file.path, file.label);
      if (content === null) return read.fail();
      state.addFileMention({
        content,
        kind: "folder",
        label: file.label,
        path: file.path,
        rootId: file.rootId,
        ...(rootPath ? { rootPath } : {}),
        ...(absolutePath ? { absolutePath } : {}),
      }, undefined, read);
      return;
    }
    if (!rootPath) return read.fail();
    // MRK-55/Q10: the tree menu no longer offers "Add to chat" for files
    // the chat cannot read, but the shared predicate guards the handler too
    // (stale menus, programmatic mentions): the AI layer sends no image
    // parts, so an image never becomes a chip.
    if (!isChatReadableFile(file.path)) return read.fail();
    // PDFs aren't readable as UTF-8 — route them through pdf.js extraction.
    // Chip content goes straight into the prompt, so scrub it here (folder
    // listings above are names only and stay unscrubbed).
    if (file.path.toLowerCase().endsWith(".pdf")) {
      const content = scrubAi(await buildPdfMentionContent(`${rootPath}/${file.path}`, file.label));
      state.addFileMention({
        content,
        label: file.label,
        path: file.path,
        rootId: file.rootId,
        rootPath,
        ...(absolutePath ? { absolutePath } : {}),
      }, undefined, read);
      return;
    }
    try {
      const content = scrubAi(await readFileContent(`${rootPath}/${file.path}`));
      state.addFileMention({
        content,
        label: file.label,
        path: file.path,
        rootId: file.rootId,
        rootPath,
        ...(absolutePath ? { absolutePath } : {}),
      }, undefined, read);
    } catch {
      read.fail();
      // MRK-55/F2: unreadable (binary no classifier marks, deleted, …) —
      // name the file in an error toast instead of skipping in silence.
      // Covers the menu, the Ctrl/Cmd+Shift+A shortcut and @-mentions:
      // they all land in this handler. The payload builder is pure and
      // tested (packages/core utils.test.ts).
      showToast(chatReadFailureToast(file.label, (name) => m.ai_add_to_chat_unreadable({ name })));
    }
  }

  /** Attach the current editor selection to the chat as a context chip. Returns
   *  true when a non-empty selection was added (so ⌘L can decide whether to
   *  also front the chat). The chip-building lives in AppState so the selection
   *  popover reuses it. */
  function addSelectionToChat(): boolean {
    const pane = state.paneManager.activePane() as { editorApi?: EditorApi };
    const sel = pane.editorApi?.getSelection();
    if (!sel || !sel.text.trim()) return false;
    state.addSelectionToContext(sel);
    return true;
  }

  /** ⌘I fallback for the rendered preview: attach a non-collapsed DOM
   *  selection anchored inside `.doc-body` to the chat as a snippet-labelled
   *  chip. Returns false when no such selection exists (sandboxed `.html`
   *  previews live in an iframe, so their selections never match here). */
  function addPreviewSelectionToChat(): boolean {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
    const anchor = sel.anchorNode;
    const anchorEl = anchor instanceof Element ? anchor : (anchor?.parentElement ?? null);
    if (!anchorEl?.closest(".doc-body")) return false;
    const text = sel.toString();
    if (!text.trim()) return false;
    // The text can be of the pane that is not in use (MRK-410).
    const index = Number(anchorEl.closest<HTMLElement>("[data-pane-index]")?.dataset.paneIndex ?? Number.NaN);
    const pane = state.paneManager.panes()[index];
    state.addPreviewSelectionToContext(text, pane && state.selectionDocOf(pane));
    return true;
  }

  /** Attach whatever is selected to the chat: the Excalidraw diagram
   *  selection over an `.excalidraw`, else the editor text selection, else a
   *  DOM selection in the rendered preview (`.doc-body`). Resolves true when
   *  something was attached. Shared by ⌘I, ⌘L and the command palette.
   *  `editor: false` skips the editor selection (CodeMirror keeps its last
   *  range after it loses focus). */
  async function attachSelectionToChat({ editor = true } = {}): Promise<boolean> {
    return attachFromSelectionSources(
      {
        diagram: addExcalidrawSelectionToChat,
        editor: addSelectionToChat,
        preview: addPreviewSelectionToChat,
      },
      { editor },
    );
  }

  // Quick Open (Cmd/Ctrl+P) — recents set keyed by `${rootId}::${path}` so
  // the fuzzy ranker can boost recently-opened files. In desktop the rootId
  // equals the absolute root path (set by `folder.openFolderPath`), so the
  // keys map 1:1 with `RecentFile.{rootPath, path}`.
  const quickOpenRecents = createMemo<ReadonlySet<string>>(
    () => new Set(state.recentFiles().map((f) => `${f.rootPath}::${f.path}`)),
  );

  async function handleQuickOpenSelect(file: IndexedFile) {
    setQuickOpenVisible(false);
    const entry = state.findEntryByPath(file.path, file.rootId);
    if (!entry || entry.kind !== "file") return;

    await handleOpenInNewTab(entry, file.rootId);
  }

  async function closeAllWorkspaces(count: number): Promise<void> {
    if (!(await askCloseAllWorkspaces(count))) return;
    await folder.requestCloseAllRoots();
    focusAfterClosing();
  }

  // Command palette catalog. Built reactively so `when()` predicates can
  // see live signals (hasFile, hasRoot, …). Each command's `run` calls
  // straight into the host's existing handlers — no new logic, just
  // surfacing what's already wired into the toolbar dropdown.
  const commandCatalog = createMemo<Command[]>(() => {
    // Track the locale signal so the memo recomputes — and the palette
    // re-renders — whenever the user switches language.
    useLocale();
    const openFolders = Array.from(rootPaths());
    const hasRoot = openFolders.length > 0;
    /** The name of a folder or, when another one has it too, its path. */
    const folderLabel = (path: string): string => {
      const name = folder.getPathName(path);
      return openFolders.filter(([, other]) => folder.getPathName(other) === name).length > 1 ? path : name;
    };
    const hasFile = !!state.selectedFile();
    return [
      {
        id: "file.openFolder",
        group: "File",
        title: m.command_open_folder(),
        shortcut: commandKeys("file.openFolder"),
        run: () => folder.handleOpenFolder(),
      },
      {
        id: "file.newFile",
        group: "File",
        title: m.command_new_file(),
        shortcut: commandKeys("tree.newFile"),
        when: () => hasRoot,
        run: () => startInlineCreate("file"),
      },
      {
        id: "file.newFolder",
        group: "File",
        title: m.command_new_folder(),
        shortcut: commandKeys("tree.newFolder"),
        when: () => hasRoot,
        run: () => startInlineCreate("folder"),
      },
      {
        id: "file.exportPdf",
        group: "File",
        title: state.exportSavesCopy() ? m.save_failed_copy() : m.command_export_pdf(),
        when: () => hasFile,
        run: () => state.handleExportPdf(),
      },
      {
        id: "view.toggleSidebar",
        group: "View",
        title: m.command_toggle_sidebar(),
        when: () => hasRoot,
        run: () => {
          state.setSidebarVisible((v) => !v);
        },
      },
      {
        id: "view.toggleHidden",
        group: "View",
        title: m.command_toggle_hidden_files(),
        when: () => hasRoot,
        run: () => {
          void toggleShowHiddenEntries();
        },
      },
      {
        id: "view.editorMode.edit",
        group: "View",
        title: m.command_editor_mode_edit(),
        when: () => hasFile && state.canEdit(),
        run: () => {
          state.setEditorMode("edit");
        },
      },
      {
        id: "view.editorMode.split",
        group: "View",
        title: m.command_editor_mode_split(),
        when: () => hasFile && state.canEdit() && state.canPreview(),
        run: () => {
          state.setEditorMode("split");
        },
      },
      {
        id: "view.editorMode.preview",
        group: "View",
        title: m.command_editor_mode_preview(),
        when: () => hasFile && state.canPreview(),
        run: () => {
          state.setEditorMode("preview");
        },
      },
      {
        id: "theme.system",
        group: "Theme",
        title: m.command_theme_system(),
        run: () => {
          state.handleThemeChange("system");
        },
      },
      {
        id: "theme.light",
        group: "Theme",
        title: m.command_theme_light(),
        run: () => {
          state.handleThemeChange("light");
        },
      },
      {
        id: "theme.dark",
        group: "Theme",
        title: m.command_theme_dark(),
        run: () => {
          state.handleThemeChange("dark");
        },
      },
      {
        id: "workspace.refresh",
        group: "Workspace",
        title: m.command_refresh_workspace(),
        when: () => hasRoot,
        run: () => {
          void folder.refreshAllRoots({ told: true });
          // The tree says nothing about a text that changed in a file it already has.
          tellIndices([...rootPaths().values()]);
        },
      },
      ...openFolders.map(([rootId, path]): Command => ({
        id: `workspace.close:${rootId}`,
        group: "Workspace",
        title: `${m.tree_close_workspace()}: ${folderLabel(path)}`,
        run: () => void folder.requestCloseRoot(rootId).then(focusAfterClosing),
      })),
      {
        id: "workspace.closeAll",
        group: "Workspace",
        title: m.tree_close_all_workspaces(),
        when: () => hasRoot,
        run: () => void closeAllWorkspaces(openFolders.length),
      },
      {
        id: "nav.goToSymbol",
        group: "Workspace",
        title: m.command_go_to_symbol(),
        shortcut: commandKeys("nav.goToSymbol"),
        when: () => hasFile,
        run: () => {
          setSymbolPaletteVisible(true);
        },
      },
      {
        id: "nav.findInFiles",
        group: "Workspace",
        title: m.command_find_in_files(),
        shortcut: commandKeys("nav.findInFiles"),
        when: () => hasRoot,
        run: () => {
          setFindInFilesVisible(true);
        },
      },
      {
        id: "view.splitEditor",
        group: "View",
        title: m.command_split_editor(),
        shortcut: commandKeys("view.splitEditor"),
        when: () => hasRoot || state.paneManager.panes().slice(1).some(holdsDocument),
        run: () => { toggleSplit(); },
      },
      {
        id: "view.focusFirstPane",
        group: "View",
        title: m.command_focus_first_pane(),
        shortcut: commandKeys("view.focusFirstPane"),
        when: () => state.paneManager.panes().length > 1,
        run: () => {
          focusPane(state.paneManager, 0);
        },
      },
      {
        id: "view.focusSecondPane",
        group: "View",
        title: m.command_focus_second_pane(),
        shortcut: commandKeys("view.focusSecondPane"),
        when: () => state.paneManager.panes().length > 1,
        run: () => {
          focusPane(state.paneManager, 1);
        },
      },
      {
        id: "file.save",
        group: "File",
        title: (useLocale(), m.command_save()),
        shortcut: commandKeys("file.save"),
        run: () => saveActiveDocument(),
      },
      {
        id: "file.newScratchMarkdown",
        group: "File",
        title: (useLocale(), m.command_new_scratch_markdown()),
        run: () => {
          handleNewScratch("markdown");
        },
      },
      {
        id: "file.newScratchAsciidoc",
        group: "File",
        title: (useLocale(), m.command_new_scratch_asciidoc()),
        run: () => {
          handleNewScratch("asciidoc");
        },
      },
      {
        id: "file.newScratchExcalidraw",
        group: "File",
        title: (useLocale(), m.command_new_scratch_excalidraw()),
        run: () => {
          handleNewScratch("excalidraw");
        },
      },
      {
        id: "tab.close",
        group: "File",
        title: (useLocale(), m.command_close_tab()),
        shortcut: commandKeys("tab.close"),
        run: () => {
          const activeTab = tabStore().activeTabId();
          if (activeTab) void handleCloseTab(activeTab);
        },
      },
      {
        id: "ai.openChat",
        group: "AI",
        title: (useLocale(), m.command_focus_ai_chat()),
        shortcut: commandKeys("ai.openChat"),
        run: () => state.focusAiComposer(),
      },
      {
        id: "ai.inlineAction",
        group: "AI",
        title: (useLocale(), m.command_add_selection_to_chat()),
        shortcut: commandKeys("ai.inlineAction"),
        run: () => {
          // Run from the palette, which has no keystroke origin: use the
          // surface that had the focus when it opened (see
          // commandPaletteSelection), so a preview selection is not shadowed
          // by the editor's remembered range.
          const origin = commandPaletteSelection.origin();
          if (origin.chatOnly) return;
          void attachSelectionToChat({ editor: origin.editor }).then((attached) => {
            if (attached) state.focusAiComposer();
          });
        },
      },
      {
        id: "help.shortcuts",
        group: "Help",
        title: m.command_show_keyboard_shortcuts(),
        shortcut: commandKeys("help.shortcuts"),
        run: () => {
          setShortcutsHelpVisible(true);
        },
      },
      {
        id: "help.checkForUpdates",
        group: "Help",
        title: m.command_check_for_updates(),
        run: () => checkForAppUpdates(false),
      },
      {
        id: "help.releaseNotes",
        group: "Help",
        title: m.command_release_notes(),
        run: () => { void openReleaseNotes(); },
      },
      {
        id: "help.about",
        group: "Help",
        title: m.command_about(),
        run: () => { setAboutOpen(true); },
      },
      {
        id: "help.settings",
        group: "Help",
        title: m.command_settings(),
        shortcut: commandKeys("app.settings"),
        run: () => { setSettingsOpen(true); },
      },
      {
        id: "view.toggleReaderMode",
        group: "View",
        title: m.command_toggle_reader_mode(),
        shortcut: commandKeys("view.toggleReaderMode"),
        run: () => state.setReaderMode((v) => !v),
      },
      {
        id: "navigate.workspaceSymbols",
        group: "Workspace",
        title: m.command_workspace_symbols(),
        shortcut: commandKeys("nav.workspaceSymbols"),
        run: () => {
          setWorkspaceSymbolPaletteVisible(true);
        },
      },
      // Language switcher — reads from the i18n package's locale list so
      // adding a new locale to `packages/i18n` automatically surfaces it
      // here. Each entry sets the locale via the Solid adapter, which
      // persists to localStorage and forces re-render of all JSX that
      // tracks the locale signal.
      ...i18nLocales.map<Command>((loc) => ({
        id: `language.${loc}`,
        group: "Language",
        title:
          loc === "en"
            ? m.command_language_en()
            : loc === "pt-BR"
              ? m.command_language_pt_br()
              : m.command_language_es(),
        run: () => switchLocale(loc),
      })),
    ];
  });

  // ── Ephemeral scratch documents ──────────────────────────────────────────
  // A scratch is an IN-MEMORY buffer — no file on disk, no sidebar folder. It's a
  // tab on the SCRATCH_ROOT_ID sentinel (never in rootPaths), so the loader,
  // autosave, and watcher all naturally no-op for it. Markdown/AsciiDoc content
  // lives in the tab's editor buffer (persisted across tab switches by the tab
  // store); an Excalidraw scene lives here in `scratchScenes`, fed by the frame's
  // ephemeral mode. Disk is touched only on an explicit save-as (close/quit).
  const scratchScenes = new Map<string, ExcalidrawSceneData>();
  // Neither the scenes nor what is saved of a draft is a signal; this tells the
  // copy of the unsaved text (unsaved-back.ts).
  const [draftsVersion, setDraftsVersion] = createSignal(0);
  const draftsChanged = () => setDraftsVersion((value) => value + 1);
  function setScratchScene(path: string, scene: ExcalidrawSceneData): void {
    scratchScenes.set(path, scene);
    draftsChanged();
  }
  /** What a file got of each draft whose tab is still open: its text, or what
   *  `drawingOf` tells. */
  const savedDrafts = new Map<string, string>();
  function forgetDraft(path: string): void {
    scratchScenes.delete(path);
    savedDrafts.delete(path);
  }
  /** What a new drawing starts from. Its file has these settings too, unless the
   *  canvas tells others. */
  const newDrawing = (): ExcalidrawSceneData => ({ appState: { gridSize: null, viewBackgroundColor: "#ffffff" }, elements: [], files: {} });

  /** What was drawn in each drawing when a file the app does not show got it. */
  const keptDrawings = new Map<string, string>();
  /** What the canvas tells about where the person looks and what is selected. */
  const DRAWING_VIEW = new Set([
    "scrollX", "scrollY", "zoom", "width", "height", "offsetTop", "offsetLeft",
    "selectedElementIds", "previousSelectedElementIds", "hoveredElementIds", "selectedGroupIds",
    "editingGroupId", "selectedLinearElement", "selectionElement", "cursorButton",
  ]);
  /** What a drawing holds, as its file gets it: the background and the grid too.
   *  Not the view, which changes when its tab is left. */
  const drawingOf = (tab: TabState) => {
    const scene = fileKind(tab.fileName) === "excalidraw" ? scratchScenes.get(tab.filePath) : undefined;
    const canvas = Object.entries(scene?.appState ?? {}).filter(([name]) => !DRAWING_VIEW.has(name)).sort(([a], [b]) => (a < b ? -1 : 1));
    return scene && JSON.stringify([scene.elements ?? [], Object.keys(scene.files ?? {}), canvas]);
  };

  function handleNewScratch(kind: ScratchKind): void {
    const entry = makeScratchEntry(kind);
    // Mirror handleNewTab: snapshot the active tab, open the new one, then drive
    // the pane state directly (the sentinel root has no loader to do it for us).
    tabStore().snapshotActiveTab();
    tabStore().openTab(entry, SCRATCH_ROOT_ID);
    state.setSelectedFile(entry);
    state.setSelectedRootId(SCRATCH_ROOT_ID);
    state.setHtml("");
    state.setFrontmatter(null);
    state.setEditorContent("");
    state.setSavedContent("");
    if (kind === "excalidraw") {
      setScratchScene(entry.path, newDrawing());
    } else {
      state.setEditorMode("edit");
    }
  }

  /** Persist a scratch's content to a user-chosen path, and open the file so
   *  editing continues on it, in `pane`, where the draft was: the keyboard
   *  reaches a draft of the pane that is not the active one (MRK-151). Returns
   *  false, and the caller keeps the draft, when the user cancels the dialog, the
   *  write fails, which a toast tells, or the saved file does not open. A file the
   *  app does not show is "kept": a toast tells where the text is (MRK-273). */
  async function saveScratchAs(content: string, defaultName: string, draft: SavedDraft): Promise<boolean | "kept"> {
    const { pane, tab } = draft;
    const work = drawingOf(tab) ?? content;
    const dest = await saveTextAs(saveAsDeps, content, defaultName);
    if (!dest) return false;
    // At once: the file opens before the draft closes, and the page can end there.
    savedDrafts.set(tab.filePath, work);
    draftsChanged();
    state.noteDraftSaved(tab, dest); // the chat messages that wait with the draft follow it
    try {
      const paneIndex = state.paneManager.panes().indexOf(pane);
      if (paneIndex >= 0) {
        state.paneManager.setActivePane(paneIndex);
        // Opening the folder selects it in the active pane: publish it first.
        flush();
      }
      const opened = await openFileByAbsolutePath(dest, draft);
      if (typeof opened === "boolean") return opened;
      const told = opened === "type" ? m.draft_saved_type_not_shown : m.draft_saved_hidden;
      showToast({ title: told({ path: dest }), duration: 8000 });
      return "kept";
    } catch (e) {
      console.error("open saved scratch failed:", e);
      return false;
    }
  }

  /** Save-as of a scratch tab of `pane`, which closes when its text is on disk. */
  async function saveScratchAndClose(pane: PaneStore, tab: TabState): Promise<void> {
    const drawn = drawingOf(tab);
    // The searches follow the draft before its file is on the screen, to keep the
    // current result, and go back to it when it stays open.
    let searchesBack: ReturnType<typeof state.followDocument> = () => {};
    await saveDraft({
      panes: () => state.paneManager.panes(),
      textOf: (owner, draft) => scratchContent(draft, owner),
      saveAs: (text, defaultName) => saveScratchAs(text, defaultName, {
        pane,
        tab,
        onOpening: (tabId) => { searchesBack = state.followDocument(tab.id, tabId); },
        onBack: () => searchesBack(true),
      }),
      keep: ({ filePath }, text) => {
        if (drawn !== undefined) {
          keptDrawings.set(filePath, drawn);
          return;
        }
        // The split may have closed: the draft is in the other pane then.
        for (const copy of openCopiesWhere(state.paneManager.panes(), (other) => other.filePath === filePath)) {
          if (copy.pane.tabs.activeTabId() === copy.tab.id) copy.pane.setSavedContent(text);
          else copy.pane.tabs.updateTabContent(copy.tab.id, { savedContent: text });
        }
      },
      close: (owner, draft) => {
        forgetDraft(draft.filePath);
        owner.tabs.closeTab(draft.id); // raw close — content is already saved, no prompt
      },
    }, pane, tab);
    flush();
    if (state.paneManager.panes().some((owner) => owner.tabs.getTab(tab.id))) searchesBack();
  }

  /** Serialize the current content of a scratch tab of `pane` for save-as. */
  function scratchContent(tab: TabState, pane: PaneStore): string {
    if (fileKind(tab.fileName) === "excalidraw") {
      const scene = scratchScenes.get(tab.filePath);
      if (!scene) return EMPTY_EXCALIDRAW_SCENE;
      // With what else is in it: a drawing that came back has the fields of its file.
      const blank = JSON.parse(sceneToFile(newDrawing()));
      return sceneIntoFile(JSON.stringify({ ...blank, ...scene, appState: { ...blank.appState, ...scene.appState } }), scene);
    }
    return tab.id === pane.tabs.activeTabId() ? pane.editorContent() : tab.editorContent;
  }

  /** Save the active document. Scratch docs (no path) trigger a save-as (pick a
   *  location); on success the real file opens and the scratch tab is dropped.
   *  Normal files go through the usual save path (autosave also covers them).
   *  Shared by ⌘S and the command palette's Save command. */
  function saveActiveDocument(): void {
    // A drawing has no text buffer to save: only the change on its way.
    const drawing = activeExcalidrawAbsPath();
    if (drawing) {
      void drawingFiles.saveFile(drawing);
      return;
    }
    const tab = tabStore().getActiveTab();
    if (tab && (tab.rootId === SCRATCH_ROOT_ID || isScratchPath(tab.filePath))) {
      void saveScratchAndClose(state.paneManager.activePane(), tab);
      return;
    }
    void folder.handleEditorSave();
  }

  /** Whether Save has something to do now (MRK-73): the same target the key
   *  answers to, with something to write — the change of a drawing, a scratch
   *  document that can pick a place, or an edit of a file whose buffer speaks
   *  for it. Off otherwise, as the key is mute then. */
  const canSaveActiveDocument = createMemo(() => {
    const pane = state.paneManager.activePane();
    const tab = pane.tabs.getActiveTab();
    if (!tab) return false;
    if (fileKind(tab.fileName) === "excalidraw") return true;
    if (tab.rootId === SCRATCH_ROOT_ID || isScratchPath(tab.filePath)) return true;
    const entry = pane.selectedFile();
    if (!entry?.path || entry.path !== tab.filePath || tab.needsLoad) return false;
    return pane.editorContent() !== pane.savedContent();
  });
  createEffect(
    () => ({
      items: exportMenuItem(),
      enabled: canSaveActiveDocument(),
      text: (useLocale(), m.command_save()),
    }),
    ({ items, enabled, text }) => {
      items?.saveItem.setEnabled(enabled).catch((e) => console.error("Failed to change the app menu:", e));
      items?.saveItem.setText(text).catch((e) => console.error("Failed to change the app menu:", e));
    },
  );

  /** The button, the key and the command: opens the second pane with the document of
   *  the pane in use (MRK-207), or closes it. The document it was showing comes to
   *  pane 1 when that one shows none (MRK-277). False when there is nothing to do. */
  function toggleSplit(): boolean {
    const [left, right] = state.paneManager.panes();
    const isOpen = (rootId: string) => rootPaths().has(rootId);
    if (!right) {
      if (rootPaths().size === 0) return false;
      const source = state.paneManager.activePane();
      const tab = source.tabs.getActiveTab();
      const entry = source.selectedFile();
      const rootId = source.selectedRootId();
      // A draft has no file, an empty tab has nothing to show, and a tab that was not
      // read yet has no place of its own: with those the new pane stays empty.
      const openable = tab !== undefined && entry?.kind === "file" && !!rootId
        && !tab.needsLoad && tab.filePath === entry.path
        && tab.rootId !== SCRATCH_ROOT_ID && !isScratchPath(entry.path);
      // What was typed shows there too: it is saved first, as when its tab is left. A
      // file that cannot be saved opens with the text of the disk, and its pane says so.
      // What is typed while the disk answers is saved as well; a text that was
      // refused is not tried again.
      const saveTyped = async () => {
        let tried: string | undefined;
        while (source.tabs.activeTabId() === tab!.id && source.editorContent() !== source.savedContent()
          && source.editorContent() !== tried) {
          tried = source.editorContent();
          await autosave({ pane: source, tabId: tab!.id }).catch(() => {});
        }
      };
      const saved = openable ? saveTyped() : Promise.resolve();
      const pane = state.paneManager.splitFromActive();
      if (openable && pane) {
        const mode = source.editorMode();
        const place = source.tabs.placeOf(tab!.id);
        void saved.then(async () => {
          // A disk can be slow: meanwhile the person closed the pane, or chose a file for it.
          if (!state.paneManager.panes().includes(pane) || pane.tabs.getActiveTab()) return;
          await tabActions.openFile(entry!, rootId!, false, true, pane);
          const copy = pane.tabs.getActiveTab();
          if (copy?.filePath !== entry!.path || copy.rootId !== rootId) return;
          pane.setEditorMode(mode);
          pane.tabs.updateTabContent(copy.id, place);
        });
      }
      return true;
    }
    // With no folder, only a second pane with a document is on the screen (MRK-276).
    if (rootPaths().size === 0 && !holdsDocument(right)) return false;
    // A tab that was not read yet shows its file only when its folder is open. What
    // counts in pane 1 is what it shows: a draft can be behind an empty tab.
    const shows = (tab?: TabState) => !!tab?.filePath && (!tab.needsLoad || isOpen(tab.rootId));
    const shown = shows(left!.tabs.getActiveTab()) ? undefined
      : [right.tabs.getActiveTab(), ...right.tabs.tabs()].find(shows);
    const ofShown = (tab: TabState) => tab.rootId === shown?.rootId && tab.filePath === shown.filePath;
    const text = openCopiesWhere([right], (tab) => tab.id === shown?.id)[0]?.text;
    state.paneManager.collapseRightPane();
    flush();
    // Pane 1 may already have a tab of that file, with another text.
    const copies = openCopiesWhere([left!], ofShown);
    const moved = (copies.find((copy) => copy.text === text) ?? copies[0])?.tab ?? left!.tabs.tabs().find(ofShown);
    if (moved) void handleActivateTab(moved.id, 0);
    return true;
  }

  /** Creates an empty tab (shows the empty state) in the pane at `paneIndex`,
   *  which becomes the active one. The "+" of a tab bar passes its own pane;
   *  the keyboard shortcut omits it and uses the active pane (MRK-74). */
  function handleNewTab(paneIndex: number = state.paneManager.activePaneIndex()) {
    const pane = state.paneManager.panes()[paneIndex];
    if (!pane) return;
    // The activation is only published after this turn: everything below
    // writes to `pane`, never through the active pane.
    state.paneManager.setActivePane(paneIndex);
    const rootId = pane.selectedRootId() ?? "";
    // Snapshot current tab, then clear state for the empty tab
    pane.tabs.snapshotActiveTab();

    // Create a minimal empty tab
    const emptyEntry: import("@markdraw/core/types.ts").FSEntry = {
      name: "New Tab",
      kind: "file",
      path: "",
    };
    pane.tabs.openTab(emptyEntry, rootId);

    pane.setSelectedFile(null);
    pane.setHtml("");
    pane.setFrontmatter(null);
    pane.setEditorContent("");
    pane.setSavedContent("");
    pane.setEditorMode("preview");
  }

  /** Shows a tab of the pane at `paneIndex` and makes that pane the active
   *  one. The tab bar passes its own pane (MRK-74: tab ids are unique only
   *  within a pane, so the active pane may hold a tab with the same id); the
   *  shortcuts and the navigation omit it and use the active pane. */
  function handleActivateTab(tabId: string, paneIndex: number = state.paneManager.activePaneIndex()) {
    const pane = state.paneManager.panes()[paneIndex];
    if (!pane?.tabs.getTab(tabId)) return;
    state.paneManager.setActivePane(paneIndex);
    return tabActions.activateTab(pane, tabId);
  }

  /** Closes one tab of the pane at `paneIndex`. The tab bar passes its own
   *  pane (MRK-137: a middle-click runs before that pane is active, and tab
   *  ids are unique only within a pane); the keyboard, the native menu and
   *  the palette omit it and close in the active pane. */
  async function handleCloseTab(tabId: string, paneIndex: number = state.paneManager.activePaneIndex()) {
    const pane = state.paneManager.panes()[paneIndex];
    if (!pane) return;
    const tab = pane.tabs.getTab(tabId);
    if (!tab) return;

    const isScratch = tab.rootId === SCRATCH_ROOT_ID || isScratchPath(tab.filePath);

    if (isScratch) {
      // In-memory scratch: offer to save (save-as) before dropping it.
      if (paneScratchHasContent(pane, tab)) {
        const choice = await confirmThree(draftQuestion(tab.fileName));
        if (choice === "cancel") return; // keep the tab open
        if (choice === "confirm") {
          // Closes it too, unless the dialog was cancelled or the draft changed.
          await saveScratchAndClose(pane, tab);
          return;
        }
        // "deny" (discard) falls through to close
      }
      // MRK-134: the pane above was captured BEFORE the awaits — the layout
      // may have changed while the prompt/save-as dialogs were up (a split
      // collapsed, panes merged; the class MRK-131 F1 fixed for the bulk
      // close). Close only while the captured pane is still in the live pane
      // list AND still holds this tab for the same file
      // (capturedPaneStillHoldsTab); otherwise close nothing and keep the
      // scene — the user repeats the gesture and nothing is lost.
      if (!capturedPaneStillHoldsTab(state.paneManager.panes(), pane, tabId, tab.filePath)) {
        return;
      }
      forgetDraft(tab.filePath);
    } else {
      // MRK-134: a file tab goes through the SHARED single-close gesture —
      // runUnsavedTabsClose with the one-tab snapshot (the bulk close's
      // wiring, close-unsaved-tabs.ts runPaneTabsCloseGesture). A clean tab
      // closes at once with no prompt, as today; a dirty one gets the
      // MRK-131 dialog (Save and close / Discard / Cancel) instead of the
      // old Discard-only confirm(), and the gesture's origin-pane + layout
      // check covers the stale-pane close of the capture-before-await code
      // (a layout change during the prompt closes nothing). The reopen
      // history keeps the closed tab, as closeTabs does today.
      runUnsavedTabsClose(pane, [tabId]);
      return;
    }

    tabActions.closeTabs(pane, [tabId]);
  }

  // ── MRK-131: unsaved tabs on the tab bar's bulk close ─────────────────
  // Close Others / Close to the Right / Close All used to call the tab store
  // directly and drop dirty tabs without asking: a tab is dirty for a second
  // after the last key, and for as long as the disk refuses its text or has the
  // one of somebody else. They now go through
  // runUnsavedTabsClose: the gesture snapshots the tab ids the action closes
  // in that pane at the gesture start and — when any of them is unsaved —
  // asks with the MRK-108 dialog. The save rules are the SHARED ones
  // (close-unsaved-tabs.ts, extracted from folder.ts), not a copy.

  /** A scratch tab of `pane` holding content worth keeping (buffer or
   *  scene), read in that pane: it is not always the active one. A text that
   *  a file already has, as it is, is not (MRK-273). */
  function paneScratchHasContent(pane: PaneStore, tab: TabState): boolean {
    const saved = tab.id === pane.tabs.activeTabId() ? pane.savedContent() : tab.savedContent;
    if (saved !== "" && scratchContent(tab, pane) === saved) return false;
    return scratchHasContent(pane, tab, scratchSceneHasContent);
  }

  /** MRK-131 F2: an Excalidraw scratch whose DRAWN scene is content — the
   *  record (editorContent/savedContent) stays clean while the user draws,
   *  so the unsaved scan needs this on top of the buffer comparison:
   *  a scene-only scratch alone triggers the prompt, Discard closes it (and
   *  drops its scene, as the single Close does), Save and close leaves it
   *  open. */
  function scratchSceneHasContent(tab: TabState): boolean {
    return fileKind(tab.fileName) === "excalidraw"
      && (scratchScenes.get(tab.filePath)?.elements?.length ?? 0) > 0
      && drawingOf(tab) !== keptDrawings.get(tab.filePath);
  }

  tellUnsaved(() => {
    // The scene of a drawing that is a draft is no signal.
    draftsVersion();
    return leaving.isUnsaved();
  });

  /** Snapshots `tabIds` (the ids the bulk action closes in `pane`) and runs
   *  the shared pane-close gesture (close-unsaved-tabs.ts
   *  runPaneTabsCloseGesture). MRK-131 round 2: the gesture is scoped to the
   *  ORIGIN pane (object identity) and the ids it holds at the start — tab
   *  ids are unique only within a pane, so a same-id tab in another pane is
   *  never touched — and a layout change during the gesture (split, collapse,
   *  merge) closes nothing: after the prompt every tab stays as it is, after
   *  a write the files already written stay written. Every bulk close feeds
   *  the reopen history (MRK-208). */
  function runUnsavedTabsClose(pane: PaneStore, tabIds: readonly string[]): void {
    void runPaneTabsCloseGesture({
      panes: () => state.paneManager.panes(),
      originPane: pane,
      tabIds,
      rootPathOf: (tab) =>
        tab.rootId === SCRATCH_ROOT_ID || isScratchPath(tab.filePath)
          ? undefined
          : folder.rootPathOf(tab.rootId),
      rootNameOf: folder.getPathName,
      isDestinationless: (tab) => tab.rootId === SCRATCH_ROOT_ID || isScratchPath(tab.filePath),
      scratchHasContent: paneScratchHasContent,
      extraUnsaved: scratchSceneHasContent,
      onScratchClosed: (tab) => { forgetDraft(tab.filePath); },
      disk: folder.documentDisk,
      confirm: confirmUnsavedTabsClose,
      reportSaveFailure: (error, tab) => {
        // The tab whose write failed stays open; name the file so the user
        // knows what to retry (the workspace gesture toasts the same way).
        console.error("Failed to save before closing tabs:", error);
        tellCloseFailure(m.tab_close_unsaved_save_failed({ name: tab.fileName }), error, tab);
      },
    });
  }

  function handleTabBarCloseOthers(tabId: string, paneIndex: number): void {
    const pane = state.paneManager.panes()[paneIndex];
    if (!pane) return;
    runUnsavedTabsClose(
      pane,
      pane.tabs.tabs().filter((tab) => tab.id !== tabId).map((tab) => tab.id),
    );
  }

  function handleTabBarCloseToRight(tabId: string, paneIndex: number): void {
    const pane = state.paneManager.panes()[paneIndex];
    if (!pane) return;
    const tabs = pane.tabs.tabs();
    const index = tabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) return;
    runUnsavedTabsClose(pane, tabs.slice(index + 1).map((tab) => tab.id));
  }

  function handleTabBarCloseAll(paneIndex: number): void {
    const pane = state.paneManager.panes()[paneIndex];
    if (!pane) return;
    runUnsavedTabsClose(pane, pane.tabs.tabs().map((tab) => tab.id));
  }

  // Keyboard shortcuts for tabs
  onSettled(() => {
    function handleKeyDown(e: KeyboardEvent) {
      // MRK-131 slice 2: no app shortcut runs behind a confirmation dialog
      // (the dialog's own keys — Esc, Enter, Tab — belong to the dialog).
      // Without this gate a split/tab/palette command issued while the
      // unsaved-close prompt is open changes the panes the gesture then
      // acts on (the reachability F1/F3 of review 3 removed).
      if (!appShortcutAllowed()) return;
      const isMac = navigator.platform.startsWith("Mac");
      const platform: "mac" | "other" = isMac ? "mac" : "other";
      // With a viewer on the screen it keeps the keyboard; commands that are
      // not on the answers list do nothing.
      const viewerHolds = viewerOnScreen();

      // Inline AI-diff review keys are CONTEXTUAL: they take precedence only
      // while a diff is pending (so ⌘N still means "new file" otherwise).
      // ⌘Y keep nearest · ⌘N undo nearest · ⌘↵ keep all.
      {
        const diffApi = activeEditorApi();
        const diffMod = isMac ? e.metaKey : e.ctrlKey;
        const diffKey = e.key === "Enter" || e.key === "y" || e.key === "Y" || e.key === "n" || e.key === "N";
        if (diffApi?.hasPendingDiffs() && diffMod && diffKey && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          if (!viewerHolds) {
            if (e.key === "Enter") diffApi.keepAllDiffs();
            else if (e.key === "y" || e.key === "Y") diffApi.keepNearestDiff();
            else diffApi.undoNearestDiff();
          }
          return;
        }
      }

      // Open exactly one overlay at a time. Each shortcut closes the siblings
      // before toggling its own — otherwise two palettes can stack on screen.
      function openOnly(target: "quick" | "command" | "symbol" | "wsymbol" | "find" | "help") {
        if (target !== "quick") setQuickOpenVisible(false);
        if (target !== "command") setCommandPaletteVisible(false);
        if (target !== "symbol") setSymbolPaletteVisible(false);
        if (target !== "wsymbol") setWorkspaceSymbolPaletteVisible(false);
        if (target !== "find") setFindInFilesVisible(false);
        if (target !== "help") setShortcutsHelpVisible(false);
        switch (target) {
          case "quick":
            setQuickOpenVisible((v) => !v);
            break;
          case "command": {
            const open = !commandPaletteVisible();
            // Captured before the palette's input takes the focus.
            if (open) commandPaletteSelection.remember(document.activeElement);
            setCommandPaletteVisible(open);
            break;
          }
          case "symbol":
            setSymbolPaletteVisible((v) => !v);
            break;
          case "wsymbol":
            setWorkspaceSymbolPaletteVisible((v) => !v);
            break;
          case "find":
            setFindInFilesVisible((v) => !v);
            break;
          case "help":
            setShortcutsHelpVisible((v) => !v);
            break;
        }
      }

      function cycleTab(prev: boolean) {
        const tabs = tabStore().tabs();
        const activeId = tabStore().activeTabId();
        if (tabs.length < 2 || !activeId) return;
        const i = tabs.findIndex((t) => t.id === activeId);
        const nextIdx = prev ? (i - 1 + tabs.length) % tabs.length : (i + 1) % tabs.length;
        void handleActivateTab(tabs[nextIdx]!.id);
      }

      // Action per catalog shortcut id. A single dispatcher below matches the
      // event against each shortcut's EFFECTIVE keys (user override or default),
      // so all of these are user-remappable from Settings → Keybindings.
      const keyCommands: Record<string, (e: KeyboardEvent) => void> = {
        "tab.close": (ev) => {
          const activeTab = tabStore().activeTabId();
          if (activeTab) {
            ev.preventDefault();
            handleCloseTab(activeTab);
          }
        },
        "tab.new": (ev) => {
          ev.preventDefault();
          handleNewTab();
        },
        "tab.reopen": (ev) => {
          ev.preventDefault();
          const reopened = tabStore().reopenClosedTab();
          if (reopened?.isPinned) state.handleFileKept(reopened.rootId, reopened.filePath);
        },
        "tab.next": (ev) => {
          ev.preventDefault();
          cycleTab(false);
        },
        "tab.prev": (ev) => {
          ev.preventDefault();
          cycleTab(true);
        },
        "nav.quickOpen": (ev) => {
          // preventDefault even on an empty workspace so the webview's native
          // print dialog (Ctrl+P) never leaks through.
          ev.preventDefault();
          openOnly("quick");
        },
        "nav.commandPalette": (ev) => {
          ev.preventDefault();
          openOnly("command");
        },
        "nav.goToSymbol": (ev) => {
          ev.preventDefault();
          openOnly("symbol");
        },
        "nav.workspaceSymbols": (ev) => {
          ev.preventDefault();
          openOnly("wsymbol");
        },
        "nav.findInFiles": (ev) => {
          ev.preventDefault();
          openOnly("find");
        },
        "help.shortcuts": (ev) => {
          ev.preventDefault();
          openOnly("help");
        },
        "view.splitEditor": (ev) => {
          if (toggleSplit()) ev.preventDefault();
        },
        "view.focusFirstPane": (ev) => {
          if (state.paneManager.panes().length < 2) return;
          ev.preventDefault();
          focusPane(state.paneManager, 0);
        },
        "view.focusSecondPane": (ev) => {
          if (state.paneManager.panes().length < 2) return;
          ev.preventDefault();
          focusPane(state.paneManager, 1);
        },
        "view.toggleReaderMode": (ev) => {
          ev.preventDefault();
          state.setReaderMode((v) => !v);
        },
        "ai.openChat": (ev) => {
          // ⌘L fronts the chat and, like ⌘I (and Ctrl+L in other editors),
          // brings a live selection along: the editor's only when the keystroke
          // comes from the editor, since CodeMirror keeps its last range after
          // blur and ⌘L is also the everyday "open chat" key. Pressed from
          // inside the chat it only refocuses the composer, so repeating it
          // there doesn't attach a lingering selection again.
          ev.preventDefault();
          const origin = selectionShortcutOrigin(ev.target);
          if (origin.chatOnly) {
            state.focusAiComposer();
            return;
          }
          void attachSelectionToChat({ editor: origin.editor }).then(() => state.focusAiComposer());
        },
        "ai.inlineAction": (ev) => {
          // ⌘I attaches the current selection to the chat as a chip, using the
          // same origin rule as ⌘L: a stale CodeMirror range only counts when
          // the keystroke came from the editor. No-op without a selection.
          ev.preventDefault();
          const origin = selectionShortcutOrigin(ev.target);
          if (origin.chatOnly) return;
          void attachSelectionToChat({ editor: origin.editor }).then((attached) => {
            if (attached) state.focusAiComposer();
          });
        },
        "app.settings": (ev) => {
          ev.preventDefault();
          setSettingsOpen(true);
        },
        "file.save": (ev) => {
          ev.preventDefault();
          saveActiveDocument();
        },
      };

      // Single configurable dispatch, with the keys the person chose.
      const shortcut = findShortcut(e, platform, (id) => id in keyCommands);
      if (shortcut) {
        // With the viewer on screen, what does not answer is swallowed whole:
        // the web view does not do its own thing with the key.
        if (viewerHolds && !ANSWERS_BEHIND_THE_VIEWER.has(shortcut.id)) e.preventDefault();
        else keyCommands[shortcut.id]!(e);
        return;
      }

      // ── Shortcuts NOT in the catalog (not user-remappable) ──────────────────
      const mod = isMac ? e.metaKey : e.ctrlKey;
      // Cmd/Ctrl+N: new file; Cmd/Ctrl+Shift+N: new folder (inline in the tree).
      if (mod && (e.key === "n" || e.key === "N")) {
        e.preventDefault();
        if (viewerHolds || rootPaths().size === 0) return;
        startInlineCreate(e.shiftKey ? "folder" : "file");
        return;
      }
      // Ctrl+F: behind a viewer the find stays shut (previewFindMine); the key
      // is the app's, so the web view does not answer with its own search.
      if (mod && !e.shiftKey && !e.altKey && (e.key === "f" || e.key === "F") && viewerHolds) {
        e.preventDefault();
        return;
      }
      // F11: Reader/Zen fallback (the catalog binding ⌘. is handled above). F11
      // is hijacked by macOS Mission Control, so ⌘. is the primary chord.
      if (e.key === "F11" && !mod && !e.shiftKey) {
        e.preventDefault();
        if (!viewerHolds) state.setReaderMode((v) => !v);
        return;
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  });

  /** The bars follow every pane: the draft may be in the one not in use. */
  const hasTabStrip = createMemo(() => rootPaths().size > 0 || tabStore().tabs().length > 0
    || state.paneManager.panes().some(holdsDocument));

  const customWindowFrame = usesCustomWindowFrame(navigator.platform);

  return (
    <ChatAddressGuard value={aiSecrets.hide}>
      {customWindowFrame && (
        <WindowControls minimize={windowCaps().minimize} maximize={windowCaps().maximize} />
      )}
      <AppShell
      expansion={fileTreeExpansion}
      state={state}
      hasRoot={rootPaths().size > 0}
      aiProviderLabel={aiProviderLabel()}
      aiModelGroups={aiModelGroups()}
      aiCurrentModel={aiCurrentModel()}
      aiContextLimit={aiContextLimit()}
      aiDisplayText={displayAi}
      aiSlashCommands={aiSlashCommands()}
      // Freshness without a file watcher: opening the "/" popover re-runs the
      // loader (the open transition itself debounces; latest-wins guard above).
      onAiSlashMenuOpen={reloadAiCommands}
      aiSkills={skillsView()}
      onAiSkillsMenuOpen={refreshDiscoveredSkills}
      onSelectAiModel={selectAiModel}
      onOpenSettings={() => setSettingsOpen(true)}
      onSave={() => saveActiveDocument()}
      canSave={canSaveActiveDocument()}
      settingsOpen={settingsOpen()}
      settingsSectionRequest={settingsSectionRequest()}
      onSettingsSectionShown={() => setSettingsSectionRequest(undefined)}
      onSettingsClose={() => setSettingsOpen(false)}
      aiProviders={aiProviders()}
      aiMaskedApiKeys={maskedApiKeys()}
      aiSelectedModel={getStoredAiModel()}
      aiAllModels={aiModelGroupsAll()}
      aiHiddenModels={hiddenModels()}
      refreshableProviders={refreshableProviderIds()}
      modelCacheInfo={modelCacheInfo()}
      onToggleModel={toggleHiddenModel}
      indexingTier={indexingTier()}
      onIndexingTierChange={(t) => {
        // Gate "Complete" on an embedding provider being connected.
        const next = t === "full" && !embeddingCapable() ? "lite" : t;
        setIndexingTier(next);
        setStoredIndexingTier(next);
      }}
      aiEmbeddingModelGroups={embeddingModelGroups()}
      aiEmbeddingSelectedModel={embeddingSelectedModel()}
      onSelectAiEmbeddingModel={selectEmbeddingModel}
      aiEmbeddingCapable={embeddingCapable()}
      aiReasoning={aiReasoning()}
      aiReasoningLevels={aiReasoningLevels()}
      onAiReasoningChange={(v) => {
        // The picker hands back a plain string; accept it only if the active
        // model actually offers it (else fall back to "default" — model decides).
        const next: AIReasoningEffort = (aiReasoningLevels() as readonly string[]).includes(v)
          ? (v as AIReasoningEffort)
          : "default";
        setAiReasoning(next);
        setStoredAiReasoning(next);
      }}
      aiApproval={
        <AiToolApproval
          mcpRequest={mcpApprovals.current()}
          onMcpDecide={mcpApprovals.decide}
          toolRequest={state.aiApprovals.pendingFor(state.aiSessions.activeId())}
        />
      }
      aiStreaming={aiStreaming()}
      onAiStreamingChange={(v) => {
        setAiStreaming(v);
        setStoredAiStreaming(v);
      }}
      onListModels={listAiModels}
      onSaveAiProvider={saveAiProvider}
      onSaveCustomProvider={saveCustomProvider}
      onConnectProvider={connectProvider}
      onRemoveProvider={removeProvider}
      onRefreshModels={refreshModels}
      mcpServers={mcpServersView()}
      mcpServerMaskSecrets={mcpServerMaskSecrets()}
      onSetMcpServerMaskSecrets={updateMcpServerMaskSecrets}
      skills={skillsView()}
      onSaveMcpServer={saveMcpServer}
      onRemoveMcpServer={removeMcpServer}
      onToggleMcpServer={toggleMcpServer}
      onAuthorizeMcpServer={authorizeMcpServerById}
      onApproveMcpServer={approveDiscoveredMcp}
      onDenyMcpServer={denyDiscoveredMcp}
      onRevokeMcpServer={revokeDiscoveredMcp}
      importOpenCodeMcps={importOpenCode()}
      onImportOpenCodeMcpsChange={toggleImportOpenCode}
      showRecentHistory={true}
      showEditorTabs={hasTabStrip()}
      showNavButtons={hasTabStrip()}
      showToolbar={hasTabStrip()}
      showSidebar={state.sidebarVisible() && rootPaths().size > 0}
      showWindowControls={customWindowFrame}
      showCloseBehaviorToggle={true}
      showTrayIcon={state.showTrayIcon()}
      onShowTrayIconChange={state.handleShowTrayIconChange}
      toolbarFilePath={
        isScratchPath(state.selectedFile()?.path)
          ? (state.selectedFile()?.name ?? null)
          : (state.selectedFile()?.path ?? null)
      }
      toolbarRootName={state.documentRootName()}
      windowFrameToolbar={true}
      onWindowDragStart={handleWindowDragStart}
      onWindowTitleDoubleClick={handleWindowTitleDoubleClick}
      onCheckForUpdates={() => checkForAppUpdates(false)}
      onReleaseNotes={() => { void openReleaseNotes(); }}
      tabStore={tabStore()}
      onActivateTab={handleActivateTab}
      onCloseTab={handleCloseTab}
      onCloseOthers={handleTabBarCloseOthers}
      onCloseToRight={handleTabBarCloseToRight}
      onCloseAll={handleTabBarCloseAll}
      onNewTab={handleNewTab}
      onMoveTab={tabActions.moveTab}
      onToggleSplit={toggleSplit}
      // An image, a PDF and a drawing have no text that this could bring back.
      onReload={hasTextBuffer(state.paneManager.activePane().selectedFile()?.name ?? "") ? () => { void reloadActiveDocument(); } : undefined}
      quickOpenOpen={quickOpenVisible()}
      quickOpenRecents={quickOpenRecents()}
      onQuickOpenSelect={handleQuickOpenSelect}
      onQuickOpenClose={() => setQuickOpenVisible(false)}
      shortcutsHelpOpen={shortcutsHelpVisible()}
      onShortcutsHelpOpen={() => setShortcutsHelpVisible(true)}
      onShortcutsHelpClose={() => setShortcutsHelpVisible(false)}
      aboutOpen={aboutOpen()}
      aboutVersion={appVersion()}
      // MRK-89: build-time short SHA (undefined without git metadata — the
      // About surfaces hide the commit row then).
      aboutCommit={import.meta.env.__MARKDRAW_BUILD_COMMIT__}
      onAboutOpen={() => setAboutOpen(true)}
      onAboutClose={() => setAboutOpen(false)}
      commandPaletteOpen={commandPaletteVisible()}
      commandCatalog={commandCatalog()}
      onCommandPaletteClose={() => setCommandPaletteVisible(false)}
      symbolPaletteOpen={symbolPaletteVisible()}
      onSymbolPaletteClose={() => setSymbolPaletteVisible(false)}
      workspaceSymbolPaletteOpen={workspaceSymbolPaletteVisible()}
      workspaceSymbols={workspaceSymbols()}
      onWorkspaceSymbolPaletteClose={() => setWorkspaceSymbolPaletteVisible(false)}
      findInFilesOpen={findInFilesVisible()}
      findInFilesSearch={(rootId, query, opts) =>
        findInFiles(rootId, query, { caseSensitive: opts.caseSensitive })
      }
      onFindInFilesClose={() => setFindInFilesVisible(false)}
      onCloseRoot={(rootId) => folder.requestCloseRoot(rootId)}
      onCloseAllWorkspaces={() => folder.requestCloseAllRoots()}
      onCopyPath={folder.handleCopyPath}
      onRevealInFileManager={folder.handleRevealInFileManager}
      onGoBack={navigation.handleGoBack}
      onGoForward={navigation.handleGoForward}
      onLoadFile={handleLoadFileWithTab}
      onOpenInNewTab={handleOpenInNewTab}
      onAddFileMention={addFileMention}
      onDoubleClickFile={handleOpenInNewTab}
      onNavigate={navigation.handleNavigate}
      onOpenInDefaultApp={(request) => { void openInDefaultApp.open(request); }}
      onOpenReplyLink={navigation.handleReplyLink}
      onUnresolvedFragment={(_id, source?: FragmentSource) => {
        if (source) void handleUnresolvedFragment(source);
      }}
      onOpenExternal={(url) => openUrl(url)}
      onOpenFolder={folder.handleOpenFolder}
      onOpenRecentFile={handleOpenRecentFile}
      onOpenRecentFolder={handleOpenRecentFolder}
      onRename={drawings.rename}
      onCreate={handleCreate}
      onMove={drawings.move}
      onCopy={(entry, targetDirRel, rootId, targetRootId) => {
        void folder.handleCopy(entry, targetDirRel, rootId, targetRootId);
      }}
      onDelete={async (entry, rootId) => {
        const confirmed = await confirm({
          title: entry.kind === "directory" ? m.tree_delete_folder_title() : m.tree_delete_file_title(),
          description: m.tree_delete_description({ name: entry.name }),
          confirmLabel: m.tree_move_to_trash(),
        });
        if (confirmed) {
          // When it did not happen, the tabs stay: `onTrashed` closes them.
          await drawings.delete(entry, rootId).catch((error: unknown) => {
            console.error("Failed to move to the Trash:", error);
          });
        }
      }}
      resolveImageSrc={resolveImageSrc}
      resolveMediaSrc={resolveMediaSrc}
      resolveFileSrc={resolveFileSrc}
      resolveFileBlob={resolveFileBlob}
      htmlPreviewHost={htmlPreviewHost}
      renderExcalidraw={(file, rootId, events) => {
        // Scratch (in-memory): no disk file. The frame runs in ephemeral mode —
        // seeded from and reporting back to the host-held scene. `file.path` (the
        // scratch:// sentinel) is the scene's key.
        if (rootId === SCRATCH_ROOT_ID || isScratchPath(file.path)) {
          return (
            <ExcalidrawFrame
              filePath={file.path}
              ephemeral
              initialScene={scratchScenes.get(file.path)}
              onScene={(scene) => setScratchScene(file.path, scene)}
              onFrameApi={drawingCanvases.add}
            />
          );
        }
        // The path is read from the open roots, which change every time a folder
        // opens or closes. The memo keeps those changes from building the frame
        // again: only another path (or none) does.
        const filePath = createMemo(() => absoluteWorkspacePath(rootId, file.path));
        return (
          <Show when={filePath()}>
            {(path) => (
              <ExcalidrawFrame
                filePath={path()}
                suppressSave={suppressedExcalidrawSaves().has(path())}
                reloadToken={excalidrawReloadTokens().get(path()) ?? 0}
                onFrameApi={drawingCanvases.add}
                onSaveError={handleExcalidrawSaveError}
                onEdit={events.onEdit}
                onOpened={events.onOpened}
                onOpenFailed={events.onOpenFailed}
              />
            )}
          </Show>
        );
      }}
      onToggleShowHiddenEntries={(includeHiddenEntries) => folder.refreshAllRoots({ includeHiddenEntries, told: true })}
      onToggleRespectGitignore={(respectGitignore) => folder.refreshAllRoots({ respectGitignore, told: true })}
      onOpenUnreadFolder={(rootId, path) => folder.openUnreadFolder(rootId, path)}
      onCollapseOnDemand={(rootId, path) => folder.collapseOnDemand(rootId, path)}
      onReorderRoots={(newOrder) => state.reorderRoots(newOrder)}
    />
    <UpdateAvailableDialog
      onOpenExternal={(url) => openUrl(url)}
      open={!!useUpdate()}
      version={useUpdate()?.version ?? ""}
      currentVersion={useUpdate()?.currentVersion ?? ""}
      notes={useUpdate()?.notes}
      downloadProgress={useDownloadProgress()}
      onDismiss={dismissUpdate}
      onInstall={() => {
        const update = useUpdate();
        if (!update) return;
        void leaving.update((beforeInstall) => update.install({ beforeInstall }));
      }}
    />
    {/* Capture-to-Figma button hidden for now (per request).
        Restore: {import.meta.env.DEV && <FigmaCaptureButton />} + its import. */}
    {/* AI edits (app__propose_edit) apply optimistically and are reviewed via a
        Cursor-style inline diff in the editor — Keep/Undo per region (⌘Y/⌘N) or
        Keep all (⌘↵). No modal here anymore. */}
    </ChatAddressGuard>
  );
}
