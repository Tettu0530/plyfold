// Post "turn ended" to Slack. The webhook URL is a secret: Plyfold fills in {{secret:webhook_url}} and only sends the
// request if it points at hooks.slack.com, the host this plugin declares. The handler never sees the URL itself.
async function handle(event) {
  const files = await plyfold.git.changedFiles();
  const s = event.session ?? {};
  const where = [s.repo, s.branch].filter(Boolean).join(" ");
  const lines = [`*${s.title || "A session"}* finished a turn${where ? ` (${where})` : ""}.`];
  if (files.length > 0) {
    const added = files.reduce((n, f) => n + (f.added || 0), 0);
    const removed = files.reduce((n, f) => n + (f.removed || 0), 0);
    lines.push(`${files.length} files changed, +${added} -${removed}`);
  }
  const res = await plyfold.fetch("{{secret:webhook_url}}", { method: "POST", body: { text: lines.join("\n") } });
  if (!res.ok) throw new Error(`Slack answered ${res.status}: ${res.text.slice(0, 200)}`);
}
