import { useState, useRef, useEffect, useLayoutEffect, useCallback } from "react";
import { MessageCircle, X, Send, Bot, User, Download, Loader2, Check, XCircle, Sparkles, Paperclip, FileText, AlertCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { chatEnter } from "@/lib/keys";
import { useChat } from "@/hooks/useChat";
import { ACCEPT, MAX_FILES, useChatFiles } from "@/hooks/useChatFiles";

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  /** Names of the files that went with a question. */
  files?: string[];
  ruleProposal?: RuleProposal;
  isClarification?: boolean;
  /** Files the assistant made, to download. */
  downloads?: { url: string; name: string }[];
  /** A rule just created: offer to run the rules on mail already here (never done without asking). */
  applyExisting?: "offer" | "running" | "done";
}

interface RuleProposal {
  name: string;
  description: string;
  conditions: { field: string; operator: string; value: string }[];
  actions: { type: string; params?: Record<string, string> }[];
  needsClarification: boolean;
  clarification?: string;
}

import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

/** Text from the model or a person. Pictures stay out: loading one could carry what a file or mail says to its address. */
function Answer({ children }: { children: string }) {
  return <Markdown disallowedElements={["img"]}>{children}</Markdown>;
}

function RuleCard({
  proposal,
  onApprove,
  onReject,
}: {
  proposal: RuleProposal;
  onApprove: () => void;
  onReject: () => void;
}) {
  return (
    <div className="border border-primary/30 rounded-xl p-3 bg-primary/5 space-y-2.5">
      <div className="flex items-center gap-1.5">
        <Sparkles className="w-4 h-4 text-primary" />
        <span className="text-xs font-semibold text-foreground">
          {proposal.name}
        </span>
      </div>
      <p className="text-xs text-muted-foreground leading-relaxed">
        {proposal.description}
      </p>

      {/* Conditions */}
      <div className="space-y-1">
        <span className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">Conditions</span>
        {proposal.conditions.map((c, i) => (
          <div key={i} className="flex items-center gap-1.5 text-xs text-foreground bg-background/50 rounded px-2 py-1">
            <span className="text-muted-foreground font-mono text-[10px]">{c.field}</span>
            <span className="text-muted-foreground">{c.operator}</span>
            <span className="font-medium truncate">{c.value}</span>
          </div>
        ))}
      </div>

      {/* Actions */}
      <div className="space-y-1">
        <span className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">Actions</span>
        {proposal.actions.map((a, i) => (
          <div key={i} className="flex items-center gap-1.5 text-xs text-foreground bg-background/50 rounded px-2 py-1">
            <span className="text-primary font-mono text-[10px] capitalize">{a.type.replace(/_/g, " ")}</span>
            {a.params && Object.entries(a.params).map(([k, v]) => (
              <span key={k} className="text-muted-foreground">
                {k}: <span className="font-medium">{v}</span>
              </span>
            ))}
          </div>
        ))}
      </div>

      {/* Approve / Reject */}
      <div className="flex items-center gap-2 pt-1">
        <button
          onClick={onApprove}
          className="flex-1 flex items-center justify-center gap-1.5 text-xs font-medium rounded-lg bg-primary text-primary-foreground py-1.5 hover:bg-primary/90 transition-colors"
        >
          <Check className="w-3.5 h-3.5" />
          Approve
        </button>
        <button
          onClick={onReject}
          className="flex-1 flex items-center justify-center gap-1.5 text-xs font-medium rounded-lg bg-muted text-muted-foreground py-1.5 hover:text-foreground transition-colors"
        >
          <XCircle className="w-3.5 h-3.5" />
          Reject
        </button>
      </div>
    </div>
  );
}

