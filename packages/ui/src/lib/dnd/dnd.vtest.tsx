import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { createSignal, type Accessor } from "solid-js";
import { Feedback, DragDropManager, KeyboardSensor, PointerActivationConstraints, PointerSensor } from "@dnd-kit/dom";
import type { DragEndEvent, Draggable, Sensors } from "@dnd-kit/dom";
import {
  DragDropProvider,
  DragOverlay,
  useDragOperation,
  useDraggable,
  useDroppable,
} from "./index.ts";
import { useDragDropManager } from "./context.ts";
import { switchLocale } from "@markdraw/i18n/solid";

// The manager promotes `initializing` → `dragging` on a microtask and the
// preact signal effects that feed the adapter run on their own queue; a
// handful of macrotask turns lets every queued step run.
async function flush(times = 6): Promise<void> {
  for (let index = 0; index < times; index++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

afterEach(cleanup);

// happy-dom ships no Web Animations API, and `@dnd-kit/dom`'s Feedback plugin
// calls `document.getAnimations()` while it measures the drag source
// (`@dnd-kit/dom/utilities.js:1290` via `DOMRectangle`). The entity status only
// flips to "dragging" after that render (`@dnd-kit/dom/index.js:1089`), so the
// stub keeps the plugin's real render path running. Animations themselves are
// not exercised (happy-dom has no layout and no real pointer events).
beforeAll(() => {
  if (typeof document.getAnimations !== "function") {
    Object.defineProperty(document, "getAnimations", { configurable: true, value: () => [] });
  }
});

function Probe(props: { id: string }) {
  const draggable = useDraggable({ id: props.id });
  const droppable = useDroppable({ id: props.id });
  return (
    <div
      ref={(element: HTMLDivElement) => {
        draggable.ref(element);
        droppable.ref(element);
      }}
      data-testid={props.id}
      data-dragging={String(draggable.isDragging())}
      data-drop-target={String(droppable.isDropTarget())}
    />
  );
}

function OperationProbe() {
  const operation = useDragOperation();
  return (
    <div
      data-testid="operation"
      data-source={String(operation.source()?.id ?? "")}
      data-target={String(operation.target()?.id ?? "")}
      data-status={String(operation.status() ?? "")}
    />
  );
}

function ReactiveProbe(props: { label: string }) {
  const draggable = useDraggable({
    id: "reactive",
    get data() {
      return { label: props.label };
    },
    get disabled() {
      return props.label === "off";
    },
  });
  return <div ref={(element: HTMLDivElement) => draggable.ref(element)} data-testid="reactive" />;
}

function feedbackOf(manager: DragDropManager): Feedback | undefined {
  return manager.plugins.find((plugin): plugin is Feedback => plugin instanceof Feedback);
}

function ReactiveDraggableId(props: { id: string }) {
  const draggable = useDraggable({
    get id() {
      return props.id;
    },
  });
  return <div ref={(element: HTMLDivElement) => draggable.ref(element)} />;
}

function ReactiveDroppable(props: { id: string; label: string; disabled: boolean }) {
  const droppable = useDroppable({
    get id() {
      return props.id;
    },
    get data() {
      return { label: props.label };
    },
    get disabled() {
      return props.disabled;
    },
  });
  return <div ref={(element: HTMLDivElement) => droppable.ref(element)} />;
}

function mount(manager: DragDropManager) {
  const result = render(() => (
    <DragDropProvider manager={manager}>
      <OperationProbe />
      <Probe id="a" />
      <Probe id="b" />
    </DragDropProvider>
  ));
  const attr = (testId: string, name: string) =>
    result.container.querySelector(`[data-testid="${testId}"]`)?.getAttribute(name);
  return { ...result, attr };
}

describe("registration", () => {
  it("registers draggables and droppables with the manager on mount", async () => {
    const manager = new DragDropManager();
    mount(manager);
    await flush();

    expect(manager.registry.draggables.has("a")).toBe(true);
    expect(manager.registry.draggables.has("b")).toBe(true);
    expect(manager.registry.droppables.has("a")).toBe(true);
    expect(manager.registry.droppables.has("b")).toBe(true);

    manager.destroy();
  });

  it("unregisters both entities on unmount", async () => {
    const manager = new DragDropManager();
    const { unmount } = mount(manager);
    await flush();
    expect(manager.registry.draggables.has("a")).toBe(true);

    unmount();
    await flush();

    expect(manager.registry.draggables.has("a")).toBe(false);
    expect(manager.registry.draggables.has("b")).toBe(false);
    expect(manager.registry.droppables.has("a")).toBe(false);
    expect(manager.registry.droppables.has("b")).toBe(false);

    manager.destroy();
  });

  it("re-applies the input accessors (data, disabled) on every change", async () => {
    const manager = new DragDropManager();
    const [label, setLabel] = createSignal("first");
    render(() => (
      <DragDropProvider manager={manager}>
        <ReactiveProbe label={label()} />
      </DragDropProvider>
    ));
    await flush();

    const entity = () => manager.registry.draggables.get("reactive");
    expect(entity()?.data).toEqual({ label: "first" });
    expect(entity()?.disabled).toBe(false);

    setLabel("off");
    await flush();

    expect(entity()?.data).toEqual({ label: "off" });
    // `disabled` no longer lands on the entity: the Accessibility
    // plugin would tell every descendant `aria-disabled="true"`.
    // The gate lives in each sensor's `preventActivation` instead
    // (see the "drag disabled" describe below).
    expect(entity()?.disabled).toBe(false);

    manager.destroy();
  });

  it("renders and stays inert without a provider", async () => {
    const manager = new DragDropManager();
    const result = render(() => <Probe id="lonely" />);
    await flush();

    const probe = result.container.querySelector('[data-testid="lonely"]') as HTMLElement;
    expect(probe).not.toBeNull();
    expect(probe.getAttribute("data-dragging")).toBe("false");
    expect(probe.getAttribute("data-drop-target")).toBe("false");
    expect(manager.registry.draggables.has("lonely")).toBe(false);

    manager.destroy();
  });
});

describe("drag operation", () => {
  // Without this test: dropping the callback's manager argument would leave
  // callers with `undefined` where the owning manager is expected.
  it("reflects start, target and end, and hands the manager to the caller", async () => {
    const manager = new DragDropManager();
    const ends: Array<[DragEndEvent, DragDropManager]> = [];
    const result = render(() => (
      <DragDropProvider
        manager={manager}
        onDragEnd={(event, endedManager) => ends.push([event, endedManager])}
      >
        <OperationProbe />
        <Probe id="a" />
        <Probe id="b" />
      </DragDropProvider>
    ));
    const attr = (testId: string, name: string) =>
      result.container.querySelector(`[data-testid="${testId}"]`)?.getAttribute(name);
    await flush();

    expect(attr("operation", "data-status")).toBe("idle");
    expect(attr("a", "data-dragging")).toBe("false");
    expect(attr("a", "data-drop-target")).toBe("false");

    manager.actions.start({ source: "a", coordinates: { x: 0, y: 0 } });
    await flush();

    expect(attr("operation", "data-status")).toBe("dragging");
    expect(attr("operation", "data-source")).toBe("a");
    expect(attr("a", "data-dragging")).toBe("true");
    expect(attr("b", "data-dragging")).toBe("false");

    manager.actions.setDropTarget("b");
    await flush();

    expect(attr("operation", "data-target")).toBe("b");
    expect(attr("b", "data-drop-target")).toBe("true");
    expect(attr("a", "data-drop-target")).toBe("false");

    manager.actions.stop({});
    await flush();

    expect(ends).toHaveLength(1);
    expect(ends[0][0].canceled).toBe(false);
    expect(ends[0][0].operation.source?.id).toBe("a");
    expect(ends[0][0].operation.target?.id).toBe("b");
    expect(ends[0][1]).toBe(manager);

    expect(attr("operation", "data-status")).toBe("idle");
    expect(attr("operation", "data-source")).toBe("");
    expect(attr("operation", "data-target")).toBe("");
    expect(attr("a", "data-dragging")).toBe("false");
    expect(attr("b", "data-drop-target")).toBe("false");

    manager.destroy();
  });

  it("resets the state of a canceled operation and reports the cancel", async () => {
    const manager = new DragDropManager();
    const ends: DragEndEvent[] = [];
    const overs: unknown[] = [];
    const result = render(() => (
      <DragDropProvider
        manager={manager}
        onDragOver={(event) => overs.push(event)}
        onDragEnd={(event) => ends.push(event)}
      >
        <Probe id="a" />
        <Probe id="b" />
      </DragDropProvider>
    ));
    const attr = (testId: string, name: string) =>
      result.container.querySelector(`[data-testid="${testId}"]`)?.getAttribute(name);
    await flush();

    manager.actions.start({ source: "a", coordinates: { x: 0, y: 0 } });
    await flush();
    manager.actions.setDropTarget("b");
    await flush();
    expect(attr("b", "data-drop-target")).toBe("true");

    manager.actions.stop({ canceled: true });
    await flush();

    expect(overs).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0].canceled).toBe(true);
    expect(ends[0].operation.source?.id).toBe("a");
    expect(attr("a", "data-dragging")).toBe("false");
    expect(attr("b", "data-drop-target")).toBe("false");

    manager.destroy();
  });
});

