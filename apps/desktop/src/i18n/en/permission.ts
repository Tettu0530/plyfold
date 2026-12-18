// pane/PermissionCard.tsx (permission prompts)
import type { permission as source } from "../ja/permission";

export const permission: Record<keyof typeof source, string> = {
  question: "Question from the agent",
  questionSend: "Send answers",
  questionSkip: "Skip",
  questionYes: "Yes",
  questionNo: "No",
  questionUnsupported: "This field type is unavailable",
  questionInvalid: "Complete the required fields and check the answer formats",
  label: "Permission request",
  defaultTitle: "Allow this tool to run?",
  details: "Operation details",
  allow: "Allow",
  rememberAlways: "Always allow this",
  allowOnce: "Allow once",
  allowAlways: "Always allow",
  denyAndEndTurn: "Deny and end turn",
  deny: "Deny",
  stop: "Stop",
};
