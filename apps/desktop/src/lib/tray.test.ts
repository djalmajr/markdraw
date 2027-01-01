import { afterEach, describe, expect, it, mock } from "bun:test";
import { setLocale } from "@markdraw/i18n/runtime";
import type { InvokeArgs } from "./chaos-invoke.ts";
import { createTrayPreferenceSync, setupTrayWithRuntime, showWindow } from "./tray.ts";
import type { TrayTheme } from "./tray-icon.ts";

interface Call {
  command: string;
  args?: InvokeArgs;
}

function pause() {
  let start!: () => void;
  let resume!: () => void;
  let pending = true;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const released = new Promise<void>((resolve) => { resume = resolve; });
  return {
    started,
    resume,
    async wait() {
      if (!pending) return;
      pending = false;
      start();
      await released;
    },
  };
}

let disposeFixture: (() => Promise<void>) | undefined;

function fixture(platform = "Linux x86_64") {
  const calls: Call[] = [];
  const icons = new Set<number>();
  const menus = new Set<number>();
  const images = new Set<number>();
  const closed = new Set<number>();
  const unlistens: string[] = [];
  const invalidUpdates: number[] = [];
  const listeners = new Set<(theme: TrayTheme) => void>();
  const errors: unknown[] = [];
  // Menu labels per item id: what creation sent and what `setText` set after.
  const itemTexts = new Map<string, { created: string; set: string[] }>();
  const localeListeners = new Set<() => void>();
  const localeUnsubs: string[] = [];
  let trayRid: number | undefined;
  let nextRid = 1;
  let available = false;
  let visible = true;
  let minimized = false;
  let failNextTray = false;
  let showHideAction: (() => void) | undefined;
  let quitAction: (() => void) | undefined;
  let setupPause: ReturnType<typeof pause> | undefined;
  let hidePause: ReturnType<typeof pause> | undefined;
  let visibilityPause: ReturnType<typeof pause> | undefined;
  let symbolicPause: ReturnType<typeof pause> | undefined;
  let symbolicAnswer: () => boolean = () => false;
  // What the bar shows: the last icon the live tray received.
  let shown: "none" | "image" | "symbolic" = "none";

  const resource = (live: Set<number>) => {
    const rid = nextRid++;
    live.add(rid);
    return {
      rid,
      async close() {
        closed.add(rid);
        live.delete(rid);
      },
    };
  };

  const runtime: Parameters<typeof setupTrayWithRuntime>[1] = {
    platform,
    async invoke<T>(command: string, args?: InvokeArgs) {
      calls.push({ command, args });
      if (command === "system_theme") return "light" as T;
      if (command === "set_symbolic_tray_icon") {
        await symbolicPause?.wait();
        // Like the Rust side: a tray that is gone answers false.
        const accepted = symbolicAnswer() && args !== undefined && "id" in args
          && args.id === "markdraw-tray" && trayRid !== undefined;
        if (accepted) shown = "symbolic";
        return accepted as T;
      }
      if (command === "hide_main_window") {
        await hidePause?.wait();
        visible = false;
      }
      if (command === "show_main_window") visible = true;
      return undefined as T;
    },
    getCurrentWindow: () => ({
      async isVisible() {
        calls.push({ command: "plugin:window|is_visible" });
        const result = visible;
        await visibilityPause?.wait();
        return result;
      },
      async isMinimized() { return minimized; },
      async setFocus() { calls.push({ command: "plugin:window|set_focus" }); },
      async minimize() {
        calls.push({ command: "plugin:window|minimize" });
        minimized = true;
        visible = false;
      },
    }),
    async removeTray(id) {
      calls.push({ command: "plugin:tray|remove_by_id", args: { id } });
      if (trayRid !== undefined) icons.delete(trayRid);
      trayRid = undefined;
      shown = "none";
    },
    async createItem(options) {
      if (options.id === "tray-show-hide") {
        showHideAction = () => options.action?.("tray-show-hide");
      }
      if (options.id === "tray-quit") quitAction = () => options.action?.("tray-quit");
      const item = resource(menus);
      const id = String(options.id ?? "");
      let texts = itemTexts.get(id);
      if (!texts) {
        texts = { created: options.text, set: [] };
        itemTexts.set(id, texts);
      }
      return {
        ...item,
        async setText(text: string) {
          texts!.set.push(text);
        },
      };
    },
    async createSeparator() {
      const item = resource(menus);
      return { ...item, async setText(_text: string) {} };
    },
    async createMenu() { return resource(menus); },
    async createImage() { return resource(images); },
    async createTray() {
      if (failNextTray) {
        failNextTray = false;
        throw new Error("synthetic tray creation failure");
      }
      await setupPause?.wait();
      const icon = resource(icons);
      const { rid } = icon;
      trayRid = rid;
      shown = "image";
      calls.push({ command: "plugin:tray|new", args: { rid } });

      const update = (command: string) => {
        if (!icons.has(rid)) {
          invalidUpdates.push(rid);
          throw new Error("retired tray resource");
        }
        calls.push({ command, args: { rid } });
      };
      return {
        ...icon,
        async setTempDirPath() { update("plugin:tray|set_temp_dir_path"); },
        async setIcon() {
          update("plugin:tray|set_icon");
          shown = "image";
        },
      };
    },
    runtimeDir: async () => "/fixture",
    appCacheDir: async () => "/fixture",
    async listenForTheme(listener) {
      listeners.add(listener);
      return () => {
        unlistens.push("system-theme-changed");
        listeners.delete(listener);
      };
    },
    onLocale(listener) {
      listener();
      localeListeners.add(listener);
      const key = `locale-${localeListeners.size}-${localeUnsubs.length}`;
      return () => {
        localeListeners.delete(listener);
        localeUnsubs.push(key);
      };
    },
  };

  const sync = createTrayPreferenceSync({
    isDev: false,
    isTrayAvailable: () => available,
    setup: () => setupTrayWithRuntime({
      onOpenFolder() {},
      hideWindow: () => sync.hideWindow(),
      async onQuit() { calls.push({ command: "quit" }); },
    }, runtime),
    onAvailabilityChange(value) { available = value; },
    onError(error) { errors.push(error); },
  }, runtime);

  disposeFixture = async () => {
    setupPause?.resume();
    hidePause?.resume();
    visibilityPause?.resume();
    symbolicPause?.resume();
    await sync.sync(false);
  };

  return {
    sync,
    runtime,
    get available() { return available; },
    get visible() { return visible; },
    get minimized() { return minimized; },
    get shown() { return shown; },
    get commands() { return calls.map((call) => call.command); },
    calls, icons, menus, images, closed, unlistens, invalidUpdates, errors, listeners,
    itemTexts,
    get localeListenerCount() { return localeListeners.size; },
    get localeUnsubs() { return localeUnsubs; },
    failNextSetup() { failNextTray = true; },
    waitForSetupStart() { return (setupPause = pause()).started; },
    releaseSetup() { setupPause?.resume(); },
    waitForHideStart() { return (hidePause = pause()).started; },
    releaseHide() { hidePause?.resume(); },
    waitForVisibilityRead() { return (visibilityPause = pause()).started; },
    releaseVisibility() { visibilityPause?.resume(); },
    answerSymbolic(answer: () => boolean) { symbolicAnswer = answer; },
    waitForSymbolicStart() { return (symbolicPause = pause()).started; },
    releaseSymbolic() { symbolicPause?.resume(); },
    count(command: string) { return calls.filter((call) => call.command === command).length; },
    async triggerShowHide() {
      expect(showHideAction).toBeDefined();
      await showHideAction!();
    },
    async triggerQuit() {
      expect(quitAction).toBeDefined();
      await quitAction!();
    },
    async themeChange(theme: TrayTheme = "dark") {
      for (const listener of listeners) listener(theme);
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    changeLocale() {
      for (const listener of localeListeners) listener();
    },
    textOf(id: string) {
      return itemTexts.get(id);
    },
  };
}

afterEach(async () => {
  await disposeFixture?.();
  disposeFixture = undefined;
});

describe("ciclo de vida do tray", () => {
  it("descarta o ciclo quando o setup falha no meio", async () => {
    const t = fixture("Linux x86_64");
    t.failNextSetup();

    await t.sync.sync(true);

    expect(t.available).toBe(false);
    expect(t.errors).toHaveLength(1);
    expect(t.icons.size).toBe(0);
    expect(t.menus.size).toBe(0);
    expect(t.images.size).toBe(0);
    expect(t.closed.size).toBeGreaterThanOrEqual(6);
    expect(t.unlistens).toHaveLength(0);
  });

  it("descarga o listener, as imagens pendentes e os recursos ao desligar", async () => {
    const t = fixture("Linux x86_64");
    await t.sync.sync(true);
    await t.themeChange("dark");
    await t.themeChange("light");
    const updatesWhileOn = t.commands.filter((command) => command === "plugin:tray|set_icon").length;
    expect(updatesWhileOn).toBe(2);

    await t.sync.sync(false);
    const commandsAfterOff = t.commands.length;
    await t.themeChange("light");
    await t.themeChange("dark");

    expect(t.unlistens).toEqual(["system-theme-changed"]);
    expect(t.commands.slice(commandsAfterOff)).not.toContain("plugin:tray|set_icon");
    expect(t.invalidUpdates).toEqual([]);
    expect(t.icons.size).toBe(0);
    expect(t.menus.size).toBe(0);
    expect(t.images.size).toBe(0);
    expect(t.closed.size).toBeGreaterThanOrEqual(8);
  });

  it("desfaz um setup pendente quando o desligamento chega antes dele", async () => {
    const t = fixture("Linux x86_64");
    const started = t.waitForSetupStart();
    const enabling = t.sync.sync(true);
    await started;
    expect(t.available).toBe(false);

    const disabling = t.sync.sync(false);
    t.releaseSetup();
    await Promise.all([enabling, disabling]);

    expect(t.available).toBe(false);
    expect(t.icons.size).toBe(0);
    expect(t.menus.size).toBe(0);
    expect(t.images.size).toBe(0);
    expect(t.commands).toContain("plugin:tray|remove_by_id");
  });

  it("descarta o ciclo antigo quando um novo ligamento chega durante o setup", async () => {
    const t = fixture("Linux x86_64");
    const started = t.waitForSetupStart();
    const first = t.sync.sync(true);
    await started;

    const second = t.sync.sync(true);
    t.releaseSetup();
    await Promise.all([first, second]);

    expect(t.available).toBe(true);
    expect(t.icons.size).toBe(1);
    expect(t.menus.size).toBe(6);
    expect(t.images.size).toBe(1);
    expect(t.unlistens).toHaveLength(1);
  });

  it("religa depois de uma rejeição sem deixar disponibilidade falsa", async () => {
    const t = fixture("Linux x86_64");
    t.failNextSetup();
    await t.sync.sync(true);
    expect(t.available).toBe(false);
    expect(t.errors).toHaveLength(1);

    await t.sync.sync(true);

    expect(t.available).toBe(true);
    expect(t.errors).toHaveLength(1);
    expect(t.icons.size).toBe(1);
  });

  it("reaproveita o ciclo ativo ao desligar e religar durante o Show/Hide", async () => {
    const t = fixture();
    await t.sync.sync(true);
    const started = t.waitForHideStart();
    const hiding = t.triggerShowHide();
    await started;

    const disabling = t.sync.sync(false);
    const enabling = t.sync.sync(true);
    t.releaseHide();
    await Promise.all([hiding, disabling, enabling]);

    expect(t.available).toBe(true);
    expect(t.commands.filter((command) => command === "plugin:tray|new")).toHaveLength(1);
    expect(t.icons.size).toBe(1);
    expect(t.menus.size).toBe(6);
    expect(t.images.size).toBe(1);
    expect(t.listeners.size).toBe(1);
    await t.themeChange();
    expect(t.commands.filter((command) => command === "plugin:tray|set_icon")).toHaveLength(1);

    await t.sync.sync(false);
    const afterDisable = t.calls.length;
    await t.themeChange("light");
    expect(t.calls).toHaveLength(afterDisable);
    expect(t.invalidUpdates).toEqual([]);
    expect(t.unlistens).toEqual(["system-theme-changed"]);
    expect(t.listeners.size).toBe(0);
    expect(t.icons.size).toBe(0);
    expect(t.menus.size).toBe(0);
    expect(t.images.size).toBe(0);
  });

  it("não cria nem remove tray em dev", async () => {
    const t = fixture();
    const setup = mock(async () => ({ dispose: mock(async () => {}) }));
    const devSync = createTrayPreferenceSync({
      isDev: true,
      isTrayAvailable: () => false,
      setup,
      onAvailabilityChange: () => {},
    }, t.runtime);

    await devSync.sync(true);

    expect(setup).not.toHaveBeenCalled();
    expect(t.commands).not.toContain("plugin:tray|remove_by_id");
  });
});

describe("sair pelo tray", () => {
  it("entrega o Quit ao aplicativo uma vez, sem mexer na janela escondida", async () => {
    const tray = fixture();
    await tray.sync.sync(true);
    await tray.triggerShowHide();
    expect(tray.visible).toBe(false);
    const before = tray.commands.length;

    await tray.triggerQuit();

    expect(tray.commands.slice(before)).toEqual(["quit"]);
    expect(tray.visible).toBe(false);
  });

  it("mostra a janela escondida e dá o foco a ela, nesta ordem", async () => {
    const tray = fixture();
    await tray.sync.sync(true);
    await tray.triggerShowHide();
    const before = tray.commands.length;

    await showWindow(tray.runtime);

    expect(tray.commands.slice(before)).toEqual(["set_dock_visible", "show_main_window", "plugin:window|set_focus"]);
    expect(tray.visible).toBe(true);
  });
});

describe("menu do tray no idioma do app (MRK-194)", () => {
  it("cria os três textos a partir das mensagens, não de literais", async () => {
    const tray = fixture();
    await tray.sync.sync(true);
    expect(tray.itemTexts.get("tray-show-hide")?.created).toBe("Show/Hide");
    expect(tray.itemTexts.get("tray-open-folder")?.created).toBe("Open Folder…");
    expect(tray.itemTexts.get("tray-quit")?.created).toBe("Quit");
  });

  it("troca os textos com o idioma, sem segundo ícone nem novo ciclo", async () => {
    const tray = fixture();
    await tray.sync.sync(true);
    const iconsBefore = tray.count("plugin:tray|new");
    setLocale("pt-BR");
    try {
      tray.changeLocale();
      expect(tray.itemTexts.get("tray-show-hide")?.set).toEqual(["Mostrar/Ocultar"]);
      expect(tray.itemTexts.get("tray-open-folder")?.set).toEqual(["Abrir pasta…"]);
      expect(tray.itemTexts.get("tray-quit")?.set).toEqual(["Sair"]);
      expect(tray.count("plugin:tray|new")).toBe(iconsBefore);
    } finally {
      setLocale("en");
    }
  });

  it("fica no idioma novo quando ele muda enquanto o menu é criado", async () => {
    const tray = fixture();
    const create = tray.runtime.createItem;
    tray.runtime.createItem = async (options) => {
      const item = await create(options);
      if (options.id === "tray-show-hide") setLocale("pt-BR");
      return item;
    };
    try {
      await tray.sync.sync(true);
      const shown = ["tray-show-hide", "tray-open-folder", "tray-quit"].map((id) => {
        const texts = tray.itemTexts.get(id)!;
        return texts.set.at(-1) ?? texts.created;
      });
      expect(shown).toEqual(["Mostrar/Ocultar", "Abrir pasta…", "Sair"]);
    } finally {
      setLocale("en");
    }
  });

  it("desliga a escuta do idioma junto com o tray", async () => {
    const tray = fixture();
    await tray.sync.sync(true);
    expect(tray.localeListenerCount).toBe(1);
    await tray.sync.sync(false);
    expect(tray.localeUnsubs).toHaveLength(1);
    expect(tray.localeListenerCount).toBe(0);
    setLocale("pt-BR");
    try {
      tray.changeLocale();
      expect(tray.itemTexts.get("tray-show-hide")?.set).toEqual([]);
    } finally {
      setLocale("en");
    }
  });
});

describe("ícone simbólico no Linux", () => {
  const SET_ICON = "plugin:tray|set_icon";
  const SYMBOLIC = "set_symbolic_tray_icon";
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("mantém o ícone simbólico aceito quando o tema muda", async () => {
    const t = fixture();
    t.answerSymbolic(() => true);
    await t.sync.sync(true);
    await settle();
    expect(t.shown).toBe("symbolic");

    await t.themeChange("dark");
    await t.themeChange("light");

    expect(t.calls.filter((call) => call.command === SYMBOLIC).map((call) => call.args))
      .toEqual([{ id: "markdraw-tray" }]);
    expect(t.commands.indexOf(SYMBOLIC)).toBeGreaterThan(t.commands.indexOf("plugin:tray|new"));
    expect(t.count(SET_ICON)).toBe(0);
    expect(t.shown).toBe("symbolic");
  });

  it("mantém o ícone aceito quando o tema muda com o comando em curso", async () => {
    const t = fixture();
    t.answerSymbolic(() => true);
    const started = t.waitForSymbolicStart();
    await t.sync.sync(true);
    await started;
    expect(t.available).toBe(true);

    await t.themeChange("dark");
    expect(t.count(SET_ICON)).toBe(0);
    t.releaseSymbolic();
    await settle();

    expect(t.count(SET_ICON)).toBe(0);
    expect(t.shown).toBe("symbolic");
  });

  it("aplica o tema que chegou com o comando em curso quando ele recusa", async () => {
    const t = fixture();
    const started = t.waitForSymbolicStart();
    await t.sync.sync(true);
    await started;
    await t.themeChange("dark");

    t.releaseSymbolic();
    await settle();

    expect(t.count(SET_ICON)).toBe(1);
    expect(t.shown).toBe("image");
  });

  it.each([
    ["recusa", () => false],
    ["falha", () => { throw new Error("synthetic symbolic failure"); }],
  ])("segue o tema como antes quando o comando %s", async (_name, answer) => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      const t = fixture();
      t.answerSymbolic(answer);
      await t.sync.sync(true);
      expect(t.available).toBe(true);
      expect(t.errors).toEqual([]);

      await t.themeChange("dark");
      await t.themeChange("light");

      expect(t.count(SYMBOLIC)).toBe(1);
      expect(t.count(SET_ICON)).toBe(2);
      expect(t.shown).toBe("image");
    } finally {
      console.warn = warn;
    }
  });

  it.each([true, false])("não toca no tray desligado com o comando em curso (resposta %p)", async (answer) => {
    const t = fixture();
    t.answerSymbolic(() => answer);
    const started = t.waitForSymbolicStart();
    await t.sync.sync(true);
    await started;
    await t.themeChange("dark");

    const disabling = t.sync.sync(false);
    await settle();
    // The icon outlives the command, so the answer never meets a dead tray.
    expect(t.icons.size).toBe(1);
    t.releaseSymbolic();
    await disabling;
    await settle();

    expect(t.count(SET_ICON)).toBe(0);
    expect(t.invalidUpdates).toEqual([]);
    expect(t.icons.size).toBe(0);
    expect(t.images.size).toBe(0);
    expect(t.shown).toBe("none");
  });

  it("publica o ícone simbólico de novo ao desligar e religar", async () => {
    const t = fixture();
    t.answerSymbolic(() => true);
    await t.sync.sync(true);
    await settle();
    await t.sync.sync(false);
    expect(t.shown).toBe("none");

    await t.sync.sync(true);
    await settle();
    await t.themeChange("dark");

    expect(t.count(SYMBOLIC)).toBe(2);
    expect(t.shown).toBe("symbolic");
    expect(t.count(SET_ICON)).toBe(0);
  });

  it.each(["MacIntel", "Win32"])("não chama o comando em %s", async (platform) => {
    const t = fixture(platform);
    t.answerSymbolic(() => true);
    await t.sync.sync(true);
    await settle();

    expect(t.count("plugin:tray|new")).toBe(1);
    expect(t.count(SYMBOLIC)).toBe(0);
    expect(t.shown).toBe("image");
  });
});

