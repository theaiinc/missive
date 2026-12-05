import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  ExternalLink,
  EyeOff,
  Eye,
  Heart,
  Loader2,
  MessageSquareText,
  RotateCcw,
  SendHorizontal,
  Settings as SettingsIcon,
  StickyNote,
  Trash2,
  UserRound,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { apiJson, retryDelay, retryServerErrors } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  PLATFORM_NAMES,
  PLATFORM_STYLE,
  canDeleteMessage,
  canPrivateReply,
  deletesOwnOnly,
  lastSeenId,
  messagingWindow,
  newClientKey,
  textLimit,
  threadActions,
  when,
  windowLabel,
  type OutboxItem,
  type SocialActionKind,
  type SocialInbox,
  type SocialMessage,
  type SocialPlatform,
  type SocialThreadDetail,
  type TeamInbox,
  type TeamMember,
} from "@/lib/social";

/** New comments show up without a refresh (webhooks file them within seconds). */
const POLL_MS = 5000;

export function PlatformBadge({ platform }: { platform: SocialPlatform }) {
  return <span className={cn("shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium", PLATFORM_STYLE[platform])}>{PLATFORM_NAMES[platform]}</span>;
}

export function useTeams() {
  return useQuery<{ teams: TeamInbox[]; groupsWithoutInbox: { id: string; name: string }[] }>({
    queryKey: ["social-teams"],
    queryFn: () => apiJson("/api/v1/social/teams"),
    retry: retryServerErrors,
    retryDelay,
  });
}

