/**
 * YouTube Data API v3 fixtures, shaped like the documented responses
 * (developers.google.com/youtube/v3/docs/commentThreads/list, comments/list,
 * channels/list, videos/list), with made-up ids and text.
 */

export const CHANNEL_ID = "UCbugmole000000000000001";
export const VIDEO_ID = "dQw4w9WgXc1";
export const VIDEO_2 = "aBcDeFgHiJ2";
export const FAN_CHANNEL = "UCfanjane0000000000000001";
export const FAN_2 = "UCfanminh0000000000000002";

/** Thread 1 (newest): a question with two replies carried in `replies` (one by the channel). */
export const TOP_1 = "UgzQuestion1AaBbCc";
/** Thread 2: more replies than `replies` carries (totalReplyCount 3, one carried). */
export const TOP_2 = "UgzBusyThread2DdEe";
/** Thread 3: old (before the cursor). */
export const TOP_3 = "UgzOldThread3FfGg";

const comment = (id: string, o: { parentId?: string; author: string; authorId?: string; text: string; at: string; videoId?: string }) => ({
  kind: "youtube#comment",
  id,
  snippet: {
    channelId: CHANNEL_ID,
    videoId: o.videoId ?? VIDEO_ID,
    ...(o.parentId ? { parentId: o.parentId } : {}),
    authorDisplayName: o.author,
    authorChannelUrl: o.authorId ? `http://www.youtube.com/channel/${o.authorId}` : undefined,
    ...(o.authorId ? { authorChannelId: { value: o.authorId } } : {}),
    textDisplay: o.text,
    textOriginal: o.text,
    canRate: true,
    viewerRating: "none",
    likeCount: 0,
    publishedAt: o.at,
    updatedAt: o.at,
  },
});

export const REPLY_1A = comment(`${TOP_1}.reply1A`, { parentId: TOP_1, author: "@minh", authorId: FAN_2, text: "Same question!", at: "2026-12-05T08:10:00Z" });
export const REPLY_1B = comment(`${TOP_1}.reply1B`, { parentId: TOP_1, author: "@bugmole", authorId: CHANNEL_ID, text: "Next week!", at: "2026-12-05T08:20:00Z" });
export const REPLY_2A = comment(`${TOP_2}.reply2A`, { parentId: TOP_2, author: "@minh", authorId: FAN_2, text: "First", at: "2026-12-04T10:00:00Z", videoId: VIDEO_2 });
export const REPLY_2B = comment(`${TOP_2}.reply2B`, { parentId: TOP_2, author: "@jane", authorId: FAN_CHANNEL, text: "Second", at: "2026-12-05T07:00:00Z", videoId: VIDEO_2 });
export const REPLY_2C = comment(`${TOP_2}.reply2C`, { parentId: TOP_2, author: "@minh", authorId: FAN_2, text: "Third", at: "2026-12-05T07:30:00Z", videoId: VIDEO_2 });

export const THREAD_1 = {
  kind: "youtube#commentThread",
  id: TOP_1,
  snippet: {
    channelId: CHANNEL_ID,
    videoId: VIDEO_ID,
    canReply: true,
    totalReplyCount: 2,
    isPublic: true,
    topLevelComment: comment(TOP_1, { author: "@jane", authorId: FAN_CHANNEL, text: "When does the green one ship?", at: "2026-12-05T08:00:00Z" }),
  },
  replies: { comments: [REPLY_1B, REPLY_1A] },
};

export const THREAD_2 = {
  kind: "youtube#commentThread",
  id: TOP_2,
  snippet: {
    channelId: CHANNEL_ID,
    videoId: VIDEO_2,
    canReply: true,
    totalReplyCount: 3,
    isPublic: true,
    topLevelComment: comment(TOP_2, { author: "@jane", authorId: FAN_CHANNEL, text: "Love this video", at: "2026-12-04T09:00:00Z", videoId: VIDEO_2 }),
  },
  replies: { comments: [REPLY_2A] },
};

export const THREAD_3 = {
  kind: "youtube#commentThread",
  id: TOP_3,
  snippet: {
    channelId: CHANNEL_ID,
    videoId: VIDEO_ID,
    canReply: true,
    totalReplyCount: 0,
    isPublic: true,
    topLevelComment: comment(TOP_3, { author: "Someone without a channel", text: "old news", at: "2026-11-01T09:00:00Z" }),
  },
};

export const THREADS_PAGE_1 = { kind: "youtube#commentThreadListResponse", nextPageToken: "QURTSl9pMk", pageInfo: { totalResults: 2, resultsPerPage: 100 }, items: [THREAD_1, THREAD_2] };
export const THREADS_PAGE_2 = { kind: "youtube#commentThreadListResponse", pageInfo: { totalResults: 1, resultsPerPage: 100 }, items: [THREAD_3] };
export const REPLIES_2 = { kind: "youtube#commentListResponse", items: [REPLY_2A, REPLY_2B, REPLY_2C] };

export const CHANNELS_MINE = { kind: "youtube#channelListResponse", items: [{ kind: "youtube#channel", id: CHANNEL_ID, snippet: { title: "Bugmole", customUrl: "@bugmole" } }] };
export const VIDEOS = {
  kind: "youtube#videoListResponse",
  items: [
    { kind: "youtube#video", id: VIDEO_ID, snippet: { title: "The green one: first look\nMore in the description", channelId: CHANNEL_ID } },
    { kind: "youtube#video", id: VIDEO_2, snippet: { title: "Behind the scenes", channelId: CHANNEL_ID } },
  ],
};

export const QUOTA_EXCEEDED = {
  error: {
    code: 403,
    message: "The request cannot be completed because you have exceeded your <a href=\"/youtube/v3/getting-started#quota\">quota</a>.",
    errors: [{ message: "The request cannot be completed because you have exceeded your quota.", domain: "youtube.quota", reason: "quotaExceeded" }],
  },
};
export const INVALID_GRANT = { error: "invalid_grant", error_description: "Token has been expired or revoked." };
export const UNAUTHENTICATED = {
  error: { code: 401, message: "Request had invalid authentication credentials.", errors: [{ message: "Invalid Credentials", domain: "global", reason: "authError", location: "Authorization", locationType: "header" }], status: "UNAUTHENTICATED" },
};

/** Moves the fixtures' times so "2026-12-05T09:00:00Z" is now (the 14-day backfill keeps working on any date). */
export function shifted<T>(value: T, now = Date.now()): T {
  const shift = now - Date.parse("2026-12-05T09:00:00Z");
  return JSON.parse(JSON.stringify(value), (k, v) => ((k === "publishedAt" || k === "updatedAt") && typeof v === "string" ? new Date(Date.parse(v) + shift).toISOString() : v));
}
