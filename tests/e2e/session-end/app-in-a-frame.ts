// MRK-318, on Linux: a `.html` page of an open folder loads the app in a frame, and
// nothing of the app may be drawn there. Only the built app shows the defect: with the
// server of the development, the engine itself refuses the frame.
//
//   bun tests/e2e/session-end/app-in-a-frame.ts <program>
//
// What <program> is: app.ts.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, until } from "./app.ts";

// The page around the frame cannot read it. The window can: the two have one address.
const INSIDE = `
  const frame = document.querySelector("iframe.html-preview-frame")?.contentWindow?.[0];
  const root = frame?.document.readyState === "complete" ? frame.document.getElementById("root") : null;
  return root && JSON.stringify([frame.location.href, root.children.length]);`;

await check("linux", "app-in-a-frame", {
  async "the-app-in-a-frame"(app) {
    writeFileSync(join(app.file, "..", "framed.html"), `<!doctype html><h1>Framed</h1><iframe src="tauri://localhost/"></iframe>\n`);
    await app.open();
    await app.read(`[...document.querySelectorAll("nav *")].find((el) => el.children.length === 0 && el.textContent === "framed.html").dispatchEvent(new MouseEvent("click", { bubbles: true })); return true;`);
    await until("the preview of the page", 20_000, () => app.read(`if (document.querySelector("iframe.html-preview-frame")) return true; [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.trim() === "Preview" && !el.disabled)?.click(); return false;`));
    await until("the page in the frame", 20_000, () => app.read(INSIDE));
    // What the app draws comes a moment after its scripts.
    await Bun.sleep(2_000);
    const [address, drawn] = JSON.parse(String(await app.read(INSIDE))) as [string, number];
    if (address !== "tauri://localhost/") throw new Error(`the frame has ${address}`);
    if (drawn !== 0) throw new Error("the app is drawn in the frame");
    return "nothing of the app in the frame";
  },
});
