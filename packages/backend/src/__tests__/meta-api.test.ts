import { afterEach, describe, expect, it, vi } from "vitest";
import { createLinkTracker } from "@theaiinc/argus-sdk";
import { MetaApi, MetaApiError, exchangeMetaCode, metaLoginUrl, graphVersion, PAGE_COMMENT_SCOPES } from "../social/meta-api";
import { setSocialTrackerForTests } from "../social/argus";
import { FacebookAdapter } from "../social/facebook.adapter";
import { GRAPH_COMMENTS, GRAPH_POST, PAGE_ID } from "./fixtures/meta-feed";

const TOKEN = "EAAB-page-token-for-tests";

function fakeFetch(routes: Record<string, unknown>, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, init: init ?? {} });
    const path = new URL(u).pathname.replace(/^\/v\d+\.\d+\//, "");
    const body = routes[`${init?.method ?? "GET"} ${path}`] ?? { error: { message: "Unsupported get request", code: 100 } };
    return new Response(JSON.stringify(body), { status: (body as { error?: unknown }).error ? 400 : status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

afterEach(() => setSocialTrackerForTests(undefined));

describe("MetaApi", () => {
  it("replies as the Page with the token in the Authorization header, never in the URL", async () => {
    const { fetchImpl, calls } = fakeFetch({ "POST 771234567890123_9001/comments": { id: "771234567890123_9005" } });
    const id = await new MetaApi(TOKEN, "facebook", fetchImpl).addComment("771234567890123_9001", "Thanks!");
    expect(id).toBe("771234567890123_9005");
    expect(calls[0]!.url).toMatch(new RegExp(`^https://graph\\.facebook\\.com/${graphVersion().replace(".", "\\.")}/771234567890123_9001/comments$`));
    expect(calls[0]!.url).not.toContain(TOKEN);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ message: "Thanks!" });
  });

  it("turns Graph errors into classified MetaApiErrors without the token", async () => {
    const { fetchImpl } = fakeFetch({ "POST 1_2/comments": { error: { message: "Error validating access token", code: 190, error_subcode: 463 } } });
    const err = await new MetaApi(TOKEN, "facebook", fetchImpl).addComment("1_2", "x").catch((e) => e);
    expect(err).toBeInstanceOf(MetaApiError);
    expect(err).toMatchObject({ kind: "auth", code: 190, subcode: 463, status: 401 });
    expect(String(err.message)).not.toContain(TOKEN);
  });

  it("records every call in Argus as facebook, failures included", async () => {
    const tracker = createLinkTracker({ fetch: vi.fn() } as never, { service: "missive" });
    setSocialTrackerForTests(tracker);
    const { fetchImpl } = fakeFetch({ "POST 1_2/likes": { success: true }, "POST 1_3/likes": { error: { message: "Rate limited", code: 32 } } });
    const api = new MetaApi(TOKEN, "facebook", fetchImpl);
    await api.like("1_2");
    await api.like("1_3").catch(() => undefined);
    const [window] = tracker.pending();
    expect(window).toMatchObject({ target: "facebook", ok: 1, failed: 1, failures: { rate_limited: 1 } });
  });

  it("builds the Facebook Login URL with the Page scopes and state", () => {
    const url = new URL(metaLoginUrl({ appId: "123", appSecret: "s", redirectUri: "https://missive.theaiinc.com/api/v1/social/meta/callback" }, "state-1", PAGE_COMMENT_SCOPES));
    expect(url.origin).toBe("https://www.facebook.com");
    expect(url.searchParams.get("scope")).toContain("pages_manage_engagement");
    expect(url.searchParams.get("scope")).toContain("pages_read_user_content");
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.toString()).not.toContain("appSecret");
  });

  it("trades the login code for a long-lived token with the secret in the body, not the URL", async () => {
    const bodies: string[] = [];
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      urls.push(String(url));
      bodies.push(String(init.body));
      return new Response(JSON.stringify({ access_token: bodies.length === 1 ? "short" : "long" }));
    }) as unknown as typeof fetch;
    const token = await exchangeMetaCode({ appId: "123", appSecret: "app-secret", redirectUri: "https://x/cb" }, "the-code", fetchImpl);
    expect(token).toBe("long");
    expect(urls.join(" ")).not.toContain("app-secret");
    expect(bodies[1]).toContain("grant_type=fb_exchange_token");
    expect(bodies[1]).toContain("fb_exchange_token=short");
  });
});

describe("FacebookAdapter.poll (reconciliation)", () => {
  it("reads the newest posts' comments since the cursor", async () => {
    const { fetchImpl, calls } = fakeFetch({
      [`GET ${PAGE_ID}/published_posts`]: { data: [GRAPH_POST] },
      [`GET ${GRAPH_POST.id}/comments`]: GRAPH_COMMENTS,
    });
    const items = await new FacebookAdapter(fetchImpl).poll(
      { account: { externalId: PAGE_ID } as never, credentials: { pageId: PAGE_ID, pageAccessToken: TOKEN }, saveCredentials: vi.fn() },
      new Date("2026-12-05T06:00:00Z"),
    );
    expect(items.map((i) => [i.threadKey, i.messageId])).toEqual([
      ["771234567890123_9001", "771234567890123_9001"],
      ["771234567890123_9001", "771234567890123_9002"],
    ]);
    const comments = new URL(calls[1]!.url);
    expect(comments.searchParams.get("since")).toBe(String(Date.parse("2026-12-05T06:00:00Z") / 1000));
    expect(comments.searchParams.get("filter")).toBe("stream");
  });

  it("asks for a reconnect when the Page has no token", async () => {
    await expect(
      new FacebookAdapter().perform({ account: {} as never, credentials: {}, saveCredentials: vi.fn() }, { kind: "reply", payload: { targetId: "1", text: "x" } } as never),
    ).rejects.toMatchObject({ kind: "auth" });
  });
});
