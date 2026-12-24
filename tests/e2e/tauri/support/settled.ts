/**
 * The value `read` ends on: reads until it stays the same for `quietMs`. For
 * what must NOT happen after an action, where the first read can still show
 * the old screen. `quietMs` is longer than the app's conversion debounce
 * (300 ms) and the closing animation of its popups (about 200 ms).
 */
export async function settled<T>(
  read: () => Promise<T>,
  { quietMs = 1_200, timeoutMs = 15_000 } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  let since = Date.now();
  while (Date.now() - since < quietMs) {
    if (Date.now() > deadline) {
      throw new Error(
        `still changing after ${timeoutMs}ms, last value: ${JSON.stringify(value)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    const next = await read();
    if (JSON.stringify(next) !== JSON.stringify(value)) {
      value = next;
      since = Date.now();
    }
  }
  return value;
}
