import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { BacklinksList } from "./backlinks-list.tsx";

afterEach(cleanup);

describe("BacklinksList", () => {
  it("renders the empty-state message when there are no entries", () => {
    // Mutation captured: removing the `<Show fallback>` would leave
    // a bare empty `<ul>` and the user wouldn't know whether the
    // panel was loading or genuinely empty.
    const { baseElement } = render(() => (
      <BacklinksList entries={[]} onSelect={() => {}} />
    ));
    expect(baseElement.querySelector(".backlinks-empty")).not.toBeNull();
    expect(baseElement.querySelector(".backlinks-tree")).toBeNull();
  });

  it("renders one row per entry with the supplied label", () => {
    // Mutation: indexing by the wrong field (e.g. `entry.path`)
    // would show file paths instead of basenames in the UI.
    const { baseElement } = render(() => (
      <BacklinksList
        entries={[
          { path: "a.md", label: "a.md" },
          { path: "docs/b.md", label: "b.md" },
        ]}
        onSelect={() => {}}
      />
    ));
    const rows = baseElement.querySelectorAll(".backlinks-item");
    expect(rows.length).toBe(2);
    expect(rows[0]!.textContent).toContain("a.md");
    expect(rows[1]!.textContent).toContain("b.md");
  });

  it("invokes onSelect with the full entry on click", () => {
    // Mutation: passing only the path (or some derived value) to
    // onSelect would force the host to re-derive context (rootId)
    // every time, which it can't always do — broke the navigation
    // path during prototyping.
    const onSelect = vi.fn();
    const entry = { path: "x.md", label: "x.md", rootId: "root1" };
    const { baseElement } = render(() => (
      <BacklinksList entries={[entry]} onSelect={onSelect} />
    ));
    const btn = baseElement.querySelector<HTMLButtonElement>(".backlinks-link")!;
    fireEvent.click(btn);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(entry);
  });

  it("shows the path inside the folder when two rows share a name", () => {
    // Mutation: always showing the basename makes two files with the
    // same name look equal, and the person opens the wrong one.
    const { baseElement } = render(() => (
      <BacklinksList
        entries={[
          { path: "docs/a.md", label: "a.md", rootId: "/w" },
          { path: "other/a.md", label: "a.md", rootId: "/w" },
        ]}
        onSelect={() => {}}
      />
    ));
    const buttons = baseElement.querySelectorAll<HTMLButtonElement>(".backlinks-link");
    expect([...buttons].map((button) => button.textContent)).toEqual(["docs/a.md", "other/a.md"]);
    expect(buttons[0]!.getAttribute("aria-label")).toBe("docs/a.md");
    expect(buttons[1]!.getAttribute("aria-label")).toBe("other/a.md");
  });

  it("shows the open folder too when the paths are equal as well", () => {
    const { baseElement } = render(() => (
      <BacklinksList
        entries={[
          { path: "notes.md", label: "notes.md", rootId: "/work/one" },
          { path: "notes.md", label: "notes.md", rootId: "/work/two" },
          { path: "notes.md", label: "notes.md", rootId: "/work/three" },
        ]}
        onSelect={() => {}}
      />
    ));
    expect([...baseElement.querySelectorAll(".backlinks-link")].map((el) => el.textContent))
      .toEqual(["one/notes.md", "two/notes.md", "three/notes.md"]);
  });

  it.each([
    { what: "the folder above tells them apart", ids: ["/work/one", "/other/one"], names: ["work/one", "other/one"] },
    { what: "only as much as each one needs", ids: ["/work/one", "/other/one", "/work/two"], names: ["work/one", "other/one", "two"] },
    { what: "two folders above", ids: ["/a/docs/one", "/b/docs/one"], names: ["a/docs/one", "b/docs/one"] },
    { what: "one address is the end of the other", ids: ["/one", "/work/one"], names: ["/one", "work/one"] },
    { what: "addresses of Windows", ids: ["C:\\work\\one", "D:\\other\\one"], names: ["work/one", "other/one"] },
  ])("two open folders of the same name: $what (MRK-409)", ({ ids, names }) => {
    const { baseElement } = render(() => (
      <BacklinksList entries={ids.map((rootId) => ({ path: "notes.md", label: "notes.md", rootId }))} onSelect={() => {}} />
    ));
    const rows = [...baseElement.querySelectorAll(".backlinks-link")];
    const shown = names.map((name) => `${name}/notes.md`);
    expect(rows.map((el) => el.textContent)).toEqual(shown);
    expect(rows.map((el) => el.getAttribute("aria-label"))).toEqual(shown);
  });

  it("keeps the basename when no name repeats", () => {
    const { baseElement } = render(() => (
      <BacklinksList
        entries={[
          { path: "docs/a.md", label: "a.md", rootId: "/w" },
          { path: "b.md", label: "b.md", rootId: "/w" },
        ]}
        onSelect={() => {}}
      />
    ));
    expect([...baseElement.querySelectorAll(".backlinks-link")].map((el) => el.textContent))
      .toEqual(["a.md", "b.md"]);
  });

  it("uses the path as a tooltip title so long lists stay disambiguated", () => {
    // Mutation: omitting the `title` attribute hides the full path
    // when two files share a basename — a common case when the
    // workspace has multi-root or i18n folder structures.
    const { baseElement } = render(() => (
      <BacklinksList
        entries={[{ path: "deep/folder/file.md", label: "file.md" }]}
        onSelect={() => {}}
      />
    ));
    const btn = baseElement.querySelector<HTMLButtonElement>(".backlinks-link")!;
    expect(btn.getAttribute("title")).toBe("deep/folder/file.md");
  });
});
