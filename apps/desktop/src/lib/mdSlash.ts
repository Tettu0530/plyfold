// The slash menu of the rich Markdown editor: what it offers, how typing filters it, and which keys it takes.
// Typing "/" (or the full-width "／" an IME gives) at the start of a line or after a space opens it.

export const SLASH_IDS = ["h1", "h2", "h3", "bullet", "ordered", "todo", "code", "table", "quote", "callout", "rule", "image"] as const;
export type SlashId = (typeof SLASH_IDS)[number];

/** Characters that open the menu */
export const SLASH_CHARS = ["/", "／"] as const;

/**
 * Words each item also answers to, besides its label: English names, Markdown syntax, and Japanese readings (an IME
 * shows kana before conversion, so 「みだし」 already finds 見出し)
 */
const KEYWORDS: Record<SlashId, readonly string[]> = {
  h1: ["h1", "heading", "title", "#", "見出し", "みだし"],
  h2: ["h2", "heading", "##", "見出し", "みだし"],
  h3: ["h3", "heading", "###", "見出し", "みだし"],
  bullet: ["bullet", "list", "ul", "-", "箇条書き", "かじょうがき", "リスト"],
  ordered: ["numbered", "ordered", "list", "ol", "1.", "番号", "ばんごう"],
  todo: ["todo", "task", "checkbox", "[ ]", "タスク", "チェック"],
  code: ["code", "codeblock", "```", "コード", "こーど"],
  table: ["table", "|", "表", "ひょう", "テーブル"],
  quote: ["quote", "blockquote", ">", "引用", "いんよう"],
  callout: ["callout", "alert", "note", "tip", "important", "warning", "caution", "[!", "注記", "ちゅうき", "アラート", "コールアウト"],
  rule: ["hr", "divider", "rule", "line", "---", "区切り線", "くぎりせん"],
  image: ["image", "img", "picture", "![", "画像", "がぞう"],
};

/**
 * Items matching what was typed after the slash, with their labels: labels or words starting with it first, then
 * those containing it. Nothing typed: all, in order
 */
export function matchSlash(query: string, labelOf: (id: SlashId) => string): SlashId[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...SLASH_IDS];
  const rank = (id: SlashId) => {
    const words = [labelOf(id).toLowerCase(), ...KEYWORDS[id]];
    if (words.some((w) => w.startsWith(q))) return 0;
    if (words.some((w) => w.includes(q))) return 1;
    return -1;
  };
  return SLASH_IDS.map((id, i) => ({ id, r: rank(id), i }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.id);
}

export type SlashKey = "up" | "down" | "pick" | "close";

/**
 * What a key does while the menu is open. Nothing while an IME is composing (`ime`: the key is part of a composition
 * or the one that just committed it), so Enter confirms the conversion instead of picking
 */
export function slashKey(e: Pick<KeyboardEvent, "key" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey">, ime: boolean): SlashKey | null {
  if (ime) return null;
  if (e.key === "Escape") return "close";
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  if (e.key === "ArrowUp") return "up";
  if (e.key === "ArrowDown") return "down";
  if (e.key === "Enter" && !e.shiftKey) return "pick";
  return null;
}

/** Whether the menu may open: not in the middle of an IME composition (an open menu stays open, to filter by kana) */
export const slashAllowed = (active: boolean, composing: boolean) => active || !composing;

/**
 * An image's Markdown source from what was typed: a URL as is, a path inside the file's folder made relative to it,
 * spaces and parentheses escaped so the link stays one piece. Null when nothing was typed
 */
export function imageSrcFor(input: string, dir: string | null): string | null {
  let s = input
    .trim()
    .replace(/^<(.*)>$/, "$1")
    .replace(/^(["'])(.*)\1$/, "$2")
    .trim();
  if (!s) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[A-Za-z]:[\\/]/.test(s)) return s.replace(/ /g, "%20");
  if (dir) {
    const base = dir.replace(/[\\/]+$/, "");
    if (s.startsWith(`${base}/`) || s.startsWith(`${base}\\`)) s = s.slice(base.length + 1);
  }
  return s.replace(/%/g, "%25").replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");
}
