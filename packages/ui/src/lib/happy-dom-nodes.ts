// For the tests only. DOMPurify reads the page through two functions that
// happy-dom does in another way than a browser. Import this file in a test that
// shows a document, or the cleaning keeps what it should take out.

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
