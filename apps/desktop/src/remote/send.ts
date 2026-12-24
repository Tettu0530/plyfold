// What a phone allowed to operate can ask of the computer
import type { FormAnswer } from "@/lib/types";

export interface Failure {
  /** answered: someone was first. unreachable: no reply came, so it may or may not have been done */
  reason: "answered" | "busy" | "stopped" | "denied" | "unreachable" | "failed";
  message: string;
}

const REASONS = ["answered", "busy", "stopped", "failed"] as const;

/** null when it was done */
async function post(path: string, body: unknown): Promise<Failure | null> {
  let response: Response;
  try {
    response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    return { reason: "unreachable", message: "" };
  }
  if (response.ok) return null;
  if (response.status === 401 || response.status === 403) return { reason: "denied", message: "" };
  // Tailscale answers for a computer whose Plyfold is not running
  if (response.status === 502 || response.status === 504) return { reason: "unreachable", message: "" };
  const said = (await response.json().catch(() => null)) as { reason?: string; message?: string } | null;
  return { reason: REASONS.find((r) => r === said?.reason) ?? "failed", message: said?.message ?? String(response.status) };
}

export const send = {
  /** `id` is the same when the same message is sent again, so the computer runs it once */
  prompt: (session: string, id: string, text: string) => post("/api/prompt", { session, id, text }),
  stop: (session: string) => post("/api/stop", { session }),
  permission: (session: string, id: string, option: string) => post("/api/permission", { session, id, option }),
  form: (session: string, id: string, answer: FormAnswer) => post("/api/form", { session, id, answer }),
};
