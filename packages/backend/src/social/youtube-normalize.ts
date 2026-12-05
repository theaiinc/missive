import { excerpt } from "./meta-normalize";
import type { SocialItem } from "./social-types";
import type { YtComment, YtCommentThread } from "./youtube-api";

/**
 * YouTube comments → SocialItem (Phase 4). One thread per top-level comment:
 * threadKey = the top-level comment's id (the commentThread's id is the same
 * string, and a reply's parentId names it). The video is the post.
 */

export const videoUrl = (videoId: string) => `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;

/** One comment (top-level or reply) as an item; null when it has no id or time. */
export function normalizeYtComment(
  channelId: string,
  threadKey: string,
  comment: YtComment,
  video: { id?: string; title?: string },
): SocialItem | null {
  const s = comment.snippet ?? {};
  if (!comment.id || !s.publishedAt) return null;
  const videoId = video.id ?? s.videoId;
  const authorId = s.authorChannelId?.value;
  const postUrl = videoId ? videoUrl(videoId) : undefined;
  return {
    platform: "youtube",
    kind: "comment",
    accountExternalId: channelId,
    threadKey,
    messageId: comment.id,
    parentId: comment.id === threadKey ? undefined : (s.parentId ?? threadKey),
    postId: videoId,
    postUrl,
    postExcerpt: video.title ? excerpt(video.title) : undefined,
    // A commenter with no channel (rare; deleted channels) still needs an id: their display name.
    authorId: authorId ?? `name:${s.authorDisplayName ?? "unknown"}`,
    authorName: s.authorDisplayName,
    // The channel's own comments are our replies (or ones written in YouTube Studio).
    fromAccount: !!authorId && authorId === channelId,
    // textOriginal is only guaranteed to the author; with textFormat=plainText, textDisplay is plain text too.
    text: s.textOriginal ?? s.textDisplay ?? "",
    at: new Date(s.publishedAt).toISOString(),
    permalink: postUrl ? `${postUrl}&lc=${encodeURIComponent(comment.id)}` : undefined,
    attachments: [],
  };
}

/**
 * A commentThread's top-level comment and the replies it carries (a subset;
 * see YouTubeAdapter.poll for the rest), each at or after `since`.
 */
export function normalizeYtThread(channelId: string, thread: YtCommentThread, since: Date, title?: string, extraReplies: YtComment[] = []): SocialItem[] {
  const top = thread.snippet?.topLevelComment;
  const threadKey = top?.id ?? thread.id;
  const video = { id: thread.snippet?.videoId ?? top?.snippet?.videoId, title };
  const out = new Map<string, SocialItem>();
  for (const c of [...(top ? [top] : []), ...(thread.replies?.comments ?? []), ...extraReplies]) {
    const item = normalizeYtComment(channelId, threadKey, c, video);
    if (item && Date.parse(item.at) >= since.getTime() && !out.has(item.messageId)) out.set(item.messageId, item);
  }
  return [...out.values()];
}
