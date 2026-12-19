// List a repository's open issues, newest first, narrowed by what the person typed. The repository and the token are
// secrets: Plyfold fills in {{secret:repo}} and {{secret:token}}, and the handler never sees them.
async function handle(event) {
  const words = (event.query || "").trim();
  // The secret goes in as written so Plyfold can fill it; only the typed words are encoded
  const q = `repo:{{secret:repo}}+is:issue+is:open${words ? `+${encodeURIComponent(words)}` : ""}`;
  const res = await plyfold.fetch(`https://api.github.com/search/issues?q=${q}&sort=created&order=desc&per_page=30`, {
    headers: { Accept: "application/vnd.github+json", Authorization: "Bearer {{secret:token}}", "User-Agent": "plyfold" },
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}: ${res.text.slice(0, 200)}`);
  return (res.json?.items ?? []).map((i) => ({ id: `#${i.number}`, title: i.title, url: i.html_url, body: i.body ?? "" }));
}
