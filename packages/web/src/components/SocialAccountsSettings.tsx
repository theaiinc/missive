import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { groupAccounts, quotaLabel, webhookLabel, when, type SocialAccount } from "@/lib/social";
import { PlatformBadge, useTeams } from "@/pages/Social";

const post = (url: string, body: unknown) => apiJson<any>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** What each sign-in's picker lists and where it sends the choice. */
const PICKERS = {
  meta: { path: "meta", list: "pages", ids: "pageIds", noun: ["Page", "Pages"], provider: "Facebook", after: "Recent comments are coming in." },
  youtube: { path: "youtube", list: "channels", ids: "channelIds", noun: ["channel", "channels"], provider: "Google", after: "Comments from the last 14 days come in over the next few minutes." },
  linkedin: { path: "linkedin", list: "organizations", ids: "organizationIds", noun: ["Page", "Pages"], provider: "LinkedIn", after: "Comments from the last 14 days come in over the next few minutes." },
  tiktok: { path: "tiktok", list: "accounts", ids: "accountIds", noun: ["account", "accounts"], provider: "TikTok", after: "Comments from the last 14 days come in over the next few minutes." },
} as const;

/** After Facebook's or Google's sign-in: pick which of the shared Pages or channels join the team inbox. */
function PagePicker({ state, kind = "meta", onDone }: { state: string; kind?: keyof typeof PICKERS; onDone: () => void }) {
  const cfg = PICKERS[kind];
  const { data, isError } = useQuery<{ teamId: string; items: { id: string; name: string }[] }>({
    queryKey: ["social-pending", kind, state],
    queryFn: async () => {
      const res = await apiJson<Record<string, any>>(`/api/v1/social/${cfg.path}/pending/${encodeURIComponent(state)}`);
      return { teamId: res.teamId, items: res[cfg.list] ?? [] };
    },
    retry: false,
  });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  useEffect(() => setPicked(new Set(data?.items.map((p) => p.id))), [data]);
  if (isError) return <p className="text-xs text-destructive">That {cfg.provider} sign-in expired. Connect again.</p>;
  if (!data) return <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />;
  return (
    <div className="space-y-2 rounded-md border border-border p-3">
      <p className="text-sm font-medium">Which {cfg.noun[1]} should this team answer?</p>
      {data.items.map((p) => (
        <label key={p.id} className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={picked.has(p.id)}
            onChange={(e) => {
              const next = new Set(picked);
              if (e.target.checked) next.add(p.id);
              else next.delete(p.id);
              setPicked(next);
            }}
          />
          {p.name}
        </label>
      ))}
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={!picked.size || busy}
          onClick={() => {
            setBusy(true);
            void post(`/api/v1/social/${cfg.path}/pending/${encodeURIComponent(state)}`, { [cfg.ids]: [...picked] })
              .then((rows: unknown[]) => toast.success(`Connected ${rows.length} ${rows.length === 1 ? cfg.noun[0] : cfg.noun[1]}. ${cfg.after}`))
              .catch((e) => toast.error(e instanceof Error ? e.message : "Couldn't connect"))
              .finally(() => {
                setBusy(false);
                onDone();
              });
          }}
        >
          {busy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}Connect
        </Button>
        <Button size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function TeamAccounts({ teamId, canModerate }: { teamId: string; canModerate: boolean }) {
  const queryClient = useQueryClient();
  const { data: accounts } = useQuery<SocialAccount[]>({
    queryKey: ["social-accounts", teamId],
    queryFn: () => apiJson(`/api/v1/social/teams/${encodeURIComponent(teamId)}/accounts`),
  });
  const [connecting, setConnecting] = useState<keyof typeof PICKERS | null>(null);
  const connect = (kind: keyof typeof PICKERS, provider: string) => {
    setConnecting(kind);
    void post(`/api/v1/social/teams/${encodeURIComponent(teamId)}/${kind}/authorize`, {})
      .then(({ url }: { url: string }) => window.location.assign(url))
      .catch((e) => {
        toast.error(e instanceof Error ? e.message : `Couldn't start ${provider} sign-in`);
        setConnecting(null);
      });
  };
  return (
    <div className="space-y-2">
      {accounts?.length ? (
        <ul className="divide-y divide-border rounded-md border border-border">
          {groupAccounts(accounts).map(({ account: a, under }) => {
            const quota = quotaLabel(a);
            const webhook = webhookLabel(a);
            return (
              <li key={a.id} className={cn("flex items-center gap-2 px-3 py-2 text-sm", under && "pl-8")}>
                <PlatformBadge platform={a.platform} />
                <span className="min-w-0 flex-1 truncate">
                  {a.name}
                  {under && <span className="text-xs text-muted-foreground"> · linked to {under.name}</span>}
                  {quota && (
                    <span className="mt-1 flex items-center gap-2 text-xs text-muted-foreground" title="YouTube Data API units used today (the day resets at midnight Pacific time). Polling stops 1,000 units short so replies can still go.">
                      <span className="h-1.5 w-24 overflow-hidden rounded bg-muted" role="meter" aria-label="YouTube quota used today" aria-valuemin={0} aria-valuemax={a.state.quotaLimit} aria-valuenow={a.state.quotaUsed ?? 0}>
                        <span className={cn("block h-full", quota.exhausted ? "bg-destructive" : quota.ratio > 0.8 ? "bg-amber-500" : "bg-primary")} style={{ width: `${Math.round(quota.ratio * 100)}%` }} />
                      </span>
                      <span className={cn(quota.exhausted && "text-destructive")}>{quota.text}</span>
                    </span>
                  )}
                  {webhook && (
                    <span
                      className={cn("mt-1 block text-xs", webhook.warn ? "text-destructive" : "text-muted-foreground")}
                      title={
                        a.platform === "tiktok"
                          ? "TikTok sends new comments on the account's videos to Missive through the app's comment webhook; Missive also checks every 15 minutes in case one is missed. TikTok ends the sign-in after a year."
                          : "LinkedIn sends the Page's comments to Missive while this subscription lasts. Missive renews it before it ends; it can't outlast the admin's sign-in, which LinkedIn ends after a year."
                      }
                    >
                      {webhook.text}
                    </span>
                  )}
                </span>
                {a.status === "needs_reauth" ? (
                  <span className="flex items-center gap-1 text-xs text-destructive" title={a.lastError ?? undefined}>
                    <AlertTriangle className="h-3.5 w-3.5" /> Reconnect
                  </span>
                ) : (
                  a.cursorAt && <span className="text-xs text-muted-foreground">checked {when(a.cursorAt)}</span>
                )}
                {canModerate && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Disconnect ${a.name}`}
                    onClick={() => {
                      if (!window.confirm(`Disconnect ${a.name}? Its conversations stay in the inbox.`)) return;
                      void apiJson(`/api/v1/social/teams/${encodeURIComponent(teamId)}/accounts/${encodeURIComponent(a.id)}`, { method: "DELETE" })
                        .then(() => queryClient.invalidateQueries({ queryKey: ["social-accounts", teamId] }))
                        .catch((e) => toast.error(e instanceof Error ? e.message : "Couldn't disconnect"));
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">No accounts connected yet.</p>
      )}
      {canModerate && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={!!connecting} onClick={() => connect("meta", "Facebook")}>
            {connecting === "meta" ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Plus className="mr-1 h-3.5 w-3.5" />}
            Connect a Facebook Page
          </Button>
          <Button variant="outline" size="sm" disabled={!!connecting} onClick={() => connect("youtube", "Google")}>
            {connecting === "youtube" ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Plus className="mr-1 h-3.5 w-3.5" />}
            Connect a YouTube channel
          </Button>
          <Button variant="outline" size="sm" disabled={!!connecting} onClick={() => connect("linkedin", "LinkedIn")}>
            {connecting === "linkedin" ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Plus className="mr-1 h-3.5 w-3.5" />}
            Connect a LinkedIn Page
          </Button>
          <Button variant="outline" size="sm" disabled={!!connecting} onClick={() => connect("tiktok", "TikTok")}>
            {connecting === "tiktok" ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Plus className="mr-1 h-3.5 w-3.5" />}
            Connect a TikTok account
          </Button>
        </div>
      )}
      {canModerate && (
        <p className="text-xs text-muted-foreground">
          A Page joins for its comments and its Messenger messages, if you allow messaging when Facebook asks. If Instagram is enabled on this server, the Instagram professional account linked to the Page joins too, for its comments and DMs. A YouTube channel joins for its videos' comments, checked every 5 minutes within YouTube's daily quota. A LinkedIn Page joins for its posts' comments; connect it as one of the Page's admins (LinkedIn asks again after a year). A TikTok business account joins for its videos' comments only: TikTok's messaging API is a gated beta, so TikTok DMs stay in the TikTok app (TikTok asks again after a year).
        </p>
      )}
      {!canModerate && <p className="text-xs text-muted-foreground">Only the group's owner and moderators connect accounts.</p>}
    </div>
  );
}

/** Settings → Social accounts: team inboxes and the Pages and channels connected to them. */
export function SocialAccountsSettings() {
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const { data } = useTeams();
  const [groupId, setGroupId] = useState("");
  const [name, setName] = useState("");
  const pick = params.get("social_pick");
  const youtubePick = params.get("youtube_pick");
  const linkedinPick = params.get("linkedin_pick");
  const tiktokPick = params.get("tiktok_pick");
  const error = params.get("social_error");

  useEffect(() => {
    if (!error) return;
    toast.error(error);
    const next = new URLSearchParams(params);
    next.delete("social_error");
    setParams(next, { replace: true });
  }, [error, params, setParams]);

  const clearPick = () => {
    const next = new URLSearchParams(params);
    next.delete("social_pick");
    next.delete("youtube_pick");
    next.delete("linkedin_pick");
    next.delete("tiktok_pick");
    setParams(next, { replace: true });
    void queryClient.invalidateQueries({ queryKey: ["social-accounts"] });
  };

  return (
    <section id="social-accounts" className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Social accounts</h2>
        <p className="text-sm text-muted-foreground">
          A team inbox shares comments and messages from the group's social accounts with everyone in the group. Members reply and take notes; the owner and moderators also hide and delete.
        </p>
      </div>
      {pick && <PagePicker state={pick} onDone={clearPick} />}
      {youtubePick && <PagePicker state={youtubePick} kind="youtube" onDone={clearPick} />}
      {linkedinPick && <PagePicker state={linkedinPick} kind="linkedin" onDone={clearPick} />}
      {tiktokPick && <PagePicker state={tiktokPick} kind="tiktok" onDone={clearPick} />}
      {data?.teams.map((t) => (
        <div key={t.id} className="space-y-2">
          <p className="text-sm font-medium">
            {t.name} <span className="font-normal text-muted-foreground">· {t.groupName}</span>
          </p>
          <TeamAccounts teamId={t.id} canModerate={t.role !== "member"} />
        </div>
      ))}
      {!!data?.groupsWithoutInbox.length && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const group = groupId || data.groupsWithoutInbox[0]!.id;
            void post("/api/v1/social/teams", { groupId: group, name: name.trim() || data.groupsWithoutInbox.find((g) => g.id === group)?.name })
              .then(() => {
                setName("");
                void queryClient.invalidateQueries({ queryKey: ["social-teams"] });
              })
              .catch((err) => toast.error(err instanceof Error ? err.message : "Couldn't make the team inbox"));
          }}
        >
          <select aria-label="Group" className="h-9 rounded-md border border-input bg-background px-2 text-sm" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
            {data.groupsWithoutInbox.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Team inbox name" aria-label="Team inbox name" className="h-9 w-48" />
          <Button type="submit" size="sm" variant="outline">
            <Plus className="mr-1 h-3.5 w-3.5" /> Make a team inbox
          </Button>
        </form>
      )}
      {data && !data.teams.length && !data.groupsWithoutInbox.length && (
        <p className="text-xs text-muted-foreground">Team inboxes belong to a group you own. Make a group first, then come back here.</p>
      )}
    </section>
  );
}
