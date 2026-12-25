// Fronting the conversation when a tool approval arrives.
//
// A pending approval blocks a running tool call with no deadline, so it
// must never wait invisibly: whatever covers the AI panel at arrival —
// the modal Settings dialog, reader mode (which hides the panel), a
// closed panel, or another tab fronted — is undone here, in one testable
// decision. The caller runs this only when a new request arrives, so a
// dialog the user opens afterwards is never closed from under them while
// the same request is still waiting.

export interface ApprovalArrivalState {
  hasPendingApproval: boolean;
  settingsOpen: boolean;
  readerMode: boolean;
  /** The chat on screen is not the one that asks. Its tab carries the mark, so
   *  the panel shows, but nobody is moved to another chat or loses the focus. */
  fromAnotherChat?: boolean;
}

export interface ApprovalArrivalActions {
  closeSettings: () => void;
  exitReaderMode: () => void;
  showPanel: () => void;
  focusComposer: () => void;
}

export function frontApprovalOnArrival(
  state: ApprovalArrivalState,
  actions: ApprovalArrivalActions,
): void {
  if (!state.hasPendingApproval) return;
  if (state.settingsOpen) actions.closeSettings();
  if (state.readerMode) actions.exitReaderMode();
  actions.showPanel();
  if (!state.fromAnotherChat) actions.focusComposer();
}
