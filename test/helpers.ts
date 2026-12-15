import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

export const REAL_SESSION =
  process.env.PI_CONTEXT_PLAN_SESSION ??
  "/Users/timmy/.pi/agent/sessions/--Users-timmy-Projects--/2026-12-15T05-56-39-435Z_01a27846-3f8b-72bb-bf28-4b72f2bdee75.jsonl";

export async function copyRealSession(): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "pi-context-plan-test-"));
  const file = join(dir, "session.jsonl");
  await copyFile(REAL_SESSION, file);
  return { dir, file };
}

export function openCopy(managerPath: string): SessionManager {
  return SessionManager.open(managerPath);
}

export function messageText(message: { content?: unknown }): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((block) => {
      if (typeof block !== "object" || block === null) return "";
      const record = block as { type?: unknown; text?: unknown };
      return record.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .join("\n");
}
