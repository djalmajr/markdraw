import { beforeEach, describe, expect, it, mock } from "bun:test";
import type { FSEntry } from "@markdraw/core/types.ts";
import type { AppState } from "@markdraw/ui/composables/create-app-state.ts";
import { resolveNavigationTarget } from "./navigation-target.ts";

interface ToastOptions {
  title: string;
  description: string;
  duration?: number;
}

const toasts: ToastOptions[] = [];
let readTreeResult: FSEntry[] | Error = new Error("not a directory");
let readFileResult: string | Error = new Error("not a file");
const fsCalls: string[] = [];

// Desktop-only modules: navigation talks to Tauri through ./fs.ts and to the
// UI toast store. Stub both so the navigation decision runs without a host.
mock.module("./fs.ts", () => ({
  readTree: async (path: string) => {
    fsCalls.push(`tree:${path}`);
    if (readTreeResult instanceof Error) throw readTreeResult;
    return readTreeResult;
  },
  readFileContent: async (path: string) => {
    fsCalls.push(`file:${path}`);
    if (readFileResult instanceof Error) throw readFileResult;
    return readFileResult;
  },
}));
mock.module("@markdraw/ui/components/ui/toast.tsx", () => ({
  showToast: (options: ToastOptions) => {
    toasts.push(options);
  },
}));

/** The questions, the answers that wait for them, and what Rust says of a link. */
const questions: Array<{ title: string; description?: string }> = [];
const answers: boolean[] = [];
const followed: Array<Record<string, unknown>> = [];
let destinations: unknown[] = [];
mock.module("./chaos-invoke.ts", () => ({
  invoke: async (command: string, args: Record<string, unknown>) => {
    if (command !== "reply_link_destination") throw new Error(command);
    followed.push(args);
    const next = destinations.shift();
    if (next instanceof Error) throw next;
    return next;
  },
}));

// Dynamic import so the module-level mocks above are installed first.
const { createNavigation, visiblePath } = await import("./navigation.ts");

function makeNavigation(
  entriesByRoot: Record<string, string[]>,
  overrides: Record<string, string> = {},
  history?: { stack: Array<{ path: string; rootId: string }>; index: number },
  selectedRoot = "root",
) {
  const loaded: Array<{ entry: FSEntry; rootId?: string }> = [];
  const opened: Array<{ entry: FSEntry; rootId: string; pinned: boolean; pushHistory: boolean }> = [];
  const fragments: Array<{ fragment: string | null; paneId?: string | null }> = [];
  const foldersOpened: string[] = [];
  const htmlTargets: Array<{ paneId: string; target: { rootId: string; path: string; fragment: string } | null }> = [];
  const rootsAdded: Array<{ id: string; name: string; collapsed: boolean; entries: FSEntry[] }> = [];
  const selectedRoots: Array<string | null> = [];
  const roots = new Map(Object.keys(entriesByRoot).map((id) => [id, `/work/${id}`]));
  for (const [id, path] of Object.entries(overrides)) roots.set(id, path);
  const state = {
    setPendingFragment: (fragment: string | null, paneId?: string | null) => {
      fragments.push({ fragment, paneId });
    },
    // The document the links are in: a tab of "root".
    paneManager: { activePane: () => ({
      paneId: "pane-0",
      selectedRootId: () => selectedRoot,
      tabs: { getActiveTab: () => ({ rootId: "root", filePath: "source.md" }) },
    }) },
    setPendingHtmlNavigation: (paneId: string, target: { rootId: string; path: string; fragment: string } | null) => htmlTargets.push({ paneId, target }),
    navStack: () => history?.stack ?? [],
    navIndex: () => history?.index ?? -1,
    setNavIndex: () => {},
    selectedRootId: () => selectedRoot,
    findEntryByPath: (path: string, rootId?: string): FSEntry | null => {
      const files = entriesByRoot[rootId ?? "root"] ?? [];
      return files.includes(path)
        ? { name: path.split("/").pop()!, path, kind: "file" }
        : null;
    },
    rootsList: () => [...roots.keys()].map((id) => ({ id, name: id })),
    showHiddenEntries: () => false,
    addRoot: (root: { id: string; name: string; collapsed: boolean; entries: FSEntry[] }) => { rootsAdded.push(root); },
    setSelectedRootId: (id: string | null) => { selectedRoots.push(id); },
    setSidebarVisible: () => {},
    setSelectedFile: () => {},
    setHtml: () => {},
  } as unknown as AppState;
  const navigation = createNavigation({
    loadFileContent: (entry, _pushHistory, _force, rootId) => {
      loaded.push({ entry, rootId });
      return Promise.resolve();
    },
    rootPaths: () => roots,
    state,
    onOpenFile: (entry, rootId, pinned, pushHistory) => {
      opened.push({ entry, rootId, pinned, pushHistory });
      return Promise.resolve();
    },
    onOpenFolder: async (path) => { foldersOpened.push(path); return !path.includes("refused"); },
    confirm: async ({ title, description }) => {
      questions.push({ title, description });
      return answers.shift() ?? false;
    },
  });
  return { foldersOpened, navigation, loaded, opened, fragments, htmlTargets, rootsAdded, selectedRoots };
}

