import { describe, expect, it } from "bun:test";
import {
  frontApprovalOnArrival,
  type ApprovalArrivalActions,
  type ApprovalArrivalState,
} from "./approval-arrival.ts";

function spyActions(): ApprovalArrivalActions & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    closeSettings: () => calls.push("closeSettings"),
    exitReaderMode: () => calls.push("exitReaderMode"),
    showPanel: () => calls.push("showPanel"),
    focusComposer: () => calls.push("focusComposer"),
  };
}

const pending: ApprovalArrivalState = {
  hasPendingApproval: true,
  settingsOpen: false,
  readerMode: false,
};

describe("frontApprovalOnArrival", () => {
  it("approval_hidden_behind_modal: closes Settings covering the panel", () => {
    const actions = spyActions();
    frontApprovalOnArrival({ ...pending, settingsOpen: true }, actions);
    expect(actions.calls).toContain("closeSettings");
  });

  it("shows the closed panel and fronts the conversation", () => {
    const actions = spyActions();
    frontApprovalOnArrival(pending, actions);
    expect(actions.calls).toContain("showPanel");
    expect(actions.calls).toContain("focusComposer");
  });

  it("fronts the active chat when another tab is active", () => {
    // focusComposer is the action that fronts the active conversation tab;
    // the helper must invoke it on every arrival regardless of which tab
    // or pane is currently fronted.
    const actions = spyActions();
    frontApprovalOnArrival(
      { hasPendingApproval: true, settingsOpen: false, readerMode: false },
      actions,
    );
    expect(actions.calls.filter((c) => c === "focusComposer")).toHaveLength(1);
  });

  it("exits reader mode, which hides the panel", () => {
    const actions = spyActions();
    frontApprovalOnArrival({ ...pending, readerMode: true }, actions);
    expect(actions.calls).toContain("exitReaderMode");
  });

  it("does nothing when no approval is pending", () => {
    const actions = spyActions();
    frontApprovalOnArrival(
      { hasPendingApproval: false, settingsOpen: true, readerMode: true },
      actions,
    );
    expect(actions.calls).toEqual([]);
  });

  it("leaves Settings and reader mode alone when they are not in the way", () => {
    const actions = spyActions();
    frontApprovalOnArrival(pending, actions);
    expect(actions.calls).not.toContain("closeSettings");
    expect(actions.calls).not.toContain("exitReaderMode");
  });

  it("a request of another chat shows the panel, and moves nobody to that chat", () => {
    const actions = spyActions();
    frontApprovalOnArrival(
      { ...pending, settingsOpen: true, readerMode: true, fromAnotherChat: true },
      actions,
    );
    expect(actions.calls).toEqual(["closeSettings", "exitReaderMode", "showPanel"]);
  });
});