// MRK-216: the ids are internal (`item::<folder path>::<file path>`), so what a
// screen reader hears is the name the entity gives, in the app's language.
describe("announcements", () => {
  const SOURCE = "item::/home/ana/vault::notes/a.md";
  const TARGET = "item::/home/ana/vault::archive";

  function Named(props: { id: string; name?: string }) {
    const data = () => (props.name ? { name: props.name } : {});
    const draggable = useDraggable({ id: props.id, get data() { return data(); } });
    const droppable = useDroppable({ id: props.id, get data() { return data(); } });
    return <div ref={(el: HTMLDivElement) => { draggable.ref(el); droppable.ref(el); }} />;
  }

  function mountNamed(source?: string, target?: string) {
    let manager!: DragDropManager;
    function Capture() {
      manager = useDragDropManager()!;
      return null;
    }
    render(() => (
      <DragDropProvider>
        <Capture />
        <Named id={SOURCE} name={source} />
        <Named id={TARGET} name={target} />
      </DragDropProvider>
    ));
    return manager;
  }
  const status = () => document.querySelector("[role=status]")?.textContent;
  const says = (text: string) => vi.waitFor(() => expect(status()).toBe(text), { timeout: 2000 });

  it.each([
    ["en", "a.md picked up.", "a.md is over archive.", "a.md dropped on archive.", "Dragging a.md was canceled."],
    ["pt-BR", "a.md em arraste.", "a.md está sobre archive.", "a.md foi solto em archive.", "O arraste de a.md foi cancelado."],
    ["es", "Arrastrando a.md.", "a.md está sobre archive.", "a.md se ha soltado en archive.", "Se canceló el arrastre de a.md."],
  ] as const)("says the names in %s, on every step of a drag", async (locale, picked, over, dropped, canceled) => {
    switchLocale(locale);
    try {
      const manager = mountNamed("a.md", "archive");
      await flush();
      manager.actions.start({ source: SOURCE, coordinates: { x: 0, y: 0 } });
      await says(picked);
      await flush();
      manager.actions.setDropTarget(TARGET);
      await says(over);
      manager.actions.stop({});
      await says(dropped);
      await flush();
      manager.actions.start({ source: SOURCE, coordinates: { x: 0, y: 0 } });
      await says(picked);
      await flush();
      manager.actions.stop({ canceled: true });
      await says(canceled);
    } finally {
      switchLocale("en");
    }
  });

  it("says that it was dropped, and no place, when the place has no name", async () => {
    const manager = mountNamed("a.md");
    await flush();
    manager.actions.start({ source: SOURCE, coordinates: { x: 0, y: 0 } });
    await flush();
    manager.actions.setDropTarget(TARGET);
    await flush();
    manager.actions.stop({});
    await says("a.md dropped.");
  });

  it("says nothing, never the id, for something without a name", async () => {
    const manager = mountNamed();
    await flush();
    manager.actions.start({ source: SOURCE, coordinates: { x: 0, y: 0 } });
    await flush();
    manager.actions.setDropTarget(TARGET);
    await flush();
    manager.actions.stop({});
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(status()).toBe("");
  });

  it("does not tell every draggable that the space bar picks it up", async () => {
    mountNamed("a.md", "archive");
    await flush();
    await vi.waitFor(() => expect(document.querySelector("[aria-describedby]")).not.toBeNull());
    const described = [...document.querySelectorAll("[aria-describedby]")];
    expect(described).toHaveLength(2);
    for (const el of described) {
      expect(document.getElementById(el.getAttribute("aria-describedby")!)?.textContent).toBe("");
    }
  });
});

