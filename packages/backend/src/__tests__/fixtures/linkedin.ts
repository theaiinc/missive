/**
 * LinkedIn Community Management API payloads, shaped after the samples on
 * learn.microsoft.com (organization ACLs, Posts API, Comments API,
 * organization social action notifications), with our own ids. Times are
 * relative to NOW so the poll's cursor and age windows behave.
 */

export const NOW = Date.parse("2026-12-05T09:00:00Z");
const ago = (minutes: number) => NOW - minutes * 60_000;

export const ORG = "urn:li:organization:2414183";
export const OTHER_ORG = "urn:li:organization:9999999";
export const ADMIN = "urn:li:person:adm1nAbC";
export const FAN = "urn:li:person:fanXyZ12";
export const FAN_2 = "urn:li:person:fanQrS34";

export const POST_1 = "urn:li:share:7300000000000000001";
export const ACTIVITY_1 = "urn:li:activity:7300000000000000101";
export const POST_2 = "urn:li:ugcPost:7300000000000000002";
export const ACTIVITY_2 = "urn:li:activity:7300000000000000102";
export const OLD_POST = "urn:li:share:7100000000000000003";

const comment = (activity: string, id: string) => `urn:li:comment:(${activity},${id})`;
export const C1 = comment(ACTIVITY_1, "7300000000000000201");
export const C2 = comment(ACTIVITY_1, "7300000000000000202");
export const R1A = comment(ACTIVITY_1, "7300000000000000211");
export const R1B = comment(ACTIVITY_1, "7300000000000000212");
export const C3 = comment(ACTIVITY_2, "7300000000000000301");
export const C4_NEW = comment(ACTIVITY_1, "7300000000000000203");

export const ACLS = {
  paging: { count: 10, start: 0, links: [] },
  elements: [
    { role: "ADMINISTRATOR", roleAssignee: ADMIN, state: "APPROVED", organizationTarget: ORG },
    // The docs' other spelling of the same field.
    { role: "ADMINISTRATOR", roleAssignee: ADMIN, state: "APPROVED", organization: OTHER_ORG },
    { role: "ADMINISTRATOR", roleAssignee: ADMIN, state: "REQUESTED", organizationTarget: "urn:li:organization:1" },
  ],
};

export const ORGS: Record<string, unknown> = {
  "2414183": { id: 2414183, localizedName: "Bugmole", vanityName: "bugmole" },
  "9999999": { id: 9999999, localizedName: "Bugmole Labs" },
};

export const POSTS = {
  paging: { start: 0, count: 10, links: [] },
  elements: [
    { id: POST_2, author: ORG, commentary: "We're hiring: backend engineers\nApply below", createdAt: ago(60 * 24), lifecycleState: "PUBLISHED", visibility: "PUBLIC" },
    { id: POST_1, author: ORG, commentary: "Bugmole 2.0 is out", createdAt: ago(60 * 48), lifecycleState: "PUBLISHED", visibility: "PUBLIC" },
    // Too old for a regular poll's comments read (the webhook covers it).
    { id: OLD_POST, author: ORG, commentary: "Last year", createdAt: ago(60 * 24 * 200), lifecycleState: "PUBLISHED", visibility: "PUBLIC" },
  ],
};

export const COMMENT_C1 = {
  id: "7300000000000000201",
  commentUrn: C1,
  actor: FAN,
  object: POST_1,
  message: { text: "Does it run on Linux?" },
  created: { actor: FAN, time: ago(120) },
  lastModified: { time: ago(120) },
  commentsSummary: { totalFirstLevelComments: 2, aggregatedTotalComments: 2 },
};
export const COMMENT_C2 = {
  id: "7300000000000000202",
  commentUrn: C2,
  actor: FAN_2,
  object: POST_1,
  message: { text: "Congrats!" },
  created: { actor: FAN_2, time: ago(60 * 30) },
  commentsSummary: { totalFirstLevelComments: 0, aggregatedTotalComments: 0 },
};
export const REPLY_R1A = {
  id: "7300000000000000211",
  commentUrn: R1A,
  actor: FAN_2,
  object: POST_1,
  parentComment: C1,
  message: { text: "+1, and on ARM?" },
  created: { actor: FAN_2, time: ago(60) },
};
export const REPLY_R1B = {
  id: "7300000000000000212",
  commentUrn: R1B,
  actor: ORG,
  agent: ADMIN,
  object: POST_1,
  parentComment: C1,
  message: { text: "Yes, both." },
  created: { actor: ADMIN, time: ago(50) },
};
/** No commentsSummary (UNVERIFIED that lists carry it): a recent comment's replies are read anyway. */
export const COMMENT_C3 = {
  id: "7300000000000000301",
  commentUrn: C3,
  actor: FAN,
  object: POST_2,
  message: { text: "Remote OK?" },
  created: { actor: FAN, time: ago(20) },
};

export const COMMENTS: Record<string, { paging: unknown; elements: unknown[] }> = {
  [POST_1]: { paging: { start: 0, count: 100, total: 2 }, elements: [COMMENT_C1, COMMENT_C2] },
  [POST_2]: { paging: { start: 0, count: 100, total: 1 }, elements: [COMMENT_C3] },
  [C1]: { paging: { start: 0, count: 100, total: 2 }, elements: [REPLY_R1A, REPLY_R1B] },
  [C3]: { paging: { start: 0, count: 100, total: 0 }, elements: [] },
};

/** A webhook batch: a new reply (read through the API), a like (ignored), a deleted comment. */
export const notification = (over: Record<string, unknown> = {}) => ({
  notificationId: 4406004,
  organizationalEntity: ORG,
  action: "COMMENT",
  sourcePost: ACTIVITY_1,
  // The docs' sample shows this short form; it parses to the canonical URN.
  generatedActivity: `urn:li:comment:(activity:7300000000000000101, 7300000000000000203)`,
  decoratedGeneratedActivity: { comment: { entity: C4_NEW, owner: FAN, object: POST_1, text: "Where can I download it?" } },
  lastModifiedAt: ago(5),
  subscriber: ADMIN,
  ...over,
});

export const COMMENT_C4 = {
  id: "7300000000000000203",
  commentUrn: C4_NEW,
  actor: FAN,
  object: POST_1,
  parentComment: C1,
  message: { text: "Where can I download it?" },
  created: { actor: FAN, time: ago(5) },
};

export const WEBHOOK = {
  type: "ORGANIZATION_SOCIAL_ACTION_NOTIFICATIONS",
  notifications: [
    notification(),
    notification({ notificationId: 4406005, action: "LIKE", generatedActivity: "urn:li:like:(urn:li:person:x,urn:li:activity:1)", decoratedGeneratedActivity: {} }),
  ],
};

export const UNAUTHORIZED = { status: 401, serviceErrorCode: 65601, code: "REVOKED_ACCESS_TOKEN", message: "The token used in the request has been revoked by the user" };
export const THROTTLED = { status: 429, serviceErrorCode: 101, message: "Comment create throttled" };
export const NOT_ADMIN = { status: 403, serviceErrorCode: 100, code: "ACCESS_DENIED", message: "Not enough permissions to access: eventSubscriptions" };
export const INVALID_GRANT = { error: "invalid_grant", error_description: "The provided authorization grant or refresh token is invalid, expired or revoked" };
