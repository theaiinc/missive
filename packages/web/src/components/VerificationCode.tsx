import { useMemo, type KeyboardEvent, type MouseEvent } from "react";
import type { Missive } from "@theaiinc/missive-core";
import { toast } from "sonner";
import { Copy, KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { findVerificationCode, type VerificationCode } from "@/lib/verificationCode";

/** The sign-in or verification code in a message you received, or null. */
export function useVerificationCode(missive: Missive): VerificationCode | null {
  return useMemo(() => {
    if (missive.direction === "outbound") return null;
    const text = missive.body?.trim() ? missive.body : htmlText(missive.bodyHtml ?? "");
    return findVerificationCode(missive.subject, text);
  }, [missive.direction, missive.subject, missive.body, missive.bodyHtml]);
}

function copy(code: string) {
  navigator.clipboard.writeText(code).then(
    () => toast.success(`Code ${code} copied`),
    () => toast.error("The code couldn't be copied"),
  );
}

/** Above a message: the code, and a button that copies it. */
export function VerificationCodeBar({ found }: { found: VerificationCode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 border-b border-border bg-primary/5">
      <KeyRound className="w-4 h-4 shrink-0 text-primary" aria-hidden />
      <span className="text-sm text-muted-foreground">Verification code</span>
      <span className="font-mono text-base font-semibold tracking-wider text-foreground select-all">{found.shown}</span>
      <Button size="sm" variant="outline" className="ml-auto" onClick={() => copy(found.code)}>
        <Copy className="w-3.5 h-3.5 mr-1.5" />
        Copy code
      </Button>
    </div>
  );
}

/**
 * In the inbox list: the code as a chip that copies it. The row is itself a
 * button, so this is a span acting as one (a button can't hold a button),
 * and it keeps the click from opening the message.
 */
export function VerificationCodeChip({ found }: { found: VerificationCode }) {
  const act = (e: MouseEvent | KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    copy(found.code);
  };
  return (
    <span
      role="button"
      tabIndex={0}
      title="Copy the verification code"
      aria-label={`Copy verification code ${found.code}`}
      onClick={act}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") act(e);
      }}
      // A long press on the row selects it; the chip copies instead.
      onTouchStart={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-primary/30 bg-primary/10 text-primary text-xs font-mono font-semibold tracking-wide hover:bg-primary/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
    >
      {found.shown}
      <Copy className="w-3 h-3" aria-hidden />
    </span>
  );
}

/** The text of an HTML body, for mail that came without a plain-text part. */
function htmlText(html: string): string {
  if (!html) return "";
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const el of Array.from(doc.querySelectorAll("style, script, head, blockquote"))) el.remove();
  for (const el of Array.from(doc.querySelectorAll("br, p, div, tr, li, h1, h2, h3, td"))) el.append("\n");
  return doc.body.textContent ?? "";
}

/** The chip for a message in a list, when it has a code. */
export function MissiveCodeChip({ missive }: { missive: Missive }) {
  const found = useVerificationCode(missive);
  return found ? <VerificationCodeChip found={found} /> : null;
}
