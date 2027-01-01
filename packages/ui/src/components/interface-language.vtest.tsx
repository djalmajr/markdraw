// The texts of the interface follow the language of the app (MRK-93, MRK-92).
// Each case mounts the real component, opens what a person can leave open
// (a menu, a palette, a tooltip) and changes the language twice and back.
import { flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "@solidjs/web";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createMockProvider } from "@markdraw/ai/mock-provider.ts";
import type { AIProvider } from "@markdraw/ai/types.ts";
import type { Command } from "@markdraw/core/command-palette.ts";
import { switchLocale } from "@markdraw/i18n/solid";
import { createAiChatStore } from "../composables/create-ai-chat-store.ts";
import { createAiInlineStore } from "../composables/create-ai-inline-store.ts";
import { createAppState } from "../composables/create-app-state.ts";
import { createPaneStore } from "../composables/create-pane-store.ts";
import { AppProvider } from "../context/app-context.tsx";
import { DragDropProvider } from "../lib/dnd/index.ts";
import { AiInlineOverlay } from "./ai-inline-overlay.tsx";
import { AiPanel } from "./ai-panel.tsx";
import { AppShell } from "./app-shell.tsx";
import { CommandPalette } from "./command-palette.tsx";
import { ConfirmDialog, confirm } from "./confirm-dialog.tsx";
import { ContentToolbar } from "./content-toolbar.tsx";
import { CreateRow } from "./create-row.tsx";
import { DiagramViewer } from "./diagram-viewer.tsx";
import { aiDiffField, proposeAiDiff } from "./editor-diff.ts";
import { EditorToolbar } from "./editor-toolbar.tsx";
import { Editor } from "./editor.tsx";
import { EmptyState } from "./empty-state.tsx";
import { FileTree } from "./file-tree.tsx";
import { FrontmatterPanel } from "./frontmatter-panel.tsx";
import { HtmlPreview } from "./html-preview.tsx";
import { ImageLightbox } from "./image-lightbox.tsx";
import { Palette } from "./palette.tsx";
import { PaneSplitter } from "./pane-splitter.tsx";
import { Preview } from "./preview.tsx";
import { QuickOpen } from "./quick-open.tsx";
import { RightPanelTabs } from "./right-panel-tabs.tsx";
import { SearchOverlay } from "./search-overlay.tsx";
import { SymbolPalette } from "./symbol-palette.tsx";
import { TabBar } from "./tab-bar.tsx";
import { WorkspaceSymbolPalette } from "./workspace-symbol-palette.tsx";
import { ZoomControls } from "./zoom-controls.tsx";

type Locale = "en" | "pt-BR" | "es";
const LOCALES: Locale[] = ["en", "pt-BR", "es"];
const noop = () => {};

function speak(locale: Locale): void {
  switchLocale(locale);
  flush();
}

const animations = Object.getOwnPropertyDescriptor(document, "getAnimations");
beforeEach(() => {
  Object.defineProperty(document, "getAnimations", { configurable: true, value: () => [] });
  speak("en");
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  speak("en");
  localStorage.clear();
  vi.restoreAllMocks();
  if (animations) Object.defineProperty(document, "getAnimations", animations);
  else Reflect.deleteProperty(document, "getAnimations");
});

/** What the page says: the text of each element and the attributes a person hears or sees. */
function said(): string[] {
  const out: string[] = [];
  for (const el of document.body.querySelectorAll("*")) {
    for (const name of ["aria-label", "title", "placeholder"]) {
      const value = el.getAttribute(name);
      if (value) out.push(`${name}=${value}`);
    }
    const own = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join("").trim();
    if (own) out.push(own);
  }
  return out;
}

/** Rows are [English, Portuguese, Spanish]; `title=…` names an attribute, a bare string is a text. */
type Rows = [string, string, string][];

/** Every text of the row is there in its language, and the ones of the other languages are not. */
function expectSaid(rows: Rows, locale: Locale): void {
  const at = LOCALES.indexOf(locale);
  const now = said();
  for (const row of rows) {
    expect(now, `${locale}: ${row[at]}`).toContain(row[at]);
    for (const other of row) if (other !== row[at]) expect(now, `${locale}: not ${other}`).not.toContain(other);
  }
}

function followsTheLanguage(rows: Rows): void {
  for (const locale of ["en", "pt-BR", "es", "pt-BR", "en"] as const) {
    speak(locale);
    expectSaid(rows, locale);
  }
}

