// For the tests only. `vitest.config.ts` loads this file before every test file.
import { afterEach } from "vitest";

// happy-dom keeps the result of each search by selector (`querySelector`,
// `matches`, a computed style) in a list of the document, and empties it only when
// the document itself changes or the focus moves. A change inside the page does not
// count, so the list grew from test to test: more than a million results in one
// file. A node put in the document and taken out empties it, after each test.
afterEach(() => {
  document.appendChild(document.createComment("")).remove();
});
