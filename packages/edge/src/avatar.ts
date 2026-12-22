/**
 * Profile pictures from Gravatar (GET /avatar/<sha256 of the address>), fetched
 * here instead of by the reader's browser, so Gravatar sees Cloudflare, not the
 * reader's IP address, browser or when they opened a message. The browser only
 * ever sends the hash, never the address. Only gravatar.com is fetched and only
 * images come back, so this isn't a general proxy. Answers are cached at the
 * edge: a week for a picture, a day for "none set" (404), which the web app
 * shows as initials.
 */
const HASH = /^[0-9a-f]{64}$/;
/** Twice the largest avatar the app draws (36px), for sharp pictures on high-density screens. */
export const AVATAR_SIZE = 96;
const MAX_BYTES = 512 * 1024;
const FOUND_S = 7 * 24 * 3600;
const MISSING_S = 24 * 3600;

const plain = (status: number, text: string, maxAge: number) =>
  new Response(text, {
    status,
    headers: { "content-type": "text/plain", "cache-control": maxAge ? `public, max-age=${maxAge}` : "no-store" },
  });

export const gravatarUrl = (hash: string) => `https://gravatar.com/avatar/${hash}?s=${AVATAR_SIZE}&d=404&r=g`;

type EdgeCache = Pick<Cache, "match" | "put">;

export async function avatar(
  pathname: string,
  cache: EdgeCache | undefined = (globalThis as { caches?: { default?: Cache } }).caches?.default,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const hash = pathname.slice("/avatar/".length);
  if (!HASH.test(hash)) return plain(400, "Bad avatar link", 0);
  const key = new Request(gravatarUrl(hash));
  const hit = await cache?.match(key);
  if (hit) return hit;

  let res: Response;
  try {
    res = await fetcher(key.url, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; MissiveAvatars/1.0)", accept: "image/*" },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return plain(502, "Couldn't reach Gravatar", 0);
  }

  let out: Response;
  const type = res.headers.get("content-type") ?? "";
  if (res.status === 404) out = plain(404, "No picture", MISSING_S);
  else if (!res.ok) return plain(502, "Couldn't reach Gravatar", 0);
  // SVG can carry script; Gravatar serves raster pictures, so nothing else is passed on.
  else if (!/^image\/(png|jpeg|gif|webp)$/i.test(type)) return plain(502, "Not a picture", 0);
  else {
    const body = await res.arrayBuffer();
    if (body.byteLength > MAX_BYTES) return plain(502, "Picture too large", 0);
    out = new Response(body, {
      headers: {
        "content-type": type,
        "cache-control": `public, max-age=${FOUND_S}`,
        "content-security-policy": "default-src 'none'; sandbox",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    });
  }
  await cache?.put(key, out.clone());
  return out;
}