const both = (en: string, pt: string, es: string): Rows => [
  [`aria-label=${en}`, `aria-label=${pt}`, `aria-label=${es}`],
  [`title=${en}`, `title=${pt}`, `title=${es}`],
];
const label = (en: string, pt: string, es: string): Rows => [[`aria-label=${en}`, `aria-label=${pt}`, `aria-label=${es}`]];

function appState() {
  return createAppState({
    applyTheme: noop,
    convertAdoc: async () => ({ html: "", frontmatter: null }),
    convertMarkdown: async () => ({ html: "", frontmatter: null }),
    getStoredTheme: () => "system",
  });
}

function ContentBar(): JSX.Element {
  return (
    <ContentToolbar
      autoRefresh
      fontFamilies={[{ id: "serif", label: "Serif" }]}
      fontPrefs={{ fontFamily: "serif", fontSize: 15 } as never}
      fontSizes={[14, 15, 16]}
      onFind={noop}
      onFontPrefsChange={noop}
      onToggleAutoRefresh={noop}
      tableWrap={false}
      onToggleTableWrap={noop}
    />
  );
}

function EditorBar(props: { mode?: "tabs" | "spaces" }): JSX.Element {
  return (
    <EditorToolbar
      searchOpen={false}
      showInvisibles={false}
      showLineNumbers
      showSyncScroll
      indentMode={props.mode ?? "spaces"}
      indentSize={2}
      syncScroll
      wrapText
      canRedo
      canUndo
      onRedo={noop}
      onToggleFind={noop}
      onIndentChange={noop}
      onUndo={noop}
      onToggleShowInvisibles={noop}
      onToggleShowLineNumbers={noop}
      onToggleWrapText={noop}
      onToggleSyncScroll={noop}
    />
  );
}

describe("toolbars", () => {
  it("the preview toolbar", () => {
    render(() => <ContentBar />);
    followsTheLanguage([
      ...label("Reload when the file changes on disk", "Recarregar quando o arquivo mudar no disco", "Recargar cuando el archivo cambie en el disco"),
      ...label("Wrap wide tables", "Quebrar tabelas largas", "Ajustar tablas anchas"),
      ...label("Find in preview", "Buscar na visualização", "Buscar en la vista previa"),
      ...label("Decrease font size", "Diminuir tamanho da fonte", "Reducir tamaño de la fuente"),
      ...label("Increase font size", "Aumentar tamanho da fonte", "Aumentar tamaño de la fuente"),
      ...label("Font family (Serif)", "Família da fonte (Serif)", "Familia de la fuente (Serif)"),
    ]);
  });

  it("the editor toolbar, with its indentation menu open", async () => {
    render(() => <EditorBar />);
    fireEvent.click(screen.getByRole("button", { name: "Indent settings (Spaces: 2)" }));
    await waitFor(() => expect(screen.getAllByRole("menuitemradio")).toHaveLength(4));
    followsTheLanguage([
      ...label("Find in editor", "Buscar no editor", "Buscar en el editor"),
      ...label("Undo", "Desfazer", "Deshacer"),
      ...label("Redo", "Refazer", "Rehacer"),
      ...label("Show line numbers", "Mostrar números de linha", "Mostrar números de línea"),
      ...label("Show invisibles", "Mostrar invisíveis", "Mostrar invisibles"),
      ...label("Wrap text", "Quebrar linha", "Ajustar texto"),
      ...label("Sync scroll", "Rolagem sincronizada", "Desplazamiento sincronizado"),
      ...label("Indent settings (Spaces: 2)", "Configurações de indentação (Espaços: 2)", "Ajustes de indentación (Espacios: 2)"),
      ["Spaces: 4", "Espaços: 4", "Espacios: 4"],
      ["Tabs: 2", "Tabulações: 2", "Tabulaciones: 2"],
    ]);
  });

  it.each([
    [ContentBar, "Wrap wide tables", ["Wrap wide tables (no horizontal scroll)", "Quebrar tabelas largas (sem rolagem horizontal)", "Ajustar tablas anchas (sin desplazamiento horizontal)"]],
    [ContentBar, "Reload when the file changes on disk", ["Reload when the file changes on disk", "Recarregar quando o arquivo mudar no disco", "Recargar cuando el archivo cambie en el disco"]],
    [ContentBar, "Find in preview", ["Find in preview", "Buscar na visualização", "Buscar en la vista previa"]],
    [ContentBar, "Decrease font size", ["Decrease font size", "Diminuir tamanho da fonte", "Reducir tamaño de la fuente"]],
    [ContentBar, "Increase font size", ["Increase font size", "Aumentar tamanho da fonte", "Aumentar tamaño de la fuente"]],
    [EditorBar, "Find in editor", ["Find in editor", "Buscar no editor", "Buscar en el editor"]],
    [EditorBar, "Undo", ["Undo", "Desfazer", "Deshacer"]],
    [EditorBar, "Redo", ["Redo", "Refazer", "Rehacer"]],
    [EditorBar, "Show line numbers", ["Line numbers", "Números de linha", "Números de línea"]],
    [EditorBar, "Show invisibles", ["Show invisibles", "Mostrar invisíveis", "Mostrar invisibles"]],
    [EditorBar, "Wrap text", ["Wrap text", "Quebrar linha", "Ajustar texto"]],
    [EditorBar, "Sync scroll", ["Sync scroll", "Rolagem sincronizada", "Desplazamiento sincronizado"]],
    [EditorBar, "Indent settings (Spaces: 2)", ["Spaces: 2", "Espaços: 2", "Espacios: 2"]],
  ] as [() => JSX.Element, string, [string, string, string]][])("an open tooltip (%#: %s)", async (Bar, name, texts) => {
    render(() => <Bar />);
    const button = screen.getByRole("button", { name });
    button.focus();
    fireEvent.focus(button);
    await waitFor(() => expect(said()).toContain(texts[0]), { timeout: 3000 });
    followsTheLanguage([texts]);
  });
});

