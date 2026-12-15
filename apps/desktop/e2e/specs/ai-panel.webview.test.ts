// AI panel webview spec: the composer must draw exactly ONE focus ring —
// around the input group box, not on the textarea inside it (regression for
// the double ring fixed by ca1f917) — and a sent message must get the mock
// provider's reply back (isolated e2e profile has no configured provider, so
// DEV uses `createMockProvider()`).
//
// Getting a deterministic `:focus-visible` — the trap in this environment:
// Ctrl+L fronts a chat and calls `textarea.focus()` (focusAiComposer →
// AiPanel focus effect), and WebKitGTK DOES match `:focus-visible` for
// programmatic focus of a text-entry element — but only while the window
// itself has focus. run-e2e.sh deliberately parks the test window on
// eDP-2 workspace 2 (inactive), where `document.hasFocus()` is false and
// nothing matches `:focus-visible` however it is focused (verified against
// the running app in both states). Focusing the window from the spec would
// steal the keyboard from the HDMI-A-1 workspace the human is working on,
// so the ring test proves the cascade by simulation instead: it copies
// every live stylesheet with `:focus-visible` stripped (36 occurrences,
// none inside `@supports selector(...)`), applies the copy to a clone of
// the composer with identical classes/attributes/ancestors, and reads the
// computed box-shadow. Stripping removes every `:focus-visible` equally
// (one pseudo-class from each competing rule), so layer/specificity/order
// between the group ring (`:has([data-ui=input-group-control]:focus-visible)`),
// the group's ring-0 override for its control, and the forms stylesheet's
// `.cn-textarea` ring-2 resolves exactly as it would in the focused state:
// with the ca1f917 fix the textarea clone computes a 0px ring and the group
// clone a 2px ring; reverting those two selector lines flips the textarea
// clone to 2px (the forms rule wins the tie) and this test fails.
// A box-shadow layer with a non-zero spread and a non-transparent color is
// a visible ring.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import {
  clearWebviewStorage,
  connectBridge,
  type Bridge,
} from "../bridge.ts";

const FIXTURE = resolve(import.meta.dir, "../fixtures/sample-workspace");
const COMPOSER = '.ai-panel [data-slot="input-group"]';
const TEXTAREA = '.ai-panel textarea[data-slot="input-group-control"]';
let bridge: Bridge | null = null;

beforeAll(async () => {
  try {
    bridge = await connectBridge();
    await clearWebviewStorage(bridge);
    const result = (await bridge.evalJs(
      `(async () => {
        const dev = window.__DEV__;
        if (!dev) return { error: "DEV helper not exposed (was this built in dev mode?)" };
        await dev.openFolder(${JSON.stringify(FIXTURE)});
        return { roots: dev.getState().roots.length };
      })()`,
    )) as { error?: string; roots?: number };
    if (result.error) throw new Error(result.error);
    if (!result.roots) throw new Error("openFolder returned 0 roots");
  } catch (err) {
    console.warn(
      `[e2e/webview] tauri-mcp-bridge unreachable — skipping. Start \`bash scripts/run-e2e.sh\` for the isolated suite. Error: ${(err as Error).message}`,
    );
    bridge = null;
  }
});

afterAll(() => {
  bridge?.close();
});

async function expectEventually(
  predicate: () => Promise<boolean>,
  timeoutMs = 8000,
  intervalMs = 150,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`expectEventually timed out after ${timeoutMs}ms`);
}

/** Open (or front) the AI panel via the Ctrl/Cmd+L composer-focus shortcut. */
async function openAiPanel(b: Bridge): Promise<void> {
  const isMac = (await b.evalJs("navigator.platform.startsWith('Mac')")) === true;
  await b.evalJs(
    `(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", {
        key: "l", metaKey: ${isMac}, ctrlKey: ${!isMac}, bubbles: true, cancelable: true,
      }));
      return 'sent';
    })()`,
  );
  await expectEventually(async () => {
    const found = (await b.evalJs(
      `(() => {
        const ta = document.querySelector(${JSON.stringify(TEXTAREA)});
        return !!ta && !!ta.offsetParent;
      })()`,
    )) as boolean;
    return found;
  });
}

interface RingSnapshot {
  found: boolean;
  activeIsTextarea?: boolean;
  groupHasRing?: boolean;
  textareaHasRing?: boolean;
}

/**
 * Simulate the focused cascade (see file header): copy all live stylesheets
 * with `:focus-visible` stripped into a trailing `<style>`, clone the
 * composer with identical classes/attributes under `.ai-panel.style-mira`,
 * and read computed rings. The clone and forced stylesheet are removed in a
 * `finally` inside the page, so even a failing assertion leaves no trace.
 */
