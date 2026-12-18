import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Body,
  Res,
  HttpStatus,
} from "@nestjs/common";
import { ChatService, asksForDrafts, type ChatMessage, type DraftRequest } from "./chat.service";
import type { Response } from "express";
import { chatFiles, readChatFile, withFiles } from "./chat-files";
import { llmInfo } from "./llm";

@Controller("api/v1/chat")
export class ChatController {
  constructor(private readonly chat: ChatService) {}

  /** The model behind the organizer and assistant, for Settings. */
  @Get("model")
  model() {
    return llmInfo();
  }

  /** Reads a file for the chat: its text goes back to the browser, which sends it with each question. */
  @Post("files")
  file(@Body() body: { name?: unknown; content?: unknown }) {
    if (typeof body.name !== "string" || typeof body.content !== "string") throw new BadRequestException("Attach a file");
    return readChatFile(body.name.slice(0, 200), Buffer.from(body.content, "base64"));
  }

  @Post("stream")
  async streamChat(
    @Body() body: { message: string; search?: string; files?: unknown },
    @Res() res: Response
  ) {
    if (!body.message?.trim()) {
      res.status(400).json({ error: "message is required" });
      return;
    }

    const files = chatFiles(body.files);
    const drafts: DraftRequest | undefined = asksForDrafts(body.message)
      ? { question: body.message, sources: files.flatMap((f, i) => (f.table ? [{ file: i + 1, name: f.name, table: f.table }] : [])) }
      : undefined;
    const messages: ChatMessage[] = [
      { role: "user", content: withFiles(body.message, files) },
    ];

    try {
      await this.chat.streamChat(
        messages,
        res,
        typeof body.search === "string" ? body.search.slice(0, 500) : undefined,
        files.length > 0,
        drafts,
      );
    } catch {
      if (!res.headersSent) {
        res
          .status(HttpStatus.BAD_GATEWAY)
          .json({ error: "The AI assistant is unavailable right now. Try again in a moment." });
      } else {
        try {
          res.write(`data: ${JSON.stringify({ error: "Chat error" })}\n\n`);
          res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
        } catch {}
        try { res.end(); } catch {}
      }
    }
  }

  @Post("rule-proposal")
  async proposeRule(@Body() body: { message: string }) {
    if (!body.message?.trim()) {
      return { error: "message is required" };
    }

    return this.chat.proposeRule(body.message);
  }
}
