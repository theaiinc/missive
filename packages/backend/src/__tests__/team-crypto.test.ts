import { beforeAll, describe, expect, it } from "vitest";
import { openForOwner, openForTeam, sealForCurrentUser, sealForTeam } from "../data-cipher";
import { runAsUser } from "../request-context";

const TEAM = "7e000000-0000-4000-8000-000000000001";
const OTHER_TEAM = "7e000000-0000-4000-8000-000000000002";
const MEMBER = "a0000000-0000-4000-8000-000000000001";

describe("team crypto scope", () => {
  beforeAll(() => {
    process.env.MISSIVE_DATA_KEY ??= "test-key-0123456789abcdef0123456789abcdef";
  });

  it("seals for a team and opens with the same team and label", async () => {
    const sealed = await sealForTeam(TEAM, "thread_notes.body", "Call them back after 3pm");
    expect(sealed).toMatch(/^mv1\./);
    expect(sealed).not.toContain("Call");
    expect(await openForTeam(TEAM, "thread_notes.body", sealed)).toBe("Call them back after 3pm");
  });

  it("can't be opened by another team, under another label, or with a member's own key", async () => {
    const sealed = await sealForTeam(TEAM, "thread_notes.body", "secret");
    await expect(openForTeam(OTHER_TEAM, "thread_notes.body", sealed)).rejects.toThrow();
    await expect(openForTeam(TEAM, "missives.body", sealed)).rejects.toThrow();
    // Same id, user scope: a different HKDF key.
    await expect(openForOwner(TEAM, "thread_notes.body", sealed)).rejects.toThrow();
    await expect(openForOwner(MEMBER, "thread_notes.body", sealed)).rejects.toThrow();
  });

  it("doesn't open a member's own data with the team key", async () => {
    const mine = await runAsUser({ id: MEMBER, email: "" }, () => sealForCurrentUser("thread_notes.body", "personal"));
    await expect(openForTeam(TEAM, "thread_notes.body", mine)).rejects.toThrow();
  });

  it("passes plaintext from before encryption through", async () => {
    expect(await openForTeam(TEAM, "thread_notes.body", "plain")).toBe("plain");
  });
});
