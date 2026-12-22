// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { messageExtensions } from "@/components/MessageEditor";
import { legacySignatureText, signatureBlockHtml, tailText } from "../signature";

// A Gmail signature as the API hands it to Compose (signature.service.ts cleanSignature).
const SIGNATURE =
  '<p>Happy to show you. Pick a time <a href="https://calendly.com/nhi-yen-bugmole/30min" target="_blank" rel="noopener noreferrer">HERE</a>.<br><br>Nhi Yen<br>Delivery @ <b>Bugmole.com</b></p>';

describe("the signature keeps its links", () => {
  it("survives the editor: HERE still links to the calendar after loading and editing", () => {
    const editor = new Editor({ extensions: messageExtensions(), content: SIGNATURE });
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, " (CEO)");
    const html = editor.getHTML();
    expect(html).toMatch(/<a [^>]*href="https:\/\/calendly\.com\/nhi-yen-bugmole\/30min"[^>]*>HERE<\/a>/);
    expect(html).toContain("<strong>Bugmole.com (CEO)</strong>");
    editor.destroy();
  });

  it("goes out after the \"-- \" line, links and all; an empty one adds nothing", () => {
    expect(signatureBlockHtml(SIGNATURE)).toBe(`<p>-- </p>${SIGNATURE}`);
    expect(signatureBlockHtml("<p></p>")).toBe("");
    expect(signatureBlockHtml("")).toBe("");
  });

  it("has a plain-text form for the text part", () => {
    expect(tailText("Nhi Yen", "> hi")).toBe("-- \nNhi Yen\n\n> hi");
    expect(tailText("", "> hi")).toBe("> hi");
    expect(tailText("Nhi Yen", "")).toBe("-- \nNhi Yen");
  });

  it("reads the signature out of a draft saved before signatures kept links", () => {
    expect(legacySignatureText("-- \nNhi Yen\nBugmole\n\n> hi there", "> hi there")).toBe("Nhi Yen\nBugmole");
    expect(legacySignatureText("-- \nNhi Yen", "")).toBe("Nhi Yen");
  });
});

