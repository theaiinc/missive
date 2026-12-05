import { linkTrackerFromEnv, type LinkTracker } from "@theaiinc/argus-sdk";

/**
 * Argus call tracking for the social platforms, like Scents' trackCall: every
 * call to a platform API goes through trackSocial, so Argus shows each
 * platform's failures (auth, rate limits, server errors, timeouts) and
 * latency next to the rest of Missive's dependencies.
 *
 * Reporting is on only with ARGUS_URL, ARGUS_CLIENT_ID and
 * ARGUS_CLIENT_SECRET set (the Argus client for service "missive"); without
 * them the call simply runs. Hosts are matched in-process and never sent, and
 * neither are URLs, tokens or bodies: only per-platform counts and timings.
 */

export type SocialTarget = "facebook" | "messenger" | "instagram" | "youtube" | "linkedin" | "tiktok";

/** Platform → API hosts (".example.com" matches it and its subdomains). */
export const SOCIAL_PROVIDER_HOSTS: Record<SocialTarget, { hosts: readonly string[]; callerAuth?: boolean }> = {
  // Graph API for Facebook Pages and Messenger (Instagram's own calls are tracked as "instagram" by name).
  facebook: { hosts: ["graph.facebook.com", "www.facebook.com"] },
  // Messenger shares graph.facebook.com with Pages: its calls (Send API, Conversations API,
  // attachment downloads) are tracked as "messenger" by name, so no hosts of its own.
  messenger: { hosts: [] },
  instagram: { hosts: ["graph.instagram.com"] },
  youtube: { hosts: ["www.googleapis.com", "youtube.googleapis.com", "oauth2.googleapis.com"] },
  linkedin: { hosts: ["api.linkedin.com", "www.linkedin.com"] },
  tiktok: { hosts: ["business-api.tiktok.com", "open.tiktokapis.com"] },
};

let tracker: LinkTracker | null | undefined;

function links(): LinkTracker | null {
  if (tracker !== undefined) return tracker;
  const { ARGUS_URL, ARGUS_CLIENT_ID, ARGUS_CLIENT_SECRET, RELEASE_VERSION } = process.env;
  tracker = linkTrackerFromEnv({ ARGUS_URL, ARGUS_CLIENT_ID, ARGUS_CLIENT_SECRET, RELEASE_VERSION }, {
    service: "missive",
    providers: SOCIAL_PROVIDER_HOSTS,
    // Node: batches go out on an unref'd timer.
    timer: true,
  });
  return tracker;
}

/** Runs one platform call and records how it went; its result or error passes through untouched. */
export function trackSocial<T>(target: SocialTarget, run: () => Promise<T>): Promise<T> {
  const t = links();
  return t ? t.track(target, run) : run();
}

/** For tests: use this tracker (or none) instead of the one from the environment. */
export function setSocialTrackerForTests(t: LinkTracker | null | undefined): void {
  tracker = t;
}
