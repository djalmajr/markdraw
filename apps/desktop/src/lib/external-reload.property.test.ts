// Property test for the external-reload rule (Tear pbt, runs under `bun test`
// like the unit tests beside it). The rule is the branch table of
// decideExternalReload: every (disk, saved, current) triple must land in the
// documented branch. The equality edges are the point — the historical defect
// was a blind reload dropping ~500 ms of typing (see the header comment of
// external-reload.ts) — so the generator draws from a small alphabet where
// equalities between the three texts occur often, and `cover` requires each
// branch to have been hit.
//
// The model-test sibling (watcher echo, overlapping external writes, the
// digest race) lives in packages/ui-races/tests/external-reload.tear.ts.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { decideExternalReload } from "./external-reload.ts";

// Small alphabet on purpose: with five values, disk===saved, current===saved
// and disk===current each occur in ~1/5 of the draws, so every branch — and
// the boundary triples where two or three texts are equal — show up in a
// normal search instead of hiding in a wide range.
const text = gen.constantFrom("", "a", "b", "x", "ab");

propTest(
  "decideExternalReload: the documented branch table holds for every triple",
  property(text, text, text, (disk, saved, current, cx) => {
    const decision = decideExternalReload({ disk, saved, current });

    // Which branch the triple falls in; the cover() calls below require each.
    if (disk === saved) cx.collect("rerender-branch");
    else if (current === saved) cx.collect("reload-no-unsaved-edits");
    else if (disk === current) cx.collect("reload-disk-already-holds-buffer");
    else cx.collect("hold-branch");

    // The outcome is always one of the three documented kinds.
    expect(["rerender", "reload", "hold"]).toContain(decision);

    // The rule, per branch (the contract in external-reload.ts's doc comments).
    if (disk === saved) {
      // Disk matches the last save — the echo of our own write, or nothing
      // changed: keep the buffer, only re-render. Never "reload": that put
      // the disk text back over anything typed since the save.
      expect(decision).toBe("rerender");
    } else if (current === saved) {
      // External change, buffer has no unsaved edits: adopt it.
      expect(decision).toBe("reload");
    } else if (disk === current) {
      // Disk already holds exactly the buffer: adopt it, clearing the dirty mark.
      expect(decision).toBe("reload");
    } else {
      // External change with unsaved edits: neither text replaces the other.
      expect(decision).toBe("hold");
    }
  })
    // The branch edges, pinned so phase 1 always checks them — the first two
    // are the historical defect's shape: our own save's echo arriving while
    // newer text is in the buffer.
    .example(["a", "a", "b"]) // our autosave's echo, newer typing: rerender
    .example(["a", "a", "a"]) // nothing changed at all: rerender
    .example(["", "", ""]) // empty everywhere: rerender
    .example(["x", "a", "a"]) // external change, clean buffer: reload
    .example(["ab", "a", "ab"]) // disk already holds the buffer: reload
    .example(["x", "a", "ab"]) // external change, unsaved edits: hold
    .cover("rerender-branch", 1)
    .cover("reload-no-unsaved-edits", 1)
    .cover("reload-disk-already-holds-buffer", 1)
    .cover("hold-branch", 1),
);

// A held document (MRK-198): whatever the texts are, it is let go only when the
// disk has the text of the tab or the last text saved before the hold.
propTest(
  "decideExternalReload: a held document stays held until the disk has one of its own texts",
  property(text, text, text, text, (disk, saved, current, before, cx) => {
    const decision = decideExternalReload({ disk, saved, current, held: { before } });
    cx.collect(decision);
    if (disk === current) expect(decision).toBe("reload");
    else if (disk === before) expect(decision).toBe("release");
    else expect(decision).toBe("hold");
  })
    .example(["x", "x", "ab", "a"]) // nothing new: hold, although disk === saved
    .example(["a", "x", "ab", "a"]) // the last saved text again: release
    .cover("reload", 1)
    .cover("release", 1)
    .cover("hold", 1),
);