export function ChatWidget() {
  const { open, openChat, closeChat, systemMessages, unreadSystemCount } = useChat();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [streamContent, setStreamContent] = useState("");
  const [rulePending, setRulePending] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const { files, add: addFiles, remove: removeFile, clear: clearFiles, reading, ready } = useChatFiles();
  const busy = streaming || rulePending;

  // Auto-scroll to bottom
  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages, streamContent]);

  // Focus input when opened
  useEffect(() => {
    if (open) {
      setTimeout(() => inputRef.current?.focus(), 100);
    }
  }, [open]);

  /** Send a message, first checking if it's a rule-creation request */
  const send = useCallback(async () => {
    const text = input.trim();
    if (!text || busy || reading) return;

    setInput("");
    setMessages((prev) => [...prev, { role: "user", content: text, files: ready.map((f) => f.name) }]);
    // The files went with this question: the box is empty again, as in any chat.
    if (files.length) clearFiles();

    // Try the rule-proposal endpoint first; a question about files isn't a rule
    if (!ready.length) {
      setRulePending(true);
      try {
        const ruleRes = await fetch("/api/v1/chat/rule-proposal", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: text }),
        });

        if (ruleRes.ok) {
          const ruleData = await ruleRes.json();
          const proposal: RuleProposal | null = ruleData.proposal;

          if (proposal) {
            if (proposal.needsClarification) {
              // AI needs more info — show as a chat message
              setMessages((prev) => [
                ...prev,
                {
                  role: "assistant",
                  content: proposal.clarification ?? "Could you clarify?",
                  isClarification: true,
                },
              ]);
            } else {
              // Show the rule proposal with approve/reject
              setMessages((prev) => [
                ...prev,
                {
                  role: "assistant",
                  content: ruleData.message ?? "I suggest this rule:",
                  ruleProposal: proposal,
                },
              ]);
            }
            setRulePending(false);
            return;
          }
        }
      } catch {
        // Rule proposal failed — fall through to normal chat
      }
      setRulePending(false);
    }

    // Normal streaming chat
    const controller = new AbortController();
    abortRef.current = controller;
    setStreaming(true);
    setStreamContent("");

    const safetyTimer = setTimeout(() => controller.abort(), 120_000);

    try {
      const res = await fetch("/api/v1/chat/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text, ...(ready.length ? { files: ready.map(({ name, text, table }) => ({ name, text, ...(table ? { table } : {}) })) } : {}) }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: "Request failed" }));
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: err.error ?? err.message ?? "Something went wrong. Try again in a moment.",
          },
        ]);
        setStreaming(false);
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) {
        setMessages((prev) => [
          ...prev,
          { role: "assistant", content: "No response from server." },
        ]);
        setStreaming(false);
        return;
      }

      const decoder = new TextDecoder();
      let fullContent = "";
      let toolCleanedContent: string | null = null;
      let toolResults: any[] = [];

      // An event can arrive split over two reads: keep the unfinished line for the next one.
      let pending = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        pending += decoder.decode(value, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data: ")) continue;
          const json = trimmed.slice(6);
          try {
            const parsed = JSON.parse(json);
            if (parsed.done) break;
            if (parsed.content) {
              fullContent += parsed.content;
              setStreamContent(fullContent);
            }
            if (typeof parsed.toolCleaned === "string") {
              // Backend cleaned out tool call lines — use this instead
              toolCleanedContent = parsed.toolCleaned;
              setStreamContent(toolCleanedContent ?? "");
            }
            if (parsed.toolResult) {
              toolResults.push(parsed.toolResult);
            }
            if (parsed.error) {
              fullContent += `\n\n⚠️ ${parsed.error}`;
              setStreamContent(fullContent);
            }
          } catch {
            // ignore
          }
        }
      }

      // Use cleaned content if available, otherwise full streamed content
      const finalContent = toolCleanedContent ?? fullContent;

      // Append tool result messages
      let finalDisplay = finalContent;
      for (const tr of toolResults) {
        finalDisplay += `${finalDisplay ? "\n\n" : ""}${tr.success ? "✅" : "❌"} ${tr.message}`;
      }

      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: finalDisplay,
          downloads: toolResults.map((tr) => tr.data?.download).filter((d) => typeof d?.url === "string" && d.url.startsWith("/api/v1/export/")),
        },
      ]);
      setStreamContent("");
    } catch (err: any) {
      if (err?.name !== "AbortError") {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: "Network error. Make sure the backend is running.",
          },
        ]);
      } else {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content:
              "Request timed out. The model may be busy. Try again in a moment.",
          },
        ]);
      }
    } finally {
      clearTimeout(safetyTimer);
      setStreaming(false);
      abortRef.current = null;
    }
  }, [input, busy, reading, ready, files.length, clearFiles]);

  /** Runs the rules on mail already in the mailbox, once the person asks. */
  const applyToExisting = useCallback(async (index: number) => {
    const mark = (state: ChatMessage["applyExisting"], note?: string) =>
      setMessages((prev) => prev.map((m, i) => (i === index ? { ...m, applyExisting: state, ...(note ? { content: `${m.content}\n\n${note}` } : {}) } : m)));
    mark("running");
    const res = await fetch("/api/v1/rules/evaluate-all", { method: "POST" }).catch(() => null);
    const body = res?.ok ? await res.json().catch(() => null) : null;
    mark(res?.ok ? "done" : "offer", res?.ok ? `Your rules ran on ${body?.total ?? "your"} existing messages; ${body?.applied ?? 0} changed.` : "That didn't work. Try again in a moment.");
  }, []);

  /** Approve a rule proposal: create the rule, for new mail. */
  const approveRule = useCallback(async (proposal: RuleProposal) => {
    try {
      const res = await fetch("/api/v1/rules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: proposal.name,
          description: proposal.description,
          conditions: proposal.conditions,
          actions: proposal.actions,
          enabled: true,
        }),
      });

      if (!res.ok) {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: "Failed to create the rule. Please try again.",
          },
        ]);
        return;
      }

      const rule = await res.json();

      // New mail only: running it on the mail already here changes that mail, so it waits for the button below.
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: `✅ Rule **"${rule.name}"** is on. It runs on new messages. You can turn it off or change it on the Rules page.`,
          applyExisting: "offer",
        },
      ]);
    } catch {
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: "Network error while creating the rule. Please try again.",
        },
      ]);
    }
  }, []);

  /** Reject a rule proposal */
  const rejectRule = useCallback((proposal: RuleProposal) => {
    setMessages((prev) => [
      ...prev,
      {
        role: "assistant",
        content: `Rule **"${proposal.name}"** was rejected. Let me know if you'd like to adjust it or create something different.`,
      },
    ]);
  }, []);

  // Enter sends; Shift+Enter starts a new line (lib/keys.ts).
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (chatEnter(e) === "send") {
      e.preventDefault();
      send();
    }
  };

  // The box grows with what you write, up to about eight lines, then scrolls.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 176)}px`;
  }, [input]);

  return (
    <>
      {/* Toggle button */}
      <button
        onClick={() => open ? closeChat() : openChat()}
        className={cn(
          "fixed bottom-5 right-5 z-50 w-12 h-12 rounded-full shadow-lg flex items-center justify-center transition-all duration-200",
          open
            ? "bg-muted-foreground hover:bg-foreground scale-90"
            : "bg-primary hover:bg-primary/90 scale-100",
          !open && unreadSystemCount > 0 && "animate-pulse"
        )}
      >
        {open ? (
          <X className="w-5 h-5 text-background" />
        ) : (
          <MessageCircle className="w-5 h-5 text-primary-foreground" />
        )}
        {!open && unreadSystemCount > 0 && (
          <span className="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-destructive text-destructive-foreground text-[10px] font-bold flex items-center justify-center animate-bounce">
            {unreadSystemCount > 9 ? "9+" : unreadSystemCount}
          </span>
        )}
      </button>

      {/* Chat panel */}
      {open && (
        <div className="fixed bottom-20 inset-x-3 sm:inset-x-auto sm:right-5 z-50 sm:w-[360px] h-[min(520px,calc(100dvh-7rem))] rounded-xl border border-border shadow-2xl bg-card flex flex-col overflow-hidden animate-in slide-in-from-bottom-5 fade-in duration-200">
          {/* Header */}
          <div className="flex items-center gap-2.5 px-4 py-3 border-b border-border bg-primary/5">
            <div className="w-7 h-7 rounded-full bg-primary flex items-center justify-center">
              <Bot className="w-4 h-4 text-primary-foreground" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                Missive AI
              </h3>
              <p className="text-[11px] text-muted-foreground">
                Ask about your communications
              </p>
            </div>
          </div>

          {/* Messages */}
          <div
            ref={listRef}
            className="flex-1 overflow-y-auto px-4 py-3 space-y-3"
          >
            {messages.length === 0 && !streaming && !rulePending && systemMessages.length === 0 && (
              <div className="flex flex-col items-center justify-center h-full text-muted-foreground">
                <Bot className="w-8 h-8 mb-2 opacity-40" />
                <p className="text-sm text-center max-w-[200px]">
                  Ask me anything about your inbox, or try saying "create a rule to organize emails from..."
                </p>
              </div>
            )}

            {/* System event messages — cap at 20 most recent */}
            {systemMessages.slice(-20).map((msg, i) => {
              const isMerged = msg.count && msg.count > 1;
              return (
                <div key={`sys-${i}`} className="flex gap-2.5 justify-start opacity-80">
                  <div className="w-6 h-6 rounded-full bg-primary/60 flex items-center justify-center flex-shrink-0 mt-0.5">
                    <Bot className="w-3.5 h-3.5 text-primary-foreground" />
                  </div>
                  <div className="max-w-[80%] rounded-2xl rounded-tl-sm px-3.5 py-2 bg-primary/5 border border-primary/10 text-foreground text-xs leading-relaxed relative">
                    <Markdown>{msg.content}</Markdown>
                    {isMerged && (
                      <span className="absolute -top-2 -right-2 min-w-[18px] h-[18px] rounded-full bg-primary flex items-center justify-center text-[10px] font-bold text-primary-foreground px-1">
                        {msg.count === 10 ? "9+" : msg.count}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}

            {messages.map((msg, i) => (
              <div key={i} className="space-y-2">
                <div
                  className={cn(
                    "flex gap-2.5",
                    msg.role === "user" ? "justify-end" : "justify-start"
                  )}
                >
                  {msg.role === "assistant" && (
                    <div className="w-6 h-6 rounded-full bg-primary flex items-center justify-center flex-shrink-0 mt-0.5">
                      <Bot className="w-3.5 h-3.5 text-primary-foreground" />
                    </div>
                  )}
                  <div
                    className={cn(
                      "max-w-[80%] rounded-2xl px-3.5 py-2 text-sm leading-relaxed",
                      msg.role === "user"
                        ? "bg-primary text-primary-foreground rounded-tr-sm whitespace-pre-wrap break-words"
                        : "bg-muted text-foreground rounded-tl-sm"
                    )}
                  >
                    <div className="[&_code]:bg-muted [&_code]:px-1 [&_code]:rounded [&_code]:text-xs">
                      <Answer>{msg.content}</Answer>
                    </div>
                    {!!msg.files?.length && (
                      <p className="mt-1 flex items-center gap-1 text-[11px] opacity-80">
                        <Paperclip className="w-3 h-3 shrink-0" />
                        <span className="break-words min-w-0">{msg.files.join(", ")}</span>
                      </p>
                    )}
                  </div>
                  {msg.role === "user" && (
                    <div className="w-6 h-6 rounded-full bg-muted-foreground flex items-center justify-center flex-shrink-0 mt-0.5">
                      <User className="w-3.5 h-3.5 text-background" />
                    </div>
                  )}
                </div>

                {msg.downloads?.map((d) => (
                  <div key={d.url} className="ml-9">
                    <a
                      href={d.url}
                      download={d.name}
                      className="inline-flex max-w-full items-center gap-1.5 text-xs font-medium rounded-lg bg-primary text-primary-foreground px-3 py-1.5 hover:bg-primary/90 transition-colors"
                    >
                      <Download className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">Download {d.name}</span>
                    </a>
                  </div>
                ))}

                {msg.applyExisting && msg.applyExisting !== "done" && (
                  <div className="ml-9">
                    <button
                      type="button"
                      onClick={() => applyToExisting(i)}
                      disabled={msg.applyExisting === "running"}
                      className="text-xs rounded-lg border border-border px-2.5 py-1 hover:bg-accent disabled:opacity-50"
                    >
                      {msg.applyExisting === "running" ? "Applying…" : "Also apply my rules to existing mail"}
                    </button>
                  </div>
                )}

                {/* Rule proposal card */}
                {msg.ruleProposal && (
                  <div className="ml-9">
                    <RuleCard
                      proposal={msg.ruleProposal}
                      onApprove={() => approveRule(msg.ruleProposal!)}
                      onReject={() => rejectRule(msg.ruleProposal!)}
                    />
                  </div>
                )}
              </div>
            ))}

            {(streaming || rulePending) && (
              <div className="flex gap-2.5 justify-start">
                <div className="w-6 h-6 rounded-full bg-primary flex items-center justify-center flex-shrink-0 mt-0.5">
                  <Bot className="w-3.5 h-3.5 text-primary-foreground" />
                </div>
                <div className="max-w-[80%] rounded-2xl rounded-tl-sm px-3.5 py-2 bg-muted text-foreground">
                  {streamContent ? (
                    <>
                      <div className="[&_code]:bg-muted [&_code]:px-1 [&_code]:rounded [&_code]:text-xs">
                        <Answer>{streamContent}</Answer>
                      </div>
                      <span className="inline-block w-1.5 h-4 bg-primary/60 ml-0.5 animate-pulse" />
                    </>
                  ) : (
                    <div className="flex items-center gap-2 text-muted-foreground">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span className="text-xs">
                        {rulePending ? "Thinking..." : "Typing..."}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Input */}
          <div
            className={cn("px-3 py-3 border-t border-border", dragging && "bg-primary/10")}
            onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
          >
            {files.length > 0 && (
              <ul className="mb-2 space-y-1 max-h-28 overflow-y-auto" aria-label="Attached files">
                {files.map((f) => (
                  <li key={f.id} className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 pl-2 pr-1 py-1 text-xs">
                    {f.state === "reading" ? <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" /> : f.state === "failed" ? <AlertCircle className="w-3.5 h-3.5 text-red-600 dark:text-red-400 shrink-0" /> : <FileText className="w-3.5 h-3.5 shrink-0" />}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{f.name}</span>
                      {(f.note || f.state === "reading") && <span role="status" className={cn("block", f.state === "failed" ? "text-red-600 dark:text-red-400" : "text-muted-foreground")}>{f.note ?? "Reading…"}</span>}
                    </span>
                    <button type="button" onClick={() => removeFile(f.id)} className="p-1 rounded text-muted-foreground hover:text-foreground" aria-label={`Remove ${f.name}`}>
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex items-center gap-2 bg-background rounded-lg border border-border px-3 py-1.5 focus-within:ring-1 focus-within:ring-primary">
              <input ref={fileRef} type="file" multiple accept={ACCEPT} className="hidden" aria-hidden="true" tabIndex={-1} onChange={(e) => { addFiles(e.target.files ?? []); e.target.value = ""; }} />
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                disabled={busy || files.length >= MAX_FILES}
                title={files.length >= MAX_FILES ? `${MAX_FILES} files at most` : "Attach PDF, Word, Excel, pictures or text"}
                aria-label="Attach files"
                className="flex-shrink-0 w-7 h-7 -ml-1.5 rounded-md flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors disabled:opacity-30"
              >
                <Paperclip className="w-4 h-4" />
              </button>
              <textarea
                ref={inputRef}
                rows={1}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } }}
                placeholder={files.length ? "Ask about the files..." : "Ask Missive AI..."}
                disabled={streaming || rulePending}
                aria-label="Ask Missive AI"
                className="flex-1 resize-none max-h-44 overflow-y-auto bg-transparent py-1 text-sm leading-5 text-foreground placeholder:text-muted-foreground outline-none disabled:opacity-50"
              />
              <button
                onClick={send}
                aria-label="Send"
                disabled={!input.trim() || busy || reading}
                className="flex-shrink-0 w-7 h-7 rounded-md flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors disabled:opacity-30"
              >
                {streaming || rulePending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Send className="w-4 h-4" />
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
