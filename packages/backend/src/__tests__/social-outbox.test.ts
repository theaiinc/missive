import { describe, expect, it } from "vitest";
import { idempotencyKey, nextOutboxStep, OUTBOX_MAX_ATTEMPTS, outboxReason } from "../social/social-outbox";
import { classifyMetaError, MetaApiError } from "../social/meta-api";
import { outcomeOf } from "../social/platform";
import { WEBHOOK_BACKOFF_MS } from "../rule-webhook";

const NOW = Date.parse("2026-12-05T08:00:00Z");

describe("social outbox: what follows an attempt", () => {
  it("marks a success sent", () => {
    expect(nextOutboxStep({ ok: true, platformId: "1_2" }, 1, NOW)).toEqual({ state: "sent" });
  });

  it("never retries a platform rule, a dropped sign-in or a bad request", () => {
    for (const kind of ["policy", "auth", "invalid"] as const) {
      expect(nextOutboxStep({ ok: false, kind, message: "no" }, 1, NOW)).toEqual({ state: "blocked" });
    }
  });

  it("retries rate limits and platform faults on the rule-webhook schedule, then gives up", () => {
    for (let attempt = 1; attempt < OUTBOX_MAX_ATTEMPTS; attempt++) {
      const step = nextOutboxStep({ ok: false, kind: attempt % 2 ? "transient" : "rate_limit", message: "busy" }, attempt, NOW);
      expect(step.state).toBe("pending");
      expect(step.nextAttemptAt!.getTime() - NOW).toBe(WEBHOOK_BACKOFF_MS[attempt - 1]);
    }
    expect(nextOutboxStep({ ok: false, kind: "transient", message: "busy" }, OUTBOX_MAX_ATTEMPTS, NOW)).toEqual({ state: "failed" });
  });

  it("explains a blocked send in words a person can act on", () => {
    expect(outboxReason({ ok: false, kind: "auth", message: "190" })).toMatch(/reconnected/);
    expect(outboxReason({ ok: false, kind: "policy", message: "(#10) outside the allowed window" })).toMatch(/didn't allow it: \(#10\)/);
  });

  it("uses the composer's key, so a double click or a retried request sends once", () => {
    const team = "c3000000-0000-4000-8000-000000000001";
    const payload = { targetId: "1_2", text: "hi" };
    expect(idempotencyKey(team, "reply", payload, "compose-abc12345")).toBe(`${team}:compose-abc12345`);
    expect(idempotencyKey(team, "reply", payload, "compose-abc12345")).toBe(idempotencyKey(team, "reply", { ...payload, text: "changed" }, "compose-abc12345"));
    // A bad client key isn't trusted.
    expect(idempotencyKey(team, "reply", payload, "x")).not.toContain(":x");
  });
});

describe("Meta errors", () => {
  it("classifies Graph error codes", () => {
    expect(classifyMetaError(400, 190, 460)).toBe("auth");
    expect(classifyMetaError(400, 102)).toBe("auth");
    for (const code of [4, 17, 32, 613]) expect(classifyMetaError(400, code)).toBe("rate_limit");
    expect(classifyMetaError(400, 10, 2018278)).toBe("policy"); // outside the messaging window
    expect(classifyMetaError(400, 100, 33)).toBe("policy"); // the comment is gone
    expect(classifyMetaError(400, 551)).toBe("policy"); // person unavailable
    expect(classifyMetaError(403, 200)).toBe("policy");
    expect(classifyMetaError(500, 1)).toBe("transient");
    expect(classifyMetaError(503)).toBe("transient");
    expect(classifyMetaError(400, 100)).toBe("invalid");
  });

  it("gives Argus a status it can classify, and the outbox an outcome", () => {
    const e = new MetaApiError("Graph POST :id/comments: Error validating access token", 400, 190, undefined, "auth");
    expect(e.status).toBe(401);
    expect(new MetaApiError("x", 400, 4, undefined, "rate_limit").status).toBe(429);
    expect(outcomeOf(e)).toEqual({ ok: false, kind: "auth", code: "190", message: e.message });
    expect(outcomeOf(new Error("socket hang up"))).toMatchObject({ kind: "transient" });
  });
});