describe("createNavigation.handleNavigate — links .html sem irmão .adoc", () => {
  beforeEach(() => {
    toasts.length = 0;
    fsCalls.length = 0;
    readTreeResult = new Error("not a directory");
    readFileResult = new Error("not a file");
  });

  it("abre o .html quando o .adoc irmão não existe", async () => {
    const { navigation, opened, loaded, htmlTargets } = makeNavigation({
      root: ["diagrams/arquitetura.html"],
    });
    await navigation.handleNavigate("diagrams/arquitetura.adoc", "secao");
    expect(opened.map((call) => [call.entry.path, call.rootId, call.pinned, call.pushHistory]))
      .toEqual([["diagrams/arquitetura.html", "root", false, true]]);
    // Link clicks go through tab actions — never through the raw loader.
    expect(loaded).toEqual([]);
    expect(htmlTargets.at(-1)).toEqual({ paneId: "pane-0", target: { rootId: "root", path: "diagrams/arquitetura.html", fragment: "secao" } });
    expect(toasts).toEqual([]);
  });

  it("prefere o .adoc quando ele existe ao lado do .html", async () => {
    const { navigation, opened } = makeNavigation({
      root: ["diagrams/arquitetura.adoc", "diagrams/arquitetura.html"],
    });
    await navigation.handleNavigate("diagrams/arquitetura.adoc", "secao");
    expect(opened.map((call) => call.entry.path)).toEqual(["diagrams/arquitetura.adoc"]);
    expect(toasts).toEqual([]);
  });

  it("mantém a falha anterior quando nenhum dos dois existe", async () => {
    const { navigation, opened, fragments } = makeNavigation({ root: [] });
    await navigation.handleNavigate("diagrams/arquitetura.adoc", "secao");
    expect(opened).toEqual([]);
    expect(toasts).toEqual([
      { title: "File not found", description: "diagrams/arquitetura.adoc", duration: 4000 },
    ]);
    expect(fragments).toEqual([{ fragment: "secao", paneId: "pane-0" }]);
  });

  it("mantém o fragmento quando o fallback .html abre", async () => {
    const { navigation, fragments, opened } = makeNavigation({
      root: ["diagrams/arquitetura.html"],
    });
    await navigation.handleNavigate("diagrams/arquitetura.adoc", "secao");
    expect(fragments).toEqual([{ fragment: "secao", paneId: "pane-0" }]);
    expect(opened.map((call) => call.entry.path)).toEqual(["diagrams/arquitetura.html"]);
  });

  it("entrega a identidade resolvida e decodificada do fallback à pane", async () => {
    const { navigation, htmlTargets, opened } = makeNavigation({
      root: [], docs: ["sub/my página.html"],
    });
    await navigation.handleNavigate("sub/my%20p%C3%A1gina.adoc", "secao");
    expect(opened.map((call) => [call.entry.path, call.rootId])).toEqual([["sub/my página.html", "docs"]]);
    expect(htmlTargets.at(-1)).toEqual({ paneId: "pane-0", target: { rootId: "docs", path: "sub/my página.html", fragment: "secao" } });
  });

  it("acha o .html em outra raiz aberta", async () => {
    const { navigation, opened } = makeNavigation({
      root: [],
      docs: ["diagrams/arquitetura.html"],
    });
    await navigation.handleNavigate("diagrams/arquitetura.adoc");
    expect(opened.map((call) => [call.entry.path, call.rootId])).toEqual([
      ["diagrams/arquitetura.html", "docs"],
    ]);
  });

  it("acha o .html de um link relativo com ../", async () => {
    const { navigation, opened } = makeNavigation({
      root: ["../diagrams/arquitetura.html"],
    });
    await navigation.handleNavigate("../diagrams/arquitetura.adoc");
    expect(opened.map((call) => call.entry.path)).toEqual(["../diagrams/arquitetura.html"]);
  });

  it("usa as ações de aba no fallback do sistema de arquivos", async () => {
    readFileResult = "<p>html</p>";
    const { navigation, opened, loaded, htmlTargets } = makeNavigation({ root: [] });
    await navigation.handleNavigate("solto.html", "topo");
    expect(opened.map((call) => [call.entry.path, call.rootId, call.pinned, call.pushHistory]))
      .toEqual([["solto.html", "root", false, true]]);
    expect(htmlTargets.at(-1)).toEqual({ paneId: "pane-0", target: { rootId: "root", path: "solto.html", fragment: "topo" } });
    expect(loaded).toEqual([]);
  });

  it("abre um diretório vazio como nova raiz em vez do .html homônimo", async () => {
    readTreeResult = [];
    const { navigation, opened, loaded, rootsAdded, selectedRoots } = makeNavigation({ root: [] });
    await navigation.handleNavigate("x.adoc");
    expect(rootsAdded).toEqual([{
      id: "/work/root/x.adoc", name: "x.adoc", collapsed: false, entries: [],
    }]);
    expect(selectedRoots).toEqual(["/work/root/x.adoc"]);
    expect(opened).toEqual([]);
    expect(loaded).toEqual([]);
    expect(fsCalls).toEqual(["tree:/work/root/x.adoc"]);
  });

  it("ainda abre um diretório não vazio como nova raiz", async () => {
    const child: FSEntry = { name: "filho.adoc", path: "filho.adoc", kind: "file" };
    readTreeResult = [child];
    const { navigation, rootsAdded } = makeNavigation({ root: [] });
    await navigation.handleNavigate("pasta");
    expect(rootsAdded).toEqual([{
      id: "/work/root/pasta", name: "pasta", collapsed: false, entries: [child],
    }]);
  });

  it("voltar continua usando o loader direto, sem actions de aba", () => {
    const { navigation, opened, loaded } = makeNavigation(
      { root: ["a.adoc"] },
      {},
      { stack: [{ path: "a.adoc", rootId: "root" }], index: 1 },
    );
    navigation.handleGoBack();
    expect(loaded.map((call) => [call.entry.path, call.rootId])).toEqual([["a.adoc", "root"]]);
    expect(opened).toEqual([]);
  });
});

