import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { addressHash, avatarPath, initials } from "../avatar";
import { PersonAvatar } from "../../components/PersonAvatar";

describe("Gravatar hashes", () => {
  it("is the SHA-256 of the trimmed, lowercased address, as Gravatar expects", async () => {
    const want = "cbd11b0d55f8acceac7dc68b1f1fc94c21b104fb80058602200467903ea3a78d";
    expect(await addressHash("nhi@bugmole.com")).toBe(want);
    expect(await addressHash("  Nhi@Bugmole.COM ")).toBe(want);
  });

  it("asks Missive's own /avatar route, never gravatar.com or the address itself", async () => {
    const path = avatarPath(await addressHash("nhi@bugmole.com"));
    expect(path).toMatch(/^\/avatar\/[0-9a-f]{64}$/);
    expect(path).not.toContain("@");
  });
});

describe("initials", () => {
  it("uses the name, else the address", () => {
    expect(initials("Nhi Yen")).toBe("NY");
    expect(initials(null, "nhi@bugmole.com")).toBe("NB");
    expect(initials("  ", "x@y.z")).toBe("XY");
    expect(initials(undefined, "")).toBe("?");
  });
});

describe("PersonAvatar", () => {
  it("shows the sender's first letter until a picture loads", () => {
    const html = renderToStaticMarkup(createElement(PersonAvatar, { address: "nhi@bugmole.com", name: "Nhi Yen" }));
    expect(html).toContain(">N<");
  });

  it("shows two letters for you, and nothing before you're known", () => {
    expect(renderToStaticMarkup(createElement(PersonAvatar, { address: "nhi@bugmole.com", name: "Nhi Yen", letters: 2 }))).toContain(">NY<");
    expect(renderToStaticMarkup(createElement(PersonAvatar, { address: undefined, letters: 2 }))).not.toContain("?");
  });
});