describe("Dock no macOS", () => {
  it("não esconde o Dock se o tray for desligado durante o fechamento", async () => {
    const t = fixture("MacIntel");
    await t.sync.sync(true);
    const started = t.waitForHideStart();
    const hiding = t.sync.hideWindow();
    await started;

    const disabling = t.sync.sync(false);
    t.releaseHide();
    await Promise.all([hiding, disabling]);

    const dockCalls = t.calls.filter((call) => call.command === "set_dock_visible");
    expect(dockCalls.map((call) => call.args)).toEqual([{ visible: true }]);
    const hideIndex = t.commands.indexOf("hide_main_window");
    const removeIndex = t.commands.lastIndexOf("plugin:tray|remove_by_id");
    const dockIndex = t.commands.indexOf("set_dock_visible");
    expect(hideIndex).toBeGreaterThanOrEqual(0);
    expect(hideIndex).toBeLessThan(removeIndex);
    expect(removeIndex).toBeLessThan(dockIndex);
    expect(t.available).toBe(false);
  });

  it("restaura o Dock depois de remover o tray desligado", async () => {
    const t = fixture("MacIntel");
    await t.sync.sync(true);
    await t.sync.sync(false);

    const removals = t.commands
      .map((command, index) => command === "plugin:tray|remove_by_id" ? index : -1)
      .filter((index) => index >= 0);
    expect(removals.length).toBeGreaterThanOrEqual(2);
    expect(t.commands.indexOf("plugin:tray|new")).toBeLessThan(removals[removals.length - 1]);
    expect(t.commands.indexOf("set_dock_visible")).toBeGreaterThan(removals[removals.length - 1]);
    const dockCall = t.calls.find((call) => call.command === "set_dock_visible");
    expect(dockCall?.args).toEqual({ visible: true });
  });

  it("oculta pelo Show/Hide com o Dock visível quando a resposta chega sem tray", async () => {
    const t = fixture("MacIntel");
    await t.sync.sync(true);
    const started = t.waitForVisibilityRead();
    const action = t.triggerShowHide();
    await started;
    await t.sync.sync(false);
    t.releaseVisibility();
    await action;

    expect(t.commands).toContain("hide_main_window");
    expect(t.commands).not.toContain("plugin:window|minimize");
    expect(t.calls.filter((call) => call.command === "set_dock_visible").map((call) => call.args))
      .toEqual([{ visible: true }]);
  });
});