describe("tabs", () => {
  it("the new-tab button, an empty tab and the menu of a tab", async () => {
    const pane = createPaneStore("language-pane");
    pane.tabs.openTab({ kind: "file", name: "New Tab", path: "" }, "root");
    flush();
    render(() => (
      <DragDropProvider>
        <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={noop} onCloseTab={noop} onNewTab={noop} onMoveToOtherPane={noop} />
      </DragDropProvider>
    ));
    fireEvent.contextMenu(document.querySelector(".tab-bar-item")!);
    await waitFor(() => expect(said()).toContain("Move to Other Pane"));
    followsTheLanguage([
      ...both("New Tab", "Nova aba", "Pestaña nueva"),
      ["New Tab", "Nova aba", "Pestaña nueva"],
      ["Move to Other Pane", "Mover para o outro painel", "Mover al otro panel"],
    ]);
  });

  it("the hint of a temporary tab follows the language (MRK-224)", () => {
    const pane = createPaneStore("language-pane");
    pane.tabs.openTab({ kind: "file", name: "note.md", path: "note.md" }, "root", { preview: true });
    flush();
    render(() => (
      <DragDropProvider>
        <TabBar paneIndex={0} tabStore={pane.tabs} onActivateTab={noop} onCloseTab={noop} onNewTab={noop} onMoveToOtherPane={noop} />
      </DragDropProvider>
    ));
    followsTheLanguage([
      ["Temporary: double-click to keep it open", "Temporária: clique duas vezes para mantê-la aberta", "Temporal: haz doble clic para mantenerla abierta"],
    ]);
  });

  it.each([
    [1, ["Open in Split Pane", "Abrir em painel dividido", "Abrir en panel dividido"]],
    [2, ["Move to Other Pane", "Mover para o outro painel", "Mover al otro panel"]],
  ] as [number, [string, string, string]][])("the shell names the move of a tab with %i pane(s)", async (panes, texts) => {
    let state!: ReturnType<typeof createAppState>;
    render(() => {
      state = appState();
      return (
        <AppShell
          state={state}
          showToolbar
          hasRoot
          showEditorTabs
          showNavButtons={false}
          showSidebar={false}
          toolbarFilePath="note.md"
          toolbarRootName="vault"
          onGoBack={noop}
          onGoForward={noop}
          onLoadFile={noop}
          onMoveTab={noop}
          onOpenFolder={noop}
        />
      );
    });
    state.paneManager.activePane().tabs.openTab({ kind: "file", name: "note.md", path: "note.md" }, "/vault");
    flush();
    if (panes === 2) state.paneManager.splitFromActive();
    flush();
    fireEvent.contextMenu(document.querySelector(".tab-bar-item")!);
    await waitFor(() => expect(said()).toContain(texts[0]));
    followsTheLanguage([texts]);
  });

  it("the scroll buttons of the right panel", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100);
    render(() => (
      <DragDropProvider>
        <RightPanelTabs
          tabs={[{ id: "toc", kind: "toc", title: "Outline" }]}
          activeId="toc"
          onSelect={noop}
          onClose={noop}
          onCloseOthers={noop}
          onCloseToRight={noop}
          onCloseAll={noop}
        />
      </DragDropProvider>
    ));
    await waitFor(() => expect(said()).toContain("aria-label=Scroll tabs left"));
    followsTheLanguage([
      ...label("Scroll tabs left", "Rolar abas para a esquerda", "Desplazar pestañas a la izquierda"),
      ...label("Scroll tabs right", "Rolar abas para a direita", "Desplazar pestañas a la derecha"),
    ]);
  });
});

