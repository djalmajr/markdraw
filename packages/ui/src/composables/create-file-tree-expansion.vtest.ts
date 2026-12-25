import { expect, it } from "vitest";
import { flush } from "solid-js";
import { createFileTreeExpansion } from "./create-file-tree-expansion.ts";

it("different writes in the same batch all stay", () => {
  const store = createFileTreeExpansion();
  store.expandPaths("gone", ["a"]);
  store.expandPaths("closed", ["a"]);
  store.setPathExpanded("one", "old", true);
  flush();
  store.setPathExpanded("one", "docs", true);
  store.expandPaths("one", ["media", "media/raw"]);
  store.setPathExpanded("one", "old", false);
  store.setPathExpanded("two", "docs", true);
  store.dropRoot("gone");
  store.retainRoots(["one", "two"]);
  flush();
  const open = (root: string) => ["docs", "media", "media/raw", "old"].filter((path) => store.isPathExpanded(root, path));
  expect(open("one")).toEqual(["docs", "media", "media/raw"]);
  expect(open("two")).toEqual(["docs"]);
  expect([store.hasRoot("gone"), store.hasRoot("closed")]).toEqual([false, false]);
});