describe("createNavigation — dono do fragmento", () => {
  it("grava o painel ativo como dono do fragmento", async () => {
    const { navigation, fragments, htmlTargets } = makeNavigation({
      root: ["capítulo%20um.adoc"],
    });
    await navigation.handleNavigate("/work/root/cap%C3%ADtulo%2520um.adoc", "alvo");
    expect(fragments).toEqual([{ fragment: "alvo", paneId: "pane-0" }]);
    expect(htmlTargets[0]).toEqual({ paneId: "pane-0", target: null });
  });

  it("F6 abre o caminho qualificado com % literal na raiz e no arquivo", async () => {
    const rootId = "/work/Guias%20São Paulo";
    const path = "capítulo%20um.adoc";
    const { navigation, opened, fragments } = makeNavigation({
      root: ["capítulo um.adoc", path],
      [rootId]: ["capítulo um.adoc", path],
    }, { [rootId]: rootId, root: "/work/Guias São Paulo" });
    await navigation.handleNavigate({ path, rootId }, "alvo");
    expect(opened).toEqual([{
      entry: { name: path, path, kind: "file" },
      rootId, pinned: false, pushHistory: true,
    }]);
    expect(fragments).toEqual([{ fragment: "alvo", paneId: "pane-0" }]);
  });

  it("não busca em outra raiz quando o destino qualificado saiu da árvore", async () => {
    const { navigation, opened, fragments } = makeNavigation({
      root: ["target.adoc"], other: [],
    });
    await navigation.handleNavigate({ rootId: "other", path: "target.adoc" }, "alvo");
    expect(opened).toEqual([]);
    expect(fragments).toEqual([]);
  });
});