describe("file tree", () => {
  const root = (id: string) => ({ id, name: id, entries: [{ kind: "file" as const, name: "a.md", path: "a.md" }], collapsed: false });

  function mountTree() {
    let state!: ReturnType<typeof createAppState>;
    render(() => (
      <AppProvider state={(state = appState())}>
        <FileTree
          roots={[root("vault"), root("other")]}
          selectedPath={null}
          selectedRootId={null}
          onSelect={noop}
          onAddToChat={noop}
          onCloseRoot={noop}
          onCopy={noop}
          onCopyPath={noop}
          onCreate={noop}
          onMove={noop}
          onReorderRoots={noop}
          onRevealInFileManager={noop}
          onToggleRespectGitignore={noop}
          onToggleShowAllDirs={noop}
          onToggleShowAllFiles={noop}
          onToggleShowHiddenEntries={noop}
        />
      </AppProvider>
    ));
    return state;
  }

  it("the buttons of the sidebar", () => {
    mountTree();
    fireEvent.input(screen.getByPlaceholderText("Filter files…"), { target: { value: "a" } });
    flush();
    followsTheLanguage([
      ...both("Workspace actions", "Ações do workspace", "Acciones del espacio de trabajo"),
      ...both("Tree options", "Opções da árvore", "Opciones del árbol"),
      ...label("Clear filter", "Limpar filtro", "Limpiar filtro"),
      ...label("Reorder root", "Reordenar raiz", "Reordenar raíz"),
      ["title=Drag to reorder", "title=Arraste para reordenar", "title=Arrastra para reordenar"],
    ]);
  });

  it("the open menu of the tree options", async () => {
    mountTree();
    fireEvent.click(screen.getByRole("button", { name: "Tree options" }));
    await waitFor(() => expect(said()).toContain("Show Hidden"));
    followsTheLanguage([
      ["Show Hidden", "Mostrar ocultos", "Mostrar ocultos"],
      ["Show All Folders", "Mostrar todas as pastas", "Mostrar todas las carpetas"],
      ["Show All Files", "Mostrar todos os arquivos", "Mostrar todos los archivos"],
    ]);
    speak("pt-BR");
    expect(screen.getByRole("menuitemcheckbox", { name: "Mostrar ocultos" })).not.toBeNull();
    expect(screen.queryByRole("menuitemcheckbox", { name: "Show Hidden" })).toBeNull();
  });

  it("the open menu of a workspace", async () => {
    const state = mountTree();
    state.setMoveClipboard({ mode: "copy", rootId: "other", entry: { kind: "file", name: "a.md", path: "a.md" } } as never);
    flush();
    fireEvent.click(screen.getAllByRole("button", { name: "Workspace actions" })[0]!);
    await waitFor(() => expect(said()).toContain("Close Workspace"));
    followsTheLanguage([
      ["New File", "Novo arquivo", "Nuevo archivo"],
      ["New Folder", "Nova pasta", "Nueva carpeta"],
      ["Paste", "Colar", "Pegar"],
      ["Add to chat", "Adicionar ao chat", "Añadir al chat"],
      ["Expand All", "Expandir tudo", "Expandir todo"],
      ["Open in File Manager", "Abrir no gerenciador de arquivos", "Abrir en el gestor de archivos"],
      ["Copy path", "Copiar caminho", "Copiar ruta"],
      ["Close Workspace", "Fechar workspace", "Cerrar espacio de trabajo"],
    ]);
  });

  it("the name field of a new folder", () => {
    render(() => <CreateRow kind="folder" indent={0} icon={<i />} onCommit={noop} onCancel={noop} />);
    followsTheLanguage([["placeholder=folder", "placeholder=pasta", "placeholder=carpeta"]]);
  });
});