describe.each(["Linux x86_64", "Win32"])("Show/Hide em %s", (platform) => {
  it("minimiza se a resposta de visibilidade chega depois da remoção do tray", async () => {
    const t = fixture(platform);
    await t.sync.sync(true);
    const started = t.waitForVisibilityRead();
    const action = t.triggerShowHide();
    await started;

    // The retirement also queries visibility. Let it finish independently
    // of the stale visibility result held by the menu callback.
    await t.sync.sync(false);
    expect(t.icons.size).toBe(0);
    t.releaseVisibility();
    await action;

    expect(t.commands).not.toContain("hide_main_window");
    expect(t.commands.at(-1)).toBe("plugin:window|minimize");
    expect(t.minimized).toBe(true);
  });

  it("restaura e minimiza antes de remover o tray se a ocultação já começou", async () => {
    const t = fixture(platform);
    await t.sync.sync(true);
    const started = t.waitForHideStart();
    const action = t.triggerShowHide();
    await started;

    const disabling = t.sync.sync(false);
    t.releaseHide();
    await Promise.all([action, disabling]);

    const show = t.commands.indexOf("show_main_window");
    const minimize = t.commands.indexOf("plugin:window|minimize");
    expect(show).toBeGreaterThan(t.commands.indexOf("hide_main_window"));
    expect(minimize).toBeGreaterThan(show);
    expect(minimize).toBeLessThan(t.commands.lastIndexOf("plugin:tray|remove_by_id"));
    expect(t.minimized).toBe(true);
    expect(t.icons.size).toBe(0);
  });
});