describe("createNavigation — voltar e avançar com abas de id com sufixo", () => {
  function setup(tabs: Array<{ id: string; rootId: string; filePath: string }>) {
    const activated: string[] = [];
    const historyOpened: string[] = [];
    const openedFiles: Array<{ path: string; rootId: string; pinned: boolean; pushHistory: boolean }> = [];
    const state = {
      navStack: () => [{ path: "sub/page.html", rootId: "/other" }, { path: "b.md", rootId: "/other" }],
      navIndex: () => 1,
      setNavIndex: () => {},
      findEntryByPath: (path: string): FSEntry => ({ name: path.split("/").pop()!, path, kind: "file" }),
    } as unknown as AppState;
    const navigation = createNavigation({
      loadFileContent: () => Promise.resolve(),
      rootPaths: () => new Map(),
      state,
      // The store answers like the real one: the canonical id first, else the
      // tab of that root and path, whatever its id.
      tabStore: () => ({
        getTab: (id: string) => tabs.find((tab) => tab.id === id),
        findTabByFile: (path: string, rootId: string) =>
          tabs.find((tab) => tab.id === `${rootId}::${path}`)
          ?? tabs.find((tab) => tab.rootId === rootId && tab.filePath === path),
      }) as never,
      onActivateTab: (id) => { activated.push(id); },
      // O host ainda injeta o hook, mas a navegação de histórico não o
      // chama mais (MRK-71); o stub fica para provar que não é chamado.
      onOpenHistoryTab: (entry) => { historyOpened.push(entry.path); },
      onOpenFile: (entry, rootId, pinned, pushHistory) => {
        openedFiles.push({ path: entry.path, rootId, pinned, pushHistory });
        return Promise.resolve();
      },
    });
    return { navigation, activated, historyOpened, openedFiles };
  }

  it("ativa a única aba do caminho mesmo quando o id dela tem sufixo", () => {
    const { navigation, activated, historyOpened } = setup([
      { id: "/other::sub/page.html#1", rootId: "/other", filePath: "sub/page.html" },
    ]);
    navigation.handleGoBack();
    expect(activated).toEqual(["/other::sub/page.html#1"]);
    expect(historyOpened).toEqual([]);
  });

  it("controle: com o id canônico, ativa esse id", () => {
    const { navigation, activated } = setup([
      { id: "/other::sub/page.html#1", rootId: "/other", filePath: "sub/page.html" },
      { id: "/other::sub/page.html", rootId: "/other", filePath: "sub/page.html" },
    ]);
    navigation.handleGoBack();
    expect(activated).toEqual(["/other::sub/page.html"]);
  });

  it("sem aba do caminho, mostra o alvo pela superfície de preview, não por aba pinada de histórico (MRK-71)", () => {
    const { navigation, activated, historyOpened, openedFiles } = setup([]);
    navigation.handleGoBack();
    expect(activated).toEqual([]);
    // O hook de aba de histórico não é mais chamado; o alvo sai por
    // onOpenFile como preview — não pinado e sem empurrar histórico.
    expect(historyOpened).toEqual([]);
    expect(openedFiles).toEqual([
      { path: "sub/page.html", rootId: "/other", pinned: false, pushHistory: false },
    ]);
  });
});

describe("resolveNavigationTarget", () => {
  const roots = new Map([
    ["repo", "/Users/djalmajr/Developer/djalmajr/markdraw"],
    ["docs", "/Users/djalmajr/Developer/djalmajr/markdraw/docs"],
  ]);

  it("keeps repo-relative paths unchanged", () => {
    expect(resolveNavigationTarget("apps/site/public/demo-folder/docs/architecture.adoc", roots))
      .toEqual({ path: "apps/site/public/demo-folder/docs/architecture.adoc" });
  });

  it("maps absolute paths under an open root to root-relative paths", () => {
    expect(resolveNavigationTarget(
      "/Users/djalmajr/Developer/djalmajr/markdraw/apps/site/public/demo-folder/docs/architecture.adoc",
      roots,
    )).toEqual({
      path: "apps/site/public/demo-folder/docs/architecture.adoc",
      rootId: "repo",
    });
  });

  it("prefers the deepest open root for absolute paths", () => {
    expect(resolveNavigationTarget(
      "file:///Users/djalmajr/Developer/djalmajr/markdraw/docs/README.md",
      roots,
    )).toEqual({ path: "README.md", rootId: "docs" });
  });

  it("removes an open root name prefix from model-emitted paths", () => {
    expect(resolveNavigationTarget("markdraw/apps/site/public/demo-folder/docs/architecture.adoc", roots))
      .toEqual({
        path: "apps/site/public/demo-folder/docs/architecture.adoc",
        rootId: "repo",
      });
  });
});

