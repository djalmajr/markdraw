import { describe, expect, test } from "bun:test";
import { resolveExpression } from "e2e/engine";
import type { SemanticNode } from "e2e/engine";
import { stripEmptyForObservation } from "../src/reader.ts";

/**
 * Sample tree in the exact shape the in-page reader emits (root stamped
 * `root`, children stamped n<counter> from the page-side registry).
 * Covers the shell sample: a heading, a file-tree item, and the filter
 * textbox named by its placeholder (HTML-AAM fallback).
 */
const sampleRoot: SemanticNode = {
  ref: { id: "root", revision: "" },
  role: "window",
  children: [
    {
      ref: { id: "n1", revision: "" },
      role: "navigation",
      children: [
        {
          ref: { id: "n2", revision: "" },
          role: "textbox",
          name: "Filter files…",
          value: "",
          attributes: { placeholder: "Filter files…", type: "text" },
          states: { focused: false, empty: true },
        },
        {
          ref: { id: "n3", revision: "" },
          role: "treeitem",
          name: "notes.md",
          text: "notes.md",
          states: { focused: false, empty: false },
        },
        {
          ref: { id: "n4", revision: "" },
          role: "treeitem",
          name: "guide.adoc",
          text: "guide.adoc",
          states: { focused: false, empty: false },
        },
      ],
    },
    {
      ref: { id: "n5", revision: "" },
      role: "heading",
      name: "Sample notes",
      text: "Sample notes",
      level: 1,
      states: { empty: false },
    },
  ],
};

const byRole = (
  role: string,
  name?: { kind: "string"; value: string; exact: boolean },
): SemanticNode[] =>
  resolveExpression(
    {
      kind: "query",
      query: {
        kind: "role",
        value: { kind: "string", value: role, exact: true },
        ...(name ? { name } : {}),
      },
    },
    [sampleRoot],
  );

describe("expression matching over a sample reader tree (resolveExpression)", () => {
  test("role+name finds the heading", () => {
    const found = byRole("heading", {
      kind: "string",
      value: "Sample notes",
      exact: true,
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.ref.id).toBe("n5");
    expect(found[0]?.level).toBe(1);
  });

  test("text finds the file-tree item innermost", () => {
    const found = resolveExpression(
      {
        kind: "query",
        query: {
          kind: "text",
          value: { kind: "string", value: "notes.md", exact: true },
        },
      },
      [sampleRoot],
    );
    expect(found.map((n) => n.ref.id)).toEqual(["n3"]);
  });

  test("the filter textbox is found by role+placeholder-derived name and by placeholder", () => {
    const byName = byRole("textbox", {
      kind: "string",
      value: "Filter files…",
      exact: true,
    });
    expect(byName.map((n) => n.ref.id)).toEqual(["n2"]);
    const byPlaceholder = resolveExpression(
      {
        kind: "query",
        query: {
          kind: "placeholder",
          value: { kind: "string", value: "Filter files…", exact: true },
        },
      },
      [sampleRoot],
    );
    expect(byPlaceholder.map((n) => n.ref.id)).toEqual(["n2"]);
  });

  test("a non-existent heading resolves to nothing (negative control shape)", () => {
    expect(
      byRole("heading", {
        kind: "string",
        value: "No such heading",
        exact: true,
      }),
    ).toEqual([]);
  });
});

describe("stripEmptyForObservation", () => {
  test("observation trees omit states.empty; locate trees keep it", () => {
    const observed = stripEmptyForObservation(sampleRoot.children ?? []);
    const textbox = observed[0]?.children?.[0];
    expect(textbox?.states).not.toHaveProperty("empty");
    expect(textbox?.states?.focused).toBe(false);
    // locate keeps the reader value:
    expect(sampleRoot.children?.[0]?.children?.[0]?.states?.empty).toBe(true);
  });
});