function simulatedRings(b: Bridge): Promise<RingSnapshot> {
  return b.evalJs(
    `(() => {
      const group = document.querySelector(${JSON.stringify(COMPOSER)});
      const ta = document.querySelector(${JSON.stringify(TEXTAREA)});
      if (!group || !ta) return { found: false };
      const forced = document.createElement('style');
      forced.id = 'e2e-force-focus-visible';
      forced.textContent = Array.from(document.querySelectorAll('style'))
        .filter((s) => s.id !== 'e2e-force-focus-visible')
        .map((s) => s.textContent || '')
        .join('\\n')
        .split(':focus-visible').join('');
      const wrap = document.createElement('div');
      wrap.className = 'ai-panel style-mira';
      wrap.style.position = 'absolute';
      wrap.style.left = '-9999px';
      const g = document.createElement('div');
      // Clone the real composer's classes/attributes: the group ring rule
      // keys off [data-ui="input-group-control"] via :has().
      g.className = group.className;
      g.setAttribute('data-slot', 'input-group');
      const t = document.createElement('textarea');
      t.className = ta.className;
      t.setAttribute('data-slot', 'input-group-control');
      t.setAttribute('data-ui', 'input-group-control');
      g.appendChild(t);
      wrap.appendChild(g);
      document.head.appendChild(forced);
      document.body.appendChild(wrap);
      try {
        // A box-shadow layer draws a visible ring when it has a non-zero
        // spread and a non-transparent color. Layers are comma-separated
        // at paren depth 0 (colors contain commas).
        const layerHasRing = (shadow) => {
          let depth = 0, start = 0;
          const layers = [];
          for (let i = 0; i <= shadow.length; i++) {
            const ch = shadow[i];
            if (ch === '(') depth++;
            else if (ch === ')') depth--;
            if ((ch === ',' && depth === 0) || i === shadow.length) {
              layers.push(shadow.slice(start, i)); start = i + 1;
            }
          }
          return layers.some((l) =>
            /0px 0px 0px [1-9]/.test(l) && !l.trim().startsWith('rgba(0, 0, 0, 0)'));
        };
        const outlineRings = (el) => getComputedStyle(el).outlineStyle !== 'none';
        return {
          found: true,
          activeIsTextarea: document.activeElement === ta,
          groupHasRing: layerHasRing(getComputedStyle(g).boxShadow) || outlineRings(g),
          textareaHasRing: layerHasRing(getComputedStyle(t).boxShadow) || outlineRings(t),
        };
      } finally {
        wrap.remove();
        forced.remove();
      }
    })()`,
  ) as Promise<RingSnapshot>;
}

describe("AI panel composer", () => {
  it("draws exactly one focus ring: on the input group, not the textarea", async () => {
    if (!bridge) return;
    await openAiPanel(bridge);
    // Ctrl+L already focused the composer; focus again so the simulation
    // clones the element in its focused role, then read the simulated
    // focused cascade (see file header for why real :focus-visible cannot
    // be relied on with the window parked on an inactive workspace).
    await bridge.evalJs(
      `document.querySelector(${JSON.stringify(TEXTAREA)})?.focus(); 'focused'`,
    );
    const snap = await simulatedRings(bridge);
    expect(snap.found).toBe(true);
    expect(snap.activeIsTextarea).toBe(true);
    expect(snap.groupHasRing).toBe(true);
    expect(snap.textareaHasRing).toBe(false);
  });

  it("sends a message and the mock provider's reply comes back", async () => {
    if (!bridge) return;
    await openAiPanel(bridge);
    const text = "hello from the ai-panel e2e spec";
    const set = (await bridge.evalJs(
      `(() => {
        const ta = document.querySelector(${JSON.stringify(TEXTAREA)});
        if (!ta) return 'no-textarea';
        ta.focus();
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, ${JSON.stringify(text)});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return ta.value;
      })()`,
    )) as string;
    expect(set).toBe(text);

    // Plain Enter submits (no slash/@/$ popover is open for plain text).
    await bridge.evalJs(
      `document.querySelector(${JSON.stringify(TEXTAREA)})
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
       'sent'`,
    );

    await expectEventually(async () => {
      const panelText = (await bridge.evalJs(
        `document.querySelector('.ai-panel')?.textContent ?? ''`,
      )) as string;
      return panelText.includes(text) && panelText.includes("mock AI response");
    }, 10000);
    // The eventual window (10s) must fit inside the test timeout: the first
    // send after a cold start compiles the AI modules on demand.
  }, 15000);
});
