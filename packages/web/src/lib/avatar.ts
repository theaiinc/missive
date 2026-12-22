/**
 * Profile pictures come from Gravatar through Missive's edge Worker
 * (packages/edge/src/avatar.ts): the browser asks /avatar/<hash>, never
 * gravatar.com, and never sends the address itself. Gravatar keys pictures by
 * the SHA-256 of the trimmed, lowercased address.
 */
const hashes = new Map<string, Promise<string>>();

export const normalizeAddress = (address: string) => address.trim().toLowerCase();

export function addressHash(address: string): Promise<string> {
  const key = normalizeAddress(address);
  let hash = hashes.get(key);
  if (!hash) {
    hash = crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(key))
      .then((buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join(""));
    hashes.set(key, hash);
  }
  return hash;
}

export const avatarPath = (hash: string) => `/avatar/${hash}`;

/** Up to two letters for when there's no picture: "Nhi Yen" → "NY", "nhi@bugmole.com" → "NB". */
export function initials(name: string | null | undefined, address = ""): string {
  const source = (name ?? "").trim() || address;
  const letters = source
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => [...w][0]!.toUpperCase())
    .join("");
  return letters || "?";
}
