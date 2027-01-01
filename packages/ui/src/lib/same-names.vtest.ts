// MRK-422: an action has the same name everywhere it is shown.
import { describe, expect, test } from "vitest";
import en from "../../../i18n/messages/en.json";
import es from "../../../i18n/messages/es.json";
import ptBR from "../../../i18n/messages/pt-BR.json";

type Key = keyof typeof en;
/** The key of the command palette, and the one of the menu, the tree or the panel. */
const SAME: [Key, Key][] = [
  ["command_check_for_updates", "menu_check_for_updates"],
  ["command_new_file", "tree_new_file"],
  ["command_new_folder", "tree_new_folder"],
  ["symbol_palette_empty", "toc_no_headings"],
];
const MODES = ["edit", "split", "preview"] as const;

describe.each([["en", en], ["es", es], ["pt-BR", ptBR]] as const)("%s", (_locale, messages) => {
  const text = (key: Key): string => (messages as unknown as typeof en)[key];

  test.each(SAME)("%s and %s", (one, other) => {
    expect(text(one)).toBe(text(other));
  });

  test("the palette calls each way of editing by the name of its tab", () => {
    const named = MODES.map((mode) => text(`command_editor_mode_${mode}`).split(": ")[1]!.toLowerCase());
    expect(named).toEqual(MODES.map((mode) => text(`toolbar_editor_mode_${mode}`).toLowerCase()));
  });
});
