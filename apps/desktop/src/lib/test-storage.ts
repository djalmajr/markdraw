import { afterEach, beforeEach } from "bun:test";

/** Gives each test of the file an empty `localStorage`, and puts the one of the process back:
 *  the files of a run share it, and one of them may have made it read-only. */
export function useEmptyStorage(): void {
  let before: PropertyDescriptor | undefined;
  beforeEach(() => {
    const store = new Map<string, string>();
    before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value); },
        removeItem: (key: string) => { store.delete(key); },
        clear: () => { store.clear(); },
      },
    });
  });
  afterEach(() => {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
}
