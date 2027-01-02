import { computerOf } from "./computerMark";
import { Channel, invoke, invokeEach, invokeOn, onLinkedEvent } from "./ipc";
import type { AttachmentWire } from "./attachments";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import type {
  RewindTurn,
  AppInfo,
  AppSettings,
  LinkedComputer,
  LinkState,
  RemoteAccess,
  RemoteStatus,
  ApprovalMode,
  Category,
  CandidateChecks,
  CandidateComparison,
  CandidateEvidence,
  CombineOutcome,
  CombinePick,
  CheckLog,
  CheckReport,
  PrFeedback,
  ContextBreakdown,
  CheckResult,
  DailyLimit,
  ComparisonRecord,
  ComparisonSummary,
  ComparisonFilter,
  ComparisonHistoryPage,
  CliSession,
  Diff,
  DirCandidate,
  EngineEvent,
  EventRecord,
  HistoryCursor,
  ContentSearch,
  FileHit,
  Skill,
  FoundComputer,
  WaitingDevice,
  FormAnswer,
  GitCheckout,
  GitHistory,
  GitInfo,
  SyncOutcome,
  ProfileDetail,
  ProfileForm,
  PendingMail,
  ProfileSummary,
  ProfileUsage,
  QuotaReport,
  GhStatus,
  PullRequest,
  BranchStatus,
  RegistryAgent,
  AgentInfo,
  AgentLaunch,
  DirEntry,
  FileState,
  SessionInfo,
  SessionRecord,
  ToolActivity,
  WorkflowAccess,
  UltraRequest,
  UltraRun,
  WorkflowRecord,
  SettingsView,
  WtStatus,
  StartBranches,
  GithubCloneProgress,
  GithubEntry,
  GithubItem,
  GithubLink,
  GithubListKind,
  GithubRepo,
  TextFile,
  WriteOutcome,
  RepoEntry,
  RepoFileConfig,
  RepoSettings,
  SetupProgress,
  QueuedTask,
  McpServerForm,
  ShellEvent,
  PluginInfo,
  SourceItem,
  PackagePreview,
  RegistryPlugin,
  Provider,
  ProviderModel,
  SlashCommand,
  KeptBranch,
  UnmergedBranch,
  EmptiedTrash,
  UntrustedRepo,
} from "./types";

