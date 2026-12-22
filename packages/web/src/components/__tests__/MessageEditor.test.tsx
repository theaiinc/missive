// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Editor } from "@tiptap/react";
import { MessageEditor, useMessageEditor } from "../MessageEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

async function mount(html: string) {
  let editor: Editor | null = null;
  function Harness() {
    editor = useMessageEditor({ html });
    return <MessageEditor editor={editor} />;
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));
  return { editor: editor! as Editor, host };
}

const press = (target: Element, init: KeyboardEventInit) =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });

describe("Ctrl+K / ⌘K in the message editor", () => {
  it("opens the link box, and Enter links the selected word", async () => {
    const { editor, host } = await mount("<p>Pick a time HERE</p>");
    // Select "HERE".
    act(() => {
      editor.commands.focus();
      editor.commands.setTextSelection({ from: 13, to: 17 });
    });
    expect(editor.state.doc.textBetween(13, 17)).toBe("HERE");
    expect(host.querySelector('[aria-label="Link address"]')).toBeNull();

    await press(host.querySelector('[aria-label="Message"]')!, { key: "k", ctrlKey: true });
    const input = host.querySelector<HTMLInputElement>('[aria-label="Link address"]');
    expect(input).not.toBeNull();

    // Type the address and press Enter.
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(input, "calendly.com/nhi-yen-bugmole/30min");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(input!, { key: "Enter" });
    expect(editor.getHTML()).toMatch(/<a [^>]*href="https:\/\/calendly\.com\/nhi-yen-bugmole\/30min"[^>]*>HERE<\/a>/);
  });

  it("works with ⌘K on a Mac too", async () => {
    const { editor, host } = await mount("<p>HERE</p>");
    act(() => {
      editor.commands.focus();
    });
    await press(host.querySelector('[aria-label="Message"]')!, { key: "k", metaKey: true });
    expect(host.querySelector('[aria-label="Link address"]')).not.toBeNull();
  });
});
