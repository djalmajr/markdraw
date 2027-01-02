import { For, Match, Show, Switch, createEffect, createMemo, createSignal, createUniqueId, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";
import IconX from "~icons/lucide/x";
import IconSearch from "~icons/lucide/search";
import IconTrash from "~icons/lucide/trash-2";
import IconCheck from "~icons/lucide/check";
import IconArrowLeft from "~icons/lucide/arrow-left";
import IconChevronRight from "~icons/lucide/chevron-right";
import IconPlus from "~icons/lucide/plus";
import IconSparkles from "~icons/lucide/sparkles";
import IconPlug from "~icons/lucide/plug";
import IconBookOpen from "~icons/lucide/book-open";
import IconLayers from "~icons/lucide/layers";
import IconPencil from "~icons/lucide/pencil";
import IconPalette from "~icons/lucide/palette";
import IconKeyboard from "~icons/lucide/keyboard";
import IconRotate from "~icons/lucide/rotate-ccw";
import IconRefreshCw from "~icons/lucide/refresh-cw";
import IconInfo from "~icons/lucide/info";
import * as m from "@markdraw/i18n";
import { useLocale } from "@markdraw/i18n/solid";
import {
  SHORTCUTS,
  detectPlatform,
  groupShortcuts,
  type Platform,
  type ShortcutDescriptor,
} from "@markdraw/core/keyboard-shortcuts.ts";
import {
  clearKeybinding,
  deadKeybinding,
  formatBinding,
  getStoredKeybindings,
  keybindingConflicts,
  keyToken,
  resetStoredKeybinding,
  setStoredKeybinding,
  type KeybindingConflict,
  type KeybindingOverride,
} from "@markdraw/core/keybindings.ts";
import { FontFamilies, FontSizes } from "@markdraw/core/font-prefs.ts";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { Button } from "./ui/button.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select.tsx";
import { Field, FieldDescription, FieldLabel } from "@ui-sdk/solid/field";
import { Radio, RadioGroup } from "@ui-sdk/solid/radio";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs";
import {
  Switch as ToggleSwitch,
  SwitchControl,
  SwitchThumb,
} from "./ui/switch.tsx";
import { GROUP_TITLE_KEYS } from "./shortcuts-help.tsx";
import { createDialogReturn } from "./palette-focus.tsx";
import { keybindingsChanged, keysInForce } from "./palette-keys.tsx";
import {
  ModelPicker,
  modelCacheFreshnessLabel,
  modelRefreshLabel,
  type ModelCacheStatus,
} from "./model-picker.tsx";
import { confirm } from "./confirm-dialog.tsx";
import { showToast } from "./ui/toast.tsx";
import { skillDescriptionPlainText } from "../lib/plain-description.ts";

const messages = m as unknown as Record<string, () => string>;
const SETTINGS_LABEL_FALLBACKS: Record<string, string> = {
  settings_skills_slash_commands: "Slash commands",
  settings_skills_sources: "Sources",
};
const label = (key: string): string => messages[key]?.() ?? SETTINGS_LABEL_FALLBACKS[key] ?? key;

/** Short git SHA of the built commit, injected at build time by the desktop
 *  vite config (`define` on `import.meta.env.__MARKDRAW_BUILD_COMMIT__`, see
 *  apps/desktop/vite.config.ts). `undefined` when the build tree had no git
 *  metadata — callers hide the commit row then (MRK-89). */
function injectedBuildCommit(): string | undefined {
  const sha = import.meta.env.__MARKDRAW_BUILD_COMMIT__;
  return typeof sha === "string" && sha.length > 0 ? sha : undefined;
}

type TrayLocation = "mac" | "windows" | "linux";

/** The OS name for the tray location, mirroring the platform checks used by
 *  the desktop window-frame and tray-icon helpers. */
export function trayLocationFor(platform: string): TrayLocation {
  if (detectPlatform(platform) === "mac") return "mac";
  if (platform.startsWith("Win")) return "windows";
  return "linux";
}

const TRAY_LABEL_KEYS: Record<TrayLocation, string> = {
  mac: "settings_window_tray_macos",
  windows: "settings_window_tray_windows",
  linux: "settings_window_tray_linux",
};

function traySettingKeys(platform: string): { label: string; description: string } {
  const location = trayLocationFor(platform);
  return {
    label: TRAY_LABEL_KEYS[location],
    description:
      location === "mac"
        ? "settings_window_tray_description_macos"
        : "settings_window_tray_description_other",
  };
}

export type SettingsSection =
  | "ai"
  | "mcp"
  | "skills"
  | "indexing"
  | "editor"
  | "appearance"
  | "keybindings"
  | "about";

export type McpTransport = "stdio" | "http";

export interface SettingsMcpServer {
  args?: string[];
  command?: string;
  connected: boolean;
  enabled: boolean;
  error?: string;
  id: string;
  name?: string;
  /** OAuth-gated HTTP server with no usable stored tokens — the card shows an
   *  "Authorize" button that runs the interactive flow. */
  requiresAuth?: boolean;
  toolCount: number;
  tools?: string[];
  transport: McpTransport;
  url?: string;
  /** HTTP custom headers (config refs, never resolved secrets) — pre-fills the
   *  edit form so a header can be reviewed or changed. */
  headers?: Record<string, string>;
  /** Set when this server was auto-discovered from another tool's config
   *  (Claude/Codex/OpenCode). Such cards are read-only (no edit/remove/toggle)
   *  and show a source badge. */
  discovered?: { tools: string[]; scope: string };
  /** A discovered server awaiting the user's approval to connect. */
  pendingApproval?: boolean;
  /** The recorded answer for a discovered server (global and project alike):
   *  "pending" waits, "denied" was refused, "allowed" may connect. */
  decision?: "pending" | "allowed" | "denied";
}

export interface SettingsSkill {
  id: string;
  name: string;
  description?: string;
  slashCommands?: string[];
  scope: "global" | "project";
  sources: Array<{
    tool: "claude" | "codex" | "opencode";
    scope: "global" | "project";
    path: string;
    active: boolean;
  }>;
}

export interface SaveMcpServerInput {
  id: string;
  name?: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  /** HTTP transport only: custom headers (e.g. an Authorization token). */
  headers?: Record<string, string>;
  enabled: boolean;
  /** The form added a server: an id that exists is refused, not replaced. */
  isNew?: boolean;
}

/** What `onSaveMcpServer` rejects with when it wrote nothing because a new
 *  server has the id of one that exists. */
export const MCP_ID_TAKEN = "id-taken";

export type IndexingTier = "off" | "lite" | "full";

export type SettingsAiConnectMode = "api-key" | "cli-subscription";

export interface SettingsAiProvider {
  id: string;
  name: string;
  /** Known model ids for the provider (may be empty until loaded). */
  models: string[];
  kind?: string;
  /** CLI subscription providers probe the local binary instead of an API key. */
  connectMode?: SettingsAiConnectMode;
  /** Connect-catalog grouping: providers sharing this render as one card (e.g.
   *  the Anthropic API + Claude subscription, both "Claude"). */
  connectGroup?: string;
  /** The live model list can be re-fetched (openai-compatible + baseURL). */
  fetchable?: boolean;
}

export interface SettingsDialogProps {
  open: boolean;
  onClose: () => void;
  initialSection?: SettingsSection;
  /** A request to show a section once, also while the dialog is open. */
  sectionRequest?: { section: SettingsSection };
  /** The page of `sectionRequest` is on the screen: the host forgets it. */
  onSectionShown?: () => void;
  /** AI provider catalog (built-ins + user config). */
  aiProviders: SettingsAiProvider[];
  /** Masked preview (prefix…suffix) of each provider's stored key, by provider
   *  id — shown as the connect input's placeholder so a set key doesn't look
   *  empty. Never the full secret. */
  maskedApiKeys?: Record<string, string>;
  /** Currently selected model id "provider/model", or null. */
  selectedModel: string | null;
  /** All configured models grouped by provider — drives "Manage models". */
  allModels?: Array<{
    id: string;
    name: string;
    origin?: "subscription" | "api";
    models: Array<{ value: string; label: string }>;
  }>;
  /** Model refs currently hidden from the chat picker. */
  hiddenModels?: string[];
  /** Toggle a model's visibility in the chat picker. */
  onToggleModel?: (ref: string) => void;
  indexingTier: IndexingTier;
  onTierChange: (tier: IndexingTier) => void;
  /** Embedding-capable providers/models for the Complete-tier picker. */
  embeddingModelGroups?: Array<{ id: string; name: string; models: Array<{ value: string; label: string }> }>;
  embeddingSelectedModel?: string | null;
  onSelectEmbeddingModel?: (ref: string) => void;
  /** Whether the Complete tier can be enabled (≥1 embedding provider connected). */
  embeddingCapable?: boolean;
  /** Fetch the live model list for a provider using the given key. */
  onListModels: (providerId: string, apiKey: string) => Promise<string[]>;
  /** Persist key (keychain) + selected model (ai-prefs/ai.json). */
  onSaveProvider: (opts: {
    providerId: string;
    apiKey: string;
    modelId: string;
  }) => Promise<void> | void;
  /** Add a custom OpenAI-compatible provider (id/name/baseURL/key/models). */
  onSaveCustomProvider?: (input: {
    id: string;
    name: string;
    baseURL: string;
    apiKey: string;
    models: Array<{ id: string; name: string }>;
  }) => Promise<void> | void;
  /** Connect a built-in provider (store key + register its models). */
  onConnectProvider?: (input: { providerId: string; apiKey: string }) => Promise<void> | void;
  /** Disconnect a provider group — receives EVERY provider id behind the merged
   *  base name (e.g. "OpenCode Go" → ["opencode-go", "opencode-go-chat"]). */
  onRemoveProvider?: (ids: string[]) => void | Promise<void>;
  /** Refresh the listed providers' model lists through the shared orchestrator. */
  onRefreshModels?: (providerIds: string[]) => void | Promise<void>;
  /** Connected providers with a working model source (gates the refresh icon). */
  refreshableProviders?: string[];
  /** Per-provider cache timestamps for the refresh tooltip. */
  modelCacheInfo?: Record<string, ModelCacheStatus>;
  appVersion?: string;
  platform?: Platform;
  /** Configured MCP servers with live connection/tool status. */
  mcpServers?: SettingsMcpServer[];
  /** Auto-discovered agent skills from Claude/Codex/OpenCode. Read-only. */
  skills?: SettingsSkill[];
  /** Persist (add or update) an MCP server. */
  onSaveMcpServer?: (server: SaveMcpServerInput) => void | Promise<void>;
  /** Remove an MCP server by id. */
  onRemoveMcpServer?: (id: string) => void | Promise<void>;
  /** Enable/disable an MCP server. */
  onToggleMcpServer?: (id: string, enabled: boolean) => void | Promise<void>;
  /** Run the interactive OAuth flow for an OAuth-gated server (opens the browser). */
  onAuthorizeMcpServer?: (id: string) => void | Promise<void>;
  /** Approve a discovered server so it may connect (spawns it). */
  onApproveMcpServer?: (id: string) => void | Promise<void>;
  /** Refuse a discovered server (records "don't allow"; starts nothing). */
  onDenyMcpServer?: (id: string) => void | Promise<void>;
  /** Take back an allowance for a discovered server (disconnects it). */
  onRevokeMcpServer?: (id: string) => void | Promise<void>;
  /** Whether to import MCP servers from the OpenCode CLI's config. */
  importOpenCodeMcps?: boolean;
  onImportOpenCodeMcpsChange?: (enabled: boolean) => void;
  /** Mask secrets in the Markdraw MCP server's output (defaults to true). */
  mcpServerMaskSecrets?: boolean;
  /** Persist the Markdraw MCP server's secret-masking setting. */
  onSetMcpServerMaskSecrets?: (value: boolean) => Promise<void>;
  /** Streaming-responses beta toggle (real incremental deltas). */
  aiStreaming?: boolean;
  onAiStreamingChange?: (enabled: boolean) => void;
  /** Current theme ("system" | "light" | "dark") + change handler — drives the
   *  Appearance section's theme picker (moved here from the toolbar menu). */
  themeMode?: string;
  onThemeChange?: (mode: string) => void;
  /** Preview document font (family + size) — Appearance section. Already applied
   *  app-wide via the font-prefs store; Settings just exposes the controls. */
  fontFamily?: string;
  fontSize?: number;
  onFontPrefsChange?: (partial: { fontFamily?: string; fontSize?: number }) => void;
  /** Desktop-only: whether the OS tray icon is shown. When either this or
   *  the handler is omitted (browser extension) the Window group is hidden. */
  showTrayIcon?: boolean;
  onShowTrayIconChange?: (enabled: boolean) => void;
  /** Editor preferences (Editor section) — mirror the editor toolbar toggles so
   *  they're discoverable/configurable from Settings too. */
  wrapText?: boolean;
  onWrapTextChange?: (enabled: boolean) => void;
  showLineNumbers?: boolean;
  onLineNumbersChange?: (enabled: boolean) => void;
  showInvisibles?: boolean;
  onShowInvisiblesChange?: (enabled: boolean) => void;
  syncScroll?: boolean;
  onSyncScrollChange?: (enabled: boolean) => void;
  indentMode?: "spaces" | "tabs";
  onIndentModeChange?: (mode: "spaces" | "tabs") => void;
  indentSize?: number;
  onIndentSizeChange?: (size: number) => void;
  /** Open the release-notes page (GitHub Releases) from Settings → About. */
  onShowReleaseNotes?: () => void;
  /** Open an external URL in the user's browser — used by the About section's
   *  privacy-policy link (the full policy lives on the marketing site). */
  onOpenExternal?: (url: string) => void;
}

const THEME_MODES = ["system", "light", "dark"] as const;

/** Canonical privacy policy. The full text is a single source of truth on the
 *  marketing site; the About section shows a short guarantee + this link rather
 *  than duplicating (and risking divergence from) the site copy. */
const PRIVACY_POLICY_URL = "https://markdraw.app/privacy";

const NAV: ReadonlyArray<{ id: SettingsSection; key: string; icon: () => JSX.Element }> = [
  { id: "ai", key: "settings_nav_ai", icon: () => <IconSparkles width={15} height={15} /> },
  { id: "mcp", key: "settings_nav_mcp", icon: () => <IconPlug width={15} height={15} /> },
  { id: "skills", key: "settings_nav_skills", icon: () => <IconBookOpen width={15} height={15} /> },
  { id: "indexing", key: "settings_nav_indexing", icon: () => <IconLayers width={15} height={15} /> },
  { id: "editor", key: "settings_nav_editor", icon: () => <IconPencil width={15} height={15} /> },
  { id: "appearance", key: "settings_nav_appearance", icon: () => <IconPalette width={15} height={15} /> },
  { id: "keybindings", key: "settings_nav_keybindings", icon: () => <IconKeyboard width={15} height={15} /> },
  { id: "about", key: "settings_nav_about", icon: () => <IconInfo width={15} height={15} /> },
];

function navLabel(key: string): string {
  if (key === "settings_nav_skills") return m.settings_nav_skills();
  return label(key);
}

/** MRK-86: the last visited Settings section, remembered across opens in the
 *  app's existing preference mechanism — a `markdraw-*` localStorage key, the
 *  same shape the `*-prefs` modules in packages/core use (the dialog is the
 *  key's only reader and writer, so it owns the key inline). */
const LAST_SECTION_KEY = "markdraw-settings-last-section";

const SECTION_IDS: readonly string[] = NAV.map((item) => item.id);

/** A stored value that is not a known section id (corrupt, renamed or an
 *  older app's value) falls back to the first section — the same state as a
 *  first-ever open. */
export function parseStoredSettingsSection(
  raw: string | null | undefined,
): SettingsSection {
  return raw !== null && raw !== undefined && SECTION_IDS.includes(raw)
    ? (raw as SettingsSection)
    : "ai";
}

function getStoredSettingsSection(): SettingsSection {
  try {
    return parseStoredSettingsSection(localStorage.getItem(LAST_SECTION_KEY));
  } catch {
    // Storage unavailable (SSR, blocked storage) — behave like a first open.
    return "ai";
  }
}

function setStoredSettingsSection(section: SettingsSection): void {
  try {
    localStorage.setItem(LAST_SECTION_KEY, section);
  } catch {
    // Storage unavailable — the section still works for this open.
  }
}

/** Discreet, informational breadcrumb shown ABOVE an AI sub-page's title — the
 *  ancestor trail that led here (e.g. "Manage models › Connect provider"), so
 *  you can see where you are. Plain text, not clickable: the back button (and
 *  the title below it) own the navigation. */
function SettingsBreadcrumb(props: { segments: string[] }): JSX.Element {
  return (
    <nav class="settings-breadcrumb" aria-label={(useLocale(), label("settings_breadcrumb"))}>
      <For each={props.segments}>
        {(seg, i) => (
          <>
            <Show when={i() > 0}>
              <IconChevronRight width={11} height={11} class="settings-breadcrumb-sep" aria-hidden="true" />
            </Show>
            <span class="settings-breadcrumb-item">{seg}</span>
          </>
        )}
      </For>
    </nav>
  );
}

export function SettingsDialog(props: SettingsDialogProps): JSX.Element {
  // MRK-86: reopen on the last visited section. An explicit `initialSection`
  // still wins (callers that force a section keep doing so); with none, the
  // stored section — or "ai" on a first open or a corrupt stored value.
  const [section, setSection] = createSignal<SettingsSection>(
    props.initialSection ?? getStoredSettingsSection(),
  );
  // A section request (the pending-servers notice) shows its page at once,
  // even while the dialog is already open. It is not stored: the next plain
  // open goes to the last section the person visited.
  createEffect(
    () => props.sectionRequest,
    (request) => {
      if (!request) return;
      setSection(request.section);
      props.onSectionShown?.();
    },
  );
  const returnFocus = createDialogReturn(() => props.open);
  const ids = createUniqueId();
  // MRK-89: the build commit for the About section (constant per build).
  const buildCommit = injectedBuildCommit();
  const trayKeys = () => traySettingKeys(
    typeof navigator === "undefined" ? "" : navigator.platform,
  );

  return (
    <AlertDialog open={props.open} onOpenChange={(o) => !o && props.onClose()}>
      <AlertDialogContent finalFocus={returnFocus} class="flex h-[540px] max-h-[90vh] min-h-0 w-full max-w-[720px] flex-col gap-0 overflow-hidden p-0 shadow-none sm:rounded-[2px]">
        <button
          type="button"
          aria-label={(useLocale(), label("about_close"))}
          class="absolute right-3 top-1.5 inline-flex h-6 w-6 items-center justify-center rounded-[2px] text-muted-foreground ring-inset hover:bg-accent hover:text-foreground focus:outline-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={props.onClose}
        >
          <IconX width={14} height={14} />
        </button>
        <div class="border-b px-4 py-2">
          <AlertDialogTitle class="text-sm font-semibold">
            {(useLocale(), label("settings_title"))}
          </AlertDialogTitle>
          <AlertDialogDescription class="sr-only">
            {(useLocale(), label("settings_title"))}
          </AlertDialogDescription>
        </div>
        <Tabs
          class="flex min-h-0 flex-1"
          orientation="vertical"
          value={section()}
          onValueChange={(value) => {
            const next = parseStoredSettingsSection(value);
            setSection(next);
            // MRK-86: remember the choice so the next open lands here.
            setStoredSettingsSection(next);
          }}
        >
          <TabsList class="settings-nav" aria-label={(useLocale(), label("settings_title"))}>
            <For each={NAV}>
              {(item) => (
                <TabsTab
                  value={item.id}
                  class={["settings-nav-item", { "settings-nav-item-active": section() === item.id }]}
                >
                  {item.icon()}
                  <span>{(useLocale(), navLabel(item.key))}</span>
                </TabsTab>
              )}
            </For>
          </TabsList>
          <TabsPanel value={section()} class="settings-content">
            <Switch>
              <Match when={section() === "ai"}>
                <AiSection {...props} />
              </Match>
              <Match when={section() === "mcp"}>
                <McpSection {...props} />
              </Match>
              <Match when={section() === "skills"}>
                <SkillsSection {...props} />
              </Match>
              <Match when={section() === "indexing"}>
                <IndexingSection {...props} />
              </Match>
              <Match when={section() === "keybindings"}>
                {/* Same detected-platform fallback as ShortcutsHelp/CommandPalette —
                    a hardcoded "mac" default rendered ⌘ glyphs on Windows. */}
                <KeybindingsSection
                  platform={
                    props.platform ??
                    detectPlatform(typeof navigator === "undefined" ? "" : navigator.platform)
                  }
                />
              </Match>
              <Match when={section() === "about"}>
                <div class="settings-prose">
                  <p class="font-semibold">Markdraw{props.appVersion ? ` v${props.appVersion}` : ""}</p>
                  {/* MRK-89: the build commit, when the build injected one.
                      No SHA (source archive, git missing) → no row at all. */}
                  <Show when={buildCommit}>
                    <p class="text-xs text-muted-foreground">
                      {(useLocale(), label("about_commit_label"))}:{" "}
                      <code class="font-mono">{buildCommit}</code>
                    </p>
                  </Show>
                  <p>{(useLocale(), label("about_tagline"))}</p>
                  {/* Privacy lives here rather than in its own tab: a short
                      guarantee plus a link to the canonical policy on the site. */}
                  <p style={{ "margin-top": "8px" }}>
                    {(useLocale(), label("settings_privacy_body"))}
                  </p>
                  <div class="settings-row" style={{ gap: "6px", "margin-top": "8px" }}>
                    <Show when={props.onOpenExternal}>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => props.onOpenExternal?.(PRIVACY_POLICY_URL)}
                      >
                        {(useLocale(), label("settings_privacy_policy_link"))}
                      </Button>
                    </Show>
                    <Show when={props.onShowReleaseNotes}>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => props.onShowReleaseNotes?.()}
                      >
                        {(useLocale(), label("menu_release_notes"))}
                      </Button>
                    </Show>
                  </div>
                </div>
              </Match>
              <Match when={section() === "editor"}>
                <h3 class="settings-h3">{(useLocale(), label("settings_nav_editor"))}</h3>
                <div class="settings-fields">
                  <For
                    each={[
                      { key: "settings_editor_wrap_text", value: props.wrapText ?? true, onChange: props.onWrapTextChange },
                      { key: "settings_editor_line_numbers", value: props.showLineNumbers ?? true, onChange: props.onLineNumbersChange },
                      { key: "settings_editor_invisibles", value: props.showInvisibles ?? false, onChange: props.onShowInvisiblesChange },
                      { key: "settings_editor_sync_scroll", value: props.syncScroll ?? true, onChange: props.onSyncScrollChange },
                    ]}
                  >
                    {(row) => (
                      <div class="settings-row">
                        <label id={`${ids}-${row.key}`} class="settings-label">{(useLocale(), label(row.key))}</label>
                        <ToggleSwitch checked={row.value} onChange={(c) => row.onChange?.(c)} aria-labelledby={`${ids}-${row.key}`}>
                          <SwitchControl size="sm"><SwitchThumb size="sm" /></SwitchControl>
                        </ToggleSwitch>
                      </div>
                    )}
                  </For>
                  <div class="settings-row">
                    <label id={`${ids}-indent-mode`} class="settings-label">{(useLocale(), label("settings_editor_indent_mode"))}</label>
                    <Select<string>
                      value={props.indentMode ?? "spaces"}
                      onChange={(value) => value && props.onIndentModeChange?.(value as "spaces" | "tabs")}
                      options={["spaces", "tabs"]}
                      itemComponent={(itemProps) => (
                        <SelectItem item={itemProps.item}>
                          {(useLocale(), label(`settings_editor_indent_${itemProps.item.rawValue}`))}
                        </SelectItem>
                      )}
                    >
                      <SelectTrigger aria-labelledby={`${ids}-indent-mode`} class="h-6 w-36">
                        <SelectValue<string>>
                          {(state) => (useLocale(), label(`settings_editor_indent_${state.selectedOption()}`))}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent />
                    </Select>
                  </div>
                  <div class="settings-row">
                    <label id={`${ids}-indent-size`} class="settings-label">{(useLocale(), label("settings_editor_indent_size"))}</label>
                    <Select<number>
                      value={props.indentSize ?? 2}
                      onChange={(value) => value != null && props.onIndentSizeChange?.(value)}
                      options={[2, 4]}
                      itemComponent={(itemProps) => (
                        <SelectItem item={itemProps.item}>{itemProps.item.rawValue}</SelectItem>
                      )}
                    >
                      <SelectTrigger aria-labelledby={`${ids}-indent-size`} class="h-6 w-36">
                        <SelectValue<number>>{(state) => state.selectedOption()}</SelectValue>
                      </SelectTrigger>
                      <SelectContent />
                    </Select>
                  </div>
                </div>
              </Match>
              <Match when={section() === "appearance"}>
                <h3 class="settings-h3">{(useLocale(), label("settings_nav_appearance"))}</h3>
                <div class="settings-fields">
                  <div class="settings-row">
                    <label id={`${ids}-theme`} class="settings-label">{(useLocale(), label("menu_theme"))}</label>
                    <Select<string>
                      value={props.themeMode ?? "system"}
                      onChange={(value) => value && props.onThemeChange?.(value)}
                      options={[...THEME_MODES]}
                      itemComponent={(itemProps) => (
                        <SelectItem item={itemProps.item}>
                          {(useLocale(), label(`menu_theme_${itemProps.item.rawValue}`))}
                        </SelectItem>
                      )}
                    >
                      <SelectTrigger aria-labelledby={`${ids}-theme`} class="h-6 w-36">
                        <SelectValue<string>>
                          {(state) => (useLocale(), label(`menu_theme_${state.selectedOption()}`))}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent />
                    </Select>
                  </div>
                  {/* Document font (family + size) — applies to the rendered
                      preview; already wired into the font-prefs store. */}
                  <div class="settings-row">
                    <label id={`${ids}-font-family`} class="settings-label">{(useLocale(), label("settings_appearance_font_family"))}</label>
                    <Select<string>
                      value={props.fontFamily ?? "sans-serif"}
                      onChange={(value) => value && props.onFontPrefsChange?.({ fontFamily: value })}
                      options={FontFamilies.map((f) => f.id)}
                      itemComponent={(itemProps) => (
                        <SelectItem item={itemProps.item}>
                          {FontFamilies.find((f) => f.id === itemProps.item.rawValue)?.label ?? itemProps.item.rawValue}
                        </SelectItem>
                      )}
                    >
                      <SelectTrigger aria-labelledby={`${ids}-font-family`} class="h-6 w-36">
                        <SelectValue<string>>
                          {(state) => FontFamilies.find((f) => f.id === state.selectedOption())?.label ?? state.selectedOption()}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent />
                    </Select>
                  </div>
                  <div class="settings-row">
                    <label id={`${ids}-font-size`} class="settings-label">{(useLocale(), label("settings_appearance_font_size"))}</label>
                    <Select<number>
                      value={props.fontSize ?? 15}
                      onChange={(value) => value != null && props.onFontPrefsChange?.({ fontSize: value })}
                      options={[...FontSizes]}
                      itemComponent={(itemProps) => (
                        <SelectItem item={itemProps.item}>{itemProps.item.rawValue}px</SelectItem>
                      )}
                    >
                      <SelectTrigger aria-labelledby={`${ids}-font-size`} class="h-6 w-36">
                        <SelectValue<number>>{(state) => `${state.selectedOption()}px`}</SelectValue>
                      </SelectTrigger>
                      <SelectContent />
                    </Select>
                  </div>
                </div>
                <Show when={props.showTrayIcon !== undefined && props.onShowTrayIconChange}>
                  <div class="settings-section" style={{ "margin-top": "12px" }}>
                    <h4 class="settings-h3">{(useLocale(), label("settings_window_title"))}</h4>
                    <Field class="settings-row">
                      <div class="min-w-0">
                        <FieldLabel class="settings-label">
                          {(useLocale(), label(trayKeys().label))}
                        </FieldLabel>
                        <FieldDescription class="text-[11px] leading-snug text-muted-foreground">
                          {(useLocale(), label(trayKeys().description))}
                        </FieldDescription>
                      </div>
                      <ToggleSwitch
                        checked={props.showTrayIcon!}
                        onChange={(enabled) => props.onShowTrayIconChange?.(enabled)}
                      >
                        <SwitchControl size="sm"><SwitchThumb size="sm" /></SwitchControl>
                      </ToggleSwitch>
                    </Field>
                  </div>
                </Show>
              </Match>
            </Switch>
          </TabsPanel>
        </Tabs>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function AiSection(props: SettingsDialogProps): JSX.Element {
  const ids = createUniqueId();
  const initialProvider = props.selectedModel?.split("/")[0] ?? props.aiProviders[0]?.id ?? "";
  const initialModel = props.selectedModel?.split("/").slice(1).join("/") ?? "";
  const [providerId, setProviderId] = createSignal(initialProvider);
  const [apiKey, setApiKey] = createSignal("");
  const [models, setModels] = createSignal<string[]>(
    props.aiProviders.find((p) => p.id === initialProvider)?.models ?? [],
  );
  const [modelId, setModelId] = createSignal(initialModel);
  // Which async action is in flight, so its spinner shows on ONLY the clicked
  // button (the API "Continue" and CLI "Use subscription" share this sub-page).
  const [loadingAction, setLoadingAction] = createSignal<"api" | "cli" | "models" | null>(null);
  const [saved, setSaved] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [modelQuery, setModelQuery] = createSignal("");

  // ── Manage models (OpenCode pattern: search + provider header w/ a group
  //    toggle + per-model toggles) ────────────────────────────────────────────
  const hiddenSet = createMemo(() => new Set(props.hiddenModels ?? []));
  const filteredGroups = createMemo(() => {
    const q = modelQuery().trim().toLowerCase();
    const groups = q
      ? (props.allModels ?? []).map((g) => ({
          ...g,
          models: g.models.filter(
            (mdl) => mdl.label.toLowerCase().includes(q) || g.name.toLowerCase().includes(q),
          ),
        }))
      : (props.allModels ?? []);
    return groups.filter((g) => g.models.length > 0);
  });
  /** Whether every model of a provider is currently visible (drives the group toggle). */
  const providerAllVisible = (group: { models: { value: string }[] }): boolean =>
    group.models.every((mdl) => !hiddenSet().has(mdl.value));
  /** Provider ids behind a merged group. Groups arrive keyed by base name (the
   *  app merges e.g. "OpenCode Go" + "OpenCode Go (chat)") so the id set is
   *  recovered from each model ref's "provider/model" prefix — the provider
   *  sub-page's remove action must disconnect every backing id, mirroring how
   *  connect set them. */
  const groupProviderIds = (group: { models: { value: string }[] }): string[] => [
    ...new Set(group.models.map((mdl) => mdl.value.slice(0, mdl.value.indexOf("/")))),
  ];
  /** Flip a whole provider: if all visible → hide all, else → show all. */
  function toggleProvider(group: { models: { value: string }[] }): void {
    const hidden = hiddenSet();
    const allVisible = group.models.every((mdl) => !hidden.has(mdl.value));
    for (const mdl of group.models) {
      const isHidden = hidden.has(mdl.value);
      if (allVisible ? !isHidden : isHidden) props.onToggleModel?.(mdl.value);
    }
  }

  // ── Custom provider form (OpenAI-compatible) ────────────────────────────────
  const [cpId, setCpId] = createSignal("");
  const [cpName, setCpName] = createSignal("");
  const [cpBaseURL, setCpBaseURL] = createSignal("");
  const [cpKey, setCpKey] = createSignal("");
  const [cpModels, setCpModels] = createSignal<{ id: string; name: string }[]>([{ id: "", name: "" }]);
  /** A message key, or the text of a failure: `label` returns a text as it is. */
  const [cpError, setCpError] = createSignal<string | null>(null);

  function setCpModel(i: number, field: "id" | "name", value: string): void {
    setCpModels((ms) => ms.map((mdl, idx) => (idx === i ? { ...mdl, [field]: value } : mdl)));
  }
  function resetCustom(): void {
    setCpId("");
    setCpName("");
    setCpBaseURL("");
    setCpKey("");
    setCpModels([{ id: "", name: "" }]);
    setCpError(null);
  }
  async function submitCustom(): Promise<void> {
    setCpError(null);
    if (!cpId().trim() || !cpBaseURL().trim()) {
      setCpError("settings_ai_custom_required");
      return;
    }
    try {
      await props.onSaveCustomProvider?.({
        id: cpId().trim(),
        name: cpName(),
        baseURL: cpBaseURL(),
        apiKey: cpKey(),
        models: cpModels().filter((mdl) => mdl.id.trim()),
      });
      resetCustom();
      setView({ kind: "manage" });
    } catch (e) {
      setCpError(e instanceof Error ? e.message : String(e));
    }
  }

  // ── View router: the main "manage" list, the provider "catalog", a
  //    per-provider connect sub-page, or the custom-provider form. ─────────────
  type AiView =
    | { kind: "manage" }
    | { kind: "catalog" }
    | { kind: "custom" }
    | { kind: "provider"; from: "catalog" | "manage"; ids: string[]; name: string };
  const [view, setView] = createSignal<AiView>({ kind: "manage" });
  const providerViewData = (): { from: "catalog" | "manage"; ids: string[]; name: string } | null => {
    const v = view();
    return v.kind === "provider" ? v : null;
  };

  /** Provider ids with at least one model in the (connected-only) Manage list —
   *  the dialog's notion of "connected", gating the destructive remove action. */
  const connectedProviderIds = createMemo<Set<string>>(() => {
    const ids = new Set<string>();
    for (const group of props.allModels ?? []) {
      for (const mdl of group.models) ids.add(mdl.value.slice(0, mdl.value.indexOf("/")));
    }
    return ids;
  });

  /** Providers for the Connect catalog, MERGED by base name (e.g. "OpenCode Go"
   *  + "OpenCode Go (chat)" → one row connecting both ids) and sorted
   *  alphabetically. Custom is rendered first, separately. */
  const catalogProviders = createMemo<{ name: string; ids: string[] }[]>(() => {
    const byBase = new Map<string, { name: string; ids: string[] }>();
    for (const p of props.aiProviders) {
      // Explicit connectGroup wins (e.g. "Claude" = Anthropic API + Claude
      // subscription); otherwise fall back to the name minus a "(chat)"-style
      // parenthetical so e.g. OpenCode Go's two entries still merge.
      const base = p.connectGroup ?? (p.name.replace(/\s*\([^)]*\)\s*$/, "").trim() || p.name);
      const existing = byBase.get(base);
      if (existing) existing.ids.push(p.id);
      else byBase.set(base, { name: base, ids: [p.id] });
    }
    return [...byBase.values()].sort((a, b) => a.name.localeCompare(b.name));
  });

  function enterProvider(
    group: { name: string; ids: string[] },
    from: "catalog" | "manage" = "catalog",
  ): void {
    setApiKey("");
    setError(null);
    setView({ kind: "provider", from, ids: group.ids, name: group.name });
  }
  async function connectIds(ids: string[], kind: "api" | "cli"): Promise<void> {
    if (ids.length === 0) return;
    setError(null);
    setLoadingAction(kind);
    try {
      // A mode may span several entries (e.g. OpenCode Go's two kinds); connect each.
      for (const id of ids) await props.onConnectProvider?.({ providerId: id, apiKey: apiKey() });
      setApiKey("");
      setView({ kind: "manage" });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingAction(null);
    }
  }
  /** Split the current connect group's ids by mode, so a group with both (the
   *  "Claude" card = Anthropic API + Claude subscription) shows both options. */
  const groupApiIds = (): string[] =>
    (providerViewData()?.ids ?? []).filter(
      (id) => (props.aiProviders.find((p) => p.id === id)?.connectMode ?? "api-key") !== "cli-subscription",
    );
  const groupCliIds = (): string[] =>
    (providerViewData()?.ids ?? []).filter(
      (id) => props.aiProviders.find((p) => p.id === id)?.connectMode === "cli-subscription",
    );
  /** Masked preview of the stored key for this group's API provider(s), if any —
   *  used as the connect input placeholder so a saved key doesn't look empty. */
  const groupMaskedKey = (): string | undefined => {
    for (const id of groupApiIds()) {
      const m = props.maskedApiKeys?.[id];
      if (m) return m;
    }
    return undefined;
  };
  /** Connected ids in the group with a real source — includes CLI providers. */
  const groupRefreshableIds = (): string[] =>
    (providerViewData()?.ids ?? []).filter(
      (id) =>
        (props.refreshableProviders ?? []).includes(id) && connectedProviderIds().has(id),
    );
  const headerRefreshIds = (group: { models: { value: string }[] }): string[] =>
    groupProviderIds(group).filter(
      (id) =>
        (props.refreshableProviders ?? []).includes(id) && connectedProviderIds().has(id),
    );
  const refreshKey = (ids: string[]): string => ids.join("+");
  const [refreshState, setRefreshState] = createSignal<
    Record<string, { busy: boolean; error: boolean }>
  >({});
  const stateFor = (key: string): { busy: boolean; error: boolean } =>
    refreshState()[key] ?? { busy: false, error: false };
  const refreshTooltip = (ids: string[]): string => {
    const stamps = ids
      .map((id) => props.modelCacheInfo?.[id]?.fetchedAt)
      .filter((at): at is string => !!at)
      .sort();
    return `${modelRefreshLabel("settings_ai_refresh_models")} · ${modelCacheFreshnessLabel(
      stamps.at(-1),
      useLocale(),
    )}`;
  };
  async function refreshGroupModels(ids: string[]): Promise<void> {
    const eligible = ids.filter(
      (id) =>
        (props.refreshableProviders ?? []).includes(id) && connectedProviderIds().has(id),
    );
    if (eligible.length === 0) return;
    const key = refreshKey(eligible);
    setRefreshState((cur) => ({ ...cur, [key]: { busy: true, error: false } }));
    try {
      await props.onRefreshModels?.(eligible);
      setRefreshState((cur) => ({ ...cur, [key]: { busy: false, error: false } }));
    } catch {
      // Fixed, short text only: an upstream error can carry a key or URL.
      setRefreshState((cur) => ({ ...cur, [key]: { busy: false, error: true } }));
    }
  }
  /** Subscription description keyed to THIS card's CLI (so the Codex card never
   *  mentions Claude Code, and vice versa). */
  const groupCliDescKey = (): string => {
    const kind = groupCliIds()
      .map((id) => props.aiProviders.find((p) => p.id === id)?.kind)
      .find(Boolean);
    if (kind === "codex-cli") return "settings_ai_connect_cli_desc_codex";
    if (kind === "grok-cli") return "settings_ai_connect_cli_desc_grok";
    if (kind === "antigravity-cli") return "settings_ai_connect_cli_desc_antigravity";
    return "settings_ai_connect_cli_desc_claude";
  };
  /** Destructive action on the provider sub-page: confirm, then disconnect
   *  every backing id and return to Manage models. Errors render in the same
   *  inline slot the connect flow uses. */
  async function removeCurrentProvider(): Promise<void> {
    const v = view();
    if (v.kind !== "provider") return;
    const ok = await confirm({
      title: label("settings_ai_disconnect"),
      description: label("settings_ai_disconnect_confirm"),
      variant: "destructive",
    });
    if (!ok) return;
    try {
      await props.onRemoveProvider?.(v.ids);
      setView({ kind: "manage" });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function selectProvider(id: string): void {
    setProviderId(id);
    setModels(props.aiProviders.find((p) => p.id === id)?.models ?? []);
    setModelId("");
    setSaved(false);
  }

  async function save(): Promise<void> {
    setError(null);
    try {
      await props.onSaveProvider({
        providerId: providerId(),
        apiKey: apiKey(),
        modelId: modelId(),
      });
      setSaved(true);
      setApiKey("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div class="settings-section">
      <Switch>
        {/* ── Connect provider: catalog of providers + Custom ── */}
        <Match when={view().kind === "catalog"}>
          <SettingsBreadcrumb segments={[(useLocale(), label("ai_manage_models"))]} />
          <div class="settings-subpage-header">
            <button
              type="button"
              class="settings-back"
              aria-label={(useLocale(), label("settings_ai_back"))}
              onClick={() => setView({ kind: "manage" })}
            >
              <IconArrowLeft width={14} height={14} />
            </button>
            <h3 class="settings-h3" style={{ margin: "0" }}>{(useLocale(), label("ai_connect_provider"))}</h3>
          </div>
          <div class="settings-catalog">
            <Show when={props.onSaveCustomProvider}>
              <button type="button" class="settings-catalog-row" onClick={() => setView({ kind: "custom" })}>
                <span class="settings-catalog-name">{(useLocale(), label("settings_ai_custom_provider"))}</span>
                <IconChevronRight width={14} height={14} class="settings-catalog-chevron" />
              </button>
            </Show>
            <For each={catalogProviders()}>
              {(group) => (
                <button type="button" class="settings-catalog-row" onClick={() => enterProvider(group)}>
                  <span class="settings-catalog-name">{group.name}</span>
                  <IconChevronRight width={14} height={14} class="settings-catalog-chevron" />
                </button>
              )}
            </For>
          </div>
        </Match>

        {/* ── Per-provider connect: API key or CLI subscription ── */}
        <Match when={view().kind === "provider"}>
          <SettingsBreadcrumb
            segments={
              providerViewData()?.from === "catalog"
                ? [(useLocale(), label("ai_manage_models")), (useLocale(), label("ai_connect_provider"))]
                : [(useLocale(), label("ai_manage_models"))]
            }
          />
          <div class="settings-subpage-header">
            <button
              type="button"
              class="settings-back"
              aria-label={(useLocale(), label("settings_ai_back"))}
              onClick={() => setView({ kind: providerViewData()?.from ?? "catalog" })}
            >
              <IconArrowLeft width={14} height={14} />
            </button>
            <h3 class="settings-h3" style={{ margin: "0" }}>
              {(useLocale(), label("settings_ai_connect"))} {providerViewData()?.name}
            </h3>
          </div>
          {/* API key — for any api-key provider in this group (e.g. Anthropic). */}
          <Show when={groupApiIds().length > 0}>
            <p class="settings-prose">{(useLocale(), label("settings_ai_connect_desc"))}</p>
            <label id={`${ids}-key`} class="settings-label">{(useLocale(), label("settings_ai_api_key"))}</label>
            {/* Saved key → masked placeholder (prefix…suffix) so it doesn't look
                empty; typing replaces it, leaving it blank keeps the stored key. */}
            <input
              type="password"
              autocomplete="off"
              class="settings-input ai-composer-input"
              aria-labelledby={`${ids}-key`}
              placeholder={groupMaskedKey() ?? "sk-…"}
              value={apiKey()}
              onInput={(e) => setApiKey(e.currentTarget.value)}
            />
            <div class="settings-row settings-row-end" style={{ "justify-content": "space-between" }}>
              {/* Remove sits beside the connect action (only on an API-only
                  group; groups with a subscription show it in the CLI row). */}
              <Show
                when={
                  props.onRemoveProvider &&
                  groupCliIds().length === 0 &&
                  providerViewData()?.ids.some((id) => connectedProviderIds().has(id))
                }
                fallback={<span />}
              >
                <button class="settings-danger-btn" type="button" onClick={() => void removeCurrentProvider()}>
                  {(useLocale(), label("settings_ai_disconnect"))}
                </button>
              </Show>
              <Button
                size="sm"
                onClick={() => void connectIds(groupApiIds(), "api")}
                loading={loadingAction() === "api"}
                disabled={!apiKey().trim() || loadingAction() !== null}
              >
                {(useLocale(), label("settings_ai_connect_continue"))}
              </Button>
            </div>
            <Show when={groupRefreshableIds().length > 0}>
              <div class="settings-row settings-row-end">
                <Button
                  size="sm"
                  onClick={() => void refreshGroupModels(groupRefreshableIds())}
                  loading={stateFor(refreshKey(groupRefreshableIds())).busy}
                >
                  {(useLocale(), label("settings_ai_refresh_models"))}
                </Button>
                <Show when={stateFor(refreshKey(groupRefreshableIds())).error}>
                  <span class="ai-refresh-error" role="status">
                    {(useLocale(), modelRefreshLabel("ai_models_refresh_error"))}
                  </span>
                </Show>
              </div>
            </Show>
          </Show>
          {/* Subscription — for any cli-subscription provider, below the API
              option so both can coexist (the "Claude" card offers each). */}
          <Show when={groupCliIds().length > 0}>
            <div
              style={
                groupApiIds().length > 0
                  ? { "border-top": "1px solid hsl(var(--border))", "margin-top": "10px", "padding-top": "8px" }
                  : {}
              }
            >
              <p class="settings-prose">{(useLocale(), label(groupCliDescKey()))}</p>
              <div class="settings-row settings-row-end" style={{ "justify-content": "space-between" }}>
                <Show
                  when={
                    props.onRemoveProvider &&
                    providerViewData()?.ids.some((id) => connectedProviderIds().has(id))
                  }
                  fallback={<span />}
                >
                  <button class="settings-danger-btn" type="button" onClick={() => void removeCurrentProvider()}>
                    {(useLocale(), label("settings_ai_disconnect"))}
                  </button>
                </Show>
                <Button
                  size="sm"
                  onClick={() => void connectIds(groupCliIds(), "cli")}
                  loading={loadingAction() === "cli"}
                  disabled={
                    loadingAction() !== null ||
                    groupCliIds().some((id) => connectedProviderIds().has(id))
                  }
                >
                  {(useLocale(), label("settings_ai_use_subscription"))}
                </Button>
              </div>
            </div>
          </Show>
          <Show when={error()}>
            <div class="ai-error">{error()}</div>
          </Show>
        </Match>

        {/* ── Custom provider form ── */}
        <Match when={view().kind === "custom"}>
          <SettingsBreadcrumb
            segments={[(useLocale(), label("ai_manage_models")), (useLocale(), label("ai_connect_provider"))]}
          />
          <div class="settings-subpage-header">
            <button
              type="button"
              class="settings-back"
              aria-label={(useLocale(), label("settings_ai_back"))}
              onClick={() => setView({ kind: "catalog" })}
            >
              <IconArrowLeft width={14} height={14} />
            </button>
            <h3 class="settings-h3" style={{ margin: "0" }}>{(useLocale(), label("settings_ai_custom_provider"))}</h3>
          </div>
          <p class="settings-prose">{(useLocale(), label("settings_ai_custom_desc"))}</p>
          <div class="settings-custom">
            <label id={`${ids}-cp-id`} class="settings-label">{(useLocale(), label("settings_ai_custom_id"))}</label>
            <input aria-labelledby={`${ids}-cp-id`} class="settings-input ai-composer-input" placeholder="myprovider" value={cpId()} onInput={(e) => setCpId(e.currentTarget.value)} />
            <label id={`${ids}-cp-name`} class="settings-label">{(useLocale(), label("settings_ai_custom_name"))}</label>
            <input aria-labelledby={`${ids}-cp-name`} class="settings-input ai-composer-input" placeholder={(useLocale(), label("settings_ai_custom_name_example"))} value={cpName()} onInput={(e) => setCpName(e.currentTarget.value)} />
            <label id={`${ids}-cp-url`} class="settings-label">{(useLocale(), label("settings_ai_custom_baseurl"))}</label>
            <input aria-labelledby={`${ids}-cp-url`} class="settings-input ai-composer-input" placeholder="https://api.myprovider.com/v1" value={cpBaseURL()} onInput={(e) => setCpBaseURL(e.currentTarget.value)} />
            <label id={`${ids}-cp-key`} class="settings-label">{(useLocale(), label("settings_ai_api_key"))}</label>
            <input type="password" autocomplete="off" class="settings-input ai-composer-input" aria-labelledby={`${ids}-cp-key`} placeholder={(useLocale(), label("settings_ai_custom_key_placeholder"))} value={cpKey()} onInput={(e) => setCpKey(e.currentTarget.value)} />
            <label class="settings-label">{(useLocale(), label("settings_ai_custom_models"))}</label>
            <For each={cpModels()} keyed={false}>
              {(mdl, i) => (
                <div class="settings-custom-model" role="group" aria-label={(useLocale(), m.settings_ai_custom_model_group({ number: i + 1 }))}>
                  <input class="settings-input ai-composer-input" aria-label={(useLocale(), label("settings_ai_custom_model_id"))} placeholder="model-id" value={mdl().id} onInput={(e) => setCpModel(i, "id", e.currentTarget.value)} />
                  <input class="settings-input ai-composer-input" aria-label={(useLocale(), label("settings_ai_custom_model_display_name"))} placeholder={(useLocale(), label("settings_ai_custom_model_name"))} value={mdl().name} onInput={(e) => setCpModel(i, "name", e.currentTarget.value)} />
                  <button
                    type="button"
                    class="settings-custom-remove"
                    aria-label={(useLocale(), label("settings_ai_custom_remove_model"))}
                    onClick={() => setCpModels((ms) => (ms.length > 1 ? ms.filter((_, idx) => idx !== i) : ms))}
                  >
                    <IconTrash width={14} height={14} />
                  </button>
                </div>
              )}
            </For>
            <div class="settings-row">
              <Button size="sm" variant="outline" onClick={() => setCpModels((ms) => [...ms, { id: "", name: "" }])}>
                {(useLocale(), label("settings_ai_custom_add_model"))}
              </Button>
            </div>
            <Show when={cpError()}>
              <div class="ai-error">{(useLocale(), label(cpError() ?? ""))}</div>
            </Show>
            <div class="settings-row settings-row-end">
              <Button size="sm" onClick={() => void submitCustom()} disabled={!cpId().trim() || !cpBaseURL().trim()}>
                {(useLocale(), label("settings_ai_custom_submit"))}
              </Button>
            </div>
          </div>
        </Match>

        {/* ── Manage models (main view) ── */}
        <Match when={view().kind === "manage"}>
          <h3 class="settings-h3">{(useLocale(), label("settings_nav_ai"))}</h3>
          <p class="settings-prose" style={{ margin: "0 0 6px" }}>
            {(useLocale(), label("settings_ai_manage_models_desc"))}
          </p>
          <div class="settings-models-search">
            <IconSearch width={14} height={14} />
            <input
              type="text"
              aria-label={(useLocale(), label("ai_model_search"))}
              placeholder={(useLocale(), label("ai_model_search"))}
              value={modelQuery()}
              onInput={(e) => setModelQuery(e.currentTarget.value)}
            />
            <button
              type="button"
              class="ai-mp-icon-btn"
              title={(useLocale(), label("ai_connect_provider"))}
              aria-label={(useLocale(), label("ai_connect_provider"))}
              onClick={() => setView({ kind: "catalog" })}
            >
              <IconPlus width={15} height={15} />
            </button>
          </div>
          <Show
            when={(props.allModels?.length ?? 0) > 0}
            fallback={<p class="settings-models-empty">{(useLocale(), label("ai_model_none"))}</p>}
          >
            <div class="settings-models">
          <For each={filteredGroups()}>
            {(group, index) => (
              // Two providers can offer the same model, and one provider can come
              // twice (key and subscription): the group tells their controls apart.
              <div
                role="group"
                aria-labelledby={`${ids}-provider-${index()}`}
                style={{ "border-top": index() > 0 ? "1px solid hsl(var(--border))" : undefined }}
              >
                <div class="settings-models-group">
                  {/* The name is a plain label; an explicit pencil opens the
                      provider sub-page (connect / remove / manage). The toggle
                      stays a separate control, so neither flips the other. */}
                  <span id={`${ids}-provider-${index()}`} class="settings-models-group-name">
                    {(useLocale(),
                    group.origin
                      ? `${group.name} · ${group.origin === "subscription" ? label("ai_origin_subscription") : label("ai_origin_api")}`
                      : group.name)}
                  </span>
                  <div class="settings-models-group-actions">
                    <Show when={headerRefreshIds(group).length > 0}>
                      <button
                        type="button"
                        class="ai-mp-icon-btn"
                        data-group-refresh={refreshKey(headerRefreshIds(group))}
                        title={refreshTooltip(headerRefreshIds(group))}
                        aria-label={refreshTooltip(headerRefreshIds(group))}
                        disabled={stateFor(refreshKey(headerRefreshIds(group))).busy}
                        onClick={() => void refreshGroupModels(headerRefreshIds(group))}
                      >
                        <IconRefreshCw
                          width={14}
                          height={14}
                          class={stateFor(refreshKey(headerRefreshIds(group))).busy ? "animate-spin" : ""}
                        />
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="ai-mp-icon-btn"
                      title={(useLocale(), label("settings_ai_edit_provider"))}
                      aria-label={(useLocale(), `${label("settings_ai_edit_provider")}: ${group.name}`)}
                      onClick={() =>
                        enterProvider({ name: group.name, ids: groupProviderIds(group) }, "manage")
                      }
                    >
                      <IconPencil width={14} height={14} />
                    </button>
                    <ToggleSwitch
                      checked={providerAllVisible(group)}
                      onChange={() => toggleProvider(group)}
                      aria-label={group.name}
                    >
                      <SwitchControl size="sm">
                        <SwitchThumb size="sm" />
                      </SwitchControl>
                    </ToggleSwitch>
                  </div>
                  <Show when={stateFor(refreshKey(headerRefreshIds(group))).error}>
                    <p class="ai-refresh-error" role="status">
                      {(useLocale(), modelRefreshLabel("ai_models_refresh_error"))}
                    </p>
                  </Show>
                </div>
                <For each={group.models}>
                  {(mdl) => (
                    <div class="settings-models-row">
                      <span class="settings-models-name">{mdl.label}</span>
                      <ToggleSwitch
                        checked={!hiddenSet().has(mdl.value)}
                        onChange={() => props.onToggleModel?.(mdl.value)}
                        aria-label={mdl.label}
                      >
                        <SwitchControl size="sm">
                          <SwitchThumb size="sm" />
                        </SwitchControl>
                      </ToggleSwitch>
                    </div>
                  )}
                </For>
              </div>
            )}
          </For>
          <Show when={filteredGroups().length === 0}>
            <p class="settings-models-empty">{(useLocale(), label("ai_model_none"))}</p>
          </Show>
        </div>
      </Show>

          <div class="settings-row" style={{ "align-items": "center", gap: "8px", "margin-top": "10px" }}>
        <ToggleSwitch
          checked={props.aiStreaming ?? false}
          onChange={(checked) => props.onAiStreamingChange?.(checked)}
          aria-labelledby={`${ids}-streaming`}
        >
          <SwitchControl size="sm">
            <SwitchThumb size="sm" />
          </SwitchControl>
        </ToggleSwitch>
        <div>
          <label id={`${ids}-streaming`} class="settings-label" style={{ margin: "0" }}>
            {(useLocale(), label("settings_ai_streaming_label"))}
          </label>
          <p class="settings-prose" style={{ margin: "2px 0 0" }}>
            {(useLocale(), label("settings_ai_streaming_desc"))}
          </p>
            </div>
          </div>

        </Match>
      </Switch>
    </div>
  );
}

function capitalizeTool(tool: string): string {
  return tool === "opencode" ? "OpenCode" : tool.charAt(0).toUpperCase() + tool.slice(1);
}

function scopeLabel(scope: "global" | "project"): string {
  return scope === "global"
    ? label("settings_mcp_scope_global")
    : label("settings_mcp_scope_project");
}

function SkillCard(props: { skill: SettingsSkill; onOpen: () => void }): JSX.Element {
  const plainDescription = createMemo(() =>
    props.skill.description ? skillDescriptionPlainText(props.skill.description) : "",
  );
  const active = createMemo(() => props.skill.sources.find((s) => s.active) ?? props.skill.sources[0]);
  const sourceSummary = createMemo(() => {
    useLocale();
    const source = active();
    if (!source) return "";
    return `${m.settings_skills_preferred_source()} ${capitalizeTool(source.tool)} · ${scopeLabel(source.scope)}`;
  });

  return (
    <button type="button" class="settings-mcp-card settings-skill-card" onClick={props.onOpen}>
      <div class="settings-mcp-card-header">
        <span class="settings-mcp-avatar" aria-hidden="true">
          {props.skill.name.charAt(0).toUpperCase()}
        </span>
        <div class="settings-mcp-card-info">
          <span class="settings-mcp-card-name">{props.skill.name}</span>
          <Show when={plainDescription()}>
            <span class="settings-skill-description-preview">{plainDescription()}</span>
          </Show>
        </div>
        <IconChevronRight width={14} height={14} class="settings-skill-card-chevron" aria-hidden="true" />
      </div>
      <Show when={sourceSummary()}>
        <div class="settings-mcp-badge">{(useLocale(), sourceSummary())}</div>
      </Show>
      <div class="settings-mcp-tool-chips">
        <For each={props.skill.sources}>
          {(source) => (
            <span
              class="settings-mcp-tool-chip"
              title={source.path}
            >
              {capitalizeTool(source.tool)} · {(useLocale(), scopeLabel(source.scope))}
            </span>
          )}
        </For>
      </div>
    </button>
  );
}

function SkillDetail(props: { skill: SettingsSkill; onBack: () => void }): JSX.Element {
  const plainDescription = createMemo(() =>
    props.skill.description ? skillDescriptionPlainText(props.skill.description) : "",
  );
  const active = createMemo(() => props.skill.sources.find((s) => s.active) ?? props.skill.sources[0]);
  return (
    <div class="settings-section">
      <SettingsBreadcrumb segments={[(useLocale(), m.settings_nav_skills())]} />
      <div class="settings-subpage-header">
        <button
          type="button"
          class="settings-back"
          aria-label={(useLocale(), label("settings_ai_back"))}
          onClick={props.onBack}
        >
          <IconArrowLeft width={14} height={14} />
        </button>
        <h3 class="settings-h3" style={{ margin: "0" }}>{props.skill.name}</h3>
      </div>

      <Show when={plainDescription()}>
        <p class="settings-skill-description">{plainDescription()}</p>
      </Show>

      <Show when={props.skill.slashCommands?.length}>
        <div class="settings-skill-detail-block">
          <div class="settings-label">{(useLocale(), label("settings_skills_slash_commands"))}</div>
          <div class="settings-mcp-tool-chips">
            <For each={props.skill.slashCommands}>
              {(command) => <span class="settings-mcp-tool-chip">/{command}</span>}
            </For>
          </div>
        </div>
      </Show>

      <div class="settings-skill-detail-block">
        <div class="settings-label">{(useLocale(), label("settings_skills_sources"))}</div>
        <div class="settings-skill-source-list">
          <For each={props.skill.sources}>
            {(source) => (
              <div
                class={["settings-skill-source-row", { "settings-skill-source-row-active": source === active() }]}
                
              >
                <span class="settings-mcp-tool-chip">
                  {capitalizeTool(source.tool)} · {(useLocale(), scopeLabel(source.scope))}
                </span>
                <span class="settings-skill-source-path" title={source.path}>
                  {source.path}
                </span>
              </div>
            )}
          </For>
        </div>
      </div>
    </div>
  );
}

function SkillsSection(props: SettingsDialogProps): JSX.Element {
  const skills = createMemo(() => props.skills ?? []);
  const [selectedSkillId, setSelectedSkillId] = createSignal<string | null>(null);
  const selectedSkill = createMemo(() => skills().find((skill) => skill.id === selectedSkillId()) ?? null);
  return (
    <Show
      when={selectedSkill()}
      keyed
      fallback={
        <div class="settings-section">
          <h3 class="settings-h3">{(useLocale(), m.settings_skills_title())}</h3>
          <p class="settings-prose" style={{ margin: "0 0 6px" }}>
            {(useLocale(), m.settings_skills_desc())}
          </p>
          <Show
            when={skills().length > 0}
            fallback={<p class="settings-prose">{(useLocale(), m.settings_skills_empty())}</p>}
          >
            <div class="settings-mcp-list">
              <For each={skills()}>
                {(skill) => <SkillCard skill={skill} onOpen={() => setSelectedSkillId(skill.id)} />}
              </For>
            </div>
          </Show>
        </div>
      }
    >
      {(skill) => <SkillDetail skill={skill} onBack={() => setSelectedSkillId(null)} />}
    </Show>
  );
}

// Tool chips above this count collapse behind a "Show more (N)" toggle, so a
// large server (dozens of tools) doesn't dominate the settings list.
const MCP_TOOLS_VISIBLE = 6;

function McpServerCard(props: {
  server: SettingsMcpServer;
  /** Names the card for assistive technology; no other card has it. */
  title: string;
  /** Another card has the same name: the id tells them apart. */
  showId: boolean;
  onRemove: () => void;
  onToggle: (enabled: boolean) => void;
  onAuthorize: () => void | Promise<void>;
  onApprove: () => void | Promise<void>;
  onDeny: () => void | Promise<void>;
  onRevoke: () => void | Promise<void>;
  onEdit: () => void;
}): JSX.Element {
  const [expanded, setExpanded] = createSignal(false);
  const nameId = createUniqueId();
  const [authorizing, setAuthorizing] = createSignal(false);
  const [approving, setApproving] = createSignal(false);
  const [denying, setDenying] = createSignal(false);
  const [revoking, setRevoking] = createSignal(false);

  function authorize(): void {
    if (authorizing()) return;
    setAuthorizing(true);
    void Promise.resolve(props.onAuthorize()).finally(() => setAuthorizing(false));
  }
  // Only the pressed button shows busy; the others stay pressable, and the
  // card state changes as soon as the answer is recorded.
  function run(setBusy: (v: boolean) => void, busy: () => boolean, action: () => void | Promise<void>): void {
    if (busy()) return;
    setBusy(true);
    void Promise.resolve(action()).finally(() => setBusy(false));
  }
  /** The recorded answer; a bare pendingApproval flag reads as "pending". */
  const decision = (): "pending" | "allowed" | "denied" | undefined =>
    props.server.decision ?? (props.server.pendingApproval ? "pending" : undefined);
  /** Discovered servers are read-only: no enable toggle, no edit/remove. */
  const discovered = (): SettingsMcpServer["discovered"] => props.server.discovered;
  const sourceBadge = (): string => {
    const d = props.server.discovered;
    if (!d) return "";
    const tools = d.tools
      .map((t) => t.charAt(0).toUpperCase() + t.slice(1))
      .join(", ");
    const scope =
      d.scope === "global"
        ? label("settings_mcp_scope_global")
        : label("settings_mcp_scope_project");
    return `${label("settings_mcp_discovered_via")} ${tools} · ${scope}`;
  };

  const tools = createMemo(() => props.server.tools ?? []);
  const visibleTools = createMemo(() =>
    expanded() ? tools() : tools().slice(0, MCP_TOOLS_VISIBLE),
  );
  /** stdio → the spawn line; http → the endpoint. Both read best in mono. */
  const subtitle = (): string =>
    props.server.transport === "stdio"
      ? [props.server.command ?? "", ...(props.server.args ?? [])]
          .filter(Boolean)
          .join(" ")
      : props.server.url ?? "";
  const dotClass = (): string =>
    props.server.error
      ? "settings-mcp-status-dot settings-mcp-status-dot-error"
      : props.server.connected
        ? "settings-mcp-status-dot settings-mcp-status-dot-connected"
        : "settings-mcp-status-dot";

  return (
    <div class="settings-mcp-card" role="group" aria-label={props.title} data-mcp-card={props.server.id}>
      <div class="settings-mcp-card-header">
        <span class="settings-mcp-avatar" aria-hidden="true">
          {(props.server.name || props.server.id).charAt(0).toUpperCase()}
          <span class={dotClass()} />
        </span>
        <div class="settings-mcp-card-info">
          <span id={nameId} class="settings-mcp-card-name">{props.server.name || props.server.id}</span>
          <Show when={props.showId}>
            <span class="settings-mcp-cmd">{(useLocale(), label("settings_mcp_id"))}: {props.server.id}</span>
          </Show>
          <span class="settings-mcp-cmd" title={subtitle()}>{subtitle()}</span>
        </div>
        <Show when={!discovered()}>
          <div class="settings-mcp-card-actions">
            <ToggleSwitch
              aria-labelledby={nameId}
              data-mcp-control="switch"
              checked={props.server.enabled}
              onChange={(checked) => props.onToggle(checked)}
            >
              <SwitchControl size="sm">
                <SwitchThumb size="sm" />
              </SwitchControl>
            </ToggleSwitch>
          </div>
        </Show>
      </div>
      <Show when={discovered()}>
        <div class="settings-mcp-badge">{(useLocale(), sourceBadge())}</div>
      </Show>
      <Show when={decision() === "pending"}>
        <div class="settings-mcp-auth">
          <span class="settings-mcp-auth-note">
            {(useLocale(), label("settings_mcp_approve_note"))}
          </span>
          <Button size="sm" data-mcp-control="allow" loading={approving()} onClick={() => run(setApproving, approving, props.onApprove)}>
            {(useLocale(), label("settings_mcp_allow"))}
          </Button>
          <Button size="sm" data-mcp-control="deny" variant="ghost" loading={denying()} onClick={() => run(setDenying, denying, props.onDeny)}>
            {(useLocale(), label("settings_mcp_deny"))}
          </Button>
        </div>
      </Show>
      <Show when={decision() === "denied"}>
        <div class="settings-mcp-auth">
          <span class="settings-mcp-auth-note">
            {(useLocale(), label("settings_mcp_denied_note"))}
          </span>
          <Button size="sm" data-mcp-control="allow" loading={approving()} onClick={() => run(setApproving, approving, props.onApprove)}>
            {(useLocale(), label("settings_mcp_allow"))}
          </Button>
        </div>
      </Show>
      <Show when={decision() === "allowed"}>
        <div class="settings-mcp-auth">
          <span class="settings-mcp-auth-note">
            {(useLocale(), label("settings_mcp_revoke_note"))}
          </span>
          <Button size="sm" data-mcp-control="revoke" loading={revoking()} onClick={() => run(setRevoking, revoking, props.onRevoke)}>
            {(useLocale(), label("settings_mcp_revoke"))}
          </Button>
        </div>
      </Show>
      <Show when={props.server.requiresAuth && props.server.enabled && decision() !== "pending" && decision() !== "denied"}>
        <div class="settings-mcp-auth">
          <span class="settings-mcp-auth-note">
            {(useLocale(), label("settings_mcp_requires_auth"))}
          </span>
          <Button size="sm" data-mcp-control="authorize" loading={authorizing()} onClick={() => authorize()}>
            {(useLocale(), label("settings_mcp_authorize"))}
          </Button>
        </div>
      </Show>
      <Show when={tools().length > 0}>
        <div class="settings-mcp-tool-chips">
          <For each={visibleTools()}>
            {(tool) => <span class="settings-mcp-tool-chip">{tool}</span>}
          </For>
        </div>
        <Show when={tools().length > MCP_TOOLS_VISIBLE}>
          <button
            type="button"
            data-mcp-control="show-toggle"
            class="settings-mcp-show-toggle"
            onClick={() => setExpanded((open) => !open)}
          >
            <Show
              when={expanded()}
              fallback={(useLocale(),
              m.settings_mcp_show_more({ count: tools().length - MCP_TOOLS_VISIBLE }))}
            >
              {(useLocale(), label("settings_mcp_show_less"))}
            </Show>
          </button>
        </Show>
      </Show>
      <Show when={props.server.error}>
        <span class="ai-error">{props.server.error}</span>
      </Show>
      {/* Edit + remove live at the card's bottom-right, kept clear of the
          enable/disable Switch up in the header so a destructive action is
          never a slip away from a quick toggle. Discovered servers are
          read-only (owned by the other tool's config), so they get neither. */}
      <Show when={!discovered()}>
        <div class="settings-mcp-card-footer">
          <button
            type="button"
            data-mcp-control="edit"
            aria-label={(useLocale(), label("settings_mcp_edit"))}
            class="settings-mcp-remove"
            onClick={() => props.onEdit()}
          >
            <IconPencil width={14} height={14} />
          </button>
          <button
            type="button"
            data-mcp-control="remove"
            aria-label={(useLocale(), label("settings_mcp_remove"))}
            class="settings-mcp-remove"
            onClick={() => props.onRemove()}
          >
            <IconTrash width={14} height={14} />
          </button>
        </div>
      </Show>
    </div>
  );
}

function sharesMcpName(server: SettingsMcpServer, all: readonly SettingsMcpServer[]): boolean {
  const name = server.name || server.id;
  return all.some((other) => other.id !== server.id && (other.name || other.id) === name);
}

/** The name of a server, with its id when another server has the same name. */
function mcpServerTitle(server: SettingsMcpServer, all: readonly SettingsMcpServer[]): string {
  const name = server.name || server.id;
  return sharesMcpName(server, all) ? `${name} (${server.id})` : name;
}

type McpGroupKey = "connected" | "available" | "disabled";

/** Which display group a server belongs to in the settings list:
 *  - `connected`: actively running (covers both discovered and user-configured);
 *  - `available`: not running yet but actionable — needs Approve/Authorize, is a
 *    discovered server still settling, or is enabled but not connected (errored);
 *  - `disabled`: a user-configured server toggled off. Discovered servers have no
 *    toggle, so a non-connected discovered server is always `available`, never
 *    `disabled`. */
function mcpGroupOf(s: SettingsMcpServer): McpGroupKey {
  if (s.connected) return "connected";
  if (s.pendingApproval || s.requiresAuth || s.discovered) return "available";
  if (!s.enabled) return "disabled";
  return "available";
}

/** What `mcp_server_set_settings` rejects with when the user declined the native confirmation. */
const MCP_MASK_DECLINED = "declined";

/** One row of the flat MCP list: a group heading, or a server card. */
type McpListEntry =
  | { kind: "heading"; key: string; titleKey: string }
  | { kind: "server"; server: SettingsMcpServer };

/** One row of the flat list. The single `entry` accessor is read through
 *  two memos, so a heading and a card never need a cast to tell apart. */
function McpListItem(props: {
  entry: () => McpListEntry;
  servers: () => readonly SettingsMcpServer[];
  onRemove: (server: SettingsMcpServer) => void;
  onToggle: (id: string, checked: boolean) => void;
  onAuthorize: (id: string) => void;
  onApprove: (id: string) => void;
  onDeny: (id: string) => void;
  onRevoke: (id: string) => void;
  onEdit: (server: SettingsMcpServer) => void;
}): JSX.Element {
  const heading = createMemo(() => {
    const e = props.entry();
    return e.kind === "heading" ? e : null;
  });
  const server = createMemo(() => {
    const e = props.entry();
    return e.kind === "server" ? e.server : null;
  });
  return (
    <Show
      when={heading()}
      fallback={
        <Show when={server()}>
          {(s) => (
            <McpServerCard
              server={s()}
              title={mcpServerTitle(s(), props.servers())}
              showId={sharesMcpName(s(), props.servers())}
              onRemove={() => props.onRemove(s())}
              onToggle={(checked) => props.onToggle(s().id, checked)}
              onAuthorize={() => props.onAuthorize(s().id)}
              onApprove={() => props.onApprove(s().id)}
              onDeny={() => props.onDeny(s().id)}
              onRevoke={() => props.onRevoke(s().id)}
              onEdit={() => props.onEdit(s())}
            />
          )}
        </Show>
      }
    >
      {(h) => (
        <h4 class="settings-mcp-group-title">
          {(useLocale(), label(h().titleKey))}
        </h4>
      )}
    </Show>
  );
}

type McpControlKind = "switch" | "edit" | "remove" | "authorize" | "allow" | "deny" | "revoke" | "show-toggle";

/** Which control of a card an element is: its `data-mcp-control` marker. */
function mcpControlKindOf(el: HTMLElement | null): McpControlKind | null {
  if (!el) return null;
  return el.getAttribute("data-mcp-control") as McpControlKind | null;
}

/** The control of a kind inside a card, by its `data-mcp-control` marker. */
function mcpControlInCard(card: HTMLElement, kind: McpControlKind): HTMLElement | null {
  return card.querySelector<HTMLElement>(`[data-mcp-control="${kind}"]`);
}

function mcpCardById(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-mcp-card="${CSS.escape(id)}"]`);
}

/** Focuses only when the browser dropped the focus: to the body, to a detached
 *  element, or to the dialog itself, which takes it when its control leaves the
 *  page. A focus the person moved meanwhile is never stolen. An extra
 *  predicate can count one more element as dropped: the dialog refocuses
 *  its Close button when the form view switches back, which is not a move
 *  by the person. */
function focusWhenFocusWasLost(
  target: HTMLElement | null,
  isNowhere?: (el: HTMLElement) => boolean,
): void {
  if (!target || !target.isConnected) return;
  const active = document.activeElement as HTMLElement | null;
  const isOnDialog = active?.matches('[role="dialog"], [role="alertdialog"]');
  if (!active || active === document.body || !active.isConnected || isOnDialog || isNowhere?.(active)) {
    target.focus();
  }
}

function MarkdrawMcpServerSettings(props: SettingsDialogProps): JSX.Element {
  const ids = createUniqueId();
  const [maskSecrets, setMaskSecrets] = createSignal(props.mcpServerMaskSecrets ?? true);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  createEffect(() => props.mcpServerMaskSecrets, (saved) => {
    setMaskSecrets(saved ?? true);
    setError(null);
  });

  async function apply(next: boolean): Promise<void> {
    const setter = props.onSetMcpServerMaskSecrets;
    if (!setter || saving() || next === maskSecrets()) return;
    const previous = maskSecrets();
    // Turning masking off is confirmed by the app itself in a native dialog
    // (the page cannot grant it), so there is no second prompt here.
    setSaving(true);
    setError(null);
    try {
      await setter(next);
      setMaskSecrets(next);
    } catch (reason) {
      setMaskSecrets(previous);
      // "declined" is the user saying no (or the pause after a no): not a failure.
      const declined = reason === MCP_MASK_DECLINED || (reason instanceof Error && reason.message === MCP_MASK_DECLINED);
      if (!declined) setError("settings_mcp_server_mask_error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section class="settings-mcp-server-config" aria-label={(useLocale(), label("settings_mcp_server_title"))}>
      <h3 class="settings-h3">{(useLocale(), label("settings_mcp_server_title"))}</h3>
      <p class="settings-prose">{(useLocale(), label("settings_mcp_server_desc"))}</p>
      <div class="settings-row" style={{ "align-items": "center", gap: "8px" }}>
        <ToggleSwitch
          checked={maskSecrets()}
          disabled={saving() || !props.onSetMcpServerMaskSecrets}
          onChange={(checked) => void apply(checked)}
          aria-labelledby={`${ids}-mask`}
        >
          <SwitchControl size="sm"><SwitchThumb size="sm" /></SwitchControl>
        </ToggleSwitch>
        <label id={`${ids}-mask`} class="settings-label" style={{ margin: "0" }}>
          {(useLocale(), label("settings_mcp_server_mask_secrets"))}
        </label>
      </div>
      <Show when={!maskSecrets()}>
        <p role="status" class="settings-prose text-destructive">
          {(useLocale(), label("settings_mcp_server_mask_off"))}
        </p>
      </Show>
      <Show when={error()}>
        <p role="alert" class="settings-prose text-destructive">{(useLocale(), label(error() ?? ""))}</p>
      </Show>
    </section>
  );
}

function McpSection(props: SettingsDialogProps): JSX.Element {
  const ids = createUniqueId();
  // Same sub-page pattern as the AI section: a dedicated form view entered from
  // the "New MCP Server" row (add) or a card's pencil (edit), with a back arrow
  // to the list. `editingId` distinguishes the two: non-null = editing that id.
  const [view, setView] = createSignal<"form" | "list">("list");
  const [editingId, setEditingId] = createSignal<string | null>(null);
  const [id, setId] = createSignal("");
  const [name, setName] = createSignal("");
  const [transport, setTransport] = createSignal<McpTransport>("stdio");
  const [command, setCommand] = createSignal("");
  const [args, setArgs] = createSignal("");
  const [url, setUrl] = createSignal("");
  const [headers, setHeaders] = createSignal("");

  // Partition the flat server list into the connected / available / disabled
  // groups, dropping empties so a header only shows when it has cards.
  const mcpGroups = createMemo(() => {
    const servers = props.mcpServers ?? [];
    return (
      [
        { key: "connected", titleKey: "settings_mcp_group_connected" },
        { key: "available", titleKey: "settings_mcp_group_available" },
        { key: "disabled", titleKey: "settings_mcp_group_disabled" },
      ] as const
    )
      .map((g) => ({
        titleKey: g.titleKey,
        servers: servers.filter((s) => mcpGroupOf(s) === g.key),
      }))
      .filter((g) => g.servers.length > 0);
  });

  // One flat, id-keyed list: headings sit where their group starts, and a
  // card moves inside this same <For> when its group changes, so the DOM
  // node survives a toggle or a late host answer. The old nested per-group
  // <For> remounted a card on every group change.
  const mcpListEntries = createMemo<McpListEntry[]>(() => {
    const entries: McpListEntry[] = [];
    for (const group of mcpGroups()) {
      entries.push({ kind: "heading", key: `heading:${group.titleKey}`, titleKey: group.titleKey });
      for (const server of group.servers) entries.push({ kind: "server", server });
    }
    return entries;
  });

  // A browser drops the focus when a node of the page is moved (`insertBefore` of
  // one that is there), and the dialog can take it. So the control that has it is
  // noted when the list changed and the page did not yet, and gets it back after.
  createEffect(
    () => {
      void mcpListEntries();
      const control = document.activeElement as HTMLElement | null;
      return { control, serverId: control?.closest("[data-mcp-card]")?.getAttribute("data-mcp-card") };
    },
    ({ control, serverId }) => {
      if (!control || !serverId) return;
      if (control.isConnected) return focusWhenFocusWasLost(control);
      // The control is another one now: a card that was made again.
      const card = mcpCardById(serverId);
      const kind = mcpControlKindOf(control);
      if (card && kind) focusWhenFocusWasLost(mcpControlInCard(card, kind));
    },
  );

  // Focus after a save: the saved server's edit button, once the list
  // shows it (the host may answer late). Cleared on the first attempt.
  const [pendingEditFocus, setPendingEditFocus] = createSignal<string | null>(null);
  createEffect(
    () => ({ wanted: pendingEditFocus(), view: view(), servers: props.mcpServers ?? [] }),
    (state) => {
      if (!state.wanted || state.view !== "list") return;
      if (!state.servers.some((s) => s.id === state.wanted)) return;
      const card = mcpCardById(state.wanted);
      if (!card) return;
      setPendingEditFocus(null);
      focusWhenFocusWasLost(
        mcpControlInCard(card, "edit"),
        (el) => el.getAttribute("aria-label") === label("about_close"),
      );
    },
  );

  // Focus after a removal: the same control of the next card in display
  // order, else of the previous, else "New MCP server". Captured when the
  // removal starts, applied when the server leaves the list.
  const [pendingRemovalFocus, setPendingRemovalFocus] = createSignal<
    { id: string; kind: McpControlKind; order: string[]; index: number } | null
  >(null);
  createEffect(
    () => ({ pending: pendingRemovalFocus(), servers: props.mcpServers ?? [] }),
    (state) => {
      const pending = state.pending;
      if (!pending) return;
      if (state.servers.some((s) => s.id === pending.id)) return;
      setPendingRemovalFocus(null);
      const present = new Set(state.servers.map((s) => s.id));
      const candidates = [
        ...pending.order.slice(pending.index + 1),
        ...pending.order.slice(0, pending.index).reverse(),
      ].filter((candidate) => present.has(candidate));
      for (const candidate of candidates) {
        const card = mcpCardById(candidate);
        const target = card ? mcpControlInCard(card, pending.kind) : null;
        if (target) {
          focusWhenFocusWasLost(target);
          return;
        }
      }
      focusWhenFocusWasLost(document.querySelector<HTMLElement>(".settings-mcp-new-row"));
    },
  );

  // What opened the form, so the back arrow can give the focus back.
  type FormOrigin = { kind: "new" } | { kind: "edit"; id: string };
  let formOrigin: FormOrigin | null = null;
  const [returnFocus, setReturnFocus] = createSignal<FormOrigin | null>(null);
  createEffect(
    () => ({ origin: returnFocus(), view: view() }),
    (state) => {
      if (!state.origin || state.view !== "list") return;
      setReturnFocus(null);
      // The card may have left the list while its form was open: the focus
      // goes to "New MCP server" instead of failing on a missing card.
      const card = state.origin.kind === "edit" ? mcpCardById(state.origin.id) : null;
      const target =
        state.origin.kind === "new"
          ? document.querySelector<HTMLElement>(".settings-mcp-new-row")
          : (card ? mcpControlInCard(card, "edit") : null) ??
            document.querySelector<HTMLElement>(".settings-mcp-new-row");
      if (target) target.focus();
    },
  );

  /** The id the host refused: a server the list on the screen did not have. */
  const [refusedId, setRefusedId] = createSignal<string | null>(null);
  /** Why the last save failed (disk, permission, unreadable config): shown
   *  inline with the typed values kept. Null while the form is clean. */
  const [saveError, setSaveError] = createSignal<string | null>(null);
  // While a new server is written, its own id shows up in the list.
  const [savingServer, setSavingServer] = createSignal(false);
  const idTaken = (): boolean => {
    const wanted = id().trim();
    return editingId() === null && !savingServer() && wanted !== "" && (
      wanted === refusedId() || (props.mcpServers ?? []).some((s) => s.id === wanted)
    );
  };

  /** Changes with each form, so the end of a save knows if its form is open. */
  let formTurn = 0;
  onCleanup(() => { formTurn += 1; });

  function resetForm(): void {
    formTurn += 1;
    formOrigin = null;
    setSavingServer(false);
    setSaveError(null);
    setRefusedId(null);
    setEditingId(null);
    setId("");
    setName("");
    setTransport("stdio");
    setCommand("");
    setArgs("");
    setUrl("");
    setHeaders("");
  }

  /** Serialize a header record back to the "Key: Value" (one per line) textarea
   *  format. Values are config refs (`{file:…}`/`{keychain:…}`), never resolved
   *  secrets, so they round-trip safely through the form. */
  function serializeHeaders(record: Record<string, string> | undefined): string {
    return Object.entries(record ?? {})
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n");
  }

  function openAdd(): void {
    resetForm();
    formOrigin = { kind: "new" };
    setView("form");
  }

  function openEdit(server: SettingsMcpServer): void {
    setEditingId(server.id);
    setId(server.id);
    setName(server.name ?? "");
    setTransport(server.transport);
    setCommand(server.command ?? "");
    setArgs((server.args ?? []).join(" "));
    setUrl(server.url ?? "");
    setHeaders(serializeHeaders(server.headers));
    formOrigin = { kind: "edit", id: server.id };
    setView("form");
  }

  function goBackFromForm(): void {
    const origin = formOrigin;
    resetForm();
    setView("list");
    if (origin) setReturnFocus(origin);
  }

  /** Captures the focused control of the removed card before the host
   *  answers, so the removal effect can move the focus to the same control
   *  of the neighbouring card. Focus elsewhere is left alone. */
  function handleRemove(server: SettingsMcpServer): void {
    const active = document.activeElement as HTMLElement | null;
    const card = active?.closest?.<HTMLElement>("[data-mcp-card]");
    if (card?.getAttribute("data-mcp-card") === server.id) {
      const kind = mcpControlKindOf(active);
      if (kind) {
        const order = mcpListEntries().flatMap((entry) =>
          entry.kind === "server" ? [entry.server.id] : [],
        );
        setPendingRemovalFocus({ id: server.id, kind, order, index: order.indexOf(server.id) });
      }
    }
    void props.onRemoveMcpServer?.(server.id);
  }

  /** Parse the "Key: Value" (one per line) headers textarea into a record. */
  function parseHeaders(raw: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of raw.split("\n")) {
      const i = line.indexOf(":");
      if (i <= 0) continue;
      const key = line.slice(0, i).trim();
      const value = line.slice(i + 1).trim();
      if (key && value) out[key] = value;
    }
    return out;
  }

  async function save(): Promise<void> {
    const trimmedId = id().trim();
    if (!trimmedId || idTaken()) return;
    const trimmedName = name().trim();
    const t = transport();
    const editing = editingId() !== null;
    // Editing preserves the server's current enabled state (a tweak must not
    // silently re-enable a disabled server); a brand-new server starts enabled.
    const enabled = editing
      ? ((props.mcpServers ?? []).find((s) => s.id === trimmedId)?.enabled ?? true)
      : true;
    const argList = args()
      .split(/\s+/)
      .map((a) => a.trim())
      .filter(Boolean);
    const headerMap = t === "http" ? parseHeaders(headers()) : {};
    const server: SaveMcpServerInput = {
      id: trimmedId,
      enabled,
      ...(editing ? {} : { isNew: true }),
      transport: t,
      ...(trimmedName ? { name: trimmedName } : {}),
      ...(t === "stdio"
        ? {
            command: command().trim(),
            ...(argList.length ? { args: argList } : {}),
          }
        : {
            url: url().trim(),
            // While adding, omit empty headers so the persist layer can keep any
            // set via ai.json. While editing, the form is pre-filled, so pass the
            // map verbatim — letting the user actually clear headers.
            ...(editing || Object.keys(headerMap).length ? { headers: headerMap } : {}),
          }),
    };
    const turn = formTurn;
    try {
      const saved = props.onSaveMcpServer?.(server);
      if (saved) {
        setSavingServer(true);
        await saved;
      }
    } catch (e) {
      if (e === MCP_ID_TAKEN) {
        if (turn === formTurn) {
          setSavingServer(false);
          setRefusedId(trimmedId);
        } else {
          // Its form is gone, and with it the field that would say this.
          showToast({ title: `${trimmedId}: ${m.settings_mcp_id_taken()}`, variant: "error" });
        }
        return;
      }
      // Any other failure (full disk, no permission, unreadable config):
      // say it once, with the reason, and keep what was typed. If the form
      // was already left, a notice says it instead — never both.
      const reason = e instanceof Error ? e.message : String(e);
      const message = m.settings_mcp_save_failed({ reason });
      if (turn === formTurn) {
        setSavingServer(false);
        setSaveError(message);
      } else {
        showToast({ title: message, variant: "error", duration: 8000 });
      }
      return;
    }
    if (turn !== formTurn) return;
    setPendingEditFocus(trimmedId);
    resetForm();
    setView("list");
  }

  return (
    <div class="settings-section">
      <Switch>
        <Match when={view() === "list"}>
          <MarkdrawMcpServerSettings {...props} />
          <div class="my-4 border-t" aria-hidden="true" />
          <h3 class="settings-h3">{(useLocale(), label("settings_mcp_title"))}</h3>

          {/* OpenCode has no first-class AI provider in Markdraw (Claude/Codex
              are gated on their connected provider), so importing its configured
              MCP servers rides this explicit toggle. */}
          <div class="settings-row" style={{ "align-items": "center", gap: "8px", margin: "0 0 8px" }}>
            <ToggleSwitch
              checked={props.importOpenCodeMcps ?? false}
              onChange={(checked) => props.onImportOpenCodeMcpsChange?.(checked)}
              aria-labelledby={`${ids}-import`}
            >
              <SwitchControl size="sm">
                <SwitchThumb size="sm" />
              </SwitchControl>
            </ToggleSwitch>
            <label id={`${ids}-import`} class="settings-label" style={{ margin: "0" }}>
              {(useLocale(), label("settings_mcp_import_opencode"))}
            </label>
          </div>

          <Show
            when={(props.mcpServers ?? []).length > 0}
            fallback={
              <p class="settings-prose">{(useLocale(), label("settings_mcp_empty"))}</p>
            }
          >
            <div class="settings-mcp-groups">
              <div class="settings-mcp-list">
                <For
                  each={mcpListEntries()}
                  keyed={(entry) => (entry.kind === "heading" ? entry.key : `server:${entry.server.id}`)}
                >
                  {(entry) => (
                    <McpListItem
                      entry={entry}
                      servers={() => props.mcpServers ?? []}
                      onRemove={(server) => handleRemove(server)}
                      onToggle={(serverId, checked) => void props.onToggleMcpServer?.(serverId, checked)}
                      onAuthorize={(serverId) => props.onAuthorizeMcpServer?.(serverId)}
                      onApprove={(serverId) => props.onApproveMcpServer?.(serverId)}
                      onDeny={(serverId) => props.onDenyMcpServer?.(serverId)}
                      onRevoke={(serverId) => props.onRevokeMcpServer?.(serverId)}
                      onEdit={(server) => openEdit(server)}
                    />
                  )}
                </For>
              </div>
            </div>
          </Show>

          <button
            type="button"
            class="settings-mcp-new-row"
            onClick={() => openAdd()}
          >
            <span class="settings-mcp-avatar" aria-hidden="true">
              <IconPlus width={15} height={15} />
            </span>
            <span class="settings-mcp-new-text">
              <span class="settings-mcp-card-name">{(useLocale(), label("settings_mcp_new_server"))}</span>
              <span class="settings-mcp-new-hint">{(useLocale(), label("settings_mcp_new_server_hint"))}</span>
            </span>
          </button>
        </Match>

        <Match when={view() === "form"}>
          <SettingsBreadcrumb segments={[(useLocale(), label("settings_mcp_title"))]} />
          {/* Back arrow mirrors the AI section's sub-pages (shared aria label). */}
          <div class="settings-subpage-header">
            <button
              type="button"
              class="settings-back"
              aria-label={(useLocale(), label("settings_ai_back"))}
              onClick={() => goBackFromForm()}
            >
              <IconArrowLeft width={14} height={14} />
            </button>
            <h3 class="settings-h3" style={{ margin: "0" }}>
              {(useLocale(),
              label(editingId() ? "settings_mcp_edit_server" : "settings_mcp_new_server"))}
            </h3>
          </div>
      <label id={`${ids}-id`} class="settings-label">{(useLocale(), label("settings_mcp_id"))}</label>
      {/* The id keys the server in ai.json, so it's immutable once created —
          editing it would orphan the old entry instead of updating it. */}
      <input aria-labelledby={`${ids}-id`}
        class="ai-composer-input settings-input"
        autocomplete="off"
        readonly={editingId() !== null}
        aria-invalid={idTaken() ? "true" : undefined}
        aria-describedby={idTaken() ? `${ids}-id-taken` : undefined}
        value={id()}
        onInput={(e) => setId(e.currentTarget.value)}
      />
      <Show when={idTaken()}>
        <p id={`${ids}-id-taken`} role="alert" class="ai-error">
          {(useLocale(), m.settings_mcp_id_taken())}
        </p>
      </Show>

      <label id={`${ids}-name`} class="settings-label">{(useLocale(), label("settings_mcp_name"))}</label>
      <input aria-labelledby={`${ids}-name`}
        class="ai-composer-input settings-input"
        autocomplete="off"
        value={name()}
        onInput={(e) => setName(e.currentTarget.value)}
      />

      <label id={`${ids}-transport`} class="settings-label">{(useLocale(), label("settings_mcp_transport"))}</label>
      <Select<McpTransport>
        value={transport()}
        onChange={(value) => value && setTransport(value)}
        options={["stdio", "http"]}
        itemComponent={(itemProps) => (
          <SelectItem item={itemProps.item}>{itemProps.item.rawValue}</SelectItem>
        )}
      >
        <SelectTrigger
          class="settings-input settings-select"
          aria-labelledby={`${ids}-transport`}
        >
          <SelectValue<McpTransport>>{(state) => state.selectedOption()}</SelectValue>
        </SelectTrigger>
        <SelectContent />
      </Select>

      <Show when={transport() === "stdio"}>
        <label id={`${ids}-command`} class="settings-label">{(useLocale(), label("settings_mcp_command"))}</label>
        <input aria-labelledby={`${ids}-command`}
          class="ai-composer-input settings-input"
          autocomplete="off"
          value={command()}
          onInput={(e) => setCommand(e.currentTarget.value)}
        />
        <label id={`${ids}-args`} class="settings-label">{(useLocale(), label("settings_mcp_args"))}</label>
        <input aria-labelledby={`${ids}-args`}
          class="ai-composer-input settings-input"
          autocomplete="off"
          value={args()}
          onInput={(e) => setArgs(e.currentTarget.value)}
        />
      </Show>

      <Show when={transport() === "http"}>
        <label id={`${ids}-url`} class="settings-label">{(useLocale(), label("settings_mcp_url"))}</label>
        <input aria-labelledby={`${ids}-url`}
          class="ai-composer-input settings-input"
          autocomplete="off"
          placeholder="https://…"
          value={url()}
          onInput={(e) => setUrl(e.currentTarget.value)}
        />
        <label id={`${ids}-headers`} class="settings-label">{(useLocale(), label("settings_mcp_headers"))}</label>
        <textarea aria-labelledby={`${ids}-headers`}
          class="ai-composer-input settings-input"
          rows={2}
          autocomplete="off"
          placeholder="Authorization: Bearer …"
          value={headers()}
          onInput={(e) => setHeaders(e.currentTarget.value)}
        />
      </Show>

      <Show when={saveError()}>
        <p role="alert" class="ai-error">{saveError()}</p>
      </Show>

      <div class="settings-row settings-row-end">
        {/* Per-transport gate matches the schema's cross-field rule — a
            stdio server without a command (or http without a url) would be
            silently dropped by the lenient config parse on next load. */}
        <Button
          size="sm"
          disabled={
            !id().trim() ||
            idTaken() ||
            savingServer() ||
            (transport() === "stdio" ? !command().trim() : !url().trim())
          }
          onClick={() => void save()}
        >
          {(useLocale(), label(editingId() ? "settings_mcp_save" : "settings_mcp_add"))}
        </Button>
      </div>
        </Match>
      </Switch>
    </div>
  );
}

function TierCard(props: {
  value: IndexingTier;
  title: string;
  description: string;
  badge?: string;
  selected: boolean;
  disabled?: boolean;
  /** Why the tier is unavailable. */
  note?: string;
}): JSX.Element {
  const ids = createUniqueId();
  return (
    <Radio
      value={props.value}
      disabled={props.disabled}
      aria-labelledby={`${ids}-title`}
      aria-describedby={props.note ? `${ids}-desc ${ids}-note` : `${ids}-desc`}
      class={["settings-tier-card focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", {
        "settings-tier-card-selected": props.selected,
        "settings-tier-card-disabled": props.disabled,
      }]}
    >
      <div class="settings-tier-head">
        <span id={`${ids}-title`} class="settings-tier-title">{props.title}</span>
        <Show when={props.badge}>
          <span class="settings-tier-badge">{props.badge}</span>
        </Show>
        <Show when={props.selected}>
          <IconCheck width={14} height={14} class="settings-tier-check" />
        </Show>
      </div>
      <p id={`${ids}-desc`} class="settings-tier-desc">{props.description}</p>
      <Show when={props.note}>
        <p id={`${ids}-note`} class="settings-tier-note">{props.note}</p>
      </Show>
    </Radio>
  );
}

function IndexingSection(props: SettingsDialogProps): JSX.Element {
  const ids = createUniqueId();
  const embeddingGroups = (): Array<{ id: string; name: string; models: Array<{ value: string; label: string }> }> =>
    props.embeddingModelGroups ?? [];
  const embeddingCurrentLabel = (): string => {
    const ref = props.embeddingSelectedModel;
    if (!ref) return "—";
    for (const g of embeddingGroups()) {
      const m = g.models.find((x) => x.value === ref);
      if (m) return m.label;
    }
    return ref;
  };
  return (
    <div class="settings-section">
      <h3 id={`${ids}-title`} class="settings-h3">{(useLocale(), label("settings_indexing_title"))}</h3>
      <RadioGroup
        class="settings-tiers"
        aria-labelledby={`${ids}-title`}
        value={props.indexingTier}
        onValueChange={(value) => value && props.onTierChange(value as IndexingTier)}
        onKeyDown={(e: KeyboardEvent & { currentTarget: HTMLElement }) => {
          // The radio group of ui-sdk moves with the arrows only.
          if ((e.key !== "Home" && e.key !== "End") || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
          e.preventDefault();
          const radios = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]:not([data-disabled])')];
          const target = e.key === "Home" ? radios[0] : radios[radios.length - 1];
          target?.focus();
          target?.click();
        }}
      >
        <TierCard
          value="off"
          title={(useLocale(), label("settings_indexing_off_title"))}
          description={(useLocale(), label("settings_indexing_off_desc"))}
          selected={props.indexingTier === "off"}
        />
        <TierCard
          value="lite"
          title={(useLocale(), label("settings_indexing_lite_title"))}
          description={(useLocale(), label("settings_indexing_lite_desc"))}
          badge={(useLocale(), label("settings_indexing_default_badge"))}
          selected={props.indexingTier === "lite"}
        />
        <TierCard
          value="full"
          title={(useLocale(), label("settings_indexing_full_title"))}
          description={(useLocale(), label("settings_indexing_full_desc"))}
          selected={props.indexingTier === "full"}
          disabled={props.embeddingCapable === false}
          note={
            props.embeddingCapable === false
              ? (useLocale(), label("settings_indexing_full_requires_embed"))
              : undefined
          }
        />
      </RadioGroup>
      <Show when={props.onSelectEmbeddingModel}>
        <div class="settings-field">
          <label id={`${ids}-embedding`} class="settings-label">
            {(useLocale(), label("settings_indexing_embedding_label"))}
          </label>
          <ModelPicker
            groups={embeddingGroups()}
            current={props.embeddingSelectedModel ?? undefined}
            currentLabel={embeddingCurrentLabel()}
            labelledBy={`${ids}-embedding`}
            variant="form"
            onSelect={(v) => props.onSelectEmbeddingModel?.(v)}
          />
        </div>
      </Show>
    </div>
  );
}

// Shortcuts handled outside the webview keydown dispatcher (OS menu accelerator
// / editor keymap) — shown read-only would mislead, so we omit them here.
const NON_REMAPPABLE = new Set(["file.openFolder", "file.save"]);

/** Build display key-tokens for both platforms from a recorded keydown. */
function eventToKeys(e: KeyboardEvent): { mac: string[]; other: string[] } {
  const mac: string[] = [];
  const other: string[] = [];
  if (e.metaKey) {
    mac.push("⌘");
    other.push("Ctrl");
  }
  if (e.ctrlKey && !e.metaKey) {
    mac.push("⌃");
    other.push("Ctrl");
  }
  if (e.altKey) {
    mac.push("⌥");
    other.push("Alt");
  }
  if (e.shiftKey) {
    mac.push("⇧");
    other.push("Shift");
  }
  const key = keyToken(e);
  mac.push(key);
  other.push(key);
  return { mac, other };
}

interface PendingKeybinding {
  id: string;
  /** `null` goes back to the default. */
  keys: KeybindingOverride | null;
  usedBy: KeybindingConflict[];
}

function KeybindingsSection(props: { platform: Platform }): JSX.Element {
  const ids = createUniqueId();
  const [recordingId, setRecordingId] = createSignal<string | null>(null);
  const grouped = groupShortcuts(SHORTCUTS.filter((s) => !NON_REMAPPABLE.has(s.id)));

  /** A change that waits for an answer; nothing of it is stored yet. */
  const [pending, setPending] = createSignal<PendingKeybinding | null>(null);
  let stopRecording = (): void => {};
  onCleanup(() => stopRecording());

  /** The button just pressed can leave the page: stay on the row. */
  const focusRow = (id: string) => document.getElementById(`${ids}-${id}-keys`)?.focus();

  function apply(change: PendingKeybinding): void {
    for (const loser of change.usedBy) clearKeybinding(loser.id, props.platform);
    if (change.keys) setStoredKeybinding(change.id, change.keys);
    else resetStoredKeybinding(change.id);
    setPending(null);
    keybindingsChanged();
    focusRow(change.id);
  }

  function request(id: string, keys: KeybindingOverride | null, wanted: KeybindingOverride, event?: KeyboardEvent): void {
    const usedBy = keybindingConflicts(id, wanted[props.platform], props.platform, event);
    const change = { id, keys, usedBy };
    if (usedBy.length > 0) setPending(change);
    else apply(change);
  }

  function reset(s: ShortcutDescriptor): void {
    request(s.id, null, { mac: [...s.keys.mac], other: [...s.keys.other] });
  }

  /** A combination stored by an older version that does not run its command. */
  const storedConflict = (id: string): PendingKeybinding | null => {
    const keys = { mac: [...keysInForce(id, "mac")], other: [...keysInForce(id, "other")] };
    const usedBy = deadKeybinding(id, props.platform);
    return usedBy.length > 0 ? { id, keys, usedBy } : null;
  };
  const conflictOf = (id: string): PendingKeybinding | null => {
    const change = pending();
    return change?.id === id ? change : storedConflict(id);
  };

  function startRecording(id: string): void {
    stopRecording();
    setPending(null);
    setRecordingId(id);
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      // The key that pressed the button can still be down.
      if (e.repeat) return;
      if (e.key === "Escape") {
        stop();
        return;
      }
      if (e.key === "Meta" || e.key === "Control" || e.key === "Shift" || e.key === "Alt") return;
      const keys = eventToKeys(e);
      request(id, keys, keys, e);
      stop();
    };
    function stop(): void {
      window.removeEventListener("keydown", onKey, true);
      stopRecording = () => {};
      setRecordingId(null);
    }
    stopRecording = stop;
    // Capture phase + stopImmediatePropagation so the global shortcut dispatcher
    // doesn't also fire while the user is recording a chord.
    window.addEventListener("keydown", onKey, true);
  }

  function conflictText(conflict: PendingKeybinding): string {
    const command = [...new Set(conflict.usedBy.map((c) => label(c.descriptionKey)))].join(", ");
    return conflict.usedBy.some((c) => c.fixed)
      ? m.settings_kb_used_by_fixed({ command })
      : m.settings_kb_used_by({ command });
  }

  const isOverridden = (id: string): boolean => (keysInForce(id, props.platform), !!getStoredKeybindings()[id]);

  return (
    <div class="settings-section">
      <h3 class="settings-h3">{(useLocale(), label("settings_nav_keybindings"))}</h3>
      <p class="settings-hint">{(useLocale(), m.settings_kb_hint())}</p>
      <For each={[...grouped.entries()]}>
        {([group, items]) => (
          <div class="settings-kb-group">
            <div class="settings-kb-group-title">{(useLocale(), label(GROUP_TITLE_KEYS[group]))}</div>
            <For each={items}>
              {(s) => (
                <>
                <div class="settings-kb-row">
                  <span id={`${ids}-${s.id}`} class="settings-kb-desc">{(useLocale(), label(s.descriptionKey))}</span>
                  <Show when={isOverridden(s.id)}>
                    <button
                      type="button"
                      id={`${ids}-${s.id}-reset`}
                      aria-labelledby={`${ids}-${s.id}-reset ${ids}-${s.id}`}
                      class="settings-kb-reset"
                      onClick={() => reset(s)}
                      title={(useLocale(), m.settings_kb_reset())}
                      aria-label={(useLocale(), m.settings_kb_reset())}
                    >
                      <IconRotate width={13} height={13} />
                    </button>
                  </Show>
                  <button
                    type="button"
                    class={["settings-kb-keys", { "settings-kb-recording": recordingId() === s.id }]}
                    
                    id={`${ids}-${s.id}-keys`}
                    aria-labelledby={`${ids}-${s.id} ${ids}-${s.id}-keys`}
                    onClick={() => startRecording(s.id)}
                    title={(useLocale(), m.settings_kb_change())}
                  >
                    <Show
                      when={recordingId() === s.id}
                      fallback={formatBinding(keysInForce(s.id, props.platform), props.platform) || "—"}
                    >
                      {(useLocale(), m.settings_kb_recording())}
                    </Show>
                  </button>
                </div>
                <Show when={recordingId() !== s.id && conflictOf(s.id)}>
                  {(conflict) => (
                    <div class="settings-kb-row">
                      <span role="alert" class="ai-error flex-1">{(useLocale(), conflictText(conflict()))}</span>
                      <Show when={!conflict().usedBy.some((c) => c.fixed)}>
                        <Button
                          size="sm"
                          id={`${ids}-${s.id}-use`}
                          aria-labelledby={`${ids}-${s.id}-use ${ids}-${s.id}`}
                          onClick={() => apply(conflict())}
                        >
                          {(useLocale(), m.settings_kb_use_here())}
                        </Button>
                      </Show>
                      <Show when={pending()?.id === s.id}>
                        <Button
                          size="sm"
                          variant="outline"
                          id={`${ids}-${s.id}-cancel`}
                          aria-labelledby={`${ids}-${s.id}-cancel ${ids}-${s.id}`}
                          onClick={() => {
                            setPending(null);
                            focusRow(s.id);
                          }}
                        >
                          {(useLocale(), m.dialog_cancel())}
                        </Button>
                      </Show>
                    </div>
                  )}
                </Show>
                </>
              )}
            </For>
          </div>
        )}
      </For>
    </div>
  );
}
