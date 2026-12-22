import { describe, expect, it, vi } from "vitest";
import { avatar, gravatarUrl } from "./avatar";

const HASH = "a".repeat(64);

function memoryCache() {
  const store = new Map<string, Response>();
  return {
    store,
    match: vi.fn(async (req: RequestInfo | URL) => store.get(new Request(req).url)?.clone()),
    put: vi.fn(async (req: RequestInfo | URL, res: Response) => void store.set(new Request(req).url, res)),
  };
}

const png = () => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });

describe("avatar", () => {
  it("fetches only Gravatar, by hash, and caches the picture", async () => {
    const cache = memoryCache();
    const fetcher = vi.fn(async () => png());
    const res = await avatar(`/avatar/${HASH}`, cache as unknown as Cache, fetcher as unknown as typeof fetch);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toContain("max-age=604800");
    expect(fetcher).toHaveBeenCalledWith(gravatarUrl(HASH), expect.anything());
    expect(gravatarUrl(HASH)).toBe(`https://gravatar.com/avatar/${HASH}?s=96&d=404&r=g`);

    const again = await avatar(`/avatar/${HASH}`, cache as unknown as Cache, fetcher as unknown as typeof fetch);
    expect(again.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("answers 404 when no picture is set, and remembers that for a day", async () => {
    const cache = memoryCache();
    const fetcher = vi.fn(async () => new Response("", { status: 404 }));
    const res = await avatar(`/avatar/${HASH}`, cache as unknown as Cache, fetcher as unknown as typeof fetch);
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toContain("max-age=86400");
    await avatar(`/avatar/${HASH}`, cache as unknown as Cache, fetcher as unknown as typeof fetch);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("refuses anything but a sha256 hash, so no address or URL can be passed", async () => {
    const fetcher = vi.fn();
    for (const path of ["/avatar/someone@example.com", "/avatar/" + "A".repeat(64), "/avatar/../img?u=x", `/avatar/${HASH}x`]) {
      expect((await avatar(path, undefined, fetcher as unknown as typeof fetch)).status).toBe(400);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("passes on raster pictures only, and doesn't cache a failure", async () => {
    const cache = memoryCache();
    const svg = vi.fn(async () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }));
    expect((await avatar(`/avatar/${HASH}`, cache as unknown as Cache, svg as unknown as typeof fetch)).status).toBe(502);
    const down = vi.fn(async () => new Response("", { status: 503 }));
    expect((await avatar(`/avatar/${HASH}`, cache as unknown as Cache, down as unknown as typeof fetch)).status).toBe(502);
    expect(cache.put).not.toHaveBeenCalled();
  });
});
