/** Does the key belong to a word that is being composed (Japanese, Chinese, Korean,
 *  an accent)? WebKit sends the last Enter after the end of the composition: only
 *  `keyCode` 229 tells it then. */
export function isInputMethodKey(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}
