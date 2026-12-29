// MRK-188 — ui-sdk looks at the name of a control 300 ms after it comes to the page.
// A control that a test left there is looked at when the page of the test file is
// already gone: "CSS is not defined", and the run fails with every test green.
// This file calls no `cleanup`: test-cleanup.ts, which every file starts with, does.
import { describe, expect, it, vi } from "vitest";
import { render } from "@solidjs/testing-library";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select.tsx";

describe("a test leaves nothing for the next one", () => {
  it("puts a control with no name on the page, and ends", () => {
    render(() => (
      <Select options={["a", "b"]} defaultOpen itemComponent={(props) => <SelectItem item={props.item}>{String(props.item.rawValue)}</SelectItem>}>
        <SelectTrigger id="no-name"><SelectValue<string>>{(state) => state.selectedOption()}</SelectValue></SelectTrigger>
        <SelectContent />
      </Select>
    ));
    expect(document.getElementById("no-name")).not.toBeNull();
  });

  it("finds an empty page, and nothing looks at that control when the page is gone", async () => {
    const left = document.getElementById("no-name");
    vi.stubGlobal("CSS", undefined);
    await new Promise((resolve) => setTimeout(resolve, 400));
    vi.unstubAllGlobals();
    expect(left).toBeNull();
  });
});