describe("palettes", () => {
  const command = (id: string, group: Command["group"]): Command => ({ id, group, title: `${id}!`, run: noop });

  it("the groups of the open command palette, and its answer to a query without results", () => {
    render(() => (
      <CommandPalette
        open
        platform="other"
        onClose={noop}
        commands={(["File", "View", "AI", "Theme", "Workspace", "Help", "Language"] as const).map((g, i) => command(`c${i}`, g))}
      />
    ));
    followsTheLanguage([
      ["File", "Arquivo", "Archivo"],
      ["View", "Visualização", "Vista"],
      ["AI", "IA", "IA"],
      ["Theme", "Tema", "Tema"],
      ["Workspace", "Workspace", "Espacio de trabajo"],
      ["Help", "Ajuda", "Ayuda"],
      ["Language", "Idioma", "Idioma"],
    ]);
    fireEvent.input(screen.getByRole("combobox"), { target: { value: "zzzqx" } });
    flush();
    followsTheLanguage([
      ["No matching command", "Nenhum comando correspondente", "Ningún comando coincide"],
      ...both("Clear search", "Limpar busca", "Limpiar búsqueda"),
    ]);
  });

  it("finds a command by its title in the language of the screen, and not by the English one", () => {
    speak("pt-BR");
    render(() => <CommandPalette open platform="other" onClose={noop} commands={[{ ...command("s", "File"), title: "Salvar" }]} />);
    const type = (value: string) => {
      fireEvent.input(screen.getByRole("combobox"), { target: { value } });
      flush();
      return screen.queryAllByRole("option").map((o) => o.querySelector(".quick-open-row-name")!.textContent);
    };
    expect(type("salv")).toEqual(["Salvar"]);
    expect(type("save")).toEqual([]);
  });

  it("finds a command by its group in the language of the screen, with the palette open while it changes", () => {
    render(() => (
      <CommandPalette open platform="other" onClose={noop} commands={[command("s", "File"), command("v", "View"), command("h", "Help")]} />
    ));
    const rows = () => screen.queryAllByRole("option").map((o) => o.getAttribute("data-palette-key"));
    const type = (value: string) => {
      fireEvent.input(screen.getByRole("combobox"), { target: { value } });
      flush();
      return rows();
    };
    expect(type("arquivo")).toEqual([]);
    speak("pt-BR");
    expect(rows()).toEqual(["s"]);
    speak("es");
    expect(rows()).toEqual([]);
    expect(type("archivo")).toEqual(["s"]);
    speak("pt-BR");
    expect(type("visualização")).toEqual(["v"]);
    expect(type("visualizacao")).toEqual(["v"]);
    expect(type("view")).toEqual(["v"]);
    expect(type("file")).toEqual(["s"]);
  });

  it.each([
    ["no command", () => <CommandPalette open commands={[]} platform="other" onClose={noop} />, ["No commands available", "Nenhum comando disponível", "No hay comandos disponibles"]],
    ["no heading", () => <SymbolPalette open headings={[]} onSelect={noop} onClose={noop} />, ["No headings in this document", "Nenhum título neste documento", "No hay títulos en este documento"]],
    ["no heading in the workspace", () => <WorkspaceSymbolPalette open symbols={[]} onSelect={noop} onClose={noop} />, ["No headings in any document", "Nenhum título em nenhum documento", "No hay títulos en ningún documento"]],
    ["no file", () => <QuickOpen open files={[]} onSelect={noop} onClose={noop} />, ["No files in workspace", "Nenhum arquivo no workspace", "No hay archivos en el espacio de trabajo"]],
  ] as [string, () => JSX.Element, [string, string, string]][])("%s", (_name, View, texts) => {
    render(() => <View />);
    followsTheLanguage([texts]);
  });

  it.each([
    ["heading", () => <SymbolPalette open headings={[{ line: 4, text: "Intro", level: 1 } as never]} onSelect={noop} onClose={noop} />, ["No matching heading", "Nenhum título correspondente", "Ningún título coincide"]],
    [
      "workspace heading",
      () => <WorkspaceSymbolPalette open symbols={[{ rootId: "r", path: "a.md", heading: { line: 4, text: "Intro", level: 1 } } as never]} onSelect={noop} onClose={noop} />,
      ["No matching heading", "Nenhum título correspondente", "Ningún título coincide"],
    ],
    [
      "file",
      () => <QuickOpen open files={[{ rootId: "r", rootName: "r", name: "a.md", path: "a.md", parentDir: "" } as never]} onSelect={noop} onClose={noop} />,
      ["No matches", "Nenhuma ocorrência", "Sin coincidencias"],
    ],
  ] as [string, () => JSX.Element, [string, string, string]][])("a %s query without results", (_name, View, texts) => {
    render(() => <View />);
    fireEvent.input(screen.getByRole("combobox"), { target: { value: "zzzqx" } });
    flush();
    followsTheLanguage([texts]);
  });

  it("the line of a heading", () => {
    render(() => <SymbolPalette open headings={[{ line: 4, text: "Intro", level: 1 } as never]} onSelect={noop} onClose={noop} />);
    followsTheLanguage([["line 5", "linha 5", "línea 5"]]);
  });

  it("a palette whose host gives no text", () => {
    render(() => <Palette open items={[]} filter={() => []} getKey={String} renderRow={() => <i />} onSelect={noop} onClose={noop} />);
    followsTheLanguage([
      ...label("Palette", "Paleta", "Paleta"),
      ["placeholder=Type to filter…", "placeholder=Digite para filtrar…", "placeholder=Escribe para filtrar…"],
      ["Nothing to show", "Nada para mostrar", "Nada que mostrar"],
    ]);
  });
});