describe("reactive identity and data", () => {
  // Without this test: a changed draggable id would leave a stale registration
  // and later drags would still be started under the old id.
  it("re-registers a draggable when its id changes", async () => {
    const manager = new DragDropManager();
    const [id, setId] = createSignal("a");
    try {
      render(() => (
        <DragDropProvider manager={manager}>
          <ReactiveDraggableId id={id()} />
        </DragDropProvider>
      ));
      await flush();
      expect(manager.registry.draggables.has("a")).toBe(true);

      setId("b");
      await flush();

      expect(manager.registry.draggables.has("a")).toBe(false);
      expect(manager.registry.draggables.has("b")).toBe(true);
    } finally {
      manager.destroy();
    }
  });

  // Without this test: a droppable whose data or disabled flag changes would
  // keep its old values, so collision filtering would use stale information.
  it("re-applies a droppable's data and disabled flags", async () => {
    const manager = new DragDropManager();
    const [label, setLabel] = createSignal("first");
    const [disabled, setDisabled] = createSignal(false);
    try {
      render(() => (
        <DragDropProvider manager={manager}>
          <ReactiveDroppable id="target" label={label()} disabled={disabled()} />
        </DragDropProvider>
      ));
      await flush();

      const droppable = () => manager.registry.droppables.get("target");
      expect(droppable()?.data).toEqual({ label: "first" });
      expect(droppable()?.disabled).toBe(false);

      setLabel("second");
      setDisabled(true);
      await flush();

      expect(droppable()?.data).toEqual({ label: "second" });
      expect(droppable()?.disabled).toBe(true);
    } finally {
      manager.destroy();
    }
  });
});

