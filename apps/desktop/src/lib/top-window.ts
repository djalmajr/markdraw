/** Whether the app has the window for itself. On Linux, WebKitGTK does not apply
 *  `frame-ancestors` to the address of the app, so a `.html` page can load the app in a
 *  frame. It gets no command and no file there, but it could show a false screen.
 *  The frames that the app makes (the drawing, Mermaid, the preview) load pages of their own. */
export function isTopWindow(win: { top: unknown }): boolean {
  try {
    return win.top === win;
  } catch {
    return false;
  }
}
