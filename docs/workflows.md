# Workflows

Status: phases 1 and 2 are in (0.20.0); see [Phases](#phases). The feature was shown to people as "Superweave" until
it took the plain name "workflow", which the code (`run_workflow`, `plyfold-workflow`) always used.

A workflow lets an agent take on work too large for one conversation. The agent writes a short JavaScript program.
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
2. **Check.** Before the person sees it, Plyfold compiles the script and runs it once against stand-ins that start
   nothing and answer at once: `plyfold.agent` and `plyfold.reply` resolve to a finished session (`dry-run-1`, ...,
   status `done`, empty text, and with a schema a `data` value that matches it), `plyfold.ask` to the first option, `plyfold.run` to a passed command, and
   `plyfold.state` keeps its values in memory. Each call is checked as for real (profiles, `workspace`, `from`,
   `schema`, `retries`, `timeout_minutes`, the declared commands, state keys and sizes), and the limits on computing between awaits are the real ones. The run
   counts as passed after 500 calls or 2 seconds (a script may loop on results that never change). A syntax error, an
   uncaught error (with its line when known) or a run that ends without calling `plyfold.agent` goes back to the agent
   as the tool's error, and nothing is recorded.
3. **Approval.** Plyfold shows the script to the person as a permission card: the source, the profiles it names, and the
   limits it will run under. Nothing runs until the person allows it. An option allows workflows from this session
   without asking again.
4. **Running.** The script runs in an embedded QuickJS runtime (`rquickjs`) inside the engine. It has no file system,
   network, timers beyond `sleep`, or process access. Its only way out is the `plyfold` API below.
5. **Result.** `run_workflow` returns at once with a workflow id. When the script finishes, Plyfold delivers its
   result to the parent session as a message, the same way messages between sessions are delivered now (after the
   current turn, or right away if idle). MCP tool calls have timeouts, and a workflow may run for hours, so the
   result does not wait inside the tool call.

## Script API

```js
// Start a session and wait for its turn to end. Resolves to its final answer and what it changed
const r = await plyfold.agent({
  prompt: "Add tests for src/parse.ts",
  profile: "codex-work",      // default: the parent's profile
  title: "parse tests",
  model: "gpt-6.3-astra",     // optional, as the model picker names it
  effort: "high",             // optional
  workspace: "worktree",      // optional: "worktree" (default), "shared" or "none"
  from: survey.session,       // optional, with "worktree": start from that session's work
  schema: { type: "object" }, // optional: a typed result, see Typed results
  retries: 1,                 // optional, 0 to 3 (default 0): continue after a failed turn, see Retries and timeouts
  timeout_minutes: 30,        // optional: stop its turns after this long, see Retries and timeouts
});
// r = { session, title, profile, status: "done" | "failed" | "stopped", text, branch, changes: { files, added, removed }, error }
// With a schema, r also has data: the value the answer ended with, or null
// A session that fails resolves with status "failed"; agent() throws only for an invalid call (an unknown profile,
// more than 50 sessions, a stopped workflow, a schema outside the subset)

// Send a follow-up to a session the workflow started, and wait for that turn; it takes a schema too
const again = await plyfold.reply(r.session, "Also cover the error paths");
const count = await plyfold.reply(r.session, "How many tests did you add?", { schema: { type: "integer" } });

// Ask the person and wait for the answer: a string asks for written words; with options the answer is the chosen
// label (a list of labels with multiple: true); other: true also accepts written words besides the options
const scope = await plyfold.ask({
  question: "The survey found three areas. Which should the sessions change?",
  options: ["API", { label: "Chart", description: "the hourly chart" }, "Tests"],
  multiple: true,
});

// Values shared with the workflow's sessions: they read and set the same keys with the workflow_state_get and
// workflow_state_set tools (only sessions a workflow started get those tools). null removes a key; the last write wins
await plyfold.state.set("claimed", ["src/parse.ts"]);
const claimed = await plyfold.state.get("claimed"); // a value, or null
const everything = await plyfold.state.get();      // every key and value

// Run one of the commands declared in run_workflow's commands (exactly as written), in the worktree of a session the
// workflow started whose turn has ended, or without session in the asking session's folder. Waits for a free place
// (shared with plugin hooks, two at a time) and stops after 10 minutes
const test = await plyfold.run("npm test", { session: r.session });
// test = { command, status: "passed" | "failed" | "timeout", exit_code, output (its last 32 KB), truncated, duration_ms }

// Progress, shown in the workflow card
plyfold.phase("Review");
plyfold.log("3 of 12 modules done");

// What the parent session receives
return { summary: "...", sessions: [r.session] };
```

Where a session works:

| `workspace` | Folder | Access |
| --- | --- | --- |
| `"worktree"` (default) | A git worktree of its own, from the commit the asking session has checked out (see [below](#where-its-work-starts)). With `from`, from another session of the same workflow as it is now, committed or not (once that session's turn has ended); its branch then includes that work | As allowed |
| `"shared"` | The asking session's folder (its worktree, or the repository) | Read only, so sessions working at once do not edit the same files |
| `"none"` | An empty folder of its own, outside the repository | Read only |

#### Where its work starts

A session started by another one (`plyfold.agent`, `delegate`, an Ultra Workflow's orchestrator and its tasks) starts
from the commit the asking session has checked out: in that session's worktree, or in the repository's folder when it
works there. Commits made there are included, uncommitted changes are not, and nothing is fetched. Its work is merged into
the same branch as the asking session's. An Ultra Workflow started from the start screen therefore begins at the start
branch picked there.

The repository's [setup](repository-setup.md) runs in the new worktree when that commit is the one the asking session
started from, or part of the default start branch. After other commits it runs only for a session that may run commands,
since the setup runs what the files say.

### Typed results

With `schema`, `plyfold.agent` and `plyfold.reply` resolve with `data`, a parsed value the script can use without
reading the session's prose:

```js
const survey = await plyfold.agent({
  prompt: "List the modules that lack tests",
  workspace: "shared",
  schema: {
    type: "object",
    required: ["modules"],
    additionalProperties: false,
    properties: {
      modules: { type: "array", items: { type: "object", required: ["path"], properties: { path: { type: "string" }, risk: { enum: ["low", "high"] } } } },
    },
  },
});
await Promise.all(survey.data.modules.map((m) => plyfold.agent({ prompt: `Add tests for ${m.path}` })));
```

`schema` is a small subset of JSON Schema: `type` (`object`, `array`, `string`, `number`, `integer`, `boolean`,
`null`, or a list of them), `properties`, `required`, `items` (one schema for every item), `enum`,
`additionalProperties: false` and `description`. It may be up to 20,000 bytes as JSON and nest 16 levels deep. Any
other keyword, a type name outside the list, or a `required` name missing from `properties` makes the call throw; the
check before the person is asked catches it with the place in the schema (`schema.properties.n.type`).

1. Plyfold adds an instruction to the prompt: end the answer with one fenced `json` code block holding a value that
   matches the schema, which follows.
2. When the turn ends, it reads the last code block marked `json` in the answer (or, when none is marked, the last
   unmarked one), parses it and checks it against the schema.
3. If there is no such block, it does not parse, or it does not match, Plyfold replies in the same session with what
   is wrong, each mismatch with its place (`$.modules[2].path: expected string, got integer`), and the schema again.
   It does this at most 2 times.
4. A matching value is `data`. After 2 re-asks without one, the call resolves with status `"failed"`, `data: null` and
   an `error` naming the last mismatch.

A turn that fails or is stopped is not re-asked (see retries below). The check before the person is asked resolves a
typed call with a value that matches the schema (the first `enum` value, every property, one item per array, and empty
strings, zeros and `false` otherwise), so a script that reads into `data` runs on.

### Retries and timeouts

`retries` (0 to 3, default 0) is for turns that end `"failed"`: an agent error, an agent that crashed or could not be
reopened, a usage limit. Plyfold sends a short prompt in the same session and worktree that quotes the error and asks
it to continue where it left off, up to that many times, and the call resolves with the last turn. A turn that ends
`"stopped"` is not retried.

`timeout_minutes` (more than 0, at most 240) bounds the whole call: its first turn and any re-asks and retries. When
it passes, Plyfold stops the turn under way and the call resolves with status `"stopped"` and an error saying the
timeout was reached.

Each re-ask and retry is noted in the workflow's record with the session, and counted on the session's row in the side
panel (an icon with the count; the expanded row says what it was).

### Long prompts

A prompt (of `plyfold.agent`, `plyfold.reply` or `delegate`) of up to 60,000 bytes goes to the agent as it is. A
longer one, such as a survey that passes earlier sessions' answers on, is written whole to a Markdown file, and the
agent gets a short prompt instead: the file's absolute path and size, an instruction to read the whole file before it
starts, and the first 2,000 characters of the prompt, marked as the start of the file, so the transcript still shows
the title and first lines. Where the file goes depends on the session's folder:

| Folder | File |
| --- | --- |
| Its own worktree (`"worktree"`, also with `from`, and `delegate`) | `.plyfold/prompts/<n>.md` in the worktree, kept out of git through the repository's `info/exclude`, so it never shows in diffs, combines or commits; it goes with the worktree |
| An empty folder (`"none"`) | `.plyfold/prompts/<n>.md` in that folder; removed when the workflow's record is deleted |
| The person's folder (`"shared"`, or `delegate` in a repository without a commit) | `prompts/<session>/<n>.md` under Plyfold's state directory, never in the person's files. The session may read that folder at every access level (and not edit it); it is removed when the session is deleted, or the workflow's record |

A prompt over 4 MiB is refused with its size, the limit, and a suggestion to write the material to files in the
repository or pass a summary. The check before the person is asked applies the same limits and writes no file.

A workflow declares at most 10 commands of up to 500 bytes each. The person sees them in the approval card before
allowing the workflow, whatever access they choose for its sessions, and each run is noted in the record with its
status. A command that was not declared, or a session the workflow did not start, makes `plyfold.run` throw.

The shared state holds at most 100 keys of up to 100 characters and 256 KB in all. Each change is saved with the
workflow and noted in its record with the session that made it, and the side panel lists the current values.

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
| `phase` and `log` calls | 10,000 per run; later ones are dropped | runtime |
| `inputs` | 100 KB as JSON | engine |
| A prompt | 60,000 bytes sent as it is; up to 4 MiB delivered as a file (see Long prompts) | engine |
| Result kept | 1 MB (the asking agent gets the first 20 KB with a note; `read_result` gives the rest in pages of 20 KB by default; the window shows up to 64 KB) | engine |
| A session's answer | whole to the script (up to 1 MB); 20 KB in a `delegate` result, the rest through `read_result` once its turn has ended | engine |
| Requests waiting to be allowed | 1 per session | engine |
| `ask` | one question at a time, up to 10 options; the question up to 2,000 bytes, a label up to 200, a written answer up to 4,000 | engine |
| `schema` | 20,000 bytes as JSON, 16 levels deep; at most 2 re-asks per call | engine |
| `retries` | 0 to 3 per `agent()` call | engine |
| `timeout_minutes` | more than 0, at most 240, per `agent()` call | engine |

The `run_workflow` call waits until the person allows or declines the workflow: up to 10 minutes for Claude Code and
50 seconds for other agents (Codex gives up on a tool after a minute); past that it answers that the workflow still
waits. When a workflow ends or is stopped, nothing more starts and its sessions still working are stopped. A session's
agent stops once its turn is over; `plyfold.reply` starts it again. A repository needs a commit, since each session
works in a worktree of its own.

`plyfold.ask` shows its question above the asking session's composer, marks that session as waiting for the person
in the sidebar and its tab, and posts a notification. The program waits until the question is answered; there is no
time limit besides the workflow's own, and stopping the workflow ends the wait. The question and the answer are kept
in the workflow's record.

The spending limits and per-profile budgets that already exist apply to each session as usual. A session that hits a
usage limit fails its `agent()` call. It does not fall back to another profile on its own unless the profile names
a fallback.

## Governance

A workflow runs under limits the agent proposes in `run_workflow` and the person confirms when allowing it:

| Argument | What it limits | Default |
| --- | --- | --- |
| `access` | The sandbox its sessions run in, without asking: `read_only` (read and search files), `workspace_write` (also edit inside their own worktree) or `full_access` (also run commands). Only `full_access` reads files outside the worktree and the repository, and none of the three lets the edit tools change anything outside the worktree. The first two also run plain commands that only read inside those folders, such as `ls`, `cat`, `grep`, `sed -n` and `git log`, also joined with pipes, `&&`, `;` and `for`; anything Plyfold cannot tell is refused. A fourth level, `unrestricted`, is the person's to choose (see below). The approval card shows what each level allows and lets the person pick another. The old names `read`, `edit` and `commands` are still accepted | `full_access` |
| `profiles` | The only profiles `plyfold.agent` may use | any |
| `max_sessions` | Sessions it may start in all | 50 |
| `budget_tokens` | Tokens its sessions may use in all, counted from their usage after each turn; past it nothing more starts and the workflow fails with the reason | none |

A workflow's sessions never ask the person for permission. Plyfold answers each request by the access level and
declines the rest, which the agent sees as a refusal. Reading outside the session's worktree and the repository
needs `full_access`, whose commands can read there anyway. Editing outside the worktree with the edit tools is declined at
these three levels. Where the agent has a mode that asks before acting
(Claude Code's `default`, Codex's `read-only`, Antigravity's `default`), Plyfold switches the session to it, so every
action comes to Plyfold to answer, and keeps it there: while the workflow runs, the session's mode cannot be changed
(a mode that never asks, such as `yolo`, would skip Plyfold's answers). Sessions started with `delegate` work the same
way, with the sandbox the caller gives: `workspace_write` by default, so a task that runs tests or builds needs
`full_access`. A caller that has a ceiling of its own gives at most that. `full_access` needs the person's agreement,
once for each call, on a permission card in the session that asks; there is no card when that session's mode already
runs commands without asking (`bypassPermissions`, `agent-full-access`, `yolo`) or the repository's settings allow
commands. When the person declines or does not answer in time, nothing starts and the agent is told so.

Above `full_access` is `unrestricted`: every request is allowed, edits outside the worktree included. Only the person can
choose it, in the window, after a warning: changes outside a worktree appear in no diff, and Rewind cannot undo them. An
agent that asks for it with `run_workflow`, `run_ultra_workflow` or `delegate` is refused, and a linked phone can allow it
only when it was chosen on the computer.

Each workflow keeps a record (up to 1,000 lines): when it was allowed and with which limits, each session started and
ended, each re-ask and retry, each tool request Plyfold declined, the budget being reached, and how it finished. The side panel shows the
record, the access level and the tokens used.

## In the window

- **Workflow card** in the parent's transcript: the title, the current phase, and a row per session (state, profile,
  last line, and the re-asks and retries it took, when it took any). Each row opens its session. The card has a Stop button, which stops the script and every session it
  started.
- **Sidebar**: the sessions a workflow started are grouped under it, collapsed by default.
- **Needs you**: a workflow waiting to be allowed, a `plyfold.ask` question, and the permission requests and errors of
  the sessions it started are listed under the workflow in the title bar's inbox, with every other request waiting on
  the person. So are an Ultra Workflow's `ask_person` questions, a task whose run failed (until the orchestrator judges
  or restarts it), and a workflow that failed while Plyfold was open; Mark read sets the last two aside. Allowing in place gives the sessions the access the workflow asked for (open it to choose another); a
  question with options that takes one answer is answered in place, other questions open the asking session.
- **Comparison**: sessions started on one task are tagged with the workflow id. The comparison and merge tools can
  take them as candidates.

## Ultra Workflows

An Ultra Workflow is a workflow whose coordinator is an agent session instead of a script. The person (through an
agent) gives a goal; Plyfold always starts one orchestrator session, which plans and runs everything through tools of
its own while Plyfold enforces the rules. It is a workflow of another kind, not a separate system: the record, the
approval card, the access levels, the declared commands, the budget, the session limit, the concurrency queue and the
sessions it starts are a script workflow's. Use it for a large goal whose steps cannot be written down in advance; use
`run_workflow` when they can.

### Starting

`run_ultra_workflow` (in `plyfold-mailbox`, for the same sessions as `run_workflow`) takes:

| Argument | What it is | Default |
| --- | --- | --- |
| `goal` | What the work must achieve, standing alone (up to 20,000 bytes) | required |
| `title` | Shown on the workflow card | the start of the goal |
| `profile` | The orchestrator's profile | the asking session's |
| `profiles` | The only profiles its tasks may use | any |
| `access` | The ceiling: the most any of its sessions (the orchestrator too) may do | `full_access` |
| `commands` | The commands `run_check` may run, exactly as written | none |
| `budget_tokens` | Tokens all its sessions may use, the orchestrator's included | none |
| `max_sessions` | Sessions it may start besides the orchestrator | 50 |
| `concurrency` | Task sessions working at once (the orchestrator takes no place) | 4, at most 8 |

One the person starts in the window runs at once: they set its limits there. One an agent asks for waits for the person
on the same approval card as a workflow. Instead of a script, the card shows the goal and the
orchestrator's profile, with the allowed profiles, the access ceiling (which the person can lower), the commands and
the limits. Nothing is checked by a dry run, since there is no script. Once allowed, Plyfold starts the orchestrator
in a worktree of its own, a child of the asking session like any workflow session, and sends it the instructions
below, the limits and the goal.

### The orchestrator's tools

Only the orchestrator of a running Ultra Workflow gets these tools (and not the `workflow_state_*` tools its task
sessions get). Each call is noted in the workflow's record as a `tool` line, a refused one with why.

| Tool | What it does |
| --- | --- |
| `plan_set({ tasks: [{ id, title, detail, depends_on, profile?, access?, workspace? }] })` | Replaces the plan the person sees. A task keeps its state by id. A task that was started (running, ended or done) cannot be removed. Dependencies must name tasks of the same plan, without a cycle; profiles must be allowed. Returns the plan and the tasks ready to start |
| `task_start({ id, prompt, profile?, model?, effort?, access?, workspace?, from_task?, files?, schema?, retries? })` | Starts a session for a planned task (or one whose run ended, again) once every task it depends on is done; otherwise it refuses and names the tasks that are not. The plan's `profile`, `access` and `workspace` apply unless the call gives others. `from_task` starts its worktree from a task's finished work (as `from` does). `files` names attached files the session gets. Beyond the concurrency the task waits for a free place (status `queued`). Returns at once |
| `task_wait({ ids?, any?, timeout_seconds })` | Waits for started tasks to end: by default every running task and the ended ones not yet reported; with `any: true` until the first ends. Returns `{ tasks, running, timed_out }`, each task with its status, `outcome` (`done`, `failed` or `stopped`), `answer`, `data` (with a schema), `branch`, `changes` and `error`. An answer over 20,000 bytes is written to a file where the orchestrator can read it, as long prompts are, and comes as `answer_file` with its size and start. The wait is at most what the orchestrator's agent waits for a tool (10 minutes for Claude Code, 50 seconds for others) |
| `task_reply({ id, prompt, files?, schema? })` | A follow-up in a task's session once its run ended and before it was judged |
| `task_done({ id, outcome: "done" \| "skipped", note })` | The orchestrator's judgment. Only done tasks count as met dependencies |
| `run_check({ command, task? })` | Runs a declared command in a task's worktree once its run ended, or in the orchestrator's own; the result is `plyfold.run`'s |
| `state_get({ key? })`, `state_set({ key, value })` | The workflow's shared state, as `plyfold.state` |
| `ask_person({ question, options? })` | Asks the person (the inbox and the composer show it, as `plyfold.ask`). Returns the answer if it comes while the call waits, else `status: "waiting"`; the answer then arrives in the next message, or in `task_wait`'s `answers` |
| `finish({ summary, result?, branches? })` | Ends the workflow: its result is `{ summary, result, branches }`, and the summary goes to the session that started it as a workflow's result does. Tasks still running are stopped. The orchestrator should end its turn; one still working 10 seconds later is stopped |

### What Plyfold enforces

- **Dependencies**: `task_start` refuses a task until every task it depends on is done.
- **Access ceiling**: a task asking for more than the workflow's access gets the workflow's access; a `shared` or
  `none` workspace is read only, as for `plyfold.agent`.
- **Profiles, commands, budget, sessions, concurrency**: as for a script workflow. The budget counts the orchestrator's
  tokens too; the session limit does not count the orchestrator.
- **Time**: 4 hours from when the person allowed it; then the workflow stops as failed.
- **Record**: every tool call, each task session started and ended, restarts, wake-ups and reminders.

Plyfold also keeps the orchestrator going:

- If its turn fails (an agent error, a crash), Plyfold restarts it once in the same session with a prompt that quotes
  the error and lists the plan with each task's state. A second failure fails the workflow.
- If its turn ends without `finish` while tasks are still running (or a question waits for the person), Plyfold waits
  and wakes it when one ends, with what ended (as `task_wait` reports it) and any answers.
- If its turn ends without `finish` and nothing is running, Plyfold asks it once to continue or finish. If the next turn
  also ends that way, the workflow stops as failed.

The orchestrator's agent stops between turns, like any workflow session, and is reopened for the next one.

### Orchestrator instructions

The first prompt is `ORCHESTRATOR_INSTRUCTIONS` (in `crates/plyfold-core/src/workflow/ultra.rs`), then the limits and
the goal. It names the tools above and asks the orchestrator to:

1. plan first, with dependencies, before starting any task, keeping tasks small and independent where it can;
2. start every task whose dependencies are done, and build on finished work with `from_task` instead of redoing it;
3. verify with `run_check` (and the answer and changes) before calling a task done, and `task_reply` or start it again
   when it falls short;
4. prefer typed results (`schema`) for anything it must compare or count;
5. integrate the final work into one branch, with a last task that starts from the right predecessor and brings in
   the others;
6. call `finish` with what changed and where: the branch to merge, what was verified and what is left.

### In the window

**Starting.** The person can ask for one without an agent writing the call, in two places:

- A new session's draft: the **Ultra Workflow** tab (or `/ultra-workflow` in its "/" menu, which switches to it). The
  text is the goal.
- A coding session's composer: `/ultra-workflow` in the "/" menu opens a form above the composer with the goal (what
  was typed after the command, if anything) and the orchestrator's profile (the session's own by default).

Both show the request as rows in the order it works: the orchestrator's profile, the tasks (the profiles they may use,
their access, how many) and the commands its checks may run. Each row says what is set and opens on click. They start
with the engine's defaults: any profile for its tasks, `full_access` as the
ceiling, no commands, 50 sessions, 4 at once, no budget. The form checks what `run_ultra_workflow` would refuse (an
empty goal or one over 20,000 bytes, an unknown profile, more than 10 commands or one over 500 bytes, numbers out of
range) before sending. Starting it asks nothing more, since the person chose the limits (unrestricted access is
confirmed when it is chosen). It runs under that session (the draft starts its session first, without a prompt), in the
workflow's own tab. From a draft, the tab takes the draft's place. A request from an agent is shown in the tab in full,
and nothing runs until the person allows it there or on the card above the asking session's composer. The result comes back to the asking session as a message, as for any workflow.

**Attached files.** The person can attach files and images to the goal and when carrying the workflow on (paste, drop, the
attach key or `@`): at most 20 at once, 32 MB each, no folders. Plyfold copies each as it is at that moment to
`ultra-files/<workflow>/` in its data folder (`workflow/files.rs`), since the work happens in other worktrees, where a
file that was never committed does not exist. The orchestrator gets them with its prompt and is told their names. Task
sessions do not see them unless the orchestrator names them in `files`. Each session gets its own copy, in
`.plyfold/files/` of its worktree, kept out of git like long prompts. Two files of one name are told apart (`spec-2.md`).
The copies are deleted with the session that asked for the workflow. An agent that asks for an Ultra Workflow cannot
attach files.

**Following.** An Ultra Workflow has a tab of its own (`ultra:<session>:<workflow>`, `UltraPane.tsx`), which comes back
after a restart. It opens from the strip on top of the asking session while the workflow waits or runs, from its card
and result in the transcript, from the workflow side panel and from the inbox.

The main column holds what matters now, from the top:

- **A question** the orchestrator asks the person.
- **The result**, once it ended: why it failed, the summary, and the branches `finish` named (a branch opens the Git
  tab of the session it belongs to).
- **The goal**, its first lines until expanded.
- **The orchestrator**: its state, its profile, and how often Plyfold restarted, woke or reminded it.
- **The plan as a map**: one row per stage, each task after every task it depends on, with a line from each dependency
  (dashed until that task is done). A stage wraps to the width there is, and a line that passes other rows runs beside
  them (`state/ultraMap.ts`). A task shows its state as an icon (waiting on dependencies, ready, queued, working,
  waiting for permission, waiting for review, failed, stopped, done, skipped), its title, profile, time and the number
  of runs when it ran more than once.

The side column holds the rest (over the main one in a narrow pane). It can be closed, and stays as it was left:

- **The overview**, shown first: the limits and how much of them is used, the commands, every session it started (a
  task's earlier runs included), any result data, the shared state and the record.
- **What is selected** in the plan: a task's detail, dependencies, note and error with its session's conversation, or
  the orchestrator's conversation. Pressing it again goes back to the overview.

While it waits to be allowed, the main column has the goal, the commands and the access to choose, and the limits stay
beside them. While its session starts, the same screen says so (`UltraStarting.tsx`; both use `UltraFrame.tsx`).

**In the sidebar.** `ultra_runs` lists every Ultra Workflow in a few fields each, kept in the store as `ultraRuns`
(`state/store/ultraRuns.ts`), since whole records are read per session and dropped again. A session in which nothing had
been said before the workflow was asked for (`own`) is there only for it: `UltraRow.tsx` takes the place of its row, and
opening the session from search or a notification opens the workflow, unless the session itself waits for an answer or
failed. In other sessions the workflow gets a row below the session's.

**Carrying it on.** Below an ended Ultra Workflow (done, failed or stopped, but not one that was never allowed) is a box
for a change or more work; after a failure or a stop it may be sent empty, to go on from where it was. Only the person
can do this (`continue_ultra_workflow`). The record runs again: the plan, the shared state and the sessions stay, the
result moves to the earlier results in the overview (`follow_ups` in the `ultra` column), and the orchestrator's session
is reopened with the request, how it had ended and the plan. When that conversation is gone, a new orchestrator gets the
instructions and the goal as well. Tasks that were running when it ended count as ended (or as planned when they had no
session yet). Access, profiles and commands stay as they were allowed; the session limit, the budget and the four hours
count anew. The new result goes to the asking session like the first.

The sidebar groups the orchestrator and the task sessions under the session that asked, as for a script workflow.

## Where it lives in the code

- `crates/plyfold-workflow` (new): the QuickJS runtime, the `plyfold` API bindings, limits, and the queue. It talks to
  the engine through a small trait (`start`, `reply`, `wait`, `stop`), so it can be tested with a fake engine.
- `plyfold-core`: workflow records (`workflows` table: id, parent session, script, state, result), the
  `workflow_of` column on sessions, delivery of the result, and the `run_workflow` and `workflow_status` tools in the
  mailbox MCP server. Ultra Workflows live in `workflow/ultra.rs` (the orchestrator, its tools and its supervision);
  their goal and plan are the `ultra` column of the `workflows` table.
- Desktop: the approval card, the workflow card, the Ultra Workflow tab, sidebar grouping, and settings for the limits.

## Phases

Claude Code sessions use `delegate` in place of their own subagents by default (Settings → Sessions → Run subagents
as Plyfold sessions). Plyfold passes `_meta` that disallows the Agent and Task tools and appends instructions to the
system prompt: delegate with the session's own profile and a short `wait_seconds`, then keep working or end the turn.
The reason is steering: a message the person sends mid-turn reaches Claude Code at the next tool boundary, and a
foreground subagent is one long tool call, so the message waited until the subagent ended. Side chats, conversations
and delegated sessions are left as they are.

Delegation (`delegate`, `list_profiles`) is already in: a session started this way is the building block
`plyfold.agent()` reuses.

1. Done: runtime and engine. `plyfold-workflow` with `agent`, `reply`, `phase`, `log` and the return value, the queue
   and limits, the `run_workflow` MCP tool, result delivery, and tests with the mock agent.
2. Done: the window. Plyfold asks the person to allow the script above the composer, like a tool permission (the
   script, `inputs` and the default profile on request; Allow and Deny are Plyfold's own, so an agent's
   auto-approval cannot run it). The Workflows tab of the side panel shows the phases, each session (state, profile,
   model, effort, time, tool use, and on expanding, its prompt and the files it read and changed), the log, the
   result and Stop; the transcript keeps a short card and the outcome as a fold. Sessions a workflow starts are children of the parent
   (`delegate_of`), so the sidebar groups them like delegated sessions.
3. Next: `workspace: "shared"` and `"none"`, "allow from this session", comparison and merge integration, and
   per-workflow budgets.

## Open questions

- Should a workflow be allowed to start workflows (nested)? Proposed: no, `run_workflow` is not offered to sessions
  a workflow started.
- Should `workspace: "shared"` allow edits when only one session uses it? Proposed: no, shared is read-only (like a
  side chat), so parallel sessions never edit one folder.
- Approval per workflow or per session? Proposed: per workflow, with "allow from this session" for repeated runs.
