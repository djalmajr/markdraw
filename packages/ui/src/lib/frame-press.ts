/** A press inside a frame stays in the page of the frame. The app hears it as a
 *  press on the frame, so the pane that shows it becomes the active one. */
export function pressFrame(frame: Element): void {
  frame.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
}

/** Whether the message came from the page of that frame, or from a frame inside it. */
export function isFromFrame(event: MessageEvent, frame: HTMLIFrameElement): boolean {
  const page = frame.contentWindow;
  let from = event.source as Window | null;
  // The page decides how many frames it has: the way up always ends.
  for (let depth = 0; depth < 16 && from && from !== page; depth += 1) from = from.parent;
  return !!page && from === page;
}
