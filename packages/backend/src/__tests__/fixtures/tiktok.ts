/**
 * TikTok API for Business fixtures (Accounts API, v1.3), shaped like the
 * documented answers (business-api.tiktok.com/portal/docs/get-comments-on-an-owned-video/v1.3,
 * comment-update-event/v1.3). Every id is a 19-digit id above 2^53, like TikTok's.
 * Times are unix seconds relative to NOW.
 */

export const NOW = 1_800_000_000_000;
const s = (msAgo: number) => String(Math.floor((NOW - msAgo) / 1000));
const MIN = 60_000;
const DAY = 86_400_000;

/** The connected business account (open_id = business_id = user_openid). */
export const BUSINESS = "_000abcBugmoleTikTok";
export const OTHER_BUSINESS = "_000xyzSomeoneElse";
export const USERNAME = "bugmole";

export const VIDEO_1 = "7203946942097902849";
export const VIDEO_2 = "7203946942097902850";
export const VIDEO_OLD = "7103946942097902851";

/** Top-level comments, replies (R*) and our own reply. */
export const C1 = "7247303576418566913";
export const C2 = "7247303576418566914";
export const C3 = "7247303576418566915";
export const R1A = "7247303576418566921";
export const R1B_OURS = "7247303576418566922";
export const C4_NEW = "7247303576418566930";
export const R1C_NEW = "7247303576418566931";

export const FAN = "+ABcFanIdentifier01";
export const FAN_2 = "+ABcFanIdentifier02";

export const TOKENS = {
  code: 0,
  message: "OK",
  request_id: "req-token-1",
  data: {
    access_token: "act.tiktok-access-token-for-tests",
    expires_in: 86_400,
    open_id: BUSINESS,
    refresh_token: "rft.tiktok-refresh-token-for-tests",
    refresh_token_expires_in: 31_536_000,
    scope: "user.info.basic,video.list,comment.list,comment.list.manage",
    token_type: "Bearer",
  },
};

export const PROFILE = { code: 0, message: "OK", data: { username: USERNAME, display_name: "Bugmole" } };

export const VIDEOS = {
  code: 0,
  message: "OK",
  data: {
    videos: [
      { item_id: VIDEO_1, create_time: s(2 * DAY), caption: "Bugmole 2.0 is out: catch every bug before your users do", share_url: `https://www.tiktok.com/@${USERNAME}/video/${VIDEO_1}` },
      { item_id: VIDEO_2, create_time: s(10 * DAY), caption: "How we test" },
      { item_id: VIDEO_OLD, create_time: s(200 * DAY), caption: "An old one" },
    ],
    cursor: 3,
    has_more: false,
  },
};

const comment = (id: string, minsAgo: number, extra: Record<string, unknown> = {}) => ({
  comment_id: id,
  video_id: VIDEO_1,
  unique_identifier: FAN,
  user_id: "deprecated",
  create_time: s(minsAgo * MIN),
  text: "",
  likes: 0,
  replies: 0,
  owner: false,
  liked: false,
  pinned: false,
  status: "PUBLIC",
  username: "fan_one",
  display_name: "Fan One",
  profile_image: "https://p16.tiktokcdn.com/fan.jpeg",
  ...extra,
});

export const COMMENT_C1 = comment(C1, 30, { text: "Does it work on Android?", replies: 2 });
export const COMMENT_C2 = comment(C2, 20, { text: "Love it", unique_identifier: FAN_2, username: "fan_two", display_name: "Fan Two", image_url: "https://p16.tiktokcdn.com/sticker.webp" });
export const COMMENT_C3 = comment(C3, 3 * 24 * 60, { video_id: VIDEO_2, text: "Old but gold" });
export const REPLY_R1A = comment(R1A, 25, { parent_comment_id: C1, text: "Same question" , unique_identifier: FAN_2, username: "fan_two", display_name: "Fan Two" });
export const REPLY_R1B = comment(R1B_OURS, 10, { parent_comment_id: C1, text: "Yes, Android 10 and up", owner: true, unique_identifier: "+ABcBugmole", username: USERNAME, display_name: "Bugmole" });
export const COMMENT_C4 = comment(C4_NEW, 1, { text: "Where can I download it?", unique_identifier: FAN_2, username: "fan_two", display_name: "Fan Two" });

/** Comment pages by video (newest first, as asked: sort_field=create_time, sort_order=desc). */
export const COMMENTS: Record<string, unknown> = {
  [VIDEO_1]: { code: 0, message: "OK", data: { comments: [COMMENT_C2, COMMENT_C1], cursor: 2, has_more: false } },
  [VIDEO_2]: { code: 0, message: "OK", data: { comments: [COMMENT_C3], cursor: 1, has_more: false } },
};

/** Reply pages by parent comment. */
export const REPLIES: Record<string, unknown> = {
  [C1]: { code: 0, message: "OK", data: { comments: [REPLY_R1B, REPLY_R1A], cursor: 2, has_more: false } },
};

export const CREATED = (id: string) => ({ code: 0, message: "OK", data: { comment_id: id } });

/** An expired or revoked access token (HTTP 200: TikTok's errors are in `code`). */
export const TOKEN_INVALID = { code: 40105, message: "Access token is incorrect or has been revoked.", request_id: "req-bad", data: {} };
export const RATE_LIMITED = { code: 40100, message: "Too many requests. Please retry in some time.", request_id: "req-slow", data: {} };
export const NO_PERMISSION = { code: 40001, message: "No permission to operate the comment.", request_id: "req-perm", data: {} };
export const REFRESH_EXPIRED = { code: 40107, message: "refresh_token is expired.", request_id: "req-ref", data: {} };
export const SERVER_ERROR = { code: 50000, message: "System error", request_id: "req-5xx", data: {} };

/**
 * A comment.update webhook body as TikTok sends it: `content` is a JSON
 * *string* whose ids are bare numbers above 2^53 (kept exact here by writing
 * the string by hand).
 */
export function webhook(o: { action?: string; commentId?: string; parentId?: string | null; type?: string; text?: string; openId?: string; timestamp?: number; videoId?: string } = {}) {
  const parent = o.parentId === undefined ? null : o.parentId;
  const content =
    `{"comment_id":${o.commentId ?? C4_NEW},"video_id":${o.videoId ?? VIDEO_1}` +
    (parent ? `,"parent_comment_id":${parent}` : "") +
    `,"comment_type":"${o.type ?? (parent ? "reply" : "comment")}","comment_action":"${o.action ?? "insert"}","unique_identifier":"${FAN_2}","timestamp":${o.timestamp ?? NOW - MIN},"text":${JSON.stringify(o.text ?? "Where can I download it?")}}`;
  return { client_key: "bwo1m23456a7k89", event: "comment.update", create_time: Math.floor(NOW / 1000), user_openid: o.openId ?? BUSINESS, content };
}
