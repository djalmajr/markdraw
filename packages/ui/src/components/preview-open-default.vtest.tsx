import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { Preview } from "./preview.tsx";

function mount(html: string, extra: Record<string, unknown> = {}) {
  const onNavigate = vi.fn();
  const onOpenInDefaultApp = vi.fn();
  const onOpenExternal = vi.fn();
  const { container } = render(() => (
    <Preview
      findTrigger={0}
      html={html}
      frontmatter={null}
      loading={false}
      searchOpen={false}
      syncScrollActive={false}
      syncScrollTargetRatio={null}
      syncScrollTargetVersion={0}
      tocVisible={false}
      wrapTables={false}
      currentFilePath="docs/guide.adoc"
      pendingFragment={null}
      onFragmentHandled={() => {}}
      onScrollRatioChange={() => {}}
      onSearchOpenChange={() => {}}
      onTocChange={() => {}}
      onNavigate={onNavigate}
      onOpenExternal={onOpenExternal}
      onOpenInDefaultApp={onOpenInDefaultApp}
      {...extra}
    />
  ));
  return { container, onNavigate, onOpenInDefaultApp, onOpenExternal };
}

async function clickLink(container: HTMLElement, href: string) {
  const article = container.querySelector("article")!;
  await waitFor(() => expect(article.childNodes.length).toBeGreaterThan(0));
  const link = article.querySelector<HTMLAnchorElement>(`a[href="${href}"]`);
  expect(link).not.toBeNull();
  link!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

afterEach(() => cleanup());

describe("Preview — a link to a file Markdraw does not show", () => {
  it("asks the host to open a spreadsheet, resolved from the document, and does not navigate", async () => {
    const { container, onNavigate, onOpenInDefaultApp } = mount('<p><a href="planilha.xlsx">planilha</a></p>');
    await clickLink(container, "planilha.xlsx");
    expect(onOpenInDefaultApp.mock.calls).toEqual([["docs/planilha.xlsx"]]);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("a file:// link to a spreadsheet is handed to the host whole", async () => {
    const { container, onNavigate, onOpenInDefaultApp } = mount('<p><a href="file:///home/me/planilha.xlsx">planilha</a></p>');
    await clickLink(container, "file:///home/me/planilha.xlsx");
    expect(onOpenInDefaultApp.mock.calls).toEqual([["file:///home/me/planilha.xlsx"]]);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("a document link still navigates, and a web link still opens externally", async () => {
    const { container, onNavigate, onOpenInDefaultApp, onOpenExternal } = mount(
      '<p><a href="other.adoc">doc</a> <a href="https://example.com/">web</a></p>',
    );
    await clickLink(container, "other.adoc");
    expect(onNavigate.mock.calls).toEqual([["docs/other.adoc", null]]);
    await clickLink(container, "https://example.com/");
    expect(onOpenExternal.mock.calls).toEqual([["https://example.com/"]]);
    expect(onOpenInDefaultApp).not.toHaveBeenCalled();
  });

  it.each(["photo.png", "plan.pdf", "sketch.excalidraw", "old.htm"])("%s is shown in Markdraw, not in the program of the system", async (name) => {
    const { container, onNavigate, onOpenInDefaultApp } = mount(`<p><a href="${name}">it</a> <a href="file:///home/me/${name}">whole</a></p>`);
    await clickLink(container, name);
    await clickLink(container, `file:///home/me/${name}`);
    expect(onNavigate.mock.calls).toEqual([[`docs/${name}`, null], [`file:///home/me/${name}`, null]]);
    expect(onOpenInDefaultApp).not.toHaveBeenCalled();
  });

  it("a %20 in a document link is decoded once, before the host sees it", async () => {
    const { container, onOpenInDefaultApp } = mount('<p><a href="a%20b.xlsx">planilha</a></p>');
    await clickLink(container, "a%20b.xlsx");
    expect(onOpenInDefaultApp.mock.calls).toEqual([["docs/a b.xlsx"]]);
  });

  it("without a host, a spreadsheet link does nothing and does not navigate", async () => {
    const { container, onNavigate } = mount('<p><a href="planilha.xlsx">planilha</a></p>', { onOpenInDefaultApp: undefined });
    await clickLink(container, "planilha.xlsx");
    expect(onNavigate).not.toHaveBeenCalled();
  });
});
