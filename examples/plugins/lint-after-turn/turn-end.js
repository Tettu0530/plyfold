// After a turn that changed files, run the repository's lint check (Settings → Repositories → Checks, the first one
// whose command mentions "lint") and send what it reports to the agent. A turn this hook started runs no hooks, so it
// does not loop.
async function handle(event) {
  const files = await plyfold.git.changedFiles();
  if (files.length === 0) return;
  const lint = (await plyfold.checks.commands()).find((c) => c.includes("lint"));
  if (!lint) return;
  const result = await plyfold.checks.run(lint);
  if (result.status === "passed") return;
  await plyfold.session.prompt(`\`${lint}\` reports problems after your changes in ${event.session.branch ?? "this session"}. Fix them:\n\n${result.output.slice(-6000)}`);
}
