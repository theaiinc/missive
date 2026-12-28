import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

/** The inline script index.html runs before anything else, with a stand-in browser. */
function pageBeacon() {
  const html = readFileSync(new URL("../../../index.html", import.meta.url), "utf8");
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
  const native = vi.fn(() => true);
  const fetch = vi.fn(async () => new Response());
  const navigator = { sendBeacon: native as (url: string, body?: unknown) => boolean };
  new Function("navigator", "fetch", "addEventListener", script)(navigator, fetch, () => {});
  return { native, fetch, send: navigator.sendBeacon };
}

describe("sendBeacon in the page", () => {
  it("never hands WebKit a Blob, which can freeze the Mac app: its text is fetched instead", async () => {
    const { native, fetch, send } = pageBeacon();
    expect(send("https://stats.example/rum", new Blob(['{"a":1}'], { type: "application/json" }))).toBe(true);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledWith("https://stats.example/rum", {
      method: "POST",
      body: '{"a":1}',
      keepalive: true,
      headers: { "Content-Type": "application/json" },
    });
    expect(native).not.toHaveBeenCalled();
  });

  it("leaves other bodies to the browser", () => {
    const { native, fetch, send } = pageBeacon();
    send("https://stats.example/rum", "text");
    expect(native).toHaveBeenCalledWith("https://stats.example/rum", "text");
    expect(fetch).not.toHaveBeenCalled();
  });
});
