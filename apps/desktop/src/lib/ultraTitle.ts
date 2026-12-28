import type { UltraRequest } from "@/lib/types";

/** An Ultra Workflow is titled by its goal's first line, as a first prompt titles a session */
export const ultraTitleOf = (request: UltraRequest) => request.title ?? request.goal.trim().split("\n")[0].slice(0, 40);
