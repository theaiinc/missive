import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Clock, FileText, Folder as FolderIcon, Hash, Search, Sparkles, Tag, User, Calendar, X } from "lucide-react";
import { apiJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  foundSuggestions,
  lookupTerm,
  mergeSuggestions,
  suggestSearches,
  type FoundSuggestions,
  type SuggestContext,
  type Suggestion,
} from "@/lib/searchSuggest";

/** The suggestions for what's typed: what the mail has for it (asked as you type), recent searches, operators. */
export function useSearchSuggestions(input: string, enabled: boolean, ctx: SuggestContext): { items: Suggestion[]; loading: boolean } {
  // Ask the server once typing pauses, not on every key.
  const [term, setTerm] = useState(() => lookupTerm(input)?.term ?? "");
  useEffect(() => {
    const next = lookupTerm(input)?.term ?? "";
    const t = setTimeout(() => setTerm(next), 150);
    return () => clearTimeout(t);
  }, [input]);
  const { data, isFetching } = useQuery({
    queryKey: ["search-suggest", term.toLowerCase()],
    queryFn: () => apiJson<FoundSuggestions>(`/api/v1/search/suggest?q=${encodeURIComponent(term)}`),
    enabled: enabled && term.length >= 2,
    staleTime: 60_000,
    placeholderData: (previous) => previous,
  });
  const items = useMemo(() => {
    const current = lookupTerm(input)?.term ?? "";
    // Results for older letters ("ma" while "mai" is asked) still show if they fit.
    const fits = data && current.toLowerCase().startsWith(term.toLowerCase()) ? data : undefined;
    const found = fits ? foundSuggestions(input, filterFound(fits, current)) : [];
    return mergeSuggestions(input, found, suggestSearches(input, ctx));
  }, [input, data, term, ctx]);
  return { items, loading: isFetching };
}

/** Keeps only what still contains the letters typed since the answer came. */
function filterFound(f: FoundSuggestions, typed: string): FoundSuggestions {
  const q = typed.toLowerCase();
  const has = (...v: (string | undefined)[]) => v.some((x) => x?.toLowerCase().includes(q));
  return {
    people: f.people.filter((p) => has(p.name, p.address)),
    subjects: f.subjects.filter((s) => has(s.subject)),
    files: f.files.filter((x) => has(x.name)),
    categories: f.categories.filter((c) => has(c.name)),
  };
}

const ICONS: Record<Suggestion["kind"], typeof Search> = {
  recent: Clock,
  smart: Sparkles,
  operator: Hash,
  person: User,
  category: Tag,
  folder: FolderIcon,
  file: FileText,
  date: Calendar,
  text: Search,
};

export function SearchSuggestionList({
  id,
  items,
  active,
  onPick,
  onHover,
  onForget,
}: {
  id: string;
  items: Suggestion[];
  active: number;
  onPick: (s: Suggestion) => void;
  onHover: (i: number) => void;
  onForget: (query: string) => void;
}) {
  if (!items.length) return null;
  return (
    <ul
      id={id}
      role="listbox"
      aria-label="Search suggestions"
      className="absolute left-0 right-0 sm:right-auto sm:min-w-[26rem] top-full z-30 mt-1 max-h-80 overflow-y-auto rounded-lg border border-border bg-popover py-1 text-popover-foreground shadow-lg"
    >
      {items.map((s, i) => {
        const Icon = ICONS[s.kind];
        return (
          <li
            key={`${s.kind}:${s.query}`}
            id={`${id}-${i}`}
            role="option"
            aria-selected={i === active}
            // Keep focus in the box: a click would blur it first.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(s)}
            onMouseEnter={() => onHover(i)}
            className={cn("group flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm", i === active && "bg-accent")}
          >
            <Icon className={cn("h-3.5 w-3.5 shrink-0", s.kind === "smart" ? "text-purple-500" : "text-muted-foreground")} />
            <span className="min-w-0 flex-1 truncate">{s.label}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{s.hint}</span>
            {s.kind === "recent" && (
              <button
                type="button"
                aria-label={`Remove ${s.query} from recent searches`}
                className="shrink-0 rounded p-0.5 text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100 focus:opacity-100"
                onClick={(e) => {
                  e.stopPropagation();
                  onForget(s.query);
                }}
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
