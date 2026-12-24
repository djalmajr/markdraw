// A text on the screen comes from packages/i18n/messages (MRK-93). This test
// reads the syntax tree of the components and of the desktop app and refuses a
// new text written in the code.
//
// What it sees: the text of an element, the attributes and props that carry a
// text (`aria-label`, `title`, `placeholder`, `moveTabLabel`, …), the same names
// in an object (`title: "…"` of a command or of a dialog), in a variable, in
// `setAttribute` and in an assignment to the DOM. It follows `a ? b : c`,
// `a ?? b`, `a + b` and templates. What it does not see: a text that reaches the
// screen through a function or a constant of another name.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSync } from "vite";

const ROOT = resolve(import.meta.dirname, "../../../..");
const FOLDERS = ["packages/ui/src/components", "apps/desktop/src"];

const DEFAULT_OF_A_PRIMITIVE = "The default of a primitive. The app passes its own label from the messages, or does not mount it.";

/** Texts that stay as they are, each with its reason. */
const EXCEPTIONS: { file: string; texts: string[] | "all"; reason: string }[] = [
  {
    file: "packages/ui/src/components/about-dialog.tsx",
    texts: ["Markdraw"],
    reason: "The name of the product.",
  },
  {
    file: "packages/ui/src/components/settings-dialog.tsx",
    texts: ["Markdraw"],
    reason: "The name of the product.",
  },
  {
    file: "packages/ui/src/components/settings-dialog.tsx",
    texts: ["px"],
    reason: "A unit of measure.",
  },
  {
    file: "packages/ui/src/components/settings-dialog.tsx",
    texts: [
      "sk-…",
      "myprovider",
      "https://api.myprovider.com/v1",
      "model-id",
      "https://…",
      "Authorization: Bearer …",
    ],
    reason: "Examples of a value to type: an id, a key, an address, a header.",
  },
  {
    file: "packages/ui/src/components/shortcuts-help.tsx",
    texts: ["macOS", "Windows / Linux"],
    reason: "Names of systems.",
  },
  {
    file: "packages/ui/src/components/ai-inline-overlay.tsx",
    texts: ["EN", "PT", "ES"],
    reason: "Codes of languages.",
  },
  {
    file: "packages/ui/src/components/ai-panel.tsx",
    texts: ["skill"],
    reason: "The messages keep this word in the three languages (settings_nav_skills).",
  },
  {
    file: "packages/ui/src/components/frontmatter-panel.tsx",
    texts: [
      "title",
      "type",
      "tags",
      "created",
      "updated",
      "sources",
      "related",
      "status",
      "audience",
    ],
    reason: "The keys of the document, shown as the author writes them.",
  },
  {
    file: "packages/ui/src/components/file-tree-item.tsx",
    texts: [
      "Alt+Shift+C",
      "Ctrl+X",
      "Ctrl+C",
      "Ctrl+V",
      "Ctrl+N",
      "Ctrl+Shift+N",
      "Ctrl+Shift+A",
      "Ctrl+Shift+R",
      "Del",
    ],
    reason: "Names of keys.",
  },
  {
    file: "packages/ui/src/components/editor-diff.ts",
    texts: ["Ctrl+"],
    reason: "The name of a key.",
  },
  {
    file: "packages/ui/src/components/editor-diff.ts",
    texts: [
      "`find` is required.",
      "The text to replace was not found in the document.",
      "The replacement is identical to the existing text.",
      "Edit applied inline. The user can Keep (",
      "Y) or Undo (",
      "N) it, or Keep all (",
    ],
    reason: "The answer of a tool to the model, not a text of the screen.",
  },
  {
    file: "packages/ui/src/components/editor.tsx",
    texts: ["No active editor is available to apply the edit."],
    reason: "The answer of a tool to the model, not a text of the screen.",
  },
  {
    file: "packages/ui/src/components/zoom-controls.tsx",
    texts: ["(Esc)"],
    reason: "The name of a key.",
  },
  {
    file: "packages/ui/src/components/ui/text-field.tsx",
    texts: ["data-[invalid]:text-destructive", "font-normal text-muted-foreground"],
    reason: "Class names of the variants.",
  },
  {
    file: "packages/ui/src/components/ai-elements/chain-of-thought.tsx",
    texts: ["(opens in a new tab)", "Researching"],
    reason: DEFAULT_OF_A_PRIMITIVE,
  },
  {
    file: "packages/ui/src/components/ai-elements/context.tsx",
    texts: ["Context"],
    reason: DEFAULT_OF_A_PRIMITIVE,
  },
  {
    file: "packages/ui/src/components/ai-elements/inline-citation.tsx",
    texts: ["(opens in a new tab)"],
    reason: DEFAULT_OF_A_PRIMITIVE,
  },
  {
    file: "packages/ui/src/components/ai-elements/prompt-input.tsx",
    texts: ["Ask the agent to change your code..."],
    reason: DEFAULT_OF_A_PRIMITIVE,
  },
  {
    file: "packages/ui/src/components/ai-elements/reasoning.tsx",
    texts: ["Thinking", "Thought"],
    reason: DEFAULT_OF_A_PRIMITIVE,
  },
  {
    file: "packages/ui/src/components/ai-elements/sources.tsx",
    texts: ["(opens in a new tab)"],
    reason: DEFAULT_OF_A_PRIMITIVE,
  },
  {
    file: "packages/ui/src/components/ui/message-scroller.tsx",
    texts: ["Scroll to end"],
    reason: DEFAULT_OF_A_PRIMITIVE,
  },
  {
    file: "apps/desktop/src/app.tsx",
    texts: [
      "Create new files at workspace-relative paths in this workspace",
      "Create new files under",
      "/ in this workspace",
      ". Do not use another folder with the same basename.",
    ],
    reason: "The description of a folder for the model.",
  },
  {
    file: "apps/desktop/src/lib/ai-tools.ts",
    texts: "all",
    reason: "Descriptions and answers of the tools, for the model.",
  },
  {
    file: "apps/desktop/src/lib/skill-discovery.ts",
    texts: ["unknown"],
    reason: "The source of a skill in the text for the model.",
  },
  {
    file: "apps/desktop/src/lib/updater.ts",
    texts: ["Markdraw"],
    reason: "The name of the product.",
  },
  {
    file: "apps/desktop/src/lib/menu.ts",
    texts: ["Markdraw"],
    reason: "The name of the product.",
  },
  {
    file: "apps/desktop/src/lib/tray.ts",
    texts: ["Markdraw"],
    reason: "The name of the product.",
  },
];

