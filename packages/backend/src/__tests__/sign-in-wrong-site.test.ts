import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refusedPage } from "../auth/auth.controller";
import { mainSite, extraSites, siteForDomain } from "../auth/sites";

// Someone whose Missive account is at another of Missive's addresses signs in at the wrong one: they're sent on, not stuck.
beforeEach(() => {
  vi.stubEnv("APP_URL", "https://missive.theaiinc.com");
  vi.stubEnv("MISSIVE_SITES", "mail.bugmole.com=bugmole-mail");
});
afterEach(() => vi.unstubAllEnvs());

const RETURN = "/api/v1/api-tokens/grant?client=scents&state=abc";
const RETRY = "/auth/login?prompt=login";

describe("siteForDomain", () => {
  it("finds an organization's own address, else the main one", () => {
    expect(siteForDomain("bugmole.com").host).toBe("mail.bugmole.com");
    expect(siteForDomain("Mail.Bugmole.com").host).toBe("mail.bugmole.com");
    expect(siteForDomain("theaiinc.com").host).toBe("missive.theaiinc.com");
    expect(siteForDomain("mole.com").host).toBe("missive.theaiinc.com");
    expect(siteForDomain("").host).toBe("missive.theaiinc.com");
  });
});

describe("refusedPage", () => {
  it("sends a bugmole.com address on to mail.bugmole.com, keeping the page they wanted", () => {
    const html = refusedPage("nhi@bugmole.com", mainSite(), RETURN, RETRY);
    const href = /href="(https:[^"]+)"/.exec(html)![1]!.replace(/&amp;/g, "&");
    const url = new URL(href);
    expect(`${url.origin}${url.pathname}`).toBe("https://mail.bugmole.com/auth/login");
    expect(url.searchParams.get("returnTo")).toBe(RETURN);
    expect(html).toContain("Continue at mail.bugmole.com");
  });

  it("offers another try when they're already at the right address", () => {
    const html = refusedPage("nhi@bugmole.com", extraSites()[0]!, RETURN, RETRY);
    expect(html).toContain("already linked to another Aegis account");
    expect(html).toContain(RETRY);
    expect(html).not.toContain("https://");
  });

  it("escapes the address and never returns to another site", () => {
    const html = refusedPage('<img src=x>"@bugmole.com', mainSite(), "//evil.example", RETRY);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("evil.example");
  });
});
