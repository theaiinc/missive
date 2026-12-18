import { useCallback, useRef, useState } from "react";

/** Limits the API checks too (packages/backend/src/chat-files.ts). */
export const MAX_FILES = 5;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const ACCEPT =
  ".pdf,.docx,.xlsx,.xls,.ods,.odt,.html,.htm,.png,.jpg,.jpeg,.webp,.txt,.md,.csv,.tsv,.json,.xml,.yaml,.yml,.log,.ics,.eml,.srt,.vtt,.sql,.css,.js,.jsx,.ts,.tsx,.py,.rb,.go,.rs,.java,.kt,.swift,.c,.h,.cpp,.cs,.php,.sh,.toml,.ini";

/** A spreadsheet's rows, which the AI can make a draft from each of. */
export type ChatTable = { columns: string[]; rows: string[][] };

export type ChatFile = { id: number; name: string; state: "reading" | "ready" | "failed"; text?: string; table?: ChatTable; note?: string };

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "");
    reader.onerror = () => reject(new Error("The file couldn't be opened."));
    reader.readAsDataURL(file);
  });
}

/**
 * Files attached in the AI chat. Each is read once into text, which stays in this page and goes with the next
 * question; sending it clears them, as in any chat.
 */
export function useChatFiles() {
  const [files, setFiles] = useState<ChatFile[]>([]);
  const next = useRef(1);

  const count = useRef(0);
  count.current = files.length;

  const add = useCallback((list: Iterable<File>) => {
    const chosen = [...list].slice(0, Math.max(0, MAX_FILES - count.current)).map((file) => ({ file, id: next.current++ }));
    count.current += chosen.length;
    setFiles((prev) => [...prev, ...chosen.map(({ file, id }): ChatFile => ({ id, name: file.name, state: "reading" }))]);
    for (const { file, id } of chosen) void read(file, id);

    async function read(file: File, id: number) {
      let result: Partial<ChatFile>;
      try {
        if (file.size > MAX_FILE_BYTES) throw new Error("A file can be 10 MB at most.");
        const res = await fetch("/api/v1/chat/files", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: file.name, content: await toBase64(file) }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.message ?? body.error ?? "The file couldn't be read.");
        const rows = body.table?.rows?.length;
        result = {
          state: "ready",
          text: body.text,
          table: body.table,
          note: rows ? `${rows} row${rows === 1 ? "" : "s"}` + (body.truncated ? "; the AI reads the first part, drafts use every row" : "") : body.truncated ? "Only the first part is used: it's long." : undefined,
        };
      } catch (e) {
        result = { state: "failed", note: e instanceof Error ? e.message : "The file couldn't be read." };
      }
      setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, ...result } : f)));
    }
  }, []);

  const remove = useCallback((id: number) => setFiles((prev) => prev.filter((f) => f.id !== id)), []);
  const clear = useCallback(() => setFiles([]), []);
  return { files, add, remove, clear, reading: files.some((f) => f.state === "reading"), ready: files.filter((f) => f.state === "ready") };
}
