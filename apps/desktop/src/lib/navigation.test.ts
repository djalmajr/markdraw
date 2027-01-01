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
let readFileResult: string | Error = new Error("not a file");
const fsCalls: string[] = [];

// Desktop-only modules: navigation talks to Tauri through ./fs.ts and to the
// UI toast store. Stub both so the navigation decision runs without a host.
mock.module("./fs.ts", () => ({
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
  document = "source.md",
) {
  const loaded: Array<{ entry: FSEntry; rootId?: string }> = [];
  const opened: Array<{ entry: FSEntry; rootId: string; pinned: boolean; pushHistory: boolean }> = [];
  const fragments: Array<{ fragment: string | null; paneId?: string | null }> = [];
  const foldersOpened: string[] = [];
  const htmlTargets: Array<{ paneId: string; target: { rootId: string; path: string; fragment: string } | null }> = [];
  /** The folders that the tree was asked to show. One named "hidden" is not listed. */
  const foldersShown: string[] = [];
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
      tabs: { getActiveTab: () => ({ rootId: "root", filePath: document }) },
    }) },
    setPendingHtmlNavigation: (paneId: string, target: { rootId: string; path: string; fragment: string } | null) => htmlTargets.push({ paneId, target }),
    navStack: () => history?.stack ?? [],
    navIndex: () => history?.index ?? -1,
    navTargets: (step: number) => [(history?.index ?? -1) + step],
    setNavIndex: () => {},
    selectedRootId: () => selectedRoot,
    findEntryByPath: (path: string, rootId?: string): FSEntry | null => {
      const files = entriesByRoot[rootId ?? "root"] ?? [];
      return files.includes(path)
        ? { name: path.split("/").pop()!, path, kind: "file" }
        : null;
    },
    rootsList: () => [...roots.keys()].map((id) => ({
      id, name: id, entries: [{ name: "heavy", path: "heavy", kind: "directory", unread: true }],
    })),
    showFolder: ({ rootId, path }: { rootId: string; path: string }) => {
      foldersShown.push(`${rootId}:${path}`);
      return !path.endsWith("hidden");
    },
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
  return { foldersOpened, foldersShown, navigation, loaded, opened, fragments, htmlTargets };
}