const api = (teamId: string, path: string) => `/api/v1/social/teams/${encodeURIComponent(teamId)}${path}`;
const post = (url: string, body: unknown) => apiJson<any>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function Inbox({ teamId, inbox, activeId, members }: { teamId: string; inbox: SocialInbox; activeId?: string; members: Map<string, TeamMember> }) {
  const empty = inbox.accounts.every((a) => a.posts.length === 0);
  if (!inbox.accounts.length) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        No accounts are connected to this team inbox yet.{" "}
        <Link to="/settings#social-accounts" className="underline">
          Connect a Facebook Page
        </Link>
        .
      </div>
    );
  }
  return (
    <div aria-label="Social inbox">
      {inbox.accounts.map((account) => (
        <section key={account.id} aria-label={account.name}>
          <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-background/95 px-4 py-2 backdrop-blur">
            <PlatformBadge platform={account.platform} />
            <span className="truncate text-sm font-medium">{account.name}</span>
            {account.status === "needs_reauth" && (
              <Link to="/settings#social-accounts" className="ml-auto text-xs text-destructive underline">
                Reconnect
              </Link>
            )}
          </div>
          {account.posts.map((p) => (
            <div key={`${account.id}:${p.postId ?? "dm"}`} className="border-b border-border">
              <div className="flex items-center gap-2 px-4 pt-2 text-xs text-muted-foreground">
                <MessageSquareText className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{p.postExcerpt || (p.postId ? (account.platform === "youtube" ? "Video" : "Post") : "Direct messages")}</span>
                {p.postUrl && (
                  <a href={p.postUrl} target="_blank" rel="noreferrer noopener" className="shrink-0 hover:text-foreground" aria-label={account.platform === "youtube" ? "Open the video on YouTube" : "Open the post"}>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
              <ul>
                {p.threads.map((t) => {
                  const assignee = t.assigneeId ? members.get(t.assigneeId) : undefined;
                  const w = messagingWindow(t.kind, t.lastInboundAt);
                  return (
                    <li key={t.id}>
                      <Link
                        to={`/social?team=${encodeURIComponent(teamId)}&thread=${encodeURIComponent(t.id)}`}
                        aria-current={t.id === activeId ? "page" : undefined}
                        className={cn("block px-4 py-2 pl-9 hover:bg-accent/50", t.id === activeId && "bg-accent")}
                      >
                        <div className="flex items-center gap-2">
                          <span className={cn("flex-1 min-w-0 truncate text-sm", t.unread > 0 && "font-semibold")}>{t.author ?? "Someone"}</span>
                          {assignee && (
                            <span className="shrink-0 text-[10px] text-muted-foreground" title={`Assigned to ${assignee.name ?? assignee.email}`}>
                              <UserRound className="mr-0.5 inline h-3 w-3" />
                              {(assignee.name ?? assignee.email).split(/[ @]/)[0]}
                            </span>
                          )}
                          {w.state === "open" || w.state === "human_agent" ? (
                            <span className={cn("shrink-0 text-[10px]", w.state === "human_agent" ? "text-amber-600" : "text-muted-foreground")}>
                              <Clock className="mr-0.5 inline h-3 w-3" />
                              {windowLabel(w)?.split(" ")[0]}
                            </span>
                          ) : null}
                          {t.lastMessage && (
                            <time dateTime={t.lastMessage.at} className="shrink-0 text-xs tabular-nums text-muted-foreground">
                              {when(t.lastMessage.at)}
                            </time>
                          )}
                        </div>
                        {t.lastMessage && (
                          <p className={cn("mt-0.5 truncate text-xs text-muted-foreground", t.lastMessage.deleted && "line-through")}>
                            {t.lastMessage.fromAccount && <span className="font-medium text-foreground/80">You: </span>}
                            {t.lastMessage.text || "(media)"}
                          </p>
                        )}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </section>
      ))}
      {empty && <p className="p-6 text-sm text-muted-foreground">Nothing waiting. New comments show up here within seconds (YouTube's within about 5 minutes; LinkedIn's within 30 minutes and TikTok's within 15 when their webhooks aren't set up). TikTok DMs aren't available through TikTok's API.</p>}
    </div>
  );
}

function OutboxNotice({ item, onRetry }: { item: OutboxItem; onRetry: () => void }) {
  if (item.state === "sent") return null;
  const what = item.kind === "reply" || item.kind === "comment" || item.kind === "dm" || item.kind === "private_reply" ? `"${(item.payload.text ?? "").slice(0, 60)}"` : item.kind;
  return (
    <div className={cn("flex items-start gap-2 rounded-md border px-3 py-2 text-xs", item.state === "pending" ? "border-border text-muted-foreground" : "border-destructive/40 text-destructive")}>
      {item.state === "pending" ? <Loader2 className="mt-0.5 h-3.5 w-3.5 animate-spin" /> : <AlertCircle className="mt-0.5 h-3.5 w-3.5" />}
      <div className="flex-1 min-w-0">
        <p className="truncate">
          {item.state === "pending" ? `Sending ${what}` : `Not sent: ${what}`}
          {item.state === "pending" && item.attempts > 0 && `, retrying ${when(item.nextAttemptAt)}`}
        </p>
        {item.lastError && item.state !== "pending" && <p className="mt-0.5">{item.lastError}</p>}
      </div>
      {item.state === "failed" && (
        <Button variant="ghost" size="sm" className="h-6 px-2" onClick={onRetry}>
          <RotateCcw className="h-3 w-3" />
        </Button>
      )}
    </div>
  );
}

function Message({ m, accountName, members, can, act }: { m: SocialMessage; accountName: string; members: Map<string, TeamMember>; can: (k: SocialActionKind) => boolean; act: (kind: SocialActionKind, extra: Record<string, unknown>) => void }) {
  const ours = m.direction === "outbound";
  // YouTube hides by holding a comment for review, and removes others' comments by rejecting them.
  const youtube = m.provider === "youtube";
  const deleted = m.status === "deleted";
  const by = m.sentBy ? members.get(m.sentBy) : undefined;
  // LinkedIn deletes only the Page's own comments (and names no commenters).
  const linkedin = m.provider === "linkedin";
  const tiktok = m.provider === "tiktok";
  const showDelete = can("delete") && (ours ? deletesOwnOnly(m.provider as SocialPlatform) : canDeleteMessage(m.provider as SocialPlatform, "inbound"));
  return (
    <div className={cn("group flex", ours ? "justify-end" : "justify-start")}>
      <div className={cn("max-w-[80%] rounded-lg px-3 py-2 text-sm", ours ? "bg-primary text-primary-foreground" : "bg-muted text-foreground", (m.hidden || deleted) && "opacity-60")}>
        <div className="mb-0.5 flex items-center gap-2 text-[11px] opacity-80">
          <span className="font-medium">{ours ? accountName : (m.from.name ?? (linkedin ? "LinkedIn member" : tiktok ? "TikTok user" : "Someone"))}</span>
          {ours && by && <span>· {by.name ?? by.email}</span>}
          <time dateTime={m.receivedAt}>{when(m.receivedAt)}</time>
          {m.hidden && <span className="rounded bg-background/40 px-1">{youtube ? "held for review" : "hidden"}</span>}
          {deleted && <span className="rounded bg-background/40 px-1">deleted</span>}
          {m.liked && <Heart className="h-3 w-3 fill-current" aria-label="Liked" />}
        </div>
        <p className={cn("whitespace-pre-wrap break-words", deleted && "line-through")}>{m.body || "(media)"}</p>
        {m.attachments?.length ? (
          <div className="mt-1 flex flex-wrap gap-1">
            {m.attachments.map((a) =>
              a.mimeType.startsWith("image/") ? (
                <img key={a.id} src={`/api/v1/attachments/${encodeURIComponent(a.id)}`} alt={a.filename} className="max-h-40 rounded" />
              ) : (
                <a key={a.id} href={`/api/v1/attachments/${encodeURIComponent(a.id)}`} className="underline">
                  {a.filename}
                </a>
              ),
            )}
          </div>
        ) : null}
        {!deleted && (!ours || showDelete) && (
          <div className="mt-1 hidden gap-1 group-hover:flex group-focus-within:flex">
            {!ours && can("like") && !m.liked && (
              <button type="button" className="rounded p-0.5 hover:bg-background/40" aria-label="Like as the account" onClick={() => act("like", { messageId: m.providerMessageId })}>
                <Heart className="h-3.5 w-3.5" />
              </button>
            )}
            {!ours && can("hide") && (
              <button
                type="button"
                className="rounded p-0.5 hover:bg-background/40"
                aria-label={m.hidden ? (youtube ? "Publish the comment again" : "Show the comment again") : youtube ? "Hold the comment for review" : "Hide the comment"}
                onClick={() => act("hide", { messageId: m.providerMessageId, hidden: !m.hidden })}
              >
                {m.hidden ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
              </button>
            )}
            {showDelete && (
              <button
                type="button"
                className="rounded p-0.5 hover:bg-background/40"
                aria-label={youtube ? "Remove the comment from the video" : linkedin ? "Delete the Page's comment" : tiktok ? "Delete the account's comment" : "Delete the comment"}
                onClick={() => {
                  const ask = youtube
                    ? "Remove this comment from the video? YouTube rejects it; this can't be undone."
                    : linkedin
                      ? "Delete the Page's comment on LinkedIn? This can't be undone."
                      : tiktok
                        ? "Delete the account's comment on TikTok? This can't be undone."
                      : "Delete this comment on the platform? This can't be undone.";
                  if (window.confirm(ask)) act("delete", { messageId: m.providerMessageId });
                }}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** The reply composer: a reply on a comment thread, or a message in a DM (with the window rules). */
function Composer({ teamId, detail, onSent }: { teamId: string; detail: SocialThreadDetail; onSent: () => void }) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [privately, setPrivately] = useState(false);
  const key = useRef(newClientKey());
  const t = detail.thread;
  const window_ = messagingWindow(t.kind, t.lastInboundAt);
  const firstInbound = detail.messages.find((m) => m.direction === "inbound");
  const privateOk = threadActions(detail.actions, t.kind).includes("private_reply") && t.kind === "comment" && canPrivateReply(firstInbound?.receivedAt ?? null, t.privateReplyAt);
  const needsTag = window_.state === "human_agent";
  const blocked = window_.state === "closed" ? "The 7-day reply window is closed; they need to message the account first." : detail.account?.status === "needs_reauth" ? "Reconnect the account in Settings to reply." : null;
  const kind: SocialActionKind = privately ? "private_reply" : t.kind === "dm" ? "dm" : "reply";

  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      const row = await post(api(teamId, `/threads/${encodeURIComponent(t.id)}/actions`), { kind, text: body, clientKey: key.current, ...(needsTag ? { tag: "HUMAN_AGENT" } : {}) });
      if (row.state === "blocked" || row.state === "failed") toast.error(row.lastError ?? "Not sent");
      else {
        setText("");
        setPrivately(false);
        key.current = newClientKey();
      }
      onSent();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't send");
    } finally {
      setSending(false);
    }
  };

  const label = windowLabel(window_);
  return (
    <div className="border-t border-border p-3">
      {label && (
        <p className={cn("mb-2 flex items-center gap-1 text-xs", window_.state === "open" ? "text-muted-foreground" : "text-amber-600")}>
          <Clock className="h-3.5 w-3.5" /> {label}
        </p>
      )}
      {privateOk && (
        <label className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
          <input type="checkbox" checked={privately} onChange={(e) => setPrivately(e.target.checked)} />
          Reply privately (one message to their inbox, within 7 days of the comment)
        </label>
      )}
      {blocked ? (
        <p className="text-sm text-muted-foreground">{blocked}</p>
      ) : (
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            rows={2}
            maxLength={textLimit(t.platform, kind === "dm" || kind === "private_reply" ? kind : "reply")}
            placeholder={privately ? "Private message…" : t.kind === "dm" ? "Message…" : `Reply as ${detail.account?.name ?? "the account"}…`}
            aria-label="Reply"
            className="min-h-[2.5rem] flex-1 resize-y rounded-md border border-input bg-background px-3 py-2 text-sm"
          />
          <Button type="submit" size="sm" disabled={!text.trim() || sending} aria-label="Send">
            {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <SendHorizontal className="h-4 w-4" />}
          </Button>
        </form>
      )}
    </div>
  );
}

function ThreadPane({ teamId, threadId, members }: { teamId: string; threadId: string; members: TeamMember[] }) {
  const queryClient = useQueryClient();
  const byId = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const [note, setNote] = useState("");
  const bottom = useRef<HTMLDivElement>(null);
  const { data: detail, isLoading, isError, error } = useQuery<SocialThreadDetail>({
    queryKey: ["social-thread", teamId, threadId],
    queryFn: () => apiJson(api(teamId, `/threads/${encodeURIComponent(threadId)}`)),
    refetchInterval: POLL_MS,
    retry: retryServerErrors,
    retryDelay,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["social-thread", teamId, threadId] });
    void queryClient.invalidateQueries({ queryKey: ["social-inbox", teamId] });
  };
  const unread = detail?.messages.some((m) => m.status === "unread");
  useEffect(() => {
    if (unread) void post(api(teamId, `/threads/${encodeURIComponent(threadId)}/read`), { read: true }).then(refresh).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unread, teamId, threadId]);
  useEffect(() => bottom.current?.scrollIntoView({ block: "end" }), [detail?.messages.length]);

  if (isLoading) return <div className="flex flex-1 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>;
  if (isError || !detail) return <div className="p-6 text-sm text-destructive">{error instanceof Error ? error.message : "Couldn't load the thread"}</div>;

  const t = detail.thread;
  const can = (k: SocialActionKind) => threadActions(detail.actions, t.kind).includes(k) && ((k !== "hide" && k !== "delete") || detail.role !== "member");
  const act = (kind: SocialActionKind, extra: Record<string, unknown>) =>
    void post(api(teamId, `/threads/${encodeURIComponent(threadId)}/actions`), { kind, ...extra })
      .then((row) => {
        if (row.state === "blocked" || row.state === "failed") toast.error(row.lastError ?? "Not done");
        refresh();
      })
      .catch((e) => toast.error(e instanceof Error ? e.message : "Couldn't do that"));
  const retry = (item: OutboxItem) => act(item.kind, { text: item.payload.text, messageId: item.payload.targetId, hidden: item.payload.hidden, tag: item.payload.tag });
  const seenId = lastSeenId(detail.messages, t.peerReadAt);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <Link to={`/social?team=${encodeURIComponent(teamId)}`} className="md:hidden" aria-label="Back">
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <PlatformBadge platform={t.platform} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{t.authorName ?? "Conversation"}</p>
          {(t.postExcerpt || t.postUrl) && (
            <p className="truncate text-xs text-muted-foreground">
              on{" "}
              {t.postUrl ? (
                <a href={t.postUrl} target="_blank" rel="noreferrer noopener" className="underline">
                  {t.postExcerpt || (t.platform === "youtube" ? "the video" : "the post")}
                </a>
              ) : (
                t.postExcerpt
              )}
            </p>
          )}
        </div>
        <select
          aria-label="Assignee"
          className="h-8 rounded-md border border-input bg-background px-2 text-xs"
          value={detail.assignment?.assigneeId ?? ""}
          onChange={(e) => void post(api(teamId, `/threads/${encodeURIComponent(threadId)}/assign`), { assigneeId: e.target.value || null }).then(refresh).catch((err) => toast.error(err.message))}
        >
          <option value="">Unassigned</option>
          {members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name ?? m.email}
            </option>
          ))}
        </select>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void post(api(teamId, `/threads/${encodeURIComponent(threadId)}/status`), { status: t.status === "done" ? "open" : "done" }).then(refresh)}
        >
          <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
          {t.status === "done" ? "Reopen" : "Done"}
        </Button>
      </header>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
        {detail.messages.map((m) => (
          <Fragment key={m.id}>
            <Message m={m} accountName={detail.account?.name ?? "You"} members={byId} can={can} act={act} />
            {m.id === seenId && <p className="text-right text-[11px] text-muted-foreground">Seen</p>}
          </Fragment>
        ))}
        {detail.outbox.map((item) => (
          <OutboxNotice key={item.id} item={item} onRetry={() => retry(item)} />
        ))}
        {detail.notes.length > 0 && (
          <div className="space-y-1 rounded-md border border-amber-300/60 bg-amber-50 p-2 text-xs dark:bg-amber-950/30">
            {detail.notes.map((n) => (
              <p key={n.id}>
                <StickyNote className="mr-1 inline h-3 w-3" />
                <span className="font-medium">{n.authorId ? (byId.get(n.authorId)?.name ?? byId.get(n.authorId)?.email ?? "Someone") : "Someone"}:</span> {n.body}{" "}
                <span className="text-muted-foreground">{when(n.at)}</span>
              </p>
            ))}
          </div>
        )}
        <div ref={bottom} />
      </div>
      <form
        className="flex gap-2 border-t border-border px-3 pt-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!note.trim()) return;
          void post(api(teamId, `/threads/${encodeURIComponent(threadId)}/notes`), { text: note })
            .then(() => {
              setNote("");
              refresh();
            })
            .catch((err) => toast.error(err.message));
        }}
      >
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Internal note (only the team sees it)" aria-label="Internal note" className="h-8 flex-1 rounded-md border border-input bg-background px-2 text-xs" />
        <Button type="submit" variant="ghost" size="sm" disabled={!note.trim()}>
          <StickyNote className="h-3.5 w-3.5" />
        </Button>
      </form>
      <Composer teamId={teamId} detail={detail} onSent={refresh} />
    </div>
  );
}

/** The social inbox: a team's comments and messages, grouped by account, then post, then thread. */
export default function Social() {
  const [params, setParams] = useSearchParams();
  const { data: teamsData, isLoading } = useTeams();
  const teams = teamsData?.teams ?? [];
  const teamId = params.get("team") ?? teams[0]?.id;
  const threadId = params.get("thread") ?? undefined;
  const [status, setStatus] = useState<"open" | "done">("open");

  const { data: inbox } = useQuery<SocialInbox>({
    queryKey: ["social-inbox", teamId, status],
    queryFn: () => apiJson(api(teamId!, `/inbox?status=${status}`)),
    enabled: !!teamId,
    refetchInterval: POLL_MS,
    retry: retryServerErrors,
    retryDelay,
  });
  const { data: members } = useQuery<TeamMember[]>({
    queryKey: ["social-members", teamId],
    queryFn: () => apiJson(api(teamId!, "/members")),
    enabled: !!teamId,
  });
  const memberMap = useMemo(() => new Map((members ?? []).map((m) => [m.id, m])), [members]);

  if (isLoading) return <div className="flex h-full items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>;
  if (!teams.length) {
    return (
      <div className="mx-auto max-w-md p-8 text-center text-sm text-muted-foreground">
        <p className="mb-2 text-foreground">No team inbox yet.</p>
        <p>
          A group's owner can make one in{" "}
          <Link to="/settings#social-accounts" className="underline">
            Settings → Social accounts
          </Link>
          , then connect the team's Facebook Page.
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0">
      <aside className={cn("flex w-full min-h-0 flex-col border-r border-border md:w-96", threadId && "hidden md:flex")}>
        <div className="flex items-center gap-2 border-b border-border px-4 py-3">
          {teams.length > 1 ? (
            <select aria-label="Team inbox" className="h-8 flex-1 rounded-md border border-input bg-background px-2 text-sm" value={teamId} onChange={(e) => setParams({ team: e.target.value })}>
              {teams.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          ) : (
            <h1 className="flex-1 truncate text-sm font-semibold">{teams[0]!.name}</h1>
          )}
          <div className="flex rounded-md border border-border text-xs" role="group" aria-label="Show">
            {(["open", "done"] as const).map((s) => (
              <button key={s} type="button" aria-pressed={status === s} className={cn("px-2 py-1 capitalize", status === s && "bg-accent")} onClick={() => setStatus(s)}>
                {s}
              </button>
            ))}
          </div>
          <Link to="/settings#social-accounts" aria-label="Social accounts settings" className="text-muted-foreground hover:text-foreground">
            <SettingsIcon className="h-4 w-4" />
          </Link>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{inbox ? <Inbox teamId={teamId!} inbox={inbox} activeId={threadId} members={memberMap} /> : <Loader2 className="m-6 h-4 w-4 animate-spin text-muted-foreground" />}</div>
      </aside>
      <main className={cn("min-h-0 flex-1 flex-col", threadId ? "flex" : "hidden md:flex")}>
        {threadId && teamId ? (
          <ThreadPane key={threadId} teamId={teamId} threadId={threadId} members={members ?? []} />
        ) : (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            <Badge variant="secondary">Pick a thread</Badge>
          </div>
        )}
      </main>
    </div>
  );
}