/** Files whose texts still have to move. The list only shrinks: a text that
 *  leaves the code leaves the list too, and a new one is refused here as well. */
const STILL_OPEN: Record<string, string[]> = {
  // No screen mounts it.
  "packages/ui/src/components/file-access-warning.tsx": [
    "File access not enabled",
    "To preview local files, you need to enable file access for this extension:",
    "Open",
    "Find",
    "\"Markdraw\"",
    "and click",
    "Details",
    "Enable",
    "\"Allow access to file URLs\"",
    "Reload the original file in a new tab",
    "Retry",
  ],
  // MRK-222 has this bar.
  "packages/ui/src/components/find-in-files.tsx": ["Clear search", "Clear search", "Searching…"],
  // Dialogs written in Portuguese: the English and Spanish texts are to be decided.
  "apps/desktop/src/app.tsx": [
    "Há rascunhos não salvos que serão perdidos ao sair. Sair mesmo assim?",
    "Há rascunhos não salvos, e estes arquivos têm alterações que não foram salvas:",
    ". Tudo isso será perdido ao sair. Sair mesmo assim?",
    "Estes arquivos têm alterações que não foram salvas e serão perdidas ao sair:",
    ". Sair mesmo assim?",
    "Alterações não salvas",
    "Rascunhos não salvos",
    "Sair",
    "Cancelar",
    "Não foi possível salvar o diagrama",
    "As alterações em \"",
    "\" não puderam ser gravadas no disco:",
    "Verifique as permissões da pasta e se o arquivo não está bloqueado por",
    "outro programa (ex.: OneDrive, antivírus).",
    "OK",
    "Salvar rascunho?",
    "\" é um rascunho não salvo. Salvar antes de fechar?",
    "Salvar",
    "Descartar",
    "Cancelar",
  ],
  // A tool of the developers that no screen mounts.
  "apps/desktop/src/components/figma-capture-button.tsx": [
    "Figma Capture",
    "Cole a file key do Figma. O hash",
    "#figmacapture=…",
    "é aplicado e o capture.js é re-injetado para serializar o DOM atual.",
    "aBcDeFgHiJkLmNoPqRsT",
    "Limpar hash",
    "Esquecer key",
    "Reaplicar",
    "Capturar",
    "Key salva:",
  ],
  "apps/desktop/src/components/window-controls.tsx": ["Minimize", "Minimize", "Restore", "Maximize", "Restore", "Maximize", "Close", "Close"],
  // Shown in the menu of the "/" commands of the chat.
  "apps/desktop/src/lib/ai-commands.ts": ["Explain a topic using workspace context", "Summarize the conversation"],
  "apps/desktop/src/lib/menu.ts": [
    "Quit Markdraw",
    "&Exit",
    "&Quit",
    "About Markdraw",
    "Check for Updates...",
    "File",
    "Open Folder...",
    "Export PDF",
    "Close Tab",
    "Edit",
    "Find",
    "View",
    "Editor",
    "Edit & Preview",
    "Preview",
    "Toggle Sidebar",
    "Toggle TOC",
    "Theme",
    "System",
    "Light",
    "Dark",
    "Help",
    "Check for Updates...",
    "Version",
  ],
  "apps/desktop/src/lib/navigation.ts": ["File not found", "File not found"],
  "apps/desktop/src/lib/tray.ts": ["Show/Hide", "Open Folder...", "Quit"],
};

