/**
 * A small client for the hosted-mail part of Missive's admin API
 * (packages/backend/src/admin.controller.ts): hosted domains and email groups.
 * It sends an "admin" API token (`missive-admin login`), which reaches only
 * these routes; the server checks the owner's admin rights and organizations
 * on every call, exactly as it does for the admin console.
 */

export type Role = "owner" | "moderator" | "member";
export const ROLES: readonly Role[] = ["owner", "moderator", "member"];

export type Domain = { name: string; organization: string; organizationName: string; createdAt: string };
export type AddedDomain = { name: string; organization: string; organizationName: string; next: string };
export type Member = { userId: string; email: string; name?: string; role: Role; mailboxes: string[] };
export type Group = { id: string; address: string; domain: string; name?: string; createdAt: string; org?: string; members?: Member[] };

export const DEFAULT_URL = "https://missive.theaiinc.com";

/** An error the API answered with: its status and its message. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class AdminClient {
  readonly url: string;

  constructor(
    url: string,
    private readonly token: string,
    private readonly fetchFn: Fetch = (input, init) => fetch(input, init),
  ) {
    this.url = url.replace(/\/+$/, "");
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.fetchFn(`${this.url}/api/v1${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let data: any;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (!response.ok) {
      const message = typeof data?.message === "string" ? data.message : typeof data?.error === "string" ? data.error : text.slice(0, 200) || response.statusText;
      throw new ApiError(response.status, `${response.status}: ${message}`);
    }
    return data as T;
  }

  listDomains(): Promise<Domain[]> {
    return this.call("GET", "/admin/domains");
  }

  /** Platform admins only. Mail reaches it once Cloudflare Email Routing sends its addresses to the missive Worker. */
  addDomain(name: string): Promise<AddedDomain> {
    return this.call("POST", "/admin/domains", { name });
  }

  listGroups(): Promise<Group[]> {
    return this.call("GET", "/admin/groups");
  }

  createGroup(address: string, name?: string): Promise<Group> {
    return this.call("POST", "/admin/groups", { address, ...(name ? { name } : {}) });
  }

  renameGroup(group: string, name: string | undefined): Promise<{ ok: true }> {
    return this.call("PATCH", `/admin/groups/${encodeURIComponent(group)}`, { name });
  }

  /** `group` is its address (hey@loftcheck.com) or id. */
  deleteGroup(group: string): Promise<{ ok: true }> {
    return this.call("DELETE", `/admin/groups/${encodeURIComponent(group)}`);
  }

  /** Adds someone, or changes their role. `person` is their sign-in email, a mailbox address of theirs, or their id. */
  setMember(group: string, person: string, role: Role): Promise<{ members: Member[] }> {
    if (!ROLES.includes(role)) return Promise.reject(new Error("Role is owner, moderator or member"));
    return this.call("PUT", `/admin/groups/${encodeURIComponent(group)}/members/${encodeURIComponent(person)}`, { role });
  }

  removeMember(group: string, person: string): Promise<{ members: Member[] }> {
    return this.call("DELETE", `/admin/groups/${encodeURIComponent(group)}/members/${encodeURIComponent(person)}`);
  }

  /** Revokes the token this client sends (logout). */
  revokeToken(): Promise<{ revoked: true }> {
    return this.call("DELETE", "/token");
  }
}