describe("document area", () => {
  it("the title of the front matter", () => {
    render(() => <FrontmatterPanel frontmatter={{ title: "Doc" } as never} currentFilePath="a.md" onNavigate={noop} />);
    followsTheLanguage([["Properties", "Propriedades", "Propiedades"]]);
  });

  it("the find bar of the preview", () => {
    render(() => <SearchOverlay visible onClose={noop} />);
    followsTheLanguage([
      ["placeholder=Find in page...", "placeholder=Buscar na página...", "placeholder=Buscar en la página..."],
      ...both("Ignore case", "Ignorar maiúsculas e minúsculas", "Ignorar mayúsculas y minúsculas"),
      ...both("Ignore accents", "Ignorar acentos", "Ignorar acentos"),
      ...label("Previous", "Anterior", "Anterior"),
      ...label("Next", "Próximo", "Siguiente"),
      ...label("Close", "Fechar", "Cerrar"),
    ]);
  });

  it("the find bar of the editor", () => {
    render(() => (
      <Editor
        content="text"
        darkMode={false}
        findTrigger={0}
        indentMode="spaces"
        indentSize={2}
        redoTrigger={0}
        searchOpen
        showInvisibles={false}
        showLineNumbers
        syncScrollActive={false}
        syncScrollTargetRatio={null}
        syncScrollTargetVersion={0}
        undoTrigger={0}
        wrapText
        onChange={noop}
        onHistoryStateChange={noop}
        onScrollRatioChange={noop}
        onSearchOpenChange={noop}
      />
    ));
    followsTheLanguage([["placeholder=Find in editor...", "placeholder=Buscar no editor...", "placeholder=Buscar en el editor..."]]);
  });

  it("the Keep and Undo buttons of an edit under review", () => {
    const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: "a\nOLD\nc", extensions: [aiDiffField] }) });
    try {
      proposeAiDiff(view, "OLD", "NEW");
      const buttons = () => [...document.querySelectorAll(".cm-ai-diff-btn")].map((b) => b.textContent!.replace(/ \(.*/, ""));
      expect(buttons()).toEqual(["Undo", "Keep"]);
      speak("pt-BR");
      expect(buttons()).toEqual(["Desfazer", "Manter"]);
      speak("es");
      expect(buttons()).toEqual(["Deshacer", "Mantener"]);
      const gone = document.querySelector(".cm-ai-diff-btn")!;
      view.destroy();
      speak("en");
      expect(gone.textContent).toContain("Deshacer");
    } finally {
      view.destroy();
    }
  });

  it("the zoom buttons without texts of the host", () => {
    render(() => <ZoomControls scale={1} onZoomIn={noop} onZoomOut={noop} onFit={noop} onReset={noop} onClose={noop} />);
    followsTheLanguage([
      ["aria-label=Zoom out", "aria-label=Diminuir zoom", "aria-label=Alejar"],
      ["title=Zoom out (−)", "title=Diminuir zoom (−)", "title=Alejar (−)"],
      ["aria-label=Zoom in", "aria-label=Aumentar zoom", "aria-label=Acercar"],
      ["title=Zoom in (+)", "title=Aumentar zoom (+)", "title=Acercar (+)"],
      ...both("Fit", "Ajustar", "Ajustar"),
      ["aria-label=Reset", "aria-label=Restaurar", "aria-label=Restablecer"],
      ["title=Reset (0)", "title=Restaurar (0)", "title=Restablecer (0)"],
      ["aria-label=Close", "aria-label=Fechar", "aria-label=Cerrar"],
      ["title=Close (Esc)", "title=Fechar (Esc)", "title=Cerrar (Esc)"],
    ]);
  });

  it.each([
    ["diagram", () => <DiagramViewer svg={[document.createElementNS("http://www.w3.org/2000/svg", "svg")]} onClose={noop} />, ["Diagram viewer", "Visualizador de diagramas", "Visor de diagramas"]],
    ["image", () => <ImageLightbox src="a.png" onClose={noop} />, ["Image viewer", "Visualizador de imagens", "Visor de imágenes"]],
  ] as [string, () => JSX.Element, [string, string, string]][])("the %s viewer", (_name, View, texts) => {
    render(() => <View />);
    followsTheLanguage(label(...texts));
  });

  it("the frame of an HTML document and the splitter of the panes", () => {
    render(() => (
      <>
        <HtmlPreview content="<p>x</p>" />
        <PaneSplitter ratio={0.5} onResize={noop} />
      </>
    ));
    followsTheLanguage([
      ["title=HTML preview", "title=Visualização de HTML", "title=Vista previa de HTML"],
      [
        "title=Drag to resize · double-click to reset",
        "title=Arraste para redimensionar · clique duplo para restaurar",
        "title=Arrastra para cambiar el tamaño · doble clic para restablecer",
      ],
    ]);
  });

  it("the size menu of an image and the toggles of the table of contents", async () => {
    const toc = document.body.appendChild(document.createElement("aside"));
    const html =
      '<div id="toc"><ul><li><a href="#a">A</a><ul><li><a href="#b">B</a></li></ul></li></ul></div><h2 id="a">A</h2><h3 id="b">B</h3><p><img src="data:image/png;base64,AA=="></p>';
    const { container } = render(() => (
      <Preview
        html={html}
        frontmatter={null}
        loading={false}
        searchOpen={false}
        syncScrollActive={false}
        syncScrollTargetRatio={null}
        syncScrollTargetVersion={0}
        wrapTables={false}
        findTrigger={0}
        pendingFragment={null}
        tocContainer={toc}
        tocVisible
        currentFilePath="doc.md"
        onFragmentHandled={noop}
        onNavigate={noop}
        onScrollRatioChange={noop}
        onSearchOpenChange={noop}
        onTocChange={noop}
      />
    ));
    await waitFor(() => expect(toc.querySelector(".toc-toggle")).not.toBeNull());
    fireEvent.click(container.querySelector("article img")!);
    await waitFor(() => expect(said()).toContain("title=Small"));
    followsTheLanguage([
      ...label("Toggle section", "Alternar seção", "Alternar sección"),
      ["title=Small", "title=Pequeno", "title=Pequeño"],
      ["title=Fit (default)", "title=Ajustar (padrão)", "title=Ajustar (predeterminado)"],
      ["title=Full width", "title=Largura total", "title=Ancho completo"],
      ["title=Original size", "title=Tamanho original", "title=Tamaño original"],
      ["title=Zoom (open viewer)", "title=Zoom (abrir visualizador)", "title=Zoom (abrir visor)"],
    ]);
  });

  it("the recent items of the first screen", () => {
    const docs = { name: "Docs", path: "/docs", rootName: "Docs", rootPath: "/docs" };
    render(() => (
      <EmptyState
        hasRoot={false}
        showRecentHistory
        onToggleFavorite={noop}
        recentFolders={[{ name: "Docs", path: "/docs" }, { name: "Other", path: "/other" }]}
        favorites={[docs]}
      />
    ));
    followsTheLanguage([
      ...label("Unpin Docs", "Desafixar Docs", "Desfijar Docs"),
      ...label("Pin Other", "Fixar Other", "Fijar Other"),
      ...label("Remove Docs", "Remover Docs", "Quitar Docs"),
    ]);
  });
});

