// Syntax highlighting with shiki, loaded only when a file or code block needs it. Nothing here imports shiki at the
// top: the core, the regex engine and each grammar are separate chunks fetched on first use.
//
// Colours come from CSS variables (`--syntax-*` in index.css), so the palette follows the app's neutral tokens rather
// than a bundled theme. The JavaScript regex engine is used because the app's CSP has no 'wasm-unsafe-eval'.

import type { GrammarState, HighlighterCore, LanguageRegistration, ThemedToken } from "shiki/core";

type Grammar = () => Promise<{ default: LanguageRegistration[] }>;

/** The grammars Plyfold can load, by shiki's language id. Each is its own chunk */
const GRAMMARS: Record<string, Grammar> = {
  astro: () => import("shiki/langs/astro.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  dart: () => import("shiki/langs/dart.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  docker: () => import("shiki/langs/docker.mjs"),
  elixir: () => import("shiki/langs/elixir.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  json5: () => import("shiki/langs/json5.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  less: () => import("shiki/langs/less.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  make: () => import("shiki/langs/make.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  nix: () => import("shiki/langs/nix.mjs"),
  "objective-c": () => import("shiki/langs/objective-c.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  proto: () => import("shiki/langs/proto.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  scala: () => import("shiki/langs/scala.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  zig: () => import("shiki/langs/zig.mjs"),
};

/** File extensions (lower case, without the dot) and fence names that are not already a grammar id */
const ALIASES: Record<string, string> = {
  bash: "shellscript",
  cc: "cpp",
  cjs: "javascript",
  cs: "csharp",
  cts: "typescript",
  cxx: "cpp",
  dockerfile: "docker",
  ex: "elixir",
  exs: "elixir",
  gql: "graphql",
  h: "c",
  hpp: "cpp",
  htm: "html",
  js: "javascript",
  kt: "kotlin",
  kts: "kotlin",
  m: "objective-c",
  makefile: "make",
  md: "markdown",
  mjs: "javascript",
  mts: "typescript",
  objc: "objective-c",
  plist: "xml",
  ps1: "powershell",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "shellscript",
  shell: "shellscript",
  svg: "xml",
  ts: "typescript",
  yml: "yaml",
  zsh: "shellscript",
};

/** File names that say their language without an extension */
const NAMES: Record<string, string> = {
  dockerfile: "docker",
  gnumakefile: "make",
  makefile: "make",
  ".bashrc": "shellscript",
  ".zshrc": "shellscript",
  ".profile": "shellscript",
  "cargo.lock": "toml",
};

/** A grammar id for a fence name or extension, or null when Plyfold has none for it */
export function langFor(name: string | null | undefined): string | null {
  if (!name) return null;
  const key = name.toLowerCase();
  if (key in GRAMMARS) return key;
  return ALIASES[key] ?? null;
}

/** A grammar id for a file path, from its name or extension */
export function langForPath(path: string): string | null {
  const name = (path.split(/[\\/]/).pop() ?? "").toLowerCase();
  if (name in NAMES) return NAMES[name];
  const dot = name.lastIndexOf(".");
  return dot > 0 ? langFor(name.slice(dot + 1)) : null;
}

/** A piece of a line with its colour (a CSS `var(--syntax-…)`), when it has one */
export interface Token {
  content: string;
  color?: string;
}

const THEME = "plyfold";
/** Lines longer than this are shown plain: minified code takes seconds to tokenize and nobody reads it */
const MAX_LINE_LENGTH = 2000;
/** Lines tokenized in one step; the grammar state at each step's end is kept so any step can start from it */
export const CHUNK = 200;

let highlighter: Promise<HighlighterCore> | null = null;
const loaded = new Map<string, Promise<boolean>>();

function getHighlighter(): Promise<HighlighterCore> {
  highlighter ??= Promise.all([import("shiki/core"), import("shiki/engine/javascript")]).then(([core, engine]) =>
    core.createHighlighterCore({
      themes: [core.createCssVariablesTheme({ name: THEME, variablePrefix: "--syntax-", fontStyle: false })],
      langs: [],
      engine: engine.createJavaScriptRegexEngine({ forgiving: true }),
    }),
  );
  return highlighter;
}

/** Load the highlighter and one grammar. False when the grammar is unknown or failed to load */
export function loadLang(lang: string): Promise<boolean> {
  const grammar = GRAMMARS[lang];
  if (!grammar) return Promise.resolve(false);
  let ready = loaded.get(lang);
  if (!ready) {
    ready = Promise.all([getHighlighter(), grammar()])
      .then(async ([h, mod]) => {
        await h.loadLanguage(...mod.default);
        return true;
      })
      .catch((e) => {
        console.warn(`syntax highlighting for ${lang} is unavailable`, e);
        return false;
      });
    loaded.set(lang, ready);
  }
  return ready;
}

const toTokens = (lines: ThemedToken[][]): Token[][] =>
  lines.map((line) => line.map((t) => (t.color ? { content: t.content, color: t.color } : { content: t.content })));

/** Highlight a whole snippet (a code block). Null when the language cannot be highlighted */
export async function highlightCode(code: string, lang: string): Promise<Token[][] | null> {
  if (!(await loadLang(lang))) return null;
  const h = await getHighlighter();
  return toTokens(h.codeToTokens(code, { lang, theme: THEME, tokenizeMaxLineLength: MAX_LINE_LENGTH }).tokens);
}

/**
 * Tokens for a long file, made a chunk of lines at a time as they come into view. A grammar carries state from one
 * line to the next (an open comment or string), so each chunk starts from the state the previous one ended in; reaching
 * a chunk far down tokenizes the ones above it first, yielding between chunks so scrolling stays smooth.
 */
export class LineTokens {
  private readonly chunks: (Token[][] | undefined)[] = [];
  private readonly states: (GrammarState | undefined)[] = [];
  private running = false;
  private wanted = -1;
  private disposed = false;

  constructor(
    private readonly lang: string,
    private readonly lines: readonly string[],
    private readonly onChange: () => void,
  ) {}

  /** Tokens of line `i` (0-based), or undefined while it has not been tokenized */
  get(i: number): Token[] | undefined {
    return this.chunks[Math.floor(i / CHUNK)]?.[i % CHUNK];
  }

  /** Ask for lines `[start, end)`; `onChange` is called as their chunks are ready */
  want(start: number, end: number): void {
    if (this.lines.length === 0 || end <= start) return;
    // Chunks are made in order, so the last one wanted being there means all of them are
    const last = Math.floor((Math.min(end, this.lines.length) - 1) / CHUNK);
    if (this.chunks[last]) return;
    this.wanted = Math.max(this.wanted, last);
    if (this.running) return;
    this.running = true;
    void this.run().catch((e) => console.warn("syntax highlighting stopped", e));
  }

  dispose(): void {
    this.disposed = true;
  }

  private async run(): Promise<void> {
    try {
      if (!(await loadLang(this.lang))) return;
      const h = await getHighlighter();
      for (let c = 0; c <= this.wanted && !this.disposed; c++) {
        if (this.chunks[c]) continue;
        const code = this.lines.slice(c * CHUNK, (c + 1) * CHUNK).join("\n");
        const result = h.codeToTokens(code, {
          lang: this.lang,
          theme: THEME,
          tokenizeMaxLineLength: MAX_LINE_LENGTH,
          grammarState: c > 0 ? this.states[c - 1] : undefined,
        });
        this.chunks[c] = toTokens(result.tokens);
        this.states[c] = result.grammarState;
        this.onChange();
        // Give the page a frame between chunks
        await new Promise((r) => setTimeout(r, 0));
      }
    } finally {
      // Cleared with no pause after the last check of `wanted`, so a request arriving later starts a new run
      this.running = false;
    }
  }
}
