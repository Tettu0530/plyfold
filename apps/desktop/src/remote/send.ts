// What a phone allowed to operate can ask of the computer
import type { FormAnswer } from "@/lib/types";

export interface Failure {
  /** answered: someone was first. unreachable: no reply came, so it may or may not have been done */
  reason: "answered" | "busy" | "stopped" | "denied" | "unreachable" | "failed";
  message: string;
}

const REASONS = ["answered", "busy", "stopped", "failed"] as const;

/** The answer when it was done, else why not */
async function ask(path: string, body: unknown): Promise<Response | Failure> {
  let response: Response;
  try {
    response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    return { reason: "unreachable", message: "" };
  }
  if (response.ok) return response;
  if (response.status === 401 || response.status === 403) return { reason: "denied", message: "" };
  // Tailscale answers for a computer whose Plyfold is not running
  if (response.status === 502 || response.status === 504) return { reason: "unreachable", message: "" };
  const said = (await response.json().catch(() => null)) as { reason?: string; message?: string } | null;
  return { reason: REASONS.find((r) => r === said?.reason) ?? "failed", message: said?.message ?? String(response.status) };
}

async function post(path: string, body: unknown): Promise<Failure | null> {
  const answer = await ask(path, body);
  return answer instanceof Response ? null : answer;
}

/** Photos of first messages that did not go though their session started, by session. The text is its draft */
export const unsent = new Map<string, { photos: string[] }>();

export interface NewSession {
  id: string;
  folder: string;
  profile: string;
  worktree: boolean;
  text: string;
  images: string[];
}

export interface Choices {
  folders: { id: string; name: string; git: boolean }[];
  profiles: { name: string; label: string; agent: string }[];
  /** The profile Settings gives new sessions; empty when it gives none */
  profile: string;
}

export const send = {
  start: async (session: NewSession): Promise<{ session: string; unsent: string | null } | Failure> => {
    const answer = await ask("/api/start", session);
    return answer instanceof Response ? ((await answer.json()) as { session: string; unsent: string | null }) : answer;
  },
  /** `id` is the same when the same message is sent again, so the computer runs it once */
  option: (session: string, option: string, value: string) => post("/api/option", { session, option, value }),
  prompt: (session: string, id: string, text: string, images: string[]) => post("/api/prompt", { session, id, text, images }),
  stop: (session: string) => post("/api/stop", { session }),
  permission: (session: string, id: string, option: string) => post("/api/permission", { session, id, option }),
  form: (session: string, id: string, answer: FormAnswer) => post("/api/form", { session, id, answer }),
};
