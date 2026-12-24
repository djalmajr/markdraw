import { Accessibility } from "@dnd-kit/dom";
import type { DragDropManagerInput, DragEndEvent, DragOverEvent, DragStartEvent } from "@dnd-kit/dom";
import * as m from "@markdraw/i18n";

/**
 * The name a person knows a dragged thing (or a drop place) by: what its
 * `useDraggable` / `useDroppable` call puts in `data.name`. Ids are internal
 * (a prefix, the folder's full path, the file's path), so an entity without a
 * name is never announced by its id.
 */
function nameOf(entity: { data?: unknown } | null | undefined): string | null {
  const name = (entity?.data as { name?: unknown } | undefined)?.name;
  return typeof name === "string" && name !== "" ? name : null;
}

/**
 * `@dnd-kit/dom`'s `Accessibility` plugin with the app's own texts. It keeps
 * what the rows and tabs take from it (`role`, `tabindex`); its defaults
 * announce ids in English, and tell every draggable that the space bar picks
 * it up, which only holds where the keyboard sensor is on. The one place that
 * has it describes its own keys (the root handle in file-tree.tsx).
 */
const accessibility = Accessibility.configure({
  screenReaderInstructions: { draggable: "" },
  announcements: {
    dragstart({ operation: { source } }: DragStartEvent) {
      const name = nameOf(source);
      return name ? m.dnd_picked_up({ name }) : undefined;
    },
    dragover({ operation: { source, target } }: DragOverEvent) {
      const name = nameOf(source);
      const place = nameOf(target);
      if (!name || !place || source?.id === target?.id) return undefined;
      return m.dnd_over({ name, target: place });
    },
    dragend({ operation: { source, target }, canceled }: DragEndEvent) {
      const name = nameOf(source);
      if (!name) return undefined;
      if (canceled) return m.dnd_canceled({ name });
      const place = source?.id === target?.id ? null : nameOf(target);
      return place ? m.dnd_dropped_on({ name, target: place }) : m.dnd_dropped({ name });
    },
  },
});

/** The preset's plugins, with the texts above. */
export const defaultPlugins: DragDropManagerInput["plugins"] = (defaults) =>
  defaults.map((plugin) => (plugin === Accessibility ? accessibility : plugin));
