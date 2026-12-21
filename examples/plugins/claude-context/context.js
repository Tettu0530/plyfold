// Reads Claude Code's /context answer: a Markdown report with a table of tokens by category.
// Rows Plyfold knows get an id, so the window names them in its own language.
const IDS = {
  "System prompt": "system_prompt",
  "System tools": "system_tools",
  "MCP tools": "mcp_tools",
  "MCP server instructions": "mcp_instructions",
  "Custom agents": "custom_agents",
  "Memory files": "memory_files",
  "Skills": "skills",
  "Messages": "messages",
  "Free space": "free_space",
  "Autocompact buffer": "autocompact_buffer",
  "Compact buffer": "compact_buffer",
};

// "724", "2.7k", "1.2M" as a number of tokens
function tokens(text) {
  const m = /^([\d.]+)\s*([kKmM]?)$/.exec(text.trim());
  if (!m) return null;
  const n = parseFloat(m[1]);
  return Math.round(n * (m[2].toLowerCase() === "k" ? 1e3 : m[2].toLowerCase() === "m" ? 1e6 : 1));
}

function transform(input) {
  const text = input.output;
  const rows = [];
  const total = /\*\*Tokens:\*\*\s*([\d.]+[kKmM]?)\s*\/\s*([\d.]+[kKmM]?)/.exec(text);
  // The category table: the first table after its heading, up to the first line that is not a table row
  const start = text.indexOf("usage by category");
  if (start >= 0) {
    const lines = text.slice(start).split("\n").slice(1);
    let seen = false;
    for (const line of lines) {
      if (!line.startsWith("|")) {
        if (seen) break;
        continue;
      }
      seen = true;
      const cells = line.split("|").slice(1, -1).map((c) => c.trim());
      const count = cells.length >= 2 ? tokens(cells[1]) : null;
      // The header and the separator have no number; deferred tools are not in the window
      if (count === null || /\(deferred\)/i.test(cells[0])) continue;
      const id = IDS[cells[0]];
      const kind = id === "free_space" ? "free" : /buffer/i.test(cells[0]) ? "buffer" : "used";
      rows.push({ id, name: cells[0], kind, tokens: count });
    }
  }
  return { rows, used: total ? tokens(total[1]) : undefined, size: total ? tokens(total[2]) : undefined };
}
