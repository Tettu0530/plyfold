// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLang } from "@/i18n";
import { api } from "@/lib/api";
import type { WorkflowAccess, WorkflowRecord } from "@/lib/types";
import { useStore } from "@/state/store";
import { WorkflowApproval } from "./WorkflowApproval";
import { WorkflowPanelTab } from "./WorkflowPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pending = (id: string, created_at: number, access: WorkflowAccess = "workspace_write", script = "return 1;"): WorkflowRecord => ({
  id,
  session_id: "s1",
  title: `Workflow ${id}`,
  script,
  inputs: null,
  profile: null,
  concurrency: 4,
  status: "pending",
  phase: null,
  log: [],
  agents: [],
  result: null,
  error: null,
  created_at,
  finished_at: null,
  governance: { access, profiles: [], max_sessions: 50, budget_tokens: null },
  audit: [],
  tokens: 0,
});

let root: Root;

const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(name));
const press = (name: string) => act(async () => button(name)!.click());
const setWorkflows = (list: WorkflowRecord[]) =>
  act(() => {
    useStore.setState({
      workflows: Object.fromEntries(list.map((w) => [w.id, w])),
      workflowsBySession: { s1: list.map((w) => w.id) },
    });
  });

beforeEach(() => {
  setLang("en");
  vi.spyOn(api, "workflows").mockResolvedValue([]);
  vi.spyOn(api, "approveWorkflow").mockResolvedValue(undefined);
  vi.spyOn(api, "denyWorkflow").mockResolvedValue(undefined);
  useStore.setState({ workflows: {}, workflowsBySession: {}, profiles: [], records: {} });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  useStore.setState({ workflows: {}, workflowsBySession: {}, profiles: [], records: {} });
  vi.restoreAllMocks();
});

it("resets the chosen access level when another pending workflow takes its place", async () => {
  const first = pending("w1", 1, "read_only");
  const second = pending("w2", 2, "workspace_write");
  setWorkflows([first, second]);
  await act(async () => root.render(<WorkflowApproval sessionId="s1" />));

  // Raise access on w2, then deny it so w1 becomes the newest pending workflow
  await press("Full access");
  await press("Deny");
  setWorkflows([first, { ...second, status: "denied" }]);

  // Allowing w1 must use w1's own default access, not what was picked for w2
  await press("Allow");
  expect(api.approveWorkflow).toHaveBeenCalledWith("w1", "read_only");
});

it("closes the unrestricted warning and folds the script when the pending workflow changes", async () => {
  const first = pending("w1", 1, "workspace_write", "first()");
  const second = pending("w2", 2, "workspace_write", "second()");
  setWorkflows([first, second]);
  await act(async () => root.render(<WorkflowApproval sessionId="s1" />));

  await press("Script");
  expect(document.body.textContent).toContain("second()");
  await press("Unrestricted");
  expect(button("Use unrestricted")).toBeDefined();

  // Switch to w1 while the confirmation dialog and script panel are open
  setWorkflows([first, { ...second, status: "denied" }]);
  expect(button("Use unrestricted")).toBeUndefined();
  expect(document.body.textContent).not.toContain("first()");
});

it("resets the chosen access level when switching workflows in the side panel", async () => {
  const first = pending("w1", 1, "read_only");
  const second = pending("w2", 2, "workspace_write");
  setWorkflows([first, second]);
  await act(async () => root.render(<WorkflowPanelTab mainId="s1" workflowId="w2" sessionId={null} />));

  await press("Full access");
  await act(async () => root.render(<WorkflowPanelTab mainId="s1" workflowId="w1" sessionId={null} />));

  await press("Allow");
  expect(api.approveWorkflow).toHaveBeenCalledWith("w1", "read_only");
});
