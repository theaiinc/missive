import { afterEach, describe, expect, it, vi } from "vitest";
import { CannotEdit, moveGoogleEvent } from "../calendar/providers";
import { ForbiddenException, NotFoundException, type ArgumentsHost } from "@nestjs/common";
import { JsonExceptionFilter } from "../json-exception.filter";
import { ConnectorStore } from "../connector.store";

afterEach(() => vi.unstubAllGlobals());
const answer = (status: number, body: unknown) => {
  const f = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", f);
  return f;
};
const ten = { start: "2026-12-18T03:00:00Z", end: "2026-12-18T04:00:00Z", allDay: false };

describe("moving a Google event", () => {
  it("sends only the new time, and emails nobody unless asked", async () => {
    const f = answer(200, { id: "a_1", summary: "Call", start: { dateTime: ten.start }, end: { dateTime: ten.end } });
    const moved = await moveGoogleEvent("t", "me@x.com", "a_1", ten, false);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://www.googleapis.com/calendar/v3/calendars/me%40x.com/events/a_1?sendUpdates=none");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(String(init.body))).toEqual({ start: { dateTime: ten.start, date: null }, end: { dateTime: ten.end, date: null } });
    expect(moved).toMatchObject({ uid: "a_1", startWall: "2026-12-18T03:00:00", endWall: "2026-12-18T04:00:00" });
  });

  it("sends dates for all-day events, and emails guests when asked", async () => {
    const f = answer(200, { id: "a", start: { date: "2026-12-18" }, end: { date: "2026-12-19" } });
    await moveGoogleEvent("t", "c", "a", { start: "2026-12-18T00:00:00", end: "2026-12-19T00:00:00", allDay: true }, true);
    expect(f.mock.calls[0]![0]).toContain("sendUpdates=all");
    expect(JSON.parse(String(f.mock.calls[0]![1].body))).toEqual({ start: { date: "2026-12-18", dateTime: null }, end: { date: "2026-12-19", dateTime: null } });
  });

  it("tells missing permission apart from an event that isn't yours", async () => {
    answer(403, { error: { errors: [{ reason: "insufficientPermissions" }], message: "Request had insufficient authentication scopes." } });
    await expect(moveGoogleEvent("t", "c", "a", ten, false)).rejects.toMatchObject({ needsPermission: true });
    answer(403, { error: { errors: [{ reason: "forbiddenForNonOrganizer" }] } });
    const refused = await moveGoogleEvent("t", "c", "a", ten, false).catch((e) => e);
    expect(refused).toBeInstanceOf(CannotEdit);
    expect(refused.needsPermission).toBe(false);
  });

  it("asks Google for edit access only when someone chooses to change events", () => {
    const store = new ConnectorStore({} as never);
    expect(store.getGcalAuthUrl("https://m.example")).not.toContain("calendar.events");
    expect(store.getGcalAuthUrl("https://m.example", { edit: true, email: "a@x.com" })).toMatch(/calendar\.events.*login_hint=a%40x\.com|login_hint=a%40x\.com.*calendar\.events/);
  });

  it("tells the page when to offer Allow in Google", () => {
    const answered = (e: unknown) => {
      const json = vi.fn();
      new JsonExceptionFilter().catch(e, { switchToHttp: () => ({ getResponse: () => ({ status: () => ({ json }) }) }) } as unknown as ArgumentsHost);
      return json.mock.calls[0]![0];
    };
    expect(answered(new ForbiddenException({ message: "Allow first", code: "calendar_edit_not_allowed" }))).toEqual({ error: "Allow first", code: "calendar_edit_not_allowed" });
    expect(answered(new NotFoundException("No such event"))).toEqual({ error: "No such event" });
  });
});
