// MRK-93: the dialogs about a text or a drawing that could be lost, word by
// word in the three languages.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setLocale } from "@markdraw/i18n/runtime";
import type { UnsavedTab } from "./close-unsaved-tabs.ts";
import { draftQuestion, drawingSaveFailure, quitQuestion } from "./unsaved-dialogs.ts";

type Locale = "en" | "pt-BR" | "es";
const speak = (locale: Locale) => setLocale(locale, { reload: false });
beforeEach(() => speak("en"));
afterEach(() => speak("en"));

const file = (name: string, folder = "notes"): UnsavedTab => ({
  rootId: `/${folder}`, rootName: folder, filePath: name, fileName: name, path: `/${folder}/${name}`, content: "typed",
});
const alpha = file("alpha.md");
const beta = file("beta.md");

describe("quitQuestion", () => {
  const cases: [Locale, drafts: boolean, files: UnsavedTab[], title: string, description: string][] = [
    ["en", true, [], "Unsaved drafts", "You have unsaved drafts that will be lost if you quit. Quit anyway?"],
    ["en", false, [alpha], "Unsaved changes", "These files have changes that were not saved and will be lost if you quit: alpha.md. Quit anyway?"],
    ["en", true, [alpha, beta], "Unsaved changes", "You have unsaved drafts, and these files have changes that were not saved: alpha.md, beta.md. All of this will be lost if you quit. Quit anyway?"],
    ["pt-BR", true, [], "Rascunhos não salvos", "Há rascunhos não salvos que serão perdidos ao sair. Sair mesmo assim?"],
    ["pt-BR", false, [alpha], "Alterações não salvas", "Estes arquivos têm alterações que não foram salvas e serão perdidas ao sair: alpha.md. Sair mesmo assim?"],
    ["pt-BR", true, [alpha, beta], "Alterações não salvas", "Há rascunhos não salvos, e estes arquivos têm alterações que não foram salvas: alpha.md, beta.md. Tudo isso será perdido ao sair. Sair mesmo assim?"],
    ["es", true, [], "Borradores sin guardar", "Hay borradores sin guardar que se perderán al salir. ¿Salir de todos modos?"],
    ["es", false, [alpha], "Cambios sin guardar", "Estos archivos tienen cambios que no se guardaron y se perderán al salir: alpha.md. ¿Salir de todos modos?"],
    ["es", true, [alpha, beta], "Cambios sin guardar", "Hay borradores sin guardar, y estos archivos tienen cambios que no se guardaron: alpha.md, beta.md. Todo esto se perderá al salir. ¿Salir de todos modos?"],
  ];
  const buttons = { en: ["Quit", "Cancel"], "pt-BR": ["Sair", "Cancelar"], es: ["Salir", "Cancelar"] };

  for (const [locale, drafts, files, title, description] of cases) {
    it(`${locale}: ${drafts ? "drafts" : "no draft"}, ${files.length} file(s)`, () => {
      speak(locale);
      const asked = quitQuestion({ drafts, files });
      expect([asked.title, asked.description]).toEqual([title, description]);
      expect([asked.confirmLabel, asked.cancelLabel]).toEqual(buttons[locale]);
    });
  }

  it("asked again after the language changed, it speaks the new one", () => {
    const losses = { drafts: true, files: [] };
    expect(quitQuestion(losses).title).toBe("Unsaved drafts");
    speak("pt-BR");
    expect(quitQuestion(losses).title).toBe("Rascunhos não salvos");
  });
});

const drafts: [Locale, string[]][] = [
  ["en", ["Save draft?", '"Untitled-1.md" is an unsaved draft. Save it before closing?', "Save", "Discard", "Cancel"]],
  ["pt-BR", ["Salvar rascunho?", '"Untitled-1.md" é um rascunho não salvo. Salvar antes de fechar?', "Salvar", "Descartar", "Cancelar"]],
  ["es", ["¿Guardar el borrador?", '"Untitled-1.md" es un borrador sin guardar. ¿Guardarlo antes de cerrar?', "Guardar", "Descartar", "Cancelar"]],
];
for (const [locale, texts] of drafts) {
  it(`draftQuestion in ${locale}`, () => {
    speak(locale);
    const asked = draftQuestion("Untitled-1.md");
    expect([asked.title, asked.description, asked.confirmLabel, asked.denyLabel, asked.cancelLabel]).toEqual(texts);
  });
}

const drawings: [Locale, string, string][] = [
  ["en", "The drawing could not be saved", 'The changes to "/n/a.excalidraw" could not be written to the disk:\n\nlocked\n\nCheck the permissions of the folder, and that the file is not locked by another program (for example OneDrive or an antivirus).'],
  ["pt-BR", "Não foi possível salvar o diagrama", 'As alterações em "/n/a.excalidraw" não puderam ser gravadas no disco:\n\nlocked\n\nVerifique as permissões da pasta e se o arquivo não está bloqueado por outro programa (ex.: OneDrive, antivírus).'],
  ["es", "No se pudo guardar el dibujo", 'Los cambios en "/n/a.excalidraw" no se pudieron escribir en el disco:\n\nlocked\n\nComprueba los permisos de la carpeta y que el archivo no esté bloqueado por otro programa (p. ej., OneDrive o un antivirus).'],
];
for (const [locale, title, description] of drawings) {
  it(`drawingSaveFailure in ${locale}`, () => {
    speak(locale);
    expect(drawingSaveFailure("/n/a.excalidraw", "locked")).toEqual({ title, description, confirmLabel: "OK" });
  });
}
