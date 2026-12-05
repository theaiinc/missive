import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { groupAccounts, when, type SocialAccount } from "@/lib/social";
import { PlatformBadge, useTeams } from "@/pages/Social";

const post = (url: string, body: unknown) => apiJson<any>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** After Facebook's sign-in: pick which of the shared Pages join the team inbox. */
function PagePicker({ state, onDone }: { state: string; onDone: () => void }) {
  const { data, isError } = useQuery<{ teamId: string; pages: { id: string; name: string }[] }>({
    queryKey: ["social-pending", state],
    queryFn: () => apiJson(`/api/v1/social/meta/pending/${encodeURIComponent(state)}`),
    retry: false,
  });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  useEffect(() => setPicked(new Set(data?.pages.map((p) => p.id))), [data]);
  if (isError) return <p className="text-xs text-destructive">That Facebook sign-in expired. Connect again.</p>;
  if (!data) return <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />;
  return (
    <div className="space-y-2 rounded-md border border-border p-3">
      <p className="text-sm font-medium">Which Pages should this team answer?</p>
      {data.pages.map((p) => (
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
            void post(`/api/v1/social/meta/pending/${encodeURIComponent(state)}`, { pageIds: [...picked] })
              .then((rows: unknown[]) => toast.success(`Connected ${rows.length} Page${rows.length === 1 ? "" : "s"}. Recent comments are coming in.`))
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
  const [connecting, setConnecting] = useState(false);
  return (
    <div className="space-y-2">
      {accounts?.length ? (
        <ul className="divide-y divide-border rounded-md border border-border">
          {groupAccounts(accounts).map(({ account: a, under }) => (
            <li key={a.id} className={cn("flex items-center gap-2 px-3 py-2 text-sm", under && "pl-8")}>
              <PlatformBadge platform={a.platform} />
              <span className="min-w-0 flex-1 truncate">
                {a.name}
                {under && <span className="text-xs text-muted-foreground"> · linked to {under.name}</span>}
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
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">No accounts connected yet.</p>
      )}
      {canModerate && (
        <Button
          variant="outline"
          size="sm"
          disabled={connecting}
          onClick={() => {
            setConnecting(true);
            void post(`/api/v1/social/teams/${encodeURIComponent(teamId)}/meta/authorize`, {})
              .then(({ url }: { url: string }) => window.location.assign(url))
              .catch((e) => {
                toast.error(e instanceof Error ? e.message : "Couldn't start Facebook sign-in");
                setConnecting(false);
              });
          }}
        >
          {connecting ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Plus className="mr-1 h-3.5 w-3.5" />}
          Connect a Facebook Page
        </Button>
      )}
      {canModerate && <p className="text-xs text-muted-foreground">A Page joins for its comments and its Messenger messages, if you allow messaging when Facebook asks. If Instagram is enabled on this server, the Instagram professional account linked to the Page joins too, for its comments and DMs.</p>}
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
