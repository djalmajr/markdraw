import { createEffect, untrack, type Accessor } from "solid-js";
import { Draggable } from "@dnd-kit/dom";
import type { DragDropManager, DraggableInput, Sensors } from "@dnd-kit/dom";
import { Sensor } from "@dnd-kit/abstract";
import type { Data, Draggable as Source } from "@dnd-kit/abstract";
import { useDragDropManager } from "./context.ts";
import { fromDnd } from "./from-dnd.ts";

/**
 * Input of `useDraggable`. Same shape as `@dnd-kit/dom`'s `DraggableInput`
 * minus the two knobs this adapter owns (`register` is driven by the
 * component lifecycle, `effects` is not used by the app).
 *
 * Every call site passes live values as accessors (`get disabled() {...}`,
 * `get data() {...}`), which the reactive re-application below picks up.
 */
export type UseDraggableInput<T extends Data = Data> = Omit<
  DraggableInput<T>,
  "register" | "effects"
>;

export interface DraggableHandle<T extends Data = Data> {
  /** The underlying `@dnd-kit/dom` entity (`@dnd-kit/dom/index.js:2194`). */
  readonly draggable: Draggable<T>;
  /** Element ref: binds the entity's element (`Draggable.element`). */
  ref: (element: Element | undefined) => void;
  /** Optional handle ref: drags only start from this element. */
  handleRef: (element: Element | undefined) => void;
  isDragging: Accessor<boolean>;
  isDropping: Accessor<boolean>;
  isDragSource: Accessor<boolean>;
}

type PreventActivation = (event: Event, source: Source) => boolean;

type SensorEntry = Sensors[number] | Sensor;

/**
 * Binds a sensor as the library does (`@dnd-kit/dom/index.js:2384-2395`), but
 * refuses every activation while `refuses()`; otherwise it asks what the
 * sensor asked before: the `preventActivation` of its options, or the default
 * of the sensor.
 *
 * It only stands before the sensor that all the draggables of the manager
 * share, and has no state: the manager still ends a press or a drag when it is
 * destroyed, and a row that leaves the page during a drag does not stop it.
 */
class GatedSensor extends Sensor<DragDropManager> {
  constructor(
    private readonly owner: DragDropManager,
    private readonly entry: SensorEntry,
    private readonly refuses: () => boolean,
  ) {
    super(owner);
  }

  bind(source: Source): () => void {
    const { entry, refuses } = this;
    const { plugin, options } =
      entry instanceof Sensor || typeof entry === "function" ? { plugin: entry, options: undefined } : entry;
    const sensor = (plugin instanceof Sensor ? plugin : this.owner.registry.register(plugin as never)) as Sensor;
    const own = (options ?? sensor.options ?? {}) as { preventActivation?: PreventActivation };
    const { defaults } = sensor.constructor as { defaults?: { preventActivation?: PreventActivation } };
    const inner = own.preventActivation ?? defaults?.preventActivation;
    return sensor.bind(source, {
      ...own,
      preventActivation: (event: Event, from: Source) => refuses() || (inner?.(event, from) ?? false),
    });
  }
}

/** The sensors that the library would use for `input`, each behind the gate:
 *  its own, or the ones of the manager when it has none. */
function gated(own: Sensors | undefined, manager: DragDropManager | undefined, refuses: () => boolean): Sensors | undefined {
  if (!manager) return own;
  const entries: SensorEntry[] = own ?? manager.sensors;
  return entries.map((entry) => new GatedSensor(manager, entry, refuses)) as unknown as Sensors;
}

/**
 * Registers a draggable entity with the surrounding `<DragDropProvider>` and
 * exposes its drag state.
 *
 * Outside a provider the entity is created without a manager, so it never
 * registers and every accessor reads `false` — the same degradation the
 * previous `solid` binding hook had.
 */
export function useDraggable<T extends Data = Data>(
  input: UseDraggableInput<T>,
): DraggableHandle<T> {
  const manager = useDragDropManager() ?? undefined;
  // Read at each press, so a change of `disabled` needs no new binding.
  let isDisabled = untrack(() => input.disabled) ?? false;
  let sensors = untrack(() => input.sensors);
  const gate = () => gated(sensors, manager, () => isDisabled);
  // The spread reads the input's accessors once, as the initial snapshot; it
  // runs untracked so callers can pass plain getters. The effect below tracks
  // the same accessors and re-applies the live values whenever they change.
  // The entity is never `disabled`: the library would write
  // `aria-disabled="true"` on its element (`@dnd-kit/dom/index.js:276`), and
  // that holds for all inside it, when only the drag is off.
  const draggable = untrack(
    () => new Draggable<T>({ ...input, sensors: gate(), disabled: false, register: false }, manager),
  );

  createEffect(
    () => ({
      id: input.id,
      data: input.data,
      disabled: input.disabled,
      alignment: input.alignment,
      plugins: input.plugins,
      modifiers: input.modifiers,
      sensors: input.sensors,
    }),
    (values) => {
      isDisabled = values.disabled ?? false;
      draggable.id = values.id;
      draggable.alignment = values.alignment;
      draggable.plugins = values.plugins;
      draggable.modifiers = values.modifiers;
      if (values.sensors !== sensors) {
        sensors = values.sensors;
        draggable.sensors = gate();
      }
      if (values.data) draggable.data = values.data;
    },
  );

  // Registration is lifecycle-bound: `Entity.register()` runs the entity's
  // effects (sensor binding for a draggable, shape observers for a droppable)
  // and returns the cleanup that tears them down again
  // (`@dnd-kit/abstract/index.js:517`).
  createEffect(
    () => undefined,
    () => {
      const unregister = draggable.register();
      return typeof unregister === "function" ? unregister : undefined;
    },
  );

  return {
    get draggable() {
      return draggable;
    },
    ref: (element) => {
      draggable.element = element;
    },
    handleRef: (element) => {
      draggable.handle = element;
    },
    isDragging: fromDnd(() => draggable.isDragging),
    isDropping: fromDnd(() => draggable.isDropping),
    isDragSource: fromDnd(() => draggable.isDragSource),
  };
}
