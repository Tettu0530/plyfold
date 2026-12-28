// An Ultra Workflow whose session is still starting: the same screen as its request (UltraPane), with a line that says
// so where the choice will be, so nothing moves when the request takes its place
import { useT } from "@/i18n";
import { ultraTitleOf } from "@/lib/ultraTitle";
import type { WorkflowRecord } from "@/lib/types";
import type { StartingUltra } from "@/state/store/types";
import { Spinner } from "../icons";
import { RequestBody, RequestSide, UltraFrame, useUltraLayout } from "./UltraFrame";
import { DEFAULT_CONCURRENCY, MAX_SESSIONS } from "./ultraForm";

/** What was asked for, as the record it is about to become; the engine's defaults where nothing was set */
function recordOf(request: StartingUltra): WorkflowRecord {
  return {
    id: "",
    session_id: "",
    title: ultraTitleOf(request),
    script: "",
    inputs: null,
    profile: null,
    concurrency: request.concurrency ?? DEFAULT_CONCURRENCY,
    status: "pending",
    phase: null,
    log: [],
    agents: [],
    result: null,
    error: null,
    created_at: 0,
    finished_at: null,
    governance: {
      access: request.access ?? "full_access",
      profiles: request.profiles ?? [],
      max_sessions: request.max_sessions ?? MAX_SESSIONS,
      budget_tokens: request.budget_tokens ?? null,
      commands: request.commands ?? [],
    },
    audit: [],
    tokens: 0,
    ultra: {
      goal: request.goal,
      files: request.attached?.map((a) => ({ name: a.preview.name, bytes: 0 })),
      orchestrator_profile: request.profile ?? "",
      orchestrator: null,
      tasks: [],
      deadline_at: null,
      restarts: 0,
      wakes: 0,
      nudges: 0,
    },
  };
}

export function UltraStarting({ index, request }: { index: number; request: StartingUltra }) {
  const t = useT();
  const layout = useUltraLayout();
  const workflow = recordOf(request);
  return (
    <UltraFrame index={index} layout={layout} title={workflow.title} busy side={layout.narrow ? null : <RequestSide workflow={workflow} />}>
      <RequestBody workflow={workflow} narrow={layout.narrow}>
        <p role="status" className="m-0 flex h-7 items-center gap-2 text-foreground">
          <Spinner className="size-3.5 shrink-0 text-working" aria-hidden />
          {t("subagent.wfStarting")}
        </p>
      </RequestBody>
    </UltraFrame>
  );
}