describe("provider ownership", () => {
  // Without this test: a provider that ignored the supplied manager (or
  // destroyed it on unmount) would silently break every externally driven
  // integration, including the tests that start operations from the manager.
  it("uses the supplied manager and leaves its lifecycle to the caller", async () => {
    const manager = new DragDropManager();
    let seen: DragDropManager | null = null;
    function Capture() {
      seen = useDragDropManager();
      return <ReactiveDraggableId id="a" />;
    }
    const destroy = vi.spyOn(manager, "destroy");
    try {
      const result = render(() => (
        <DragDropProvider manager={manager}>
          <Capture />
        </DragDropProvider>
      ));
      await flush();

      expect(seen).toBe(manager);
      expect(manager.registry.draggables.has("a")).toBe(true);

      result.unmount();
      expect(destroy).not.toHaveBeenCalled();
      expect(manager.registry.draggables.has("a")).toBe(false);
    } finally {
      destroy.mockRestore();
      manager.destroy();
    }
  });
});

describe("DragOverlay", () => {
  it("renders the overlay while dragging, hands it to the Feedback plugin and clears it", async () => {
    const manager = new DragDropManager();
    const result = render(() => (
      <DragDropProvider manager={manager}>
        <Probe id="a" />
        <DragOverlay dropAnimation={null}>{(source) => <span>{source.id}</span>}</DragOverlay>
      </DragDropProvider>
    ));
    const feedback = () =>
      manager.plugins.find((plugin): plugin is Feedback => plugin instanceof Feedback);
    const overlay = () => result.container.querySelector("[data-dnd-overlay]");
    await flush();

    expect(overlay()).toBeNull();
    expect(feedback()?.overlay).toBeUndefined();

    manager.actions.start({ source: "a", coordinates: { x: 0, y: 0 } });
    await flush();

    expect(overlay()).not.toBeNull();
    expect(overlay()?.textContent).toBe("a");
    expect(feedback()?.overlay).toBe(overlay());

    manager.actions.stop({});
    await flush();

    expect(overlay()).toBeNull();
    expect(feedback()?.overlay).toBeUndefined();

    manager.destroy();
  });

  // Without this test: a disabled overlay could keep the Feedback plugin
  // pointing at the removed node, which would animate the wrong element.
  it("clears the plugin pointer when disabled during a drag", async () => {
    const manager = new DragDropManager();
    const [disabled, setDisabled] = createSignal(false);
    const feedback = () => feedbackOf(manager);
    const result = render(() => (
      <DragDropProvider manager={manager}>
        <Probe id="a" />
        <DragOverlay disabled={disabled()} dropAnimation={null}>
          overlay
        </DragOverlay>
      </DragDropProvider>
    ));
    const overlay = () => result.container.querySelector("[data-dnd-overlay]");
    try {
      await flush();
      manager.actions.start({ source: "a", coordinates: { x: 0, y: 0 } });
      await flush();

      expect(overlay()?.isConnected).toBe(true);
      expect(feedback()?.overlay).toBe(overlay());

      setDisabled(true);
      await flush();

      expect(result.container.querySelector("[data-dnd-overlay]")).toBeNull();
      expect(feedback()?.overlay).toBeUndefined();
    } finally {
      if (manager.dragOperation.status.current !== "idle") manager.actions.stop({});
      result.unmount();
      manager.destroy();
    }
  });

  // Without this test: the first overlay could stay attached to Feedback and
  // a second drag would animate the stale node instead of its fresh overlay.
  it("hands a fresh overlay to the plugin on each of two drags", async () => {
    const manager = new DragDropManager();
    const feedback = () => feedbackOf(manager);
    const result = render(() => (
      <DragDropProvider manager={manager}>
        <Probe id="a" />
        <DragOverlay dropAnimation={null}>overlay</DragOverlay>
      </DragDropProvider>
    ));
    let previous: Element | undefined;
    try {
      await flush();
      for (let index = 0; index < 2; index++) {
        manager.actions.start({ source: "a", coordinates: { x: 0, y: 0 } });
        await flush();

        const current = feedback()?.overlay;
        expect(current).toBeDefined();
        expect(current?.isConnected).toBe(true);
        expect(current).not.toBe(previous);
        previous = current;

        manager.actions.stop({});
        await flush();
        expect(feedback()?.overlay).toBeUndefined();
      }
    } finally {
      if (manager.dragOperation.status.current !== "idle") manager.actions.stop({});
      result.unmount();
      manager.destroy();
    }
  });

  // Without this test: clearing Feedback as soon as `stop()` is called would
  // detach the overlay mid-animation and leave the item without drag feedback.
  it("keeps the overlay connected while the drop animation is pending", async () => {
    const manager = new DragDropManager();
    let finish!: () => void;
    let calls = 0;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const result = render(() => (
      <DragDropProvider manager={manager}>
        <Probe id="a" />
        <DragOverlay
          dropAnimation={() => {
            calls++;
            return pending;
          }}
        >
          overlay
        </DragOverlay>
      </DragDropProvider>
    ));
    try {
      await flush();
      manager.actions.start({ source: "a", coordinates: { x: 0, y: 0 } });
      await flush();
      manager.actions.stop({});
      await flush();

      expect(calls).toBe(1);
      expect(manager.dragOperation.status.current).toBe("dropped");
      expect(result.container.querySelector("[data-dnd-overlay]")?.isConnected).toBe(true);

      finish();
      await flush();
      expect(manager.dragOperation.status.current).toBe("idle");
      expect(result.container.querySelector("[data-dnd-overlay]")).toBeNull();
    } finally {
      finish();
      if (manager.dragOperation.status.current !== "idle") manager.actions.stop({});
      result.unmount();
      manager.destroy();
    }
  });
});