// Thin wrappers around the app's commands (crates/plyfold-host/src/dispatch.rs, and src-tauri/src/lib.rs for the desktop ones). Argument names follow the Rust side's camelCase conversion
export const api = {
  listProfiles: () => invoke<ProfileSummary[]>("list_profiles"),
  saveDailyLimit: (name: string, limit: DailyLimit) => invoke<void>("save_daily_limit", { name, limit }),
  registryAgents: () => invoke<RegistryAgent[]>("registry_agents"),
  addRegistryAgent: (id: string) => invoke<void>("add_registry_agent", { id }),
  removeRegistryAgent: (id: string) => invoke<void>("remove_registry_agent", { id }),
  agents: () => invoke<AgentInfo[]>("agents"),
  updateAgent: (id: string) => invoke<void>("update_agent", { id }),
  resetAgent: (id: string) => invoke<void>("reset_agent", { id }),
  saveAgent: (id: string, launch: AgentLaunch) => invoke<void>("save_agent", { id, launch }),
  listSessions: () => invoke<SessionRecord[]>("list_sessions"),
  /** The log as the transcript is built from it, and the latest event it covers */
  /** The next part of a session's log: from the start, or from the `next` of the part before (null at the end) */
  /** `whole`: also what came before the context was reset */
  sessionHistory: (id: string, from: HistoryCursor | null, whole = false) =>
    invoke<{ events: EventRecord[]; upto: number; next: HistoryCursor | null }>("session_history", { id, from, whole }),
  /** The next part of the transcript saved for a session, when the log has not grown since */
  transcriptPages: (id: string, format: number, from = 0) => invoke<{ pages: unknown[]; next: number | null } | null>("transcript_pages", { id, format, from }),
  saveTranscriptPages: (id: string, format: number, upto: number, pages: string[]) => invoke<boolean>("save_transcript_pages", { id, format, upto, pages }),
  /** `branch`: where a worktree starts (null: the remote's default branch) and the text its branch is named after */
  startSession: (
    args: { profile: string; repo: string; title: string; worktree: boolean; branch?: { base?: string | null; hint?: string | null } },
    created?: (record: SessionRecord) => void,
  ) => invoke<SessionRecord>("start_session", { ...args, created: new Channel(created) }),
  /** The branches a new session in this folder can start from; with `fetch`, the remote is fetched first (briefly) */
  githubLink: (link: string, folder: string | null) => invoke<GithubLink>("github_link", { link, folder }),
  githubItem: (link: string) => invoke<GithubItem | null>("github_item", { link }),
  githubRepos: () => invoke<GithubRepo[]>("github_repos"),
  githubRepoOf: (path: string) => invoke<string | null>("github_repo_of", { path }),
  githubList: (repo: string, kind: GithubListKind, query: string) => invoke<GithubEntry[]>("github_list", { repo, kind, query }),
  githubClone: (id: string, link: string) => invoke<string>("github_clone", { id, link }),
  githubCancelClone: (id: string) => invoke<void>("github_cancel_clone", { id }),
  githubStart: (path: string, link: string, head: string | null) => invoke<{ base: string | null; setup: string | null }>("github_start", { path, link, head }),
  startBranches: (path: string, fetch: boolean) => invoke<StartBranches>("start_branches", { path, fetch }),
  startChat: (profile: string, title: string, created?: (record: SessionRecord) => void) =>
    invoke<SessionRecord>("start_chat", { profile, title, created: new Channel(created) }),
  startShell: (session: string, command: string, onEvent: (e: ShellEvent) => void) =>
    invoke<number>("start_shell", { session, command, output: new Channel<ShellEvent>(onEvent) }),
  stopShell: (run: number) => invoke<void>("stop_shell", { run }),
  reopenSession: (id: string) => invoke<void>("reopen_session", { id }),
  suspendSession: (id: string) => invoke<void>("suspend_session", { id }),
  restartSession: (id: string) => invoke<void>("restart_session", { id }),
  /** The agent starts over with an empty context; its next prompt carries `handoff` */
  resetContext: (id: string, handoff: string | null) => invoke<SessionRecord>("reset_context", { id, handoff }),
  /** Have the agent write the note to carry over a reset */
  writeHandoff: (id: string) => invoke<string>("write_handoff", { id }),
  changeFolder: (id: string, path: string) => invoke<SessionRecord>("change_folder", { id, path }),
  forkSession: (id: string, newWorktree: boolean) => invoke<SessionRecord>("fork_session", { id, newWorktree }),
  /** A new session that carries on from one of `id`'s messages: `turns` are the exchanges before it, and with `files`
   * its worktree is reset to `tree` (the folder before that turn; the folder as it is now when null) */
  rewindSession: (id: string, turns: RewindTurn[], tree: string | null, files: boolean) => invoke<SessionRecord>("rewind_session", { id, turns, tree, files }),
  /** A new session that carries on from one of `id`'s agent replies, on `profile` (the session's own when null): `turns`
   * are the exchanges up to and including it, and its worktree holds `tree` (the folder after that reply's turn; the
   * folder as it is now when null) */
  forkSessionAt: (id: string, turns: RewindTurn[], tree: string | null, profile: string | null) =>
    invoke<SessionRecord>("fork_session_at", { id, turns, tree, profile }),
  openSideChat: (id: string) => invoke<SessionRecord>("open_side_chat", { id }),
  closeSideChat: (id: string) => invoke<void>("close_side_chat", { id }),
  setReviewer: (id: string, profile: string | null) => invoke<SessionRecord>("set_reviewer", { id, profile }),
  reviewNow: (id: string) => invoke<string | null>("review_now", { id }),
  handOver: (id: string, profile: string) => invoke<SessionRecord>("hand_over", { id, profile }),
  listCliSessions: (profile: string, repo: string) => invoke<CliSession[]>("list_cli_sessions", { profile, repo }),
  adoptCliSession: (profile: string, repo: string, acpSessionId: string, title: string, worktree: boolean, created?: (record: SessionRecord) => void) =>
    invoke<SessionRecord>("adopt_cli_session", { profile, repo, acpSessionId, title, worktree, created: new Channel(created) }),
  recordComparison: (record: ComparisonRecord) => invoke<void>("record_comparison", { record }),
  comparisonHistory: (filter: ComparisonFilter) => invoke<ComparisonHistoryPage>("comparison_history", { filter }),
  setComparisonReason: (runGroup: string, reason: string) => invoke<void>("set_comparison_reason", { runGroup, reason }),
  deleteComparison: (runGroup: string) => invoke<void>("delete_comparison", { runGroup }),
  compareVerdict: (group: string, profile: string, instruction: string, facts: [string, string][]) =>
    invoke<string>("compare_verdict", { group, profile, instruction, facts }),
  compareSummary: (group: string, profile: string, instruction: string) => invoke<ComparisonSummary>("compare_summary", { group, profile, instruction }),
  comparisonSelection: (id: string) => invoke<{ tree: string; files: string[] }>("comparison_selection", { id }),
  combineComparison: (base: string, source: string, sourceTree: string, picks: CombinePick[]) =>
    invoke<SessionRecord>("combine_comparison", { base, source, sourceTree, picks }),
  compareCandidates: (base: string, source: string) => invoke<CandidateComparison>("compare_candidates", { base, source }),
  previewCombine: (base: string, source: string, sourceTree: string, picks: CombinePick[]) =>
    invoke<CombineOutcome[]>("preview_combine", { base, source, sourceTree, picks }),
  comparisonReview: (id: string, profile: string) => invoke<string | null>("comparison_review", { id, profile }),
  candidateEvidence: (id: string) => invoke<CandidateEvidence>("candidate_evidence", { id }),
  comparisonRevision: (id: string) => invoke<string>("comparison_revision", { id }),
  saveCandidateChecks: (id: string, checks: CandidateChecks) => invoke<void>("save_candidate_checks", { id, checks }),
  hasContextBreakdown: (session: string) => invoke<boolean>("has_context_breakdown", { session }),
  contextBreakdown: (session: string) => invoke<ContextBreakdown | null>("context_breakdown", { session }),
  checkReport: (session: string, command: string, exitCode: number | null, output: string) =>
    invoke<CheckReport | null>("check_report", { session, command, exitCode, output }),
  renameSession: (id: string, title: string) => invoke<void>("rename_session", { id, title }),
  closeSession: (id: string) => invoke<void>("close_session", { id }),
  deleteSession: (id: string, removeWorktree: boolean) => invoke<KeptBranch | null>("delete_session", { id, removeWorktree }),
  unmergedCommits: (ids: string[]) => invokeEach<UnmergedBranch>("unmerged_commits", ids),
  uncommittedFiles: (ids: string[]) => invokeEach<[string, number | null]>("uncommitted_files", ids),
  worktreeSizes: (ids: string[]) => invokeEach<[string, number | null]>("worktree_sizes", ids),
  trashSession: (id: string) => invoke<SessionRecord>("trash_session", { id }),
  restoreSession: (id: string) => invoke<SessionRecord>("restore_session", { id }),
  arrangeSession: (id: string, pinned: boolean, sortRank: number | null) => invoke<SessionRecord>("arrange_session", { id, pinned, sortRank }),
  setRunGroup: (id: string, group: string | null) => invoke<SessionRecord>("set_run_group", { id, group }),
  emptyTrash: (pc: string | null, removeWorktree: boolean) =>
    pc ? invokeOn<EmptiedTrash>(pc, "empty_trash", { removeWorktree }) : invoke<EmptiedTrash>("empty_trash", { removeWorktree }),
  setUiLang: (lang: string) => invoke<void>("set_ui_lang", { lang }),
  revealFile: (path: string) => invoke<void>("reveal_file", { path }),
  readTextFile: (path: string) => invoke<TextFile>("read_text_file", { path }),
  fileHash: (path: string) => invoke<string | null>("file_hash", { path }),
  writeTextFile: (sessionId: string, path: string, text: string, expectedHash: string) =>
    invoke<WriteOutcome>("write_text_file", { sessionId, path, text, expectedHash }),
  folderIsGit: (path: string) => invoke<boolean>("folder_is_git", { path }),
  /** What the repository around this folder would have git run, when it is not trusted yet (null: it can be used) */
  untrustedRepo: (path: string) => invoke<UntrustedRepo | null>("untrusted_repo", { path }),
  trustRepo: (path: string) => invoke<void>("trust_repo", { path }),
  initGit: (path: string) => invoke<void>("init_git", { path }),
  /** Makes the folder with a git repository in it. Resolves to its full path */
  createProject: (name: string, parent: string) => invoke<string>("create_project", { name, parent }),
  listRepos: () => invoke<RepoEntry[]>("list_repos"),
  sharedMcp: () => invoke<McpServerForm[]>("shared_mcp"),
  saveSharedMcp: (servers: McpServerForm[]) => invoke<void>("save_shared_mcp", { servers }),
  scheduledResumes: () => invoke<[string, number][]>("scheduled_resumes"),
  waitingMail: () => invoke<[string, PendingMail][]>("waiting_mail"),
  sendMailNow: (session: string, mail: string) => invoke<void>("send_mail_now", { session, mail }),
  dropMail: (session: string, mail: string) => invoke<void>("drop_mail", { session, mail }),
  resumeNow: (id: string) => invoke<boolean>("resume_now", { id }),
  cancelResume: (id: string) => invoke<boolean>("cancel_resume", { id }),
  listTasks: () => invoke<QueuedTask[]>("list_tasks"),
  saveTasks: (tasks: QueuedTask[]) => invoke<void>("save_tasks", { tasks }),
  renameRepo: (path: string, name: string) => invoke<void>("rename_repo", { path, name }),
  saveRepoSettings: (path: string, settings: RepoSettings) => invoke<void>("save_repo_settings", { path, settings }),
  repoFileConfig: (path: string) => invoke<RepoFileConfig>("repo_file_config", { path }),
  answerSetup: (id: string, allow: boolean) => invoke<void>("answer_setup", { id, allow }),
  rerunSetup: (id: string) => invoke<void>("rerun_setup", { id }),
  setupProgress: (id: string) => invoke<SetupProgress | null>("setup_progress", { id }),
  openFileInEditor: (path: string) => invoke<string>("open_file_in_editor", { path }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  saveMarkdownFile: (suggestedName: string, content: string) => invoke<boolean>("save_markdown_file", { suggestedName, content }),
  openArtifactView: (reference: string) => invoke<string>("open_artifact_view", { reference }),
  openArtifactLibrary: () => invoke<string>("open_artifact_library"),
  listArtifacts: () => invoke<{ title: string; kind: string; url: string; updated_at: string }[]>("list_artifacts"),
  appInfo: () => invoke<AppInfo>("app_info"),
  readImage: (path: string) => invoke<string>("read_image", { path }),
  /** An image sent in a prompt, as a data: URL, by where it is in the log */
  promptImage: (event: number, index: number, session?: string) => {
    const pc = computerOf(session);
    return pc ? invokeOn<string | null>(pc, "prompt_image", { event, index }) : invoke<string | null>("prompt_image", { event, index });
  },
  listDir: (root: string, rel: string) => invoke<DirEntry[]>("list_dir", { root, rel }),
  fileStates: (root: string) => invoke<FileState[]>("file_states", { root }),
  filePatch: (root: string, rel: string) => invoke<string>("file_patch", { root, rel }),
  searchFiles: (root: string | null, query: string, exact: boolean) => invoke<FileHit[]>("search_files", { root, query, exact }),
  /** The skills a message in `root` can name, those of `agent` first */
  listSkills: (root: string, agent: string | null) => invoke<Skill[]>("list_skills", { root, agent }),
  /** Lines in the files under `root` that match. `id` names the view searching: its earlier search is stopped */
  searchContents: (id: string, root: string, query: string, regex: boolean, caseSensitive: boolean) =>
    invoke<ContentSearch>("search_contents", { id, root, query, regex, caseSensitive }),
  /** A file's raw bytes, up to `max` (the command refuses a larger file) */
  readFileBytes: (path: string, max: number) => invoke<ArrayBuffer>("read_file_bytes", { path, max }),
  openFileDefault: (path: string) => invoke<void>("open_file_default", { path }),
  completeDirs: (input: string) => invoke<DirCandidate[]>("complete_dirs", { input }),
  profileQuota: (profile: string) => invoke<QuotaReport>("profile_quota", { profile }),
  listPlugins: (repos: string[]) => invoke<PluginInfo[]>("list_plugins", { repos }),
  approvePlugin: (repo: string, id: string, hash: string) => invoke<void>("approve_plugin", { repo, id, hash }),
  setPluginHooks: (dir: string, enabled: boolean) => invoke<void>("set_plugin_hooks", { dir, enabled }),
  setPluginSecret: (dir: string, repo: string | null, name: string, value: string) => invoke<void>("set_plugin_secret", { dir, repo, name, value }),
  pluginSecretsSet: (dir: string, names: string[]) => invoke<string[]>("plugin_secrets_set", { dir, names }),
  pluginCommands: (id: string) => invoke<(SlashCommand & { plugin: string })[]>("plugin_commands", { id }),
  expandPluginCommand: (id: string, name: string, args: string) => invoke<string>("expand_plugin_command", { id, name, args }),
  openPluginsFolder: () => invoke<void>("open_plugins_folder"),
  takeOpenedPackages: () => invoke<string[]>("take_opened_packages"),
  previewPluginPackage: (path: string) => invoke<PackagePreview>("preview_plugin_package", { path }),
  installPluginPackage: (token: string, id: string) => invoke<void>("install_plugin_package", { token, id }),
  registryPlugins: () => invoke<RegistryPlugin[]>("registry_plugins"),
  previewRegistryPlugin: (id: string) => invoke<PackagePreview>("preview_registry_plugin", { id }),
  removePlugin: (dir: string) => invoke<void>("remove_plugin", { dir }),
  discardPluginPackage: (token: string) => invoke<void>("discard_plugin_package", { token }),
  listProviders: () => invoke<Provider[]>("list_providers"),
  providerModels: (provider: string, key: string | null, profile: string | null) => invoke<ProviderModel[]>("provider_models", { provider, key, profile }),
  usageSummary: (period: { days: number } | { since: number }) => invoke<ProfileUsage[]>("usage_summary", period),
  prompt: (id: string, text: string, attachments: AttachmentWire[] = []) => invoke<void>("prompt", { id, text, attachments, sender: thisWindow }),
  prepareProfileTask: (from: string, profiles: { name: string; address: string; computer?: string }[], text: string) =>
    invoke<string>("prepare_profile_task", { from, profiles, text }),
  prepareSessionMessage: (from: string, to: string, text: string) => invoke<string>("prepare_session_message", { from, to, text }),
  steerPrompt: (id: string, text: string, attachments: AttachmentWire[]) => invoke<boolean>("steer_prompt", { id, text, attachments }),
  cancel: (id: string) => invoke<void>("cancel", { id }),
  backgroundCommand: (id: string, toolCallId: string) => invoke<void>("background_command", { id, toolCallId }),
  cancelSubagent: (id: string, subagentId: string) => invoke<void>("cancel_subagent", { id, subagentId }),
  workflows: (session: string) => invoke<WorkflowRecord[]>("workflows", { session }),
  ultraRuns: () => invoke<UltraRun[]>("ultra_runs"),
  renameWorkflow: (id: string, title: string) => invoke<void>("rename_workflow", { id, title }),
  workflowScript: (id: string) => invoke<string>("workflow_script", { id }),
  workflowActivity: (id: string) => invoke<Record<string, ToolActivity>>("workflow_activity", { id }),
  requestUltraWorkflow: (session: string, request: UltraRequest, attachments: AttachmentWire[] = []) =>
    invoke<WorkflowRecord>("request_ultra_workflow", { session, request, attachments }),
  /** Carry an ended Ultra Workflow on; an empty prompt goes on from where it failed or was stopped */
  continueUltraWorkflow: (id: string, prompt: string, attachments: AttachmentWire[] = []) =>
    invoke<void>("continue_ultra_workflow", { id, prompt, attachments }),
  approveWorkflow: (id: string, access?: WorkflowAccess) => invoke<void>("approve_workflow", { id, access: access ?? null }),
  denyWorkflow: (id: string) => invoke<void>("deny_workflow", { id }),
  answerWorkflow: (id: string, answer: string | string[]) => invoke<void>("answer_workflow", { id, answer }),
  stopWorkflow: (id: string) => invoke<void>("stop_workflow", { id }),
  answerForm: (id: string, formId: string, answer: FormAnswer) => invoke<void>("answer_form", { id, formId, answer }),
  respondPermission: (id: string, permissionId: string, optionId: string | null) => invoke<void>("respond_permission", { id, permissionId, optionId }),
  setByCategory: (id: string, category: Category, value: string) => invoke<void>("set_by_category", { id, category, value }),
  getApprovalMode: (id: string) => invoke<ApprovalMode>("get_approval_mode", { id }),
  setApprovalMode: (id: string, mode: ApprovalMode) => invoke<void>("set_approval_mode", { id, mode }),
  sessionInfo: (id: string) => invoke<SessionInfo | null>("session_info", { id }),
  // `generation` names what the window knows has changed (a commit it made, the session's status): reads with the
  // same one may share a git run that is already going, a read with a new one never joins an older run
  sessionDiff: (
    id: string,
    scope?: { kind: "working" | "session" } | { kind: "branch"; target: string } | { kind: "turn"; before: string; after: string },
    generation?: string,
    options?: { ignore_whitespace?: boolean },
  ) => invoke<Diff>("session_diff", { id, scope, generation, options }),
  sessionDiffStats: (id: string, workingOnly = false, generation?: string) =>
    invoke<{ files: number; added: number; removed: number }>("session_diff_stats", { id, workingOnly, generation }),
  candidateDiffSnapshot: (id: string, generation?: string) => invoke<[string, Diff]>("candidate_diff_snapshot", { id, generation }),
  diffBranches: (id: string) => invoke<[string | null, GitHistory["branches"]]>("diff_branches", { id }),
  worktreeStatus: (id: string) => invoke<WtStatus>("worktree_status", { id }),
  /** Rename the session's branch while it has not been pushed; the new name */
  renameBranch: (id: string, name: string) => invoke<string>("rename_branch", { id, name }),
  /** With `paths`, only those files (relative to the checkout) go into the commit */
  commitSession: (id: string, message: string, paths?: string[]) => invoke<string>("commit_session", { id, message, paths }),
  mergeSession: (id: string, comparison?: ComparisonRecord) =>
    invoke<{ target: string; cleaned: boolean; history_error: string | null; cleanup_error: string | null }>("merge_session", { id, comparison }),
  getSettings: () => invoke<SettingsView>("get_settings"),
  saveSettings: (settings: AppSettings) => invoke<void>("save_settings", { settings }),
  /** Color the window again after a plugin with its theme changed */
  refreshWindowTheme: () => invoke<void>("refresh_window_theme"),
  remoteStatus: () => invoke<RemoteStatus>("remote_status"),
  linkList: () => invoke<LinkedComputer[]>("link_list"),
  /** Start hearing from the linked computers: "link" says when one is there, or no longer */
  linkFollow: () => invoke<void>("link_follow"),
  /** Computers in the person's network that can be linked */
  linkFound: () => invoke<FoundComputer[]>("link_found"),
  linkAdd: (address: string, code: string) => invoke<LinkedComputer>("link_add", { address, code }),
  linkRemove: (id: string) => invoke<void>("link_remove", { id }),
  linkState: (id: string) => invoke<LinkState>("link_state", { id }),
  /** What a linked computer has going on, read when it connects */
  sessionsOn: (pc: string) => invokeOn<SessionRecord[]>(pc, "list_sessions"),
  ultraRunsOn: (pc: string) => invokeOn<UltraRun[]>(pc, "ultra_runs"),
  resumesOn: (pc: string) => invokeOn<[string, number][]>(pc, "scheduled_resumes"),
  mailOn: (pc: string) => invokeOn<[string, PendingMail][]>(pc, "waiting_mail"),
  profilesOn: (pc: string) => invokeOn<ProfileSummary[]>(pc, "list_profiles"),
  usageOn: (pc: string, days: number) => invokeOn<ProfileUsage[]>(pc, "usage_summary", { days }),
  remotePair: () => invoke<{ code: string; expires_at: number }>("remote_pair"),
  /** Also lets in a device that waits for approval */
  remoteSetAccess: (id: string, access: RemoteAccess) => invoke<void>("remote_set_access", { id, access }),
  remoteWaiting: () => invoke<WaitingDevice[]>("remote_waiting"),
  remoteRename: (id: string, name: string) => invoke<void>("remote_rename", { id, name }),
  remoteUnpair: (id: string) => invoke<void>("remote_unpair", { id }),
  revealPath: (which: "config" | "data") => invoke<void>("reveal_path", { which }),
  /** Push the branch and open a PR. Plugins' pr_create hooks win over the given title and body */
  createPr: (id: string, draft?: { title?: string; body?: string }) => invoke<string>("create_pr", { id, title: draft?.title, body: draft?.body }),
  ghStatus: (id: string) => invoke<GhStatus>("gh_status", { id }),
  gitInfo: (id: string, original = false, generation?: string) => invoke<GitInfo>("git_info", { id, original, generation }),
  gitHistory: (id: string) => invoke<GitHistory>("git_history", { id }),
  gitCheckout: (id: string, target: GitCheckout) => invoke<void>("git_checkout", { id, target }),
  gitFetch: (id: string) => invoke<void>("git_fetch", { id }),
  gitPush: (id: string) => invoke<string>("git_push", { id }),
  gitPull: (id: string) => invoke<void>("git_pull", { id }),
  gitSync: (id: string) => invoke<SyncOutcome>("git_sync", { id }),
  gitAbort: (id: string) => invoke<void>("git_abort", { id }),
  commitMessage: (id: string) => invoke<string>("commit_message", { id }),
  pullRequest: (id: string) => invoke<PullRequest | null>("pull_request", { id }),
  checkLog: (id: string, pr: string, job: number) => invoke<CheckLog>("check_log", { id, pr, job }),
  prFeedback: (id: string, pr: string) => invoke<PrFeedback>("pr_feedback", { id, pr }),
  /** Link a PR to the session by number or URL; null goes back to the one of its branch */
  setPullRequest: (id: string, reference: string | null) => invoke<SessionRecord>("set_pull_request", { id, reference }),
  branchStatus: (id: string, fresh = false) => invoke<BranchStatus[]>("branch_status", { id, fresh }),
  sourceItems: (dir: string, repo: string | null, source: string, query: string) => invoke<SourceItem[]>("source_items", { dir, repo, source, query }),
  openInEditor: (id: string) => invoke<string>("open_in_editor", { id }),
  discardSessionChanges: (id: string) => invoke<void>("discard_session_changes", { id }),
  /** The models a custom endpoint lists itself. Without a key, the profile's saved one, for the address saved with it */
  endpointModels: (agent: string, baseUrl: string, key: string | null, profile: string | null) =>
    invoke<ProviderModel[]>("endpoint_models", { agent, baseUrl, key, profile }),
  profileModels: (name: string) => invoke<ProviderModel[]>("profile_models", { name }),
  setProfileModel: (name: string, model: string) => invoke<void>("set_profile_model", { name, model }),
  profileDetail: (name: string) => invoke<ProfileDetail>("profile_detail", { name }),
  saveProfile: (form: ProfileForm, original: string | null) => invoke<void>("save_profile", { form, original }),
  setProfileKey: (name: string, value: string) => invoke<void>("set_profile_key", { name, value }),
  deleteProfile: (name: string) => invoke<void>("delete_profile", { name }),
  checkProfile: (name: string) => invoke<CheckResult>("check_profile", { name }),
  /** What a profile's agent offers now (models, efforts, modes, commands), read without a visible session */
  profileOptions: (name: string) => invoke<SessionInfo>("profile_options", { name }),
};

/** What a browser pane's webview reports (see browser.rs) */
interface BrowserEvent {
  label: string;
  kind: "navigated" | "loading" | "loaded" | "title" | "new_window";
  url: string | null;
  title: string | null;
}

export const browser = {
  open: (label: string, url: string, r: BrowserRect) => invoke<void>("browser_open", { label, url, rect: r }),
  bounds: (label: string, r: BrowserRect) => invoke<void>("browser_bounds", { label, rect: r }),
  show: (label: string, visible: boolean) => invoke<void>("browser_show", { label, visible }),
  navigate: (label: string, url: string) => invoke<void>("browser_navigate", { label, url }),
  reload: (label: string) => invoke<void>("browser_reload", { label }),
  history: (label: string, delta: -1 | 1) => invoke<void>("browser_history", { label, delta }),
  close: (label: string) => invoke<void>("browser_close", { label }),
};
export interface BrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function onGithubClone(handler: (e: GithubCloneProgress) => void): Promise<UnlistenFn> {
  return listen<GithubCloneProgress>("github-clone", (msg) => handler(msg.payload));
}

export function onBrowserEvent(handler: (e: BrowserEvent) => void): Promise<UnlistenFn> {
  return listen<BrowserEvent>("browser", (msg) => handler(msg.payload));
}

/** Events pushed from the Open Artifact harness bridge (see open_artifact.rs) */
export type ArtifactEvent =
  { kind: "open_artifact"; url: string } | { kind: "turn_started"; session: string; text: string } | { kind: "enqueue_prompt"; session: string; text: string };

export function onArtifactEvent(handler: (e: ArtifactEvent) => void): Promise<UnlistenFn> {
  return listen<ArtifactEvent>("artifact", (msg) => handler(msg.payload));
}

/** This window's name for itself, sent with its prompts: the engine tells every window about a prompt, and the one that
 * sent it has shown it already */
export const thisWindow = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(36)).join("");

export function onEngineEvent(handler: (e: EngineEvent) => void): Promise<UnlistenFn> {
  const here = listen<EngineEvent>("engine", (msg) => handler(msg.payload));
  return Promise.all([here, onLinkedEvent(handler)]).then((offs) => () => offs.forEach((off) => off()));
}

/** invoke isn't available outside Tauri (when developing in a browser) */
export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
