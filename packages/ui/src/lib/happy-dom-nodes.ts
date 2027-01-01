// For the tests only. DOMPurify reads the page through two functions that
// happy-dom does in another way than a browser, and would keep what it should take
// out. `vitest.config.ts` loads this file before every test.

const getterOf = (proto: object, name: string) => Object.getOwnPropertyDescriptor(proto, name)?.get;

// In a browser the name of an element comes from `Node`. In happy-dom that one
// is empty, and each kind of node has its own.
const nameOfNode = getterOf(Node.prototype, "nodeName")!;
Object.defineProperty(Node.prototype, "nodeName", {
  configurable: true,
  get(this: Node): string {
    for (let proto = Object.getPrototypeOf(this); proto && proto !== Node.prototype; proto = Object.getPrototypeOf(proto)) {
      const get = getterOf(proto, "nodeName");
      if (get) return get.call(this);
    }
    return nameOfNode.call(this);
  },
});

function following(node: Node, root: Node): Node | null {
  // In happy-dom a template also gives what is in its fragment.
  if (node.firstChild && !(node instanceof HTMLTemplateElement)) return node.firstChild;
  for (let at: Node | null = node; at && at !== root; at = at.parentNode) {
    if (at.nextSibling) return at.nextSibling;
  }
  return null;
}

// In a browser an iterator goes on from the node before, when the one it is on
// is taken out. In happy-dom it stops there.
function createNodeIterator(root: Node): NodeIterator {
  // The library does not ask for the fragment that a template has.
  const seen: Node[] = root.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? [root] : [];
  return {
    nextNode: () => {
      while (seen.length > 1 && !seen.at(-1)!.parentNode) seen.pop();
      const next = seen.length > 0 ? following(seen.at(-1)!, root) : root;
      if (next) seen.push(next);
      return next;
    },
  } as unknown as NodeIterator;
}

// The library takes the function from the document of a template.
for (const page of [document, document.createElement("template").content.ownerDocument]) {
  Object.defineProperty(page, "createNodeIterator", { configurable: true, value: createNodeIterator });
}

// A browser tells of a new selection after the code that made it, once for several
// changes. happy-dom tells in the middle of the call, and an editor that is writing its
// own selection would then be asked to update itself again.
const tell = document.dispatchEvent.bind(document);
let selecting = 0;
let told = true;
for (const name of Object.getOwnPropertyNames(Selection.prototype) as (keyof Selection)[]) {
  const change = Object.getOwnPropertyDescriptor(Selection.prototype, name)!.value as unknown;
  if (name === ("constructor" as string) || typeof change !== "function") continue;
  Object.defineProperty(Selection.prototype, name, {
    configurable: true,
    writable: true,
    value(this: Selection, ...args: unknown[]): unknown {
      selecting += 1;
      try {
        return change.apply(this, args);
      } finally {
        selecting -= 1;
      }
    },
  });
}
document.dispatchEvent = (event) => {
  if (event.type !== "selectionchange" || selecting === 0) return tell(event);
  if (told) queueMicrotask(() => {
    told = true;
    tell(new Event("selectionchange"));
  });
  told = false;
  return true;
};
