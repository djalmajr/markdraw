import { createEffect, untrack, type Accessor } from "solid-js";
import { Draggable } from "@dnd-kit/dom";
import type { DragDropManager, DraggableInput, Sensors } from "@dnd-kit/dom";
import { Sensor } from "@dnd-kit/abstract";
import type { Data } from "@dnd-kit/abstract";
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

type PreventActivation = (event: Event, source: Draggable) => boolean;

interface SensorOptionsLike {
  preventActivation?: PreventActivation;
  [key: string]: unknown;
}

type SensorConstructorLike = new (
  manager: DragDropManager,
  options?: SensorOptionsLike,
) => Sensor;

/**
 * The `preventActivation` a wrapped sensor gets: `true` while this
 * draggable is disabled (read live, at activation time, so a change
 * while mounted takes effect without re-binding), otherwise the
 * sensor's own gate — the `preventActivation` the caller configured,
 * or the sensor's static default when there is none
 * (`@dnd-kit/dom/index.js:1779`, `:1805`, `:2060`, `:2131`).
 */
function gatedPreventActivation(
  isDisabled: () => boolean,
  inner?: PreventActivation,
  fallback?: PreventActivation,
): PreventActivation {
  return (event, source) => {
    if (isDisabled()) return true;
    return (inner ?? fallback)?.(event, source) ?? false;
  };
}

function staticDefaultPreventActivation(
  constructor: object,
): PreventActivation | undefined {
  return (
    constructor as { defaults?: { preventActivation?: PreventActivation } }
  ).defaults?.preventActivation;
}

function wrapSensor(
  entry: unknown,
  manager: DragDropManager,
  isDisabled: () => boolean,
): unknown {
  if (entry instanceof Sensor) {
    // A sensor instance (what `manager.sensors` yields) carries its
    // constructor and its options; a fresh instance keeps this
    // draggable's gate from leaking into the shared registry instance.
    const constructor = entry.constructor as SensorConstructorLike;
    const options = entry.options as SensorOptionsLike | undefined;
    return new constructor(manager, {
      ...options,
      preventActivation: gatedPreventActivation(
        isDisabled,
        options?.preventActivation,
        staticDefaultPreventActivation(constructor),
      ),
    });
  }
  if (typeof entry === "function") {
    const constructor = entry as SensorConstructorLike;
    return new constructor(manager, {
      preventActivation: gatedPreventActivation(
        isDisabled,
        undefined,
        staticDefaultPreventActivation(constructor),
      ),
    });
  }
  if (entry !== null && typeof entry === "object" && "plugin" in entry) {
    const descriptor = entry as {
      plugin: SensorConstructorLike;
      options?: SensorOptionsLike;
    };
    return new descriptor.plugin(manager, {
      ...descriptor.options,
      preventActivation: gatedPreventActivation(
        isDisabled,
        descriptor.options?.preventActivation,
        staticDefaultPreventActivation(descriptor.plugin),
      ),
    });
  }
  return entry;
}

/**
 * Wraps every sensor this draggable uses so a disabled draggable
 * refuses activation without being marked `disabled`: the
 * Accessibility plugin writes `aria-disabled` from the entity's
 * `disabled` flag (`@dnd-kit/dom/index.js:276`), so that flag stays
 * `false` and the gate lives in `preventActivation` instead. The
 * sensors are `input.sensors`, or the manager's when the caller gives
 * none (the resolution `@dnd-kit/dom` applies at bind time,
 * `index.js:2384-2388`). Without a manager nothing registers, so the
 * raw sensors are kept as-is.
 *
 * The result is fresh `Sensor` instances, not descriptors: binding an
 * instance uses the instance's own options (`index.js:2386-2388`),
 * while a descriptor would go through the shared sensor registry and
 * overwrite the options of every other draggable using that sensor.
 */
function wrapSensors(
  raw: Sensors | Sensor[] | undefined,
  manager: DragDropManager | undefined,
  isDisabled: () => boolean,
): Sensors | Sensor[] | undefined {
  if (!manager || !raw) return raw;
  return raw.map((entry) => wrapSensor(entry, manager, isDisabled) as never);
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
  // Live gate state: the sensors bound on registration read this at
  // activation time, so a `disabled` change while mounted needs no
  // re-binding. Initialised from the same untracked read the
  // construction snapshot below makes.
  const disabledState = { current: untrack(() => input.disabled) ?? false };
  // The spread reads the input's accessors once, as the initial snapshot; it
  // runs untracked so callers can pass plain getters. The effect below tracks
  // the same accessors and re-applies the live values whenever they change.
  // `sensors` and `disabled` are overridden after the spread: sensors are
  // wrapped with the gate, and the entity is never disabled (see above).
  const initialSensors = untrack(() => input.sensors);
  let lastInputSensors = initialSensors;
  const draggable = untrack(
    () =>
      new Draggable<T>(
        {
          ...input,
          sensors: wrapSensors(
            initialSensors ?? manager?.sensors,
            manager,
            () => disabledState.current,
          ) as Sensors | undefined,
          disabled: false,
          register: false,
        },
        manager ?? undefined,
      ),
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
      disabledState.current = values.disabled ?? false;
      draggable.id = values.id;
      if (values.data) draggable.data = values.data;
      // Never disabled: the gate in `preventActivation` refuses the
      // drag, so no descendant is told `aria-disabled="true"` for a
      // drag-only refusal.
      draggable.disabled = false;
      draggable.alignment = values.alignment;
      draggable.plugins = values.plugins;
      draggable.modifiers = values.modifiers;
      if (values.sensors !== lastInputSensors) {
        lastInputSensors = values.sensors;
        draggable.sensors = wrapSensors(
          values.sensors ?? manager?.sensors,
          manager,
          () => disabledState.current,
        ) as Sensors | undefined;
      }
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
