/**
 * ai-panel-scroll: the conversation view sticks to the end after a user send,
 * follows new content while stuck, and is not pulled back after the user
 * scrolls up — while a stream is arriving, the clock advances and content
 * grows.
 *
 * The race this hunts (manual test, 2 of 5 runs, cause not isolated): the
 * view lost "stick to the end" after a send. Commit 265260a worked around it
 * by calling the scroller controller's scrollToEnd() on every user send
 * (send, edit-and-resend, retry) instead of relying on stickToEnd alone.
 * This test drives the REAL AiPanel (real MessageScroller from ui-sdk over
 * it, real store over the mock provider — no Tauri): the negative control
 * removes the send-path scrollToEnd() call in ai-panel.tsx and this test
 * must go red. See README.md beside this file.
 *
 * Actions compete as in the manual repro: send / scroll up / a streaming
 * chunk arrives as the clock advances. Invariants, asserted in check after
 * every settled step:
 *   - send-sticks / send-at-end: right after a user send, stuck and at end;
 *   - sticking-follows-growth: while stuck, new content keeps the end;
 *   - scroll-up-releases / scroll-up-not-pulled: after scrolling up with no
 *     send since, the view stays where the user left it.
 */
import { assert, choice, test, type Choice, type World } from "@anomaly/tear/mbt";
import { browser, type MountContext } from "@anomaly/tear-browser";
import { render } from "@solidjs/web";
import { createMockProvider } from "@markdraw/ai/mock-provider.ts";
import { createAiChatStore } from "@markdraw/ui/composables/create-ai-chat-store.ts";
import { AiPanel } from "@markdraw/ui/components/ai-panel.tsx";
import "@markdraw/ui/styles/index.css";

type UiAction = { kind: "send"; text: string } | { kind: "scrollUp" };
type Act = { ui: UiAction } | { env: { kind: "advance"; by: { ms: number } } };
interface Snap {
  distance: number;
  overflow: number;
  scrollTop: number;
  sticking: boolean;
  streaming: boolean;
  messages: number;
}
interface Ref {
  sends: number;
  afterSend: boolean;
  scrolledUp: boolean;
  /** True only in the step right after a send act: the smooth scroll-to-end
   *  ease may still be running (observed 6px short at the settled step),
   *  so at-end is asserted from the next clock advance on. Sticking — set
   *  synchronously by scrollToEnd — is asserted immediately. */
  justSent: boolean;
  /** env.advance steps since the last send act. The smooth ease runs on
   *  animation frames and tear flushes a bounded number per step, so the
   *  at-end distance is only owed after the ease had steps to run in
   *  (observed 5–6px mid-ease residue at the settled step). */
  settleSteps: number;
}

const snapOf = (w: World<Ref>): Snap => w.snapshots["ui"] as Snap;
/** ui-sdk's own edge tolerance is 1px; allow 2 for rounding. */
const TOL = 2;

const LONG =
  "Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod " +
  "tempor incididunt ut labore et dolore magna aliqua enim ad minim veniam.";
const REPLY = [LONG, LONG, LONG].join("\n\n");

function seededMessages() {
  const out = [];
  for (let i = 0; i < 6; i++) {
    out.push({ role: "user" as const, content: `question ${i} ${LONG} ${LONG}` });
    out.push({ role: "assistant" as const, content: `answer ${i} ${LONG} ${LONG} ${LONG}` });
  }
  return out;
}