const CARRIES_TEXT = /^(alt|aria-(description|label|placeholder|roledescription|valuetext)|innerText|textContent|text|(\w*(description|heading|hint|label|message|placeholder|title|tooltip)))$/i;
const MESSAGE_KEY = /^[a-z0-9]+(_[a-z0-9]+)+$/;
const isText = (value: string) => /\p{L}{2}/u.test(value) && !MESSAGE_KEY.test(value);

type Node = { type: string; [key: string]: any };

function literals(node: Node | null | undefined): string[] {
  switch (node?.type) {
    case "Literal":
      return typeof node.value === "string" ? [node.value] : [];
    case "TemplateLiteral":
      return [...node.quasis.map((q: Node) => q.value.cooked ?? ""), ...node.expressions.flatMap(literals)];
    case "ConditionalExpression":
      return [...literals(node.consequent), ...literals(node.alternate)];
    case "LogicalExpression":
      return [...literals(node.left), ...literals(node.right)];
    case "BinaryExpression":
      return node.operator === "+" ? [...literals(node.left), ...literals(node.right)] : [];
    case "SequenceExpression":
      return literals(node.expressions.at(-1));
    case "JSXExpressionContainer":
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
      return literals(node.expression);
    default:
      return [];
  }
}

/** The texts of one node, not of what is inside it. */
function textsOf(node: Node): string[] {
  const carries = (name: unknown) => typeof name === "string" && CARRIES_TEXT.test(name);
  switch (node.type) {
    case "JSXText":
      return [node.value];
    case "JSXElement":
    case "JSXFragment":
      return node.children.filter((c: Node) => c.type === "JSXExpressionContainer").flatMap(literals);
    case "JSXAttribute":
      return carries(node.name.name) ? literals(node.value) : [];
    case "Property":
      return !node.computed && carries(node.key.name ?? node.key.value) ? literals(node.value) : [];
    case "VariableDeclarator":
      return carries(node.id.name) ? literals(node.init) : [];
    case "AssignmentExpression":
      return carries(node.left.name ?? node.left.property?.name) ? literals(node.right) : [];
    case "CallExpression":
      return node.callee.property?.name === "setAttribute" && carries(node.arguments[0]?.value)
        ? literals(node.arguments[1])
        : [];
    default:
      return [];
  }
}

