// For the tests only. `vitest.config.ts` loads this file before every test file.
// `globals` is false there, so @solidjs/testing-library does not clean by
// itself: a file that renders and never calls `cleanup` leaves its nodes and
// its owner alive. A timer of ui-sdk (300 ms) then runs after the page is
// gone and touches `CSS` in a document that no longer exists, with every
// test still green. Cleaning after each test, for all files, ends the owner
// and its timers. Files that call `cleanup` by themselves keep working: a
// second call finds nothing mounted.
import { afterEach } from "vitest";
import { cleanup } from "@solidjs/testing-library";

afterEach(cleanup);