describe("createNavigation.handleNavigate — links .html sem irmão .adoc", () => {
  beforeEach(() => {
    toasts.length = 0;
    fsCalls.length = 0;
    destinations = [];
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

  it("um link com ../ que sai da pasta procura o .adoc e o .html, e pergunta", async () => {
    destinations = [{
      path: "/work/diagrams/arquitetura.html", folder: false, exists: true, looked: true, inside: false,
      spelled: null, place: { root: 0, path: "../diagrams/arquitetura.html" },
    }];
    questions.length = followed.length = 0;
    const { navigation, opened } = makeNavigation({ root: ["diagrams/arquitetura.html"] });
    await navigation.handleNavigate("../diagrams/arquitetura.adoc");
    expect(followed[0]!.links).toEqual(["/work/root/../diagrams/arquitetura.adoc", "/work/root/../diagrams/arquitetura.html"]);
    expect([questions.length, opened]).toEqual([1, []]);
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

  it("uma pasta com o nome do link vem antes do .html homônimo", async () => {
    destinations = [{
      path: "/work/root/x.adoc", folder: true, exists: true, looked: true, inside: true,
      spelled: "x.adoc", place: { root: 0, path: "x.adoc" },
    }];
    const { navigation, opened, loaded, foldersOpened, foldersShown } = makeNavigation({ root: ["x.html"] });
    await navigation.handleNavigate("x.adoc");
    expect(foldersShown).toEqual(["root:x.adoc"]);
    expect([foldersOpened, opened, loaded, fsCalls, toasts]).toEqual([[], [], [], [], []]);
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
    destinations = [{ exists: false, failed: false, folder: false, looked: true }];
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
    // The store answers like the real one: the canonical id first, else the
    // tab of that root and path, whatever its id.
    const store = {
      getTab: (id: string) => tabs.find((tab) => tab.id === id),
      findTabByFile: (path: string, rootId: string) =>
        tabs.find((tab) => tab.id === `${rootId}::${path}`)
        ?? tabs.find((tab) => tab.rootId === rootId && tab.filePath === path),
    };
    const pane = { paneId: "pane-0", tabs: store };
    const state = {
      navStack: () => [
        { path: "sub/page.html", rootId: "/other", paneId: "pane-0" },
        { path: "b.md", rootId: "/other", paneId: "pane-0" },
      ],
      navIndex: () => 1,
      navTargets: (step: number) => [1 + step],
      setNavIndex: () => {},
      rehomeNavEntry: () => {},
      withoutNavHistory: (run: () => void) => run(),
      findEntryByPath: (path: string): FSEntry => ({ name: path.split("/").pop()!, path, kind: "file" }),
      paneManager: { panes: () => [pane], activePane: () => pane, setActivePane: () => {} },
    } as unknown as AppState;
    const navigation = createNavigation({
      loadFileContent: () => Promise.resolve(),
      rootPaths: () => new Map(),
      state,
      tabStore: () => store as never,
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

  it("a folder inside is shown in the tree, and one that the tree leaves out is told", async () => {
    const made = makeNavigation({ root: [] });
    destinations = ["docs", "", "docs/\u202Ehidden"].map((path) => inside(path, { folder: true }));
    for (const link of ["docs", "/work/root", "docs/\u202Ehidden"]) await made.navigation.handleReplyLink(link);
    expect(made.foldersShown).toEqual(["root:docs", "root:", "root:docs/\u202Ehidden"]);
    expect(toasts).toEqual([{ title: "The folder “\\u{202E}hidden” is hidden in the list.", duration: 4000 }] as never);
    expect([made.foldersOpened, made.opened, questions]).toEqual([[], [], []]);
  });

  it("what is outside waits for the answer, and No leaves everything as it was", async () => {
    const made = makeNavigation({ root: [] });
    destinations = [outside("/other/s.md"), outside("/other", { folder: true }), outside("/other/no.md", { exists: false })];
    for (const link of ["../s.md", "../other", "../no.md"]) await made.navigation.handleReplyLink(link, "part");
    expect(questions).toHaveLength(3);
    expect([made.opened, made.foldersOpened, made.fragments, made.htmlTargets, made.foldersShown, fsCalls, toasts])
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

// The screen of these is in desktop-folder-link.vtest.tsx.
describe("createNavigation.handleNavigate — a link to a folder", () => {
  const folder = (path: string, more: Record<string, unknown> = {}) => ({
    path, folder: true, exists: true, looked: true, inside: false, spelled: null, place: null, ...more,
  });
  const inRoot = (path: string, root = 0) => folder(`/work/root/${path}`, { inside: true, place: { root, path } });
  beforeEach(() => {
    for (const list of [toasts, fsCalls, questions, answers, followed]) list.length = 0;
    destinations = [];
    readFileResult = new Error("not a file");
  });

  it("a file that the tree lists asks nothing of the disk", async () => {
    const made = makeNavigation({ root: ["a.md"] });
    await made.navigation.handleNavigate("a.md", "part");
    expect(made.opened.map(({ entry }) => entry.path)).toEqual(["a.md"]);
    expect([followed, fsCalls]).toEqual([[], []]);
  });

  it("asks where it leads from the folder of the document, and shows it there", async () => {
    // The tree has another folder selected.
    const made = makeNavigation({ root: [], docs: [] }, {}, undefined, "docs");
    destinations = [inRoot("Meus textos/ação")];
    await made.navigation.handleNavigate("Meus%20textos/a%C3%A7%C3%A3o/", "part");
    expect(followed).toEqual([{ roots: ["/work/root", "/work/docs"], base: 0, links: ["Meus textos/ação"], approved: [] }]);
    expect(made.foldersShown).toEqual(["root:Meus textos/ação"]);
    // The part is not one of the document on the screen.
    expect(made.fragments.at(-1)).toEqual({ fragment: null, paneId: "pane-0" });
    expect([made.foldersOpened, made.opened, questions, toasts, fsCalls]).toEqual([[], [], [], [], []]);
  });

  it("a folder with the name of another open one: first the one beside the document", async () => {
    const made = makeNavigation({ root: [], docs: [] });
    destinations = [inRoot("docs/deep")];
    await made.navigation.handleNavigate("docs/deep");
    expect(followed[0]).toMatchObject({ base: 0, links: ["docs/deep", "/work/docs/deep"] });
    expect(made.foldersShown).toEqual(["root:docs/deep"]);
  });

  it("outside: asks, looks again, and opens it as an open folder; No changes nothing", async () => {
    const made = makeNavigation({ root: [] });
    destinations = [folder("/other"), folder("/other"), folder("/other")];
    answers.push(false, true);
    await made.navigation.handleNavigate("../../other");
    expect(questions[0]).toMatchObject({ title: "Open a folder outside your folders?" });
    expect(questions[0]!.description).toContain("\n/other\n");
    expect([made.foldersOpened, made.foldersShown, toasts]).toEqual([[], [], []]);
    await made.navigation.handleNavigate("../../other");
    expect(made.foldersOpened).toEqual(["/other"]);
    expect(followed.map(({ approved }) => approved)).toEqual([[], [], ["/other"]]);
    expect(made.opened).toEqual([]);
  });

  it("outside, and it leads elsewhere after the answer: a new question", async () => {
    const made = makeNavigation({ root: [] });
    destinations = [folder("/other"), folder("/third")];
    answers.push(true, false);
    await made.navigation.handleNavigate("../../other");
    expect(questions).toHaveLength(2);
    expect(made.foldersOpened).toEqual([]);
  });

  it("on a drive that waits for the answer: asks, and only then tells that it is not there", async () => {
    const made = makeNavigation({ root: [] });
    const gone = { exists: false };
    destinations = [folder("D:\\notes", { ...gone, looked: false }), folder("D:\\notes", gone)];
    answers.push(true);
    await made.navigation.handleNavigate("D:/notes");
    expect(questions).toHaveLength(1);
    expect([made.foldersOpened, toasts.map(({ title }) => title)]).toEqual([[], ["File not found"]]);
  });

  const file = (path: string, more: Record<string, unknown> = {}) => folder(path, { folder: false, ...more });
  const openedOf = (made: ReturnType<typeof makeNavigation>) => made.opened.map(({ entry, rootId }) => `${rootId}:${entry.path}`);

  it.each([
    ["../other/s.md", "/work/root/../other/s.md"],
    ["a/../../other/s.md", "/work/root/../other/s.md"],
    ["./../other/s.md", "/work/root/../other/s.md"],
    ["docs/%2e%2e/..%2Fother/s.md", "/work/root/../other/s.md"],
    ["..\\other\\s.md", "/work/root/../other/s.md"],
    ["/work/other/s.md", "/work/other/s.md"],
    ["file:///work/other/s.md", "/work/other/s.md"],
    ["file:///work/root/../other/s.md", "/work/other/s.md"],
  ])("%s leaves the open folder: asks about the file by its real path, and opens it after Open", async (link, whole) => {
    // A file of the same path inside is another file.
    const made = makeNavigation({ root: ["other/s.md", "work/other/s.md"], docs: ["other/s.md"] });
    const found = file("/work/other/s.md", { place: { root: 0, path: "../other/s.md" } });
    destinations = [found, found, found];
    answers.push(false, true);
    await made.navigation.handleNavigate(link, "part");
    expect(questions).toEqual([{
      title: "Open a file outside your folders?",
      description: "This link leads to this file:\n/work/other/s.md\nOnce it is open, it can go to your AI provider with your next message.",
    }]);
    expect([made.opened, made.foldersOpened, made.fragments, made.htmlTargets, fsCalls, toasts]).toEqual([[], [], [], [], [], []]);

    await made.navigation.handleNavigate(link, "part");
    expect(openedOf(made)).toEqual(["root:../other/s.md"]);
    expect(made.fragments).toEqual([{ fragment: "part", paneId: "pane-0" }]);
    expect(followed.map(({ base, links, approved }) => [base, links, approved])).toEqual([
      [0, [whole], []], [0, [whole], []], [0, [whole], ["/work/other/s.md"]],
    ]);
  });

  it("the question says when the folder of the file joins the open ones", async () => {
    const made = makeNavigation({ root: [] });
    destinations = [file("/top/s.md"), file("/top/s.md")];
    answers.push(true);
    await made.navigation.handleNavigate("file:///top/s.md");
    expect(questions[0]!.description).toBe(
      "This link leads to this file:\n/top/s.md\nIts folder joins your open folders, and the assistant can then read everything in it.",
    );
    expect([made.foldersOpened, openedOf(made)]).toEqual([["/top"], ["/top:s.md"]]);
  });

  it("what is not there, outside: the question, and only then the answer", async () => {
    const made = makeNavigation({ root: ["no.md"] });
    const gone = file("/work/no.md", { exists: false, place: { root: 0, path: "../no.md" } });
    destinations = [gone, gone];
    answers.push(true);
    await made.navigation.handleNavigate("../no.md");
    expect(questions).toHaveLength(1);
    expect([made.opened, toasts]).toEqual([[], [{ title: "File not found", description: "../no.md", duration: 4000 }]]);
  });

  it("`..` that ends in another open folder opens there, with no question", async () => {
    const made = makeNavigation({ root: ["a.md", "only-root.md"], docs: ["a.md"] });
    await made.navigation.handleNavigate("../docs/a.md");
    await made.navigation.handleNavigate("../root/a.md");
    expect(openedOf(made)).toEqual(["docs:a.md", "root:a.md"]);
    // One that is not there is not looked for in the other open folder.
    destinations = [file("/work/docs/only-root.md", { exists: false, inside: true, place: { root: 1, path: "only-root.md" } })];
    await made.navigation.handleNavigate("../docs/only-root.md");
    expect(followed.at(-1)!.links).toEqual(["/work/docs/only-root.md"]);
    expect([made.opened.length, questions, toasts.length]).toEqual([2, [], 1]);
  });

  it("only the real path is in an open folder: opens there, with no question", async () => {
    const made = makeNavigation({ root: [], docs: ["a.md"] }, { docs: "/by-a-link" });
    destinations = [file("/work/docs/a.md", { inside: true, place: { root: 1, path: "a.md" } })];
    await made.navigation.handleNavigate("../docs/a.md");
    expect([openedOf(made), questions]).toEqual([["docs:a.md"], []]);
  });

  it("an open folder inside another: a whole path opens in the one of the document", async () => {
    const made = makeNavigation({ root: ["sub/a.md"], sub: ["a.md"] }, { sub: "/work/root/sub" });
    await made.navigation.handleNavigate("file:///work/root/sub/a.md");
    expect(openedOf(made)).toEqual(["root:sub/a.md"]);
  });

  it("a file by a link in the disk that leads out opens with one click", async () => {
    const made = makeNavigation({ root: [] });
    readFileResult = "text";
    destinations = [file("/other/s.md", { place: { root: 0, path: "../../other/s.md" } })];
    await made.navigation.handleNavigate("by-link.md", "part");
    expect([openedOf(made), questions, toasts]).toEqual([["root:by-link.md"], [], []]);
  });

  it("a file that the tree does not list opens, unless the disk says that it is gone", async () => {
    const made = makeNavigation({ root: [] });
    const target = { path: "heavy/sub/a.md", rootId: "root" };
    const there = file("/work/root/heavy/sub/a.md", { failed: false });
    destinations = [there];
    await made.navigation.handleNavigate(target, "part");
    expect([openedOf(made), made.fragments.at(-1)?.fragment, toasts]).toEqual([["root:heavy/sub/a.md"], "part", []]);
    // A disk that does not answer: the file opens, and its own error says why not.
    destinations = [new Error("no answer")];
    await made.navigation.handleNavigate(target);
    destinations = [{ ...there, exists: false }];
    await made.navigation.handleNavigate(target);
    expect([made.opened.length, toasts.length]).toEqual([2, 1]);
    // In a folder that git ignores, which the tree does not list at all.
    destinations = [file("/work/root/ignored/a.adoc", { failed: false })];
    await made.navigation.handleNavigate({ path: "ignored/a.adoc", rootId: "root" }, "part");
    expect([openedOf(made).at(-1), toasts.length]).toEqual(["root:ignored/a.adoc", 1]);
  });

  it("a click made while the disk is asked wins over the one before", async () => {
    const made = makeNavigation({ root: ["b.md"] });
    destinations = [file("/work/root/heavy/a.md", { failed: false })];
    const slow = made.navigation.handleNavigate({ path: "heavy/a.md", rootId: "root" });
    await made.navigation.handleNavigate({ path: "b.md", rootId: "root" });
    await slow;
    expect(openedOf(made)).toEqual(["root:b.md"]);
  });

  it("a picture, a PDF or a drawing that the tree does not list opens, with no read of its bytes as text", async () => {
    for (const path of ["assets/big.png", "assets/plan.pdf", "assets/map.excalidraw"]) {
      const made = makeNavigation({ root: [] });
      const there = file(`/work/root/${path}`, { inside: true, failed: false, place: { root: 0, path } });
      destinations = [there, there];
      fsCalls.length = 0;
      await made.navigation.handleNavigate(path);
      expect([openedOf(made), fsCalls, toasts]).toEqual([[`root:${path}`], [], []]);
      destinations = [file(`/work/root/${path}`, { exists: false }), file(`/work/root/${path}`, { exists: false })];
      await made.navigation.handleNavigate(path);
      expect([made.opened.length, toasts.map(({ title }) => title)]).toEqual([1, ["File not found"]]);
      toasts.length = 0;
    }
  });

  it("an address with localhost is the same file of this computer", async () => {
    const made = makeNavigation({ root: ["sub/a b.png"] });
    await made.navigation.handleNavigate("file://localhost/work/root/sub/a%20b.png");
    expect([openedOf(made), toasts]).toEqual([["root:sub/a b.png"], []]);
  });

  it("a path that starts with / is of the folder of the document when nothing has that whole path", async () => {
    const made = makeNavigation({ root: ["docs/a.md"] });
    destinations = [file("/docs/a.md", { exists: false }), file("/docs/a.md")];
    await made.navigation.handleNavigate("/docs/a.md");
    expect([openedOf(made), questions]).toEqual([["root:docs/a.md"], []]);
    await made.navigation.handleNavigate("/docs/a.md");
    expect([made.opened.length, questions.length]).toEqual([1, 1]);
  });

  it("on a drive that waits for the answer, a folder with a dot in its name is asked about too", async () => {
    const made = makeNavigation({ root: [] });
    const unseen = { exists: false, looked: false };
    destinations = [file("D:\\v1.2", unseen), folder("D:\\v1.2"), folder("D:\\v1.2")];
    answers.push(true, true);
    await made.navigation.handleNavigate("file:///D:/v1.2");
    expect(made.foldersOpened).toEqual(["D:\\v1.2"]);
    // By a link in the disk, whose text stays in the open folder.
    destinations = [file("D:\\v1.2", unseen)];
    await made.navigation.handleNavigate("shortcut");
    expect(questions).toHaveLength(3);
    expect(toasts).toEqual([]);
  });

  it("a draft has no folder to climb from", async () => {
    const made = makeNavigation({ docs: ["a.md"] });
    await made.navigation.handleNavigate("../a.md");
    expect([made.opened, followed, questions]).toEqual([[], [], []]);
    expect(toasts).toEqual([{ title: "File not found", description: "../a.md", duration: 4000 }]);
    await made.navigation.handleNavigate("a.md");
    expect(openedOf(made)).toEqual(["docs:a.md"]);
  });

  it.each([
    ["a folder", "docs", inRoot("docs")],
    ["a path from the folder of the document", "/a.md", file("/a.md", { exists: false })],
  ])("a link to %s that was slow leaves the later click as it is", async (_, link, answer) => {
    const made = makeNavigation({ root: ["a.md", "b.md"] });
    const slow = Promise.withResolvers<unknown>();
    destinations = [slow.promise];
    const first = made.navigation.handleNavigate(link, "old");
    await made.navigation.handleNavigate("b.md", "new");
    slow.resolve(answer);
    await first;
    expect(openedOf(made)).toEqual(["root:b.md"]);
    expect([made.fragments.at(-1)?.fragment, made.foldersShown, toasts]).toEqual(["new", [], []]);
  });

  it("a slow read that fails after a later click says nothing", async () => {
    const made = makeNavigation({ root: ["b.md"] });
    const read = Promise.withResolvers<string>();
    readFileResult = read.promise as never;
    const first = made.navigation.handleNavigate("gone.md");
    while (fsCalls.length === 0) await Promise.resolve();
    await made.navigation.handleNavigate("b.md");
    read.reject(new Error("gone"));
    await first;
    expect([openedOf(made), toasts]).toEqual([["root:b.md"], []]);
  });

  it("a link in the disk to a folder that is gone: not found, with no question", async () => {
    const made = makeNavigation({ root: [] });
    destinations = [folder("/work/gone", { exists: false, place: { root: 0, path: "../gone" } })];
    await made.navigation.handleNavigate("shortcut/");
    expect([questions, toasts.map(({ description }) => description)]).toEqual([[], ["shortcut"]]);
  });

  it("nothing there, inside: not found, with no question", async () => {
    const made = makeNavigation({ root: [] });
    destinations = [folder("/work/root/no", { exists: false, inside: true, place: { root: 0, path: "no" } })];
    await made.navigation.handleNavigate("no/");
    expect(toasts).toEqual([{ title: "File not found", description: "no", duration: 4000 }]);
    expect([questions, made.foldersShown, made.foldersOpened, made.opened]).toEqual([[], [], [], []]);
  });

  it("the last click wins, of a document or of a reply", async () => {
    const made = makeNavigation({ root: ["b.md"] });
    for (const link of ["handleNavigate", "handleReplyLink"] as const) {
      const slow = Promise.withResolvers<unknown>();
      destinations = [slow.promise];
      const first = made.navigation[link]("docs");
      await made.navigation.handleNavigate("b.md");
      slow.resolve(inRoot("docs"));
      await first;
    }
    expect([made.foldersShown, made.opened.map(({ entry }) => entry.path)]).toEqual([[], ["b.md", "b.md"]]);
    // A file that is read slowly, too.
    const read = Promise.withResolvers<string>();
    readFileResult = read.promise as never;
    destinations = [undefined];
    const first = made.navigation.handleNavigate("slow.md");
    while (fsCalls.length === 0) await Promise.resolve();
    await made.navigation.handleNavigate("b.md");
    read.resolve("text");
    await first;
    expect(made.opened.map(({ entry }) => entry.path)).toEqual(["b.md", "b.md", "b.md"]);
    // And one that is not there says nothing any more.
    const slow = Promise.withResolvers<unknown>();
    readFileResult = new Error("not a file");
    destinations = [slow.promise];
    const gone = made.navigation.handleNavigate("gone.md");
    await made.navigation.handleNavigate("b.md");
    slow.resolve(undefined);
    await gone;
    expect(toasts).toEqual([]);
  });
});

describe("a link of a document that starts with a slash", () => {
  const nothingAt = (path: string, looked = true) =>
    ({ path, folder: false, exists: false, looked, inside: false, spelled: null, place: null });

  beforeEach(() => {
    for (const list of [toasts, fsCalls, questions, answers, followed]) list.length = 0;
    readFileResult = new Error("no file");
  });

  it("starts at the folder of the document, not at the open folder", async () => {
    const { navigation, opened } = makeNavigation({ root: ["docs/own.md", "own.md"] }, {}, undefined, "root", "docs/page.md");
    destinations = [nothingAt("/own.md")];
    await navigation.handleNavigate("/own.md");
    expect(opened.map(({ entry }) => entry.path)).toEqual(["docs/own.md"]);
    expect(questions).toEqual([]);
  });

  it("asks when the tree does not list the file there", async () => {
    const { navigation, opened } = makeNavigation({ root: [] });
    destinations = [nothingAt("/gone.md")];
    await navigation.handleNavigate("/gone.md");
    expect(questions).toHaveLength(1);
    expect(opened).toEqual([]);
  });

  it("asks about a server that was not looked at, also when the tree lists that path", async () => {
    const { navigation, opened } = makeNavigation({ root: ["server/share/x.md"] });
    destinations = [nothingAt("//server/share/x.md", false)];
    await navigation.handleNavigate("//server/share/x.md");
    expect(questions).toHaveLength(1);
    expect(opened).toEqual([]);
  });
});