describe("chat and dialogs", () => {
  const NO_PROVIDER = [
    ["en", "No AI provider configured"],
    ["pt-BR", "Nenhum provedor de IA configurado"],
    ["es", "Ningún proveedor de IA configurado"],
    ["en", "No AI provider configured"],
  ] as const;
  const failing = (message: string) =>
    ({
      ...createMockProvider({ reply: () => "" }),
      async *chat() {
        yield { type: "error", code: "unknown", message };
      },
    }) as AIProvider;

  it("the group of suggestions and the default reasoning level", () => {
    const store = createAiChatStore({ getProvider: () => createMockProvider({ reply: () => "ok", chunkDelayMs: 0 }) });
    render(() => (
      <AiPanel
        store={store}
        contextItems={[{ id: "f", kind: "file", label: "doc.md", content: "x" }]}
        providerLabel="Mock"
        currentModel="p/m"
        reasoningLevels={["low", "high"]}
        onReasoningEffortChange={noop}
      />
    ));
    followsTheLanguage([
      ...label("Suggestions", "Sugestões", "Sugerencias"),
      ["default", "padrão", "predeterminado"],
      ...label("Scroll to bottom", "Ir para o fim", "Ir al final"),
    ]);
  });

  it("the error of a chat without a provider, on the screen; the words of a provider stay as they came", async () => {
    let provider: AIProvider | null = null;
    const store = createAiChatStore({ getProvider: () => provider });
    render(() => <AiPanel store={store} contextItems={[]} providerLabel="Mock" />);
    const alert = () => document.querySelector('.ai-error[role="alert"]')?.textContent;
    await store.sendMessage("hi");
    flush();
    for (const [locale, text] of NO_PROVIDER) {
      speak(locale);
      expect(alert()).toBe(text);
    }
    provider = failing("model overloaded");
    await store.sendMessage("hi");
    flush();
    for (const locale of ["en", "pt-BR", "es"] as const) {
      speak(locale);
      expect(alert()).toBe("model overloaded");
    }
    provider = failing("");
    await store.sendMessage("hi");
    flush();
    expect(alert()).toBe("Algo salió mal. Inténtalo de nuevo.");
  });

  it("the errors of the inline assistant, on the screen", async () => {
    let provider: AIProvider | null = null;
    const store = createAiInlineStore({ getProvider: () => provider });
    render(() => <AiInlineOverlay store={store} />);
    const error = () => document.querySelector(".ai-inline-overlay .ai-error")?.textContent;
    const ask = async () => {
      store.openFor({ from: 0, to: 4, text: "text" }, null, noop);
      flush();
      await store.run("rewrite");
      flush();
    };
    await ask();
    for (const [locale, text] of NO_PROVIDER) {
      speak(locale);
      expect(error()).toBe(text);
    }
    provider = failing("bad key");
    await ask();
    for (const locale of ["en", "pt-BR", "es"] as const) {
      speak(locale);
      expect(error()).toBe("bad key");
    }
    // An answer with no diagram in it.
    provider = createMockProvider({ reply: () => "", chunkDelayMs: 0 });
    store.openForDiagram({ contentFrom: 0, contentTo: 0, isEmpty: true, existingSource: "" }, null, noop);
    flush();
    await store.runDiagram("two boxes");
    flush();
    for (const [locale, text] of [
      ["en", "Something went wrong. Please try again."],
      ["pt-BR", "Algo deu errado. Tente novamente."],
      ["es", "Algo salió mal. Inténtalo de nuevo."],
    ] as const) {
      speak(locale);
      expect(error()).toBe(text);
    }
  });

  it("the buttons of a confirmation without texts of its own", async () => {
    render(() => <ConfirmDialog />);
    const answer = confirm({ title: "Sure?" });
    flush();
    followsTheLanguage([
      ["Cancel", "Cancelar", "Cancelar"],
      ["Confirm", "Confirmar", "Confirmar"],
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await answer).toBe(false);
  });
});