export default test<Act, Ref>({
  id: "ai-panel-scroll: send sticks to end, growth follows, scroll-up holds",
  description:
    "user send vs scroll-up vs streaming growth vs clock advance; the view stays stuck after a send, follows while stuck, and is not pulled after scrolling up",
  maxSteps: 14,
  hosts: {
    ui: browser<void, UiAction, Snap>({
      build: { vite: { config: "./vite.config.ts" } },
      viewport: { width: 480, height: 420 },
      act: async (page, a) => {
        if (a.kind === "send") {
          await page.fill(".ai-composer-input", a.text);
          await page.press(".ai-composer-input", "Enter");
        } else {
          // A real Playwright wheel timed out the host (10s) once streaming
          // and the scroll ease were running, so the scroll-up is composited
          // from the two things a wheel-up produces in this scroller: the
          // wheel intent event (ui-sdk releases sticking on it) and the
          // resulting scrollTop change (its scroll handler follows it).
          await page.evaluate(() => {
            const vp = document.querySelector('[data-slot="scroll-area-viewport"]');
            if (!vp) return;
            vp.dispatchEvent(new WheelEvent("wheel", { deltaY: -3000, bubbles: true, cancelable: true }));
            vp.scrollTop = 0;
          });
        }
      },
      observe: (page) =>
        page.evaluate(() => {
          const vp = document.querySelector('[data-slot="scroll-area-viewport"]');
          const root = document.querySelector('[data-slot="scroll-area"]');
          return {
            distance: vp ? vp.scrollHeight - vp.clientHeight - vp.scrollTop : 0,
            overflow: vp ? vp.scrollHeight - vp.clientHeight : 0,
            scrollTop: vp ? vp.scrollTop : 0,
            sticking:
              (root?.hasAttribute("data-sticking") ?? false) ||
              (vp?.hasAttribute("data-sticking") ?? false),
            streaming: !!document.querySelector(".ai-message-waiting"),
            messages: document.querySelectorAll('[data-slot="message"]').length,
          };
        }),
    }),
  },
  state: (): Ref => ({ sends: 0, afterSend: false, scrolledUp: false, justSent: false, settleSteps: 0 }),
  choices(w: World<Ref>): Choice<Act>[] {
    const s = snapOf(w);
    const out: Choice<Act>[] = [];
    // A send is always available (while streaming it queues — steering — and
    // the panel still scrolls on submit). Cap sends so content stays bounded.
    if (w.state.sends < 3) {
      out.push(choice<Act>({ ui: { kind: "send", text: `tear question ${w.state.sends}` } }, 3));
    }
    // Scrolling up needs room above and a settled view: not mid-ease after a
    // send (distance still large while afterSend), which is its own note in
    // the README — the ease is user-interruptible in the real app too.
    if (s.overflow > 200 && s.scrollTop > 200 && (!w.state.afterSend || s.distance <= TOL)) {
      out.push(choice<Act>({ ui: { kind: "scrollUp" } }, 2));
    }
    // The clock: streaming chunks land every 40ms; advancing also lets the
    // scroll-to-end ease run its frames.
    if (s.streaming) out.push(choice<Act>({ env: { kind: "advance", by: { ms: 50 } } }, 3));
    if (s.streaming) out.push(choice<Act>({ env: { kind: "advance", by: { ms: 160 } } }, 2));
    if (w.state.afterSend && !s.streaming) {
      out.push(choice<Act>({ env: { kind: "advance", by: { ms: 50 } } }, 1));
    }
    return out;
  },
  act(w: World<Ref>, a: Act) {
    if ("env" in a) {
      w.state.justSent = false;
      w.state.settleSteps += 1;
      w.env.advance(a.env.by.ms);
      return;
    }
    if (a.ui.kind === "send") {
      w.state.sends += 1;
      w.state.afterSend = true;
      w.state.scrolledUp = false;
      w.state.justSent = true;
      w.state.settleSteps = 0;
    } else {
      w.state.settleSteps = 0;
      w.state.justSent = false;
      w.state.scrolledUp = true;
      w.state.afterSend = false;
    }
    w.hosts.ui.send(a.ui);
  },
  check(w: World<Ref>) {
    const s = snapOf(w);
    assert(s.messages >= 12, "mounted", `expected seeded messages, saw ${s.messages}`);
    if (s.overflow <= 0) return;
    if (w.state.afterSend) {
      assert(s.sticking, "send-sticks", `view not sticking after send (distance=${s.distance})`);
      if (w.state.settleSteps >= 2) {
        assert(
          s.distance <= TOL,
          "send-at-end",
          `view ${s.distance}px from end after send, expected <= ${TOL}`,
        );
      }
    } else if (w.state.scrolledUp) {
      assert(!s.sticking, "scroll-up-releases", "view still sticking after scroll up");
      assert(
        s.distance > 50,
        "scroll-up-not-pulled",
        `view pulled to end after scroll up (distance=${s.distance})`,
      );
    } else if (s.sticking) {
      assert(
        s.distance <= TOL,
        "sticking-follows-growth",
        `stuck view ${s.distance}px from end after growth, expected <= ${TOL}`,
      );
    }
  },
});

/** Runs in the page: the real panel over the mock provider, no Tauri. */
export function mount(root: HTMLElement, _ctx: MountContext) {
  root.style.cssText = "height:100vh;display:flex;flex-direction:column";
  const store = createAiChatStore({
    getProvider: () =>
      createMockProvider({
        reply: () => REPLY,
        chunkDelayMs: 40,
        chunkSize: 4,
      }),
    initialMessages: seededMessages(),
  });
  render(() => <AiPanel store={store} providerLabel="Mock" />, root);
}