function fixedTexts(file: string, source: string): string[] {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file}: ${errors[0]!.message}`);
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object") return;
    const node = value as Node;
    if (typeof node.type === "string") found.push(...textsOf(node));
    for (const key in node) visit(node[key]);
  };
  visit(program);
  return found.filter(isText).map((text) => text.replace(/\s+/g, " ").trim());
}

function sources(folder: string): string[] {
  return readdirSync(join(ROOT, folder), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.tsx?$/.test(e.name) && !/\.(vtest|test|d)\.tsx?$/.test(e.name))
    .map((e) => relative(ROOT, join(e.parentPath, e.name)).replaceAll("\\", "/"))
    .sort();
}

const files = FOLDERS.flatMap(sources);
const inCode = new Map(files.map((file) => [file, fixedTexts(file, readFileSync(join(ROOT, file), "utf8"))]));
const allowed = (file: string, text: string) =>
  EXCEPTIONS.some((e) => e.file === file && (e.texts === "all" || e.texts.includes(text)));

describe("texts of the interface written in the code", () => {
  it("each one is in the messages, is an exception, or is in the list of the files still open", () => {
    const found: Record<string, string[]> = {};
    for (const [file, texts] of inCode) {
      const left = texts.filter((text) => !allowed(file, text)).sort();
      if (left.length > 0) found[file] = left;
    }
    const open = Object.fromEntries(Object.entries(STILL_OPEN).map(([file, texts]) => [file, [...texts].sort()]));
    expect(found, "Move the text to packages/i18n/messages. If a listed text left the code, take it off STILL_OPEN.").toEqual(open);
  });

  it("each exception is still in the code and has a reason", () => {
    for (const { file, texts, reason } of EXCEPTIONS) {
      expect(reason.length, file).toBeGreaterThan(10);
      const now = inCode.get(file) ?? [];
      if (texts === "all") expect(now, file).not.toEqual([]);
      else expect(now, file).toEqual(expect.arrayContaining(texts));
    }
  });

  it.each([
    ["the text of an element", "<p>Fixed text</p>"],
    ["a text in braces", '<p>{on ? "Fixed text" : m.b()}</p>'],
    ["aria-label", '<button aria-label="Fixed text" />'],
    ["title, after a locale read", '<button title={(useLocale(), "Fixed text")} />'],
    ["placeholder, as a fallback", '<input placeholder={props.placeholder ?? "Fixed text"} />'],
    ["a prop of a component", '<Palette emptyResultsMessage="Fixed text" />'],
    ["a template", "<button aria-label={`Fixed text ${name}`} />"],
    ["a command", 'const c = { id: "a", title: "Fixed text" }'],
    ["a variable", 'let description = "Fixed text"'],
    ["setAttribute", 'el.setAttribute("aria-label", "Fixed text")'],
    ["the DOM", 'el.textContent = "Fixed text"'],
  ])("finds %s", (_name, code) => {
    expect(fixedTexts("a.tsx", code)).toEqual(["Fixed text"]);
  });

  it.each([
    ["a message", "<p title={(useLocale(), m.a())}>{(useLocale(), m.b())}</p>"],
    ["the key of a message", 'const row = { label: "settings_window_title" }'],
    ["symbols and numbers", '<p title="·">⌘ 12 {"—"}</p>'],
    ["what is not a text", '<p class="flex gap" role="dialog" data-kind="file" />'],
  ])("lets %s pass", (_name, code) => {
    expect(fixedTexts("a.tsx", code)).toEqual([]);
  });
});
