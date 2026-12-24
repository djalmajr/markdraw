// The desktop app turns audio and video off on a Linux without the GStreamer
// media plugins (`apps/desktop/src-tauri/src/media_guard.rs`): WebKit would
// end the page process on them. The preview then says why nothing plays.

declare global {
  interface Window {
    /** Set by the desktop app before any page script, only when media is off. */
    __MARKDRAW_MEDIA_OFF__?: boolean;
    /** Set with it by the AppImage, which cannot use the plugins of the system. */
    __MARKDRAW_MEDIA_APPIMAGE__?: boolean;
  }
}

const NOTICE_SELECTOR = "[data-media-notice]";

export function isMediaOff(): boolean {
  return window.__MARKDRAW_MEDIA_OFF__ === true;
}

/** Whether installing the plugins would not help, because this is the AppImage. */
export function isMediaOffForGood(): boolean {
  return window.__MARKDRAW_MEDIA_APPIMAGE__ === true;
}

/** Put one notice where each audio or video of `container` would be. */
export function replaceMediaWithNotice(container: HTMLElement, text: string, className: string): void {
  for (const media of container.querySelectorAll("audio, video")) {
    const notice = document.createElement("div");
    notice.className = className;
    notice.setAttribute("role", "note");
    notice.setAttribute("data-media-notice", "");
    notice.textContent = text;
    media.replaceWith(notice);
  }
}

export function setMediaNoticeText(container: HTMLElement, text: string): void {
  for (const notice of container.querySelectorAll(NOTICE_SELECTOR)) notice.textContent = text;
}