// MRK-391: a disabled draggable must not be told `aria-disabled="true"` —
// the flag would mark every descendant (a row's menu button, a rename
// field) as disabled, when only the drag is off. The adapter keeps the
// entity enabled and gates each sensor's `preventActivation` instead.
describe("drag disabled", () => {
  function GatedProbe(props: {
    id: string;
    disabled: Accessor<boolean>;
    sensors?: Sensors;
    children?: unknown;
  }) {
    const draggable = useDraggable({
      id: props.id,
      get disabled() {
        return props.disabled();
      },
      sensors: props.sensors,
    });
    return (
      <div ref={(element: HTMLDivElement) => draggable.ref(element)} data-testid={props.id} data-dragging={String(draggable.isDragging())}>
        {props.children as never}
      </div>
    );
  }

  function mountGated(disabled: Accessor<boolean>, sensors?: Sensors, children?: unknown) {
    const manager = new DragDropManager();
    const result = render(() => (
      <DragDropProvider manager={manager}>
        <OperationProbe />
        <GatedProbe id="gated" disabled={disabled} sensors={sensors}>
          {children as never}
        </GatedProbe>
      </DragDropProvider>
    ));
    const el = () => result.container.querySelector<HTMLElement>('[data-testid="gated"]')!;
    const status = () =>
      result.container.querySelector('[data-testid="operation"]')?.getAttribute("data-status");
    return { manager, result, el, status };
  }

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // The Accessibility plugin writes `aria-disabled` through a scheduled
  // task, so a test waits for that task before it reads the attribute.
  // On the old code the attribute becomes "true", so this times out.
  async function expectAriaFalse(el: HTMLElement) {
    await sleep(20);
    await vi.waitFor(() => expect(el.getAttribute("aria-disabled")).toBe("false"), { timeout: 2000 });
  }

  function pressPointer(el: HTMLElement) {
    return el.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        button: 0,
        clientX: 0,
        clientY: 0,
        bubbles: true,
      }),
    );
  }

  function pressKey(el: HTMLElement) {
    return el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
  }

  async function stopDrag(manager: DragDropManager) {
    if (manager.dragOperation.status.current !== "idle") manager.actions.stop({});
    await flush();
  }

  const CONFIGS = [
    { name: "manager defaults", sensors: undefined as Sensors | undefined, keyboard: true },
    { name: "[PointerSensor] alone", sensors: [PointerSensor] as Sensors, keyboard: false },
    {
      name: "configured PointerSensor",
      sensors: [PointerSensor.configure({ activationConstraints: [] })] as Sensors,
      keyboard: false,
    },
  ] as const;

  it.each(CONFIGS)("with $name, disabled starts no drag and marks nothing", async ({ sensors }) => {
    const [disabled] = createSignal(true);
    const { manager, result, el, status } = mountGated(disabled, sensors);
    try {
      await flush();
      await expectAriaFalse(el());
      expect(manager.registry.draggables.get("gated")?.disabled).toBe(false);

      // The press is not swallowed: no preventDefault, as before.
      expect(pressPointer(el())).toBe(true);
      await sleep(260);
      expect(status()).toBe("idle");

      expect(pressKey(el())).toBe(true);
      await flush();
      expect(status()).toBe("idle");
      expect(el().getAttribute("data-dragging")).toBe("false");
    } finally {
      result.unmount();
      manager.destroy();
    }
  });

  it.each(CONFIGS)("with $name, enabled starts a drag as before", async ({ sensors, keyboard }) => {
    const [disabled] = createSignal(false);
    const { manager, result, el, status } = mountGated(disabled, sensors);
    try {
      await flush();
      await expectAriaFalse(el());

      pressPointer(el());
      await vi.waitFor(() => expect(status()).toBe("dragging"), { timeout: 2000 });
      await stopDrag(manager);
      expect(status()).toBe("idle");

      if (keyboard) {
        pressKey(el());
        await vi.waitFor(() => expect(status()).toBe("dragging"), { timeout: 2000 });
        await stopDrag(manager);
        expect(status()).toBe("idle");
      }
    } finally {
      if (manager.dragOperation.status.current !== "idle") manager.actions.stop({});
      result.unmount();
      manager.destroy();
    }
  });

  it("gates on every change of disabled while mounted", async () => {
    const [disabled, setDisabled] = createSignal(true);
    const { manager, result, el, status } = mountGated(disabled);
    try {
      await flush();
      await expectAriaFalse(el());
      pressPointer(el());
      await sleep(260);
      expect(status()).toBe("idle");

      setDisabled(false);
      await flush();
      pressPointer(el());
      await vi.waitFor(() => expect(status()).toBe("dragging"), { timeout: 2000 });
      await stopDrag(manager);
      pressKey(el());
      await vi.waitFor(() => expect(status()).toBe("dragging"), { timeout: 2000 });
      await stopDrag(manager);

      setDisabled(true);
      await flush();
      await expectAriaFalse(el());
      expect(pressPointer(el())).toBe(true);
      await sleep(260);
      expect(status()).toBe("idle");
      expect(pressKey(el())).toBe(true);
      await flush();
      expect(status()).toBe("idle");
    } finally {
      if (manager.dragOperation.status.current !== "idle") manager.actions.stop({});
      result.unmount();
      manager.destroy();
    }
  });

  it("lets a drag that already started run when disabled turns on", async () => {
    const [disabled, setDisabled] = createSignal(false);
    const { manager, result, el, status } = mountGated(disabled);
    try {
      await flush();
      pressPointer(el());
      await vi.waitFor(() => expect(status()).toBe("dragging"), { timeout: 2000 });

      // The gate is consulted at activation only; an activated sensor
      // does not re-check `disabled` on move or end.
      setDisabled(true);
      await flush();
      expect(status()).toBe("dragging");
      expect(el().getAttribute("data-dragging")).toBe("true");

      await stopDrag(manager);
      expect(status()).toBe("idle");
    } finally {
      if (manager.dragOperation.status.current !== "idle") manager.actions.stop({});
      result.unmount();
      manager.destroy();
    }
  });

  /** The listeners of the document that a press adds and nobody took away. */
  function watchDocument() {
    const open = new Map<unknown, number>();
    const add = vi.spyOn(document, "addEventListener").mockImplementation(function (this: Document, type: string, listener: never, options: never) {
      if (type.startsWith("pointer")) open.set(listener, (open.get(listener) ?? 0) + 1);
      return EventTarget.prototype.addEventListener.call(document, type, listener, options);
    } as never);
    const remove = vi.spyOn(document, "removeEventListener").mockImplementation(function (this: Document, type: string, listener: never, options: never) {
      if (type.startsWith("pointer")) open.delete(listener);
      return EventTarget.prototype.removeEventListener.call(document, type, listener, options);
    } as never);
    return { count: () => open.size, stop: () => (add.mockRestore(), remove.mockRestore()) };
  }

  it("keeps the distance that a caller asks for before a press becomes a drag", async () => {
    const sensors: Sensors = [
      PointerSensor.configure({ activationConstraints: [new PointerActivationConstraints.Distance({ value: 50 })] }),
    ];
    const { manager, result, el, status } = mountGated(() => false, sensors);
    const move = (clientX: number) =>
      document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, isPrimary: true, clientX, clientY: 0, bubbles: true }));
    try {
      await flush();
      pressPointer(el());
      move(20);
      // With the default of the sensor, 5 px or 200 ms are enough.
      await sleep(260);
      expect(status()).toBe("idle");
      move(60);
      await vi.waitFor(() => expect(status()).toBe("dragging"), { timeout: 2000 });
      await stopDrag(manager);
    } finally {
      result.unmount();
      manager.destroy();
    }
  });

  it("a provider that leaves the page during a press ends it", async () => {
    // A press on a child waits before it becomes a drag.
    const result = render(() => (
      <DragDropProvider>
        <GatedProbe id="gated" disabled={() => false}>
          {(<span data-testid="child" />) as never}
        </GatedProbe>
      </DragDropProvider>
    ));
    const listeners = watchDocument();
    try {
      await flush();
      pressPointer(result.container.querySelector<HTMLElement>('[data-testid="child"]')!);
      expect(listeners.count()).toBeGreaterThan(0);
      result.unmount();
      expect(listeners.count()).toBe(0);
      // An error of the press that goes on would fail the run.
      await sleep(260);
    } finally {
      listeners.stop();
    }
  });

  it("a row that leaves the page during its drag does not stop it", async () => {
    const [shown, setShown] = createSignal(true);
    const manager = new DragDropManager();
    const result = render(() => (
      <DragDropProvider manager={manager}>
        <OperationProbe />
        {(() => (shown() ? <GatedProbe id="gated" disabled={() => false} /> : null)) as never}
      </DragDropProvider>
    ));
    const listeners = watchDocument();
    const status = () => result.container.querySelector('[data-testid="operation"]')?.getAttribute("data-status");
    try {
      await flush();
      pressPointer(result.container.querySelector<HTMLElement>('[data-testid="gated"]')!);
      await vi.waitFor(() => expect(status()).toBe("dragging"), { timeout: 2000 });
      setShown(false);
      await flush();
      expect(status()).toBe("dragging");
      document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, isPrimary: true, bubbles: true }));
      await vi.waitFor(() => expect(status()).toBe("idle"), { timeout: 2000 });
      expect(listeners.count()).toBe(0);
    } finally {
      listeners.stop();
      result.unmount();
      manager.destroy();
    }
  });

  it("asks a caller's pointer preventActivation when enabled, and not when disabled", async () => {
    const prevent = vi.fn<(event: PointerEvent, source: Draggable) => boolean>(() => false);
    const sensors: Sensors = [
      PointerSensor.configure({ activationConstraints: [], preventActivation: prevent }),
    ];
    const [disabled, setDisabled] = createSignal(true);
    const { manager, result, el, status } = mountGated(disabled, sensors);
    try {
      await flush();
      await expectAriaFalse(el());
      pressPointer(el());
      await sleep(260);
      expect(prevent).not.toHaveBeenCalled();
      expect(status()).toBe("idle");

      setDisabled(false);
      await flush();
      pressPointer(el());
      await vi.waitFor(() => expect(status()).toBe("dragging"), { timeout: 2000 });
      expect(prevent).toHaveBeenCalledOnce();
      await stopDrag(manager);
    } finally {
      if (manager.dragOperation.status.current !== "idle") manager.actions.stop({});
      result.unmount();
      manager.destroy();
    }
  });

  it("asks a caller's keyboard preventActivation when enabled, and not when disabled", async () => {
    const prevent = vi.fn<(event: KeyboardEvent, source: Draggable) => boolean>(() => false);
    const sensors: Sensors = [KeyboardSensor.configure({ preventActivation: prevent })];
    const [disabled, setDisabled] = createSignal(true);
    const { manager, result, el, status } = mountGated(disabled, sensors);
    try {
      await flush();
      await expectAriaFalse(el());
      pressKey(el());
      await flush();
      expect(prevent).not.toHaveBeenCalled();
      expect(status()).toBe("idle");

      setDisabled(false);
      await flush();
      pressKey(el());
      await vi.waitFor(() => expect(status()).toBe("dragging"), { timeout: 2000 });
      expect(prevent).toHaveBeenCalledOnce();
      await stopDrag(manager);
    } finally {
      if (manager.dragOperation.status.current !== "idle") manager.actions.stop({});
      result.unmount();
      manager.destroy();
    }
  });

  it("keeps a caller's preventActivation that refuses", async () => {
    const prevent = vi.fn<(event: PointerEvent, source: Draggable) => boolean>(() => true);
    const sensors: Sensors = [
      PointerSensor.configure({ activationConstraints: [], preventActivation: prevent }),
    ];
    const [disabled] = createSignal(false);
    const { manager, result, el, status } = mountGated(disabled, sensors);
    try {
      await flush();
      pressPointer(el());
      await sleep(260);
      expect(prevent).toHaveBeenCalledOnce();
      expect(status()).toBe("idle");
    } finally {
      result.unmount();
      manager.destroy();
    }
  });

  it("falls back to the pointer sensor's default preventActivation", async () => {
    const [disabled] = createSignal(false);
    const { manager, result, el, status } = mountGated(disabled, [PointerSensor], (
      <button data-testid="child" type="button" />
    ) as never);
    try {
      await flush();
      const child = result.container.querySelector<HTMLElement>('[data-testid="child"]')!;
      // The default refuses a press on an interactive descendant.
      child.dispatchEvent(
        new PointerEvent("pointerdown", {
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
          button: 0,
          clientX: 0,
          clientY: 0,
          bubbles: true,
        }),
      );
      await sleep(260);
      expect(status()).toBe("idle");

      pressPointer(el());
      await vi.waitFor(() => expect(status()).toBe("dragging"), { timeout: 2000 });
      await stopDrag(manager);
    } finally {
      if (manager.dragOperation.status.current !== "idle") manager.actions.stop({});
      result.unmount();
      manager.destroy();
    }
  });

  it("falls back to the keyboard sensor's default preventActivation", async () => {
    const [disabled] = createSignal(false);
    const { manager, result, el, status } = mountGated(disabled, undefined, (
      <span data-testid="child" />
    ) as never);
    try {
      await flush();
      const child = result.container.querySelector<HTMLElement>('[data-testid="child"]')!;
      // The default refuses a key on anything but the element itself.
      child.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
      await flush();
      expect(status()).toBe("idle");

      pressKey(el());
      await vi.waitFor(() => expect(status()).toBe("dragging"), { timeout: 2000 });
      await stopDrag(manager);
    } finally {
      if (manager.dragOperation.status.current !== "idle") manager.actions.stop({});
      result.unmount();
      manager.destroy();
    }
  });
});
