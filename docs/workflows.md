# Superweave

Status: phases 1 and 2 are in (0.20.0); see [Phases](#phases). Superweave is the name shown to people; the code keeps the generic name `workflow`
(`run_workflow`, `plyfold-workflow`) so the name can change without renaming code.

Superweave lets an agent take on work too large for one conversation. The agent writes a short JavaScript program.
Plyfold runs it in an isolated runtime. The program starts many Plyfold sessions in parallel, waits for them, and
combines what they report. Some agents have a similar feature of their own; Plyfold's differs in three ways:

- The sessions it starts can use any profile and agent (Claude Code, Codex, OpenCode, Antigravity), not only copies of
  the agent that wrote it.
- Every session it starts is an ordinary Plyfold session: the person can open it, read it, stop it, review its diff,
  and merge it, with the tools that already exist.
- The program is deterministic glue. Branching, loops and fan-out run in the runtime, not in the parent agent's
  context, so a workflow can run dozens of sessions without filling that context.

## How it fits together

1. **Writing.** The parent session gets a `run_workflow` tool from the `plyfold-mailbox` MCP server it already has. The
   tool takes `script` (JavaScript source), an optional `title`, and an optional `inputs` object.
2. **Approval.** Plyfold shows the script to the person as a permission card: the source, the profiles it names, and the
   limits it will run under. Nothing runs until the person allows it. An option allows workflows from this session
   without asking again.
3. **Running.** The script runs in an embedded QuickJS runtime (`rquickjs`) inside the engine. It has no file system,
   network, timers beyond `sleep`, or process access. Its only way out is the `plyfold` API below.
4. **Result.** `run_workflow` returns at once with a workflow id. When the script finishes, Plyfold delivers its
   result to the parent session as a message, the same way messages between sessions are delivered now (after the
   current turn, or right away if idle). MCP tool calls have timeouts, and a workflow may run for hours, so the
   result does not wait inside the tool call.

## Script API

```js
// Start a session and wait for its turn to end. Resolves to its final answer and what it changed
const r = await plyfold.agent({
  prompt: "Add tests for src/parse.ts",
  profile: "codex-work",      // default: the parent's profile
  workspace: "worktree",      // only "worktree" (own branch) for now; "shared" and "none" are planned
  title: "parse tests",
  model: "gpt-6.3-astra",     // optional, as the model picker names it
  effort: "high",             // optional
});
// r = { session, title, profile, status: "done" | "failed" | "stopped", text, branch, changes: { files, added, removed }, error }
// A session that fails resolves with status "failed"; agent() throws only for an invalid call (an unknown profile,
// more than 50 sessions, a stopped workflow)

// Send a follow-up to a session the workflow started, and wait for that turn
const again = await plyfold.reply(r.session, "Also cover the error paths");

// Progress, shown in the workflow card
plyfold.phase("Review");
plyfold.log("3 of 12 modules done");

// What the parent session receives
return { summary: "...", sessions: [r.session] };
```

`Promise.all` works as expected. Plyfold queues `agent()` calls beyond the concurrency limit, so a script can start
100 at once and they run a few at a time.

## Limits

| Limit | Default | Where |
| --- | --- | --- |
| Sessions running at once | `concurrency` argument, default 4, at most 8 | engine queue |
| Sessions per workflow | 50 | engine |
| Script run time | 4 hours | runtime |
| Script memory | 64 MB | runtime |
| CPU between awaits | 5 seconds, then the script is stopped | runtime interrupt handler |

The spending limits and per-profile budgets that already exist apply to each session as usual. A session that hits a
usage limit fails its `agent()` call. It does not fall back to another profile on its own unless the profile names
a fallback.

## In the window

- **Workflow card** in the parent's transcript: the title, the current phase, and a row per session (state, profile,
  last line). Each row opens its session. The card has a Stop button, which stops the script and every session it
  started.
- **Sidebar**: the sessions a workflow started are grouped under it, collapsed by default.
- **Comparison**: sessions started on one task are tagged with the workflow id. The comparison and merge tools can
  take them as candidates.

## Where it lives in the code

- `crates/plyfold-workflow` (new): the QuickJS runtime, the `plyfold` API bindings, limits, and the queue. It talks to
  the engine through a small trait (`start`, `reply`, `wait`, `stop`), so it can be tested with a fake engine.
- `plyfold-core`: workflow records (`workflows` table: id, parent session, script, state, result), the
  `workflow_of` column on sessions, delivery of the result, and the `run_workflow` and `workflow_status` tools in the
  mailbox MCP server.
- Desktop: the approval card, the workflow card, sidebar grouping, and settings for the limits.

## Phases

Delegation (`delegate`, `list_profiles`) is already in: a session started this way is the building block
`plyfold.agent()` reuses.

1. Done: runtime and engine. `plyfold-workflow` with `agent`, `reply`, `phase`, `log` and the return value, the queue
   and limits, the `run_workflow` MCP tool, result delivery, and tests with the mock agent.
2. Done: the window. The workflow card in the parent's transcript asks the person to allow the script (Allow and Deny
   on the card itself, so an agent's own auto-approval cannot run it), then shows the phase, the sessions (each opens
   in the side panel), the log, the result and Stop. Sessions a workflow starts are children of the parent
   (`delegate_of`), so the sidebar groups them like delegated sessions.
3. Next: `workspace: "shared"` and `"none"`, "allow from this session", comparison and merge integration, and
   per-workflow budgets.

## Open questions

- Should a workflow be allowed to start workflows (nested)? Proposed: no, `run_workflow` is not offered to sessions
  a workflow started.
- Should `workspace: "shared"` allow edits when only one session uses it? Proposed: no, shared is read-only (like a
  side chat), so parallel sessions never edit one folder.
- Approval per workflow or per session? Proposed: per workflow, with "allow from this session" for repeated runs.
