import type { Request, Response } from "express";
import { getSession } from "./genie.ts";

/** POST /api/chat {conversation_id, message} -> text/event-stream of GenieEvents. */
export async function chatHandler(req: Request, res: Response) {
  const message = String(req.body?.message ?? "").trim();
  const conversationId = String(req.body?.conversation_id ?? "default").slice(0, 64);
  if (!message) return res.status(400).json({ error: { code: "BAD_REQUEST", message: "message is required" } });

  const session = getSession(req.user!.id, conversationId, req.token!);
  if (session.isBusy) return res.status(409).json({ error: { code: "CONFLICT", message: "Genie is still answering the previous message." } });

  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });
  await session.send(message, (e) => {
    if (!res.writableEnded) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  }, abort.signal);
  res.end();
}