// What Rust answers is given here; `reply_link.rs` proves it on a real disk, and
// desktop-reply-link.vtest.tsx the question on the screen.
describe("createNavigation.handleReplyLink", () => {
  const outside = (path: string, more: Record<string, unknown> = {}) => ({
    path, folder: false, exists: true, inside: false, spelled: null,
    place: { root: 0, path: `../..${path}` }, ...more,
  });
  const inside = (path: string, more: Record<string, unknown> = {}) => ({
    path: `/work/root/${path}`, folder: false, exists: true, inside: true, spelled: null,
    place: { root: 0, path }, ...more,
  });
  const NOT_FOUND = (description: string) => [{ title: "File not found", description, duration: 4000 }];
  beforeEach(() => {
    for (const list of [toasts, fsCalls, questions, answers, followed]) list.length = 0;
    destinations = [];
  });
  const openedOf = (made: ReturnType<typeof makeNavigation>) =>
    made.opened.map(({ entry, rootId }) => [rootId, entry.path]);

  it("opens what is inside with no question, by the name of the tree, with its anchor", async () => {
    const made = makeNavigation({ root: ["link.md", "real.md"], docs: ["a.md"] });
    destinations = [
      inside("real.md", { spelled: "link.md" }), inside("hidden.md", { spelled: "x/../hidden.md" }),
      inside("a.md", { place: { root: 1, path: "a.md" } }),
    ];
    await made.navigation.handleReplyLink("link.md", "part");
    await made.navigation.handleReplyLink("x/../hidden.md");
    await made.navigation.handleReplyLink("/work/docs/a.md");
    expect(openedOf(made)).toEqual([["root", "link.md"], ["root", "hidden.md"], ["docs", "a.md"]]);
    expect(made.fragments.map(({ fragment }) => fragment)).toEqual(["part", null, null]);
    expect([questions, toasts]).toEqual([[], []]);
    expect(followed.map(({ base, links }) => [base, links])).toEqual([
      [0, ["link.md"]], [0, ["x/../hidden.md"]], [1, ["a.md"]],
    ]);
    expect(followed[0]!.roots).toEqual(["/work/root", "/work/docs"]);
  });

  it("a folder inside opens as a folder, and the open one itself is selected", async () => {
    const made = makeNavigation({ root: [] });
    destinations = [inside("docs", { folder: true }), inside("", { folder: true })];
    await made.navigation.handleReplyLink("docs");
    await made.navigation.handleReplyLink("/work/root");
    expect(made.foldersOpened).toEqual(["/work/root/docs", "/work/root"]);
    expect(questions).toEqual([]);
  });

  it("what is outside waits for the answer, and No leaves everything as it was", async () => {
    const made = makeNavigation({ root: [] });
    destinations = [outside("/other/s.md"), outside("/other", { folder: true }), outside("/other/no.md", { exists: false })];
    for (const link of ["../s.md", "../other", "../no.md"]) await made.navigation.handleReplyLink(link, "part");
    expect(questions).toHaveLength(3);
    expect([made.opened, made.foldersOpened, made.fragments, made.htmlTargets, made.rootsAdded, fsCalls, toasts])
      .toEqual([[], [], [], [], [], [], []]);
  });

  it("looks again after Yes, with what was approved, and opens that", async () => {
    const made = makeNavigation({ root: [] });
    answers.push(true, true);
    destinations = [
      outside("/other/s.md"), outside("/other/s.md"),
      outside("/other", { folder: true }), outside("/other", { folder: true }),
    ];
    await made.navigation.handleReplyLink("../../other/s.md", "part");
    await made.navigation.handleReplyLink("../../other");
    expect([openedOf(made), made.foldersOpened]).toEqual([[["root", "../../other/s.md"]], ["/other"]]);
    expect(made.fragments).toEqual([{ fragment: "part", paneId: "pane-0" }]);
    expect(followed.map(({ approved }) => approved)).toEqual([[], ["/other/s.md"], [], ["/other"]]);
  });

  it.each([
    ["leads elsewhere", outside("/third/t.md")],
    ["is a folder now", outside("/other/s.md", { folder: true })],
    ["needs its folder now", outside("/other/s.md", { place: null })],
  ])("a path that changed during the question is asked about again: it %s", async (_, changed) => {
    const made = makeNavigation({ root: [] });
    answers.push(true, false);
    destinations = [outside("/other/s.md"), changed];
    await made.navigation.handleReplyLink("../s.md");
    expect(questions).toHaveLength(2);
    expect([made.opened, made.foldersOpened]).toEqual([[], []]);
  });

  it("nothing there: the question first, and only then the answer", async () => {
    const made = makeNavigation({ root: [] });
    answers.push(true);
    const gone = outside("/other/no.md", { exists: false });
    destinations = [gone, gone, outside("/other/no.md")];
    await made.navigation.handleReplyLink("../no.md");
    expect(toasts).toEqual(NOT_FOUND("../no.md"));
    // The same words as when it is there.
    await made.navigation.handleReplyLink("../no.md");
    expect(questions[1]).toEqual(questions[0]!);
    expect(made.opened).toEqual([]);
  });

  it("nothing there inside, no folder to start from, or no answer from the disk: not found", async () => {
    const made = makeNavigation({ root: [] });
    const failed = console.error;
    console.error = () => {};
    try {
      destinations = [inside("no.md", { exists: false }), null, new Error("down")];
      for (const link of ["no.md", "b.md", "c.md"]) await made.navigation.handleReplyLink(link);
    } finally {
      console.error = failed;
    }
    expect(toasts).toEqual(["no.md", "b.md", "c.md"].flatMap(NOT_FOUND));
    expect([questions, made.opened]).toEqual([[], []]);

    // What hides in the name is shown there too.
    toasts.length = 0;
    destinations = [null];
    await made.navigation.handleReplyLink("a\u202Edm.exe");
    expect(toasts).toEqual(NOT_FOUND("a\\u{202E}dm.exe"));
  });

  it.each([
    ["/top.md", "/", "top.md"],
    ["D:\\top.md", "D:/", "top.md"],
    ["\\\\server\\share\\a\\b.md", "//server/share/a", "b.md"],
  ])("%s, which no open folder can reach, opens with its folder, and the question says so", async (path, folder, name) => {
    const made = makeNavigation({ root: [] });
    answers.push(true, true);
    destinations = [outside(path, { place: null }), outside(path, { place: null })];
    await made.navigation.handleReplyLink("x.md");
    expect(questions[0]!.description).toContain("Its folder joins your open folders");
    expect([made.foldersOpened, openedOf(made)]).toEqual([[folder], [[folder, name]]]);
  });

  it("a folder that does not open is told, and its file does not open", async () => {
    const made = makeNavigation({ root: [] });
    answers.push(true);
    destinations = [outside("/refused/a.md", { place: null }), outside("/refused/a.md", { place: null })];
    await made.navigation.handleReplyLink("/refused/a.md");
    expect([made.opened, toasts]).toEqual([[], NOT_FOUND("/refused/a.md")]);
  });

  it("the last click is the one that opens", async () => {
    const made = makeNavigation({ root: [] });
    const slow = Promise.withResolvers<unknown>();
    destinations = [slow.promise, inside("b.md")];
    const first = made.navigation.handleReplyLink("a.md");
    await made.navigation.handleReplyLink("b.md");
    slow.resolve(inside("a.md"));
    await first;
    expect(openedOf(made)).toEqual([["root", "b.md"]]);
  });

  it("a link to a page tries the document and then the page", async () => {
    const made = makeNavigation({ root: [] });
    destinations = [inside("p.html")];
    await made.navigation.handleReplyLink("p.adoc");
    expect(followed[0]!.links).toEqual(["p.adoc", "p.html"]);
    expect(openedOf(made)).toEqual([["root", "p.html"]]);
  });

  it("a path is shown as it is, and what hides in it is shown as a code", () => {
    const shown: Array<[string, string]> = [
      ["/home/ana/Notas de aula/São João.md", "/home/ana/Notas de aula/São João.md"],
      ["/a/\u202Edm.txt", "/a/\\u{202E}dm.txt"],
      ["/a\n/b\u0000\u001b.md", "/a\\u{A}/b\\u{0}\\u{1B}.md"],
      ["/a\u200B\u2066\u3164\u2800\u00A0b", "/a\\u{200B}\\u{2066}\\u{3164}\\u{2800}\\u{A0}b"],
      ["/safe.md   /x ", "/safe.md \\u{20}\\u{20}/x\\u{20}"],
      ["/\u05D0/\u05D1.md", "\u200E/\u200E\u05D0\u200E/\u200E\u05D1.md"],
    ];
    expect(shown.map(([path]) => visiblePath(path))).toEqual(shown.map(([, seen]) => seen));
  });
});
