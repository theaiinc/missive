import { describe, expect, it } from "vitest";
import { SocialEventError, entryKey, parseMetaEvent } from "../social/social-events";

const entry = { id: "1234567890", time: 1_800_000_000, changes: [{ field: "feed", value: { item: "comment", comment_id: "1_2" } }] };

describe("parseMetaEvent", () => {
  it("accepts a Page or Instagram event and normalizes numeric ids to strings", () => {
    expect(parseMetaEvent({ object: "page", entry: [entry] }).entry[0]!.id).toBe("1234567890");
    expect(parseMetaEvent({ object: "instagram", entry: [{ ...entry, id: 17841400000000000 }] }).entry[0]!.id).toBe("17841400000000000");
  });

  it("refuses anything else", () => {
    for (const bad of [null, [], "x", { object: "user", entry: [entry] }, { object: "page" }, { object: "page", entry: [] }, { object: "page", entry: [{ id: "../x" }] }, { object: "page", entry: [null] }]) {
      expect(() => parseMetaEvent(bad)).toThrow(SocialEventError);
    }
  });
});

describe("entryKey", () => {
  it("is the same for a redelivery, whatever the key order, and differs for another entry", () => {
    const reordered = { changes: entry.changes, time: entry.time, id: entry.id };
    expect(entryKey("page", entry)).toBe(entryKey("page", reordered));
    expect(entryKey("page", entry)).not.toBe(entryKey("page", { ...entry, time: entry.time + 1 }));
    expect(entryKey("page", entry)).not.toBe(entryKey("instagram", entry));
  });
});
