import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";

import { PromptInput } from "./prompt-input.tsx";

afterEach(cleanup);

describe("PromptInput", () => {
  it("renders the textarea with the demo placeholder and enables Send with text", () => {
    const onSubmit = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput value="Fix the build" onSubmit={onSubmit} />
      </div>
    ));

    const area = screen.getByPlaceholderText(
      "Ask the agent to change your code..."
    ) as HTMLTextAreaElement;
    expect(area.value).toBe("Fix the build");

    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);

    fireEvent.click(send);
    flush();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("disables Send when the value is empty or whitespace", () => {
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput value="" />
      </div>
    ));
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Attach files" })).toBeNull();
  });

  it("shows Stop while streaming and calls onStop", () => {
    const onStop = vi.fn();
    const onSubmit = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput value="hello" status="streaming" onStop={onStop} onSubmit={onSubmit} />
      </div>
    ));

    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    const stop = screen.getByRole("button", { name: "Stop" }) as HTMLButtonElement;
    expect(stop.disabled).toBe(false);
    fireEvent.click(stop);
    flush();
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("renders the error message with role alert", () => {
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput value="hello" status="error" error="The agent is unreachable" />
      </div>
    ));
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("The agent is unreachable");
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  });

  it("renders attachments and removes one by id", () => {
    const onRemoveAttachment = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput
          value=""
          attachments={[
            { id: "a1", name: "notes.md" },
            { id: "a2", name: "plan.txt", state: "error", description: "Too large" }
          ]}
          onRemoveAttachment={onRemoveAttachment}
        />
      </div>
    ));

    expect(screen.getByText("notes.md")).toBeTruthy();
    expect(screen.getByText("plan.txt")).toBeTruthy();
    expect(screen.getByText("Too large")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove notes.md" }));
    flush();
    expect(onRemoveAttachment).toHaveBeenCalledTimes(1);
    expect(onRemoveAttachment).toHaveBeenCalledWith("a1");
  });

  it("calls onAttachClick from the attach button", () => {
    const onAttachClick = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput value="" onAttachClick={onAttachClick} />
      </div>
    ));
    fireEvent.click(screen.getByRole("button", { name: "Attach files" }));
    flush();
    expect(onAttachClick).toHaveBeenCalledTimes(1);
  });

  it("shows Stop while submitted (mutant: submitted removed from busy)", () => {
    const onStop = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput value="hello" status="submitted" onStop={onStop} />
      </div>
    ));
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    const stop = screen.getByRole("button", { name: "Stop" }) as HTMLButtonElement;
    expect(stop.disabled).toBe(false);
    fireEvent.click(stop);
    flush();
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("disables Send for a whitespace-only value (mutant: trim removed)", () => {
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput value="   " onSubmit={vi.fn()} />
      </div>
    ));
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
  });

  it("sends in uncontrolled mode with an internal signal (controlled-value-ignored)", () => {
    const onInput = vi.fn();
    const onSubmit = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput onInput={onInput} onSubmit={onSubmit} />
      </div>
    ));
    const area = screen.getByPlaceholderText(
      "Ask the agent to change your code..."
    ) as HTMLTextAreaElement;
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.input(area, { target: { value: "typed without value prop" } });
    flush();
    expect(onInput).toHaveBeenCalledWith("typed without value prop");
    expect(area.value).toBe("typed without value prop");
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    flush();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("submits on Enter in uncontrolled mode", () => {
    const onSubmit = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput onSubmit={onSubmit} />
      </div>
    ));
    const area = screen.getByPlaceholderText("Ask the agent to change your code...");
    fireEvent.input(area, { target: { value: "ship it" } });
    flush();
    fireEvent.keyDown(area, { key: "Enter", shiftKey: false });
    flush();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("leaves the Enter of an input method to the word being composed (MRK-245)", () => {
    const onSubmit = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput onSubmit={onSubmit} />
      </div>
    ));
    const area = screen.getByPlaceholderText("Ask the agent to change your code...");
    fireEvent.input(area, { target: { value: "かきかけ" } });
    flush();
    fireEvent.keyDown(area, { key: "Enter", isComposing: true });
    fireEvent.keyDown(area, { key: "Process", keyCode: 229 });
    flush();
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(area, { key: "Enter", shiftKey: false });
    flush();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("reports selected files through onFilesSelected (mutant: call removed)", () => {
    const onFilesSelected = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput value="" onFilesSelected={onFilesSelected} />
      </div>
    ));
    const input = screen.baseElement.querySelector(
      'input[type="file"]'
    ) as HTMLInputElement;
    expect(input).toBeTruthy();
    const file = new File(["hello"], "notes.md", { type: "text/markdown" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    fireEvent.change(input);
    flush();
    expect(onFilesSelected).toHaveBeenCalledTimes(1);
    expect(onFilesSelected).toHaveBeenCalledWith([file]);
  });

  it("reacts to value and status changes after render", () => {
    const [value, setValue] = createSignal("");
    const [status, setStatus] = createSignal<"ready" | "submitted">("ready");
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput value={value()} status={status()} onStop={vi.fn()} />
      </div>
    ));
    const area = screen.getByPlaceholderText(
      "Ask the agent to change your code..."
    ) as HTMLTextAreaElement;
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    setValue("now sendable");
    flush();
    expect(area.value).toBe("now sendable");
    expect(send.disabled).toBe(false);
    setStatus("submitted");
    flush();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
  });

  it("submits on Enter without Shift", () => {
    const onSubmit = vi.fn();
    const screen = render(() => (
      <div class="style-mira">
        <PromptInput value="ship it" onSubmit={onSubmit} />
      </div>
    ));
    const area = screen.getByPlaceholderText("Ask the agent to change your code...");
    fireEvent.keyDown(area, { key: "Enter", shiftKey: false });
    flush();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
