// A question a running workflow program put to the person (plyfold.ask), above the composer like the agent's own
// questions. The program waits until it is answered or the workflow is stopped

import { api } from "@/lib/api";

import { useStore } from "@/state/store";
import { QuestionCard } from "./workflowParts";

/** The workflow of this session whose program waits for an answer, if any */
function askingWorkflow(s: ReturnType<typeof useStore.getState>, sessionId: string): string | null {
  for (const id of s.workflowsBySession[sessionId] ?? []) {
    const w = s.workflows[id];
    if (w?.status === "running" && w.question) return id;
  }
  return null;
}

export function WorkflowQuestions({ sessionId }: { sessionId: string }) {
  const id = useStore((s) => askingWorkflow(s, sessionId));
  const workflow = useStore((s) => (id ? s.workflows[id] : undefined));
  if (!workflow?.question) return null;
  // A new question starts with nothing picked
  return (
    <QuestionCard
      key={`${workflow.id}:${workflow.question.question}`}
      title={workflow.title}
      question={workflow.question}
      onAnswer={(answer) => api.answerWorkflow(workflow.id, answer)}
      onStop={() => api.stopWorkflow(workflow.id)}
    />
  );
}
