// Render agent messages as Markdown (react-markdown + remark-gfm: tables, task lists, strikethrough, autolinks)
//
// - Styled with shadcn tokens only (four text sizes: 12 / 13 / 14 / 16 px)
// - Links open in the default browser (opening inside the WebView would replace the app's screen)
// - External images are not loaded (no network requests from the transcript). Their alt text is shown as a link instead
// - HTML stays plain text. A bare <br> inside a table cell becomes a Markdown line break.
// - Math ($…$, $$…$$, \(…\), \[…\]) is typeset with KaTeX
import { AppWindow } from "lucide-react";
import { createContext, memo, useContext, useEffect, useId, useRef, useState } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import { useReducedMotion } from "@/lib/reducedMotion";

import { useT, contentLang } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { highlightCode, langFor, type Token } from "@/lib/highlight";
import { normalizeMath } from "@/lib/math";
import { isClaudeArtifactLink, openArtifactLink, parseFileLink, resolveRelativeFileLink } from "@/lib/urls";
import { cn } from "@/lib/utils";
import { markHast } from "@/state/find";
import { useStore } from "@/state/store";
import { CopyButton } from "./MessageActions";
import { imageSource } from "@/lib/imageSrc";
import { PreviewGroup, useFileImage } from "../ImagePreview";
import { Thumb } from "./Attachments";
import { FadingText, markStreamingText, useNewLineFade, useStreamingFade, type FadeNode } from "./StreamingText";

/** Open a link: local `file://` links open in a Plyfold file pane; web links open in the default browser */
export function openLink(href: string | undefined, relativeBase?: string) {
  if (!href) return;
  const file = parseFileLink(href) ?? (relativeBase ? resolveRelativeFileLink(relativeBase, href) : null);
  if (file) {
    useStore.getState().openFile(file.path, file.line, file.endLine);
    return;
  }
  if (inTauri) void api.openUrl(href).catch(() => {});
  else window.open(href, "_blank", "noopener");
}

/** Text of a React node, skipping the find marks wrapped around it */
function plainText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plainText).join("");
  if (node && typeof node === "object" && "props" in node) return plainText((node as React.ReactElement<{ children?: React.ReactNode }>).props.children);
  return "";
}

/** Code blocks larger than this stay plain: highlighting them would hold up the page for little benefit */
const MAX_HIGHLIGHT_CHARS = 100_000;
/** Wait this long after a block last changed (a streaming answer grows it) before highlighting it */
const HIGHLIGHT_SETTLE_MS = 150;

/** Syntax tokens for a code block, once its grammar has loaded and the code has stopped changing */
function useCodeTokens(code: string, lang: string | null): Token[][] | null {
  const grammar = langFor(lang);
  const [result, setResult] = useState<{ code: string; tokens: Token[][] } | null>(null);
  useEffect(() => {
    if (!grammar || code.length > MAX_HIGHLIGHT_CHARS) return;
    let alive = true;
    const timer = setTimeout(() => {
      void highlightCode(code, grammar).then(
        (tokens) => alive && tokens && setResult({ code, tokens }),
        () => {},
      );
    }, HIGHLIGHT_SETTLE_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [code, grammar]);
  // Tokens of an earlier version of the code would show the wrong text
  return result && result.code === code ? result.tokens : null;
}

/** Code block: shows the language name and a copy button on top. `shown` is the code with find marks, when there are any */
function CodeBlock({ lang, code, shown }: { lang: string | null; code: string; shown?: React.ReactNode }) {
  const t = useT();
  const tokens = useCodeTokens(code, lang);
  const body =
    shown ??
    (tokens
      ? tokens.map((line, i) => (
          <span key={i}>
            {i > 0 && "\n"}
            {line.map((token, j) =>
              token.color ? (
                <span key={j} style={{ color: token.color }}>
                  {token.content}
                </span>
              ) : (
                token.content
              ),
            )}
          </span>
        ))
      : code);
  return (
    <div className="my-2 overflow-hidden rounded-[10px] border bg-card">
      <div className="flex h-7 items-center border-b pr-1 pl-3">
        <span className="grow font-mono text-xs text-muted-foreground">{lang ?? "text"}</span>
        <CopyButton text={code} label={t("transcript.copyCode")} />
      </div>
      <pre className="m-0 overflow-x-auto px-3 py-2 font-mono text-xs leading-5 select-text">
        <code>{body}</code>
      </pre>
    </div>
  );
}

/** The folder relative image paths in an answer start from (the session's worktree or repository) */
const ImageBase = createContext<string | undefined>(undefined);
/** When viewing a Markdown file directly, relative links (e.g. `./guide.md`) resolve against its parent folder */
const LinkBase = createContext<string | undefined>(undefined);

/**
 * An image in an answer: a file on this machine (or a data URL) is shown as a thumbnail that opens large; an image on
 * the web is not fetched and stays a link, as does a file that cannot be read
 */
function AnswerImage({ src, alt }: { src: string | undefined; alt: string | undefined }) {
  const source = imageSource(src, useContext(ImageBase));
  const read = useFileImage(source?.kind === "file" ? source.path : null);
  const shown = source?.kind === "data" ? source.src : read;
  const anchor = `md-img:${useId()}`;
  if (shown) return <Thumb src={shown} name={alt || src || ""} anchor={anchor} className="size-28 object-cover" />;
  // Keeps its place while the file is read, so the answer does not jump
  if (source?.kind === "file" && shown === undefined) return <span className="block size-28 rounded-md border bg-muted" aria-hidden />;
  return <ImageLink src={src} alt={alt} />;
}

/** Show the alt text as a link (opens in the browser or the system's viewer) */
function ImageLink({ src, alt }: { src: string | undefined; alt: string | undefined }) {
  const t = useT();
  const linkBase = useContext(LinkBase);
  return (
    <a
      href={src}
      onClick={(e) => {
        e.preventDefault();
        openLink(src, linkBase);
      }}
      className="text-muted-foreground underline underline-offset-2"
    >
      {t("transcript.image", { alt: alt || (src ?? "") })}
    </a>
  );
}

function AnswerLink({ href, children }: { href: string | undefined; children: React.ReactNode }) {
  const linkBase = useContext(LinkBase);
  const artifact = inTauri ? openArtifactLink(href) : null;
  if (artifact && href)
    return (
      <OpenArtifactLink href={href} resolve={artifact === "reference"}>
        {children}
      </OpenArtifactLink>
    );
  // Hosted Claude artifacts open in the browser pane (a click with a modifier key still opens the system browser)
  const openInPane = inTauri && !!href && isClaudeArtifactLink(href);
  return (
    <a
      href={href}
      title={href}
      onClick={(e) => {
        e.preventDefault();
        if (href && openInPane && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
          useStore.getState().openPreview(href, "app:browser");
          return;
        }
        openLink(href, linkBase);
      }}
      className="text-foreground underline decoration-muted-foreground underline-offset-2 hover:decoration-foreground"
    >
      {openInPane && <AppWindow className="mr-1 inline size-3.5 align-text-bottom text-muted-foreground" aria-hidden />}
      {children}
    </a>
  );
}

function OpenArtifactLink({ href, resolve, children }: { href: string; resolve: boolean; children: React.ReactNode }) {
  const t = useT();
  const anchor = `artifact:${useId()}`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const open = async () => {
    setBusy(true);
    setError("");
    try {
      const url = resolve ? await api.openArtifactView(href) : href;
      useStore.getState().openArtifact(url, anchor);
    } catch (problem) {
      setError(String(problem));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span>
      <button
        type="button"
        title={t("transcript.openArtifact")}
        aria-busy={busy}
        disabled={busy}
        onClick={() => void open()}
        className="inline break-all rounded-sm text-left text-foreground underline decoration-muted-foreground underline-offset-2 hover:decoration-foreground disabled:opacity-50"
      >
        <AppWindow className="mr-1 inline size-3.5 align-text-bottom text-muted-foreground" aria-hidden />
        {children}
      </button>
      {error && (
        <span role="alert" className="ml-1 text-xs text-error">
          {error}
        </span>
      )}
    </span>
  );
}

const components: Components = {
  p: ({ children }) => <p className="my-2 leading-[1.7] first:mt-0 last:mb-0">{children}</p>,
  h1: ({ children }) => <h3 className="mt-4 mb-2 text-base font-semibold first:mt-0">{children}</h3>,
  h2: ({ children }) => <h3 className="mt-4 mb-2 text-sm font-semibold first:mt-0">{children}</h3>,
  h3: ({ children }) => <h4 className="mt-3 mb-1.5 font-semibold first:mt-0">{children}</h4>,
  h4: ({ children }) => <h5 className="mt-3 mb-1.5 font-semibold first:mt-0">{children}</h5>,
  h5: ({ children }) => <h6 className="mt-3 mb-1.5 font-semibold first:mt-0">{children}</h6>,
  h6: ({ children }) => <h6 className="mt-3 mb-1.5 font-semibold first:mt-0">{children}</h6>,
  ul: ({ children, className }) => (
    <ul className={cn("my-2 flex list-disc flex-col gap-1 pl-5 marker:text-muted-foreground", className?.includes("contains-task-list") && "list-none pl-1")}>
      {children}
    </ul>
  ),
  // Numbered by a counter drawn inside the column (index.css .md-ol): browser markers hang outside it, and the wide
  // mono digits stuck out past the left edge of the text
  ol: ({ children, start }) => (
    <ol start={start} style={{ counterReset: `md-ol ${(start ?? 1) - 1}` }} className="md-ol my-2 flex flex-col gap-1">
      {children}
    </ol>
  ),
  li: ({ children }) => <li className="leading-[1.7] [&>p]:my-0">{children}</li>,
  input: ({ checked }) => <input type="checkbox" checked={!!checked} disabled readOnly className="mr-1.5 translate-y-px accent-foreground" />,
  blockquote: ({ children }) => <blockquote className="my-2 border-l-2 pl-3 text-muted-foreground">{children}</blockquote>,
  hr: () => <hr className="my-4 border-border" />,
  div: ({ node: _node, className, ...props }) =>
    className === "md-gallery" ? <div className="my-2 flex flex-wrap gap-2" {...props} /> : <div className={className} {...props} />,
  a: ({ href, children }) => <AnswerLink href={href}>{children}</AnswerLink>,
  img: ({ src, alt }) => <AnswerImage src={typeof src === "string" ? src : undefined} alt={alt} />,
  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto rounded-[10px] border">
      <table className="w-full border-collapse text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-card">{children}</thead>,
  th: ({ children, style }) => (
    <th style={style} className="border-b px-3 py-1.5 text-left font-medium text-muted-foreground">
      {children}
    </th>
  ),
  td: ({ children, style }) => (
    <td style={style} className="border-t px-3 py-1.5 align-top first-of-type:border-l-0">
      {children}
    </td>
  ),
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children }) => {
    const text = plainText(children);
    const lang = /language-([\w+-]+)/.exec(className ?? "")?.[1] ?? null;
    const marked = Array.isArray(children) ? children.some((c) => typeof c !== "string") : typeof children === "object" && children !== null;
    // Block code (fenced with ```) has a language class or contains a newline. Marks replace the text only while finding
    if (lang || text.includes("\n")) return <CodeBlock lang={lang} code={text.replace(/\n$/, "")} shown={marked ? children : undefined} />;
    return <code className="rounded-[4px] bg-muted px-1 py-px font-mono text-[12px]">{children}</code>;
  },
  mark: ({ children, ...props }) => {
    const attrs = props as { "data-stream-start"?: number; "data-find-hit"?: string; "data-current"?: string };
    const startedAt = attrs["data-stream-start"];
    if (typeof startedAt === "number") return <FadingText startedAt={startedAt}>{children}</FadingText>;
    // Find marks stay on the neutral tokens.
    return (
      <span
        data-find-hit={attrs["data-find-hit"]}
        className={cn("rounded-sm bg-foreground/12", attrs["data-current"] && "bg-foreground/35 text-foreground ring-1 ring-foreground/60")}
      >
        {children}
      </span>
    );
  },
};

// Math: $…$ inline and $$…$$ blocks (\(…\) and \[…\] are turned into those first). KaTeX runs with its defaults that
// matter here: untrusted (no \href, \url or \includegraphics actions), and a formula it cannot read is shown as typed
// instead of breaking the message
const rehypePlugins: NonNullable<Parameters<typeof ReactMarkdown>[0]["rehypePlugins"]> = [
  rehypeTableCells,
  [rehypeKatex, { throwOnError: false, strict: "ignore", trust: false }],
  rehypeGallery,
];

/** Markdown body. While streaming, shows a typing indicator after the last element */
// Images on this machine (file:) and embedded images (data:image/) are kept; everything else is filtered as
// react-markdown does by default
type HastNode = FadeNode;

function rehypeTableCells() {
  const walk = (node: HastNode, inCell: boolean) => {
    const cell = inCell || node.tagName === "td" || node.tagName === "th";
    const classes = node.properties?.className;
    if (cell && node.tagName === "code" && Array.isArray(classes) && classes.includes("math-inline")) {
      for (const child of node.children ?? []) {
        if (child.type === "text" && child.value) child.value = child.value.replaceAll("&#124;", "|");
      }
    }
    if (!node.children) return;
    node.children = node.children.map((child) => {
      if (cell && child.type === "raw" && /^<br[ \t]*\/?>$/i.test(child.value ?? "")) {
        return { ...child, type: "element", tagName: "br", properties: {}, children: [] };
      }
      walk(child, cell);
      return child;
    });
  };
  return (tree: HastNode) => walk(tree, false);
}

const isImage = (n: HastNode) => n.type === "element" && n.tagName === "img";
const isBlank = (n: HastNode) => n.type === "text" && !n.value?.trim();
const isImageParagraph = (n: HastNode) =>
  n.type === "element" && n.tagName === "p" && !!n.children?.some(isImage) && n.children.every((c) => isImage(c) || isBlank(c));

/** Paragraphs that hold only images, one after another, become one gallery: square thumbnails side by side */
function rehypeGallery() {
  const walk = (node: HastNode) => {
    if (!node.children) return;
    const out: HastNode[] = [];
    let run: HastNode[] | null = null;
    for (const child of node.children) {
      if (isImageParagraph(child)) {
        if (!run) {
          run = [];
          out.push({ type: "element", tagName: "div", properties: { className: ["md-gallery"] }, children: run });
        }
        run.push(...child.children!.filter(isImage));
      } else if (run && isBlank(child)) {
        // the line breaks between the paragraphs
      } else {
        run = null;
        walk(child);
        out.push(child);
      }
    }
    node.children = out;
  };
  return (tree: HastNode) => walk(tree);
}

const urlTransform = (url: string, key: string) =>
  /^file:/i.test(url) || (key === "src" && /^data:image\//i.test(url)) || (inTauri && key === "href" && openArtifactLink(url) === "reference")
    ? url
    : defaultUrlTransform(url);

const REMARK_PLUGINS = [remarkGfm, remarkMath];

const LIST_ITEM_RE = /^(?:[-*+]|\d+[.)])\s/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Split streaming Markdown into finalized top-level blocks plus a growing tail block so completed paragraphs,
 * code blocks, and tables are memoized and never re-parsed on subsequent streaming chunks.
 */
export function splitStreamingBlocks(text: string): string[] {
  if (!text.includes("\n\n")) return [text];
  const blocks: string[] = [];
  let blockStart = 0;
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let inDollarMath = false;
  let inBracketMath = false;
  let prevWasList = false;
  let prevWasQuote = false;
  let hasContent = false;

  let pos = 0;
  const len = text.length;
  while (pos < len) {
    let nl = text.indexOf("\n", pos);
    if (nl === -1) nl = len;
    const rawLine = text.slice(pos, nl);
    const trimmed = rawLine.trim();
    const nextPos = nl < len ? nl + 1 : len;

    if (fenceChar) {
      const close = FENCE_RE.exec(rawLine);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen && rawLine.slice(close[0].length).trim() === "") {
        fenceChar = null;
        fenceLen = 0;
      }
      pos = nextPos;
      continue;
    }

    if (inDollarMath) {
      if (trimmed === "$$" || (trimmed.endsWith("$$") && trimmed !== "$$")) inDollarMath = false;
      pos = nextPos;
      continue;
    }

    if (inBracketMath) {
      if (trimmed.includes("\\]")) inBracketMath = false;
      pos = nextPos;
      continue;
    }

    if (trimmed === "") {
      if (hasContent && nextPos < len) {
        let peek = nextPos;
        while (peek < len) {
          let pnl = text.indexOf("\n", peek);
          if (pnl === -1) pnl = len;
          if (text.slice(peek, pnl).trim() !== "") break;
          peek = pnl < len ? pnl + 1 : len;
        }
        if (peek < len) {
          let pnl = text.indexOf("\n", peek);
          if (pnl === -1) pnl = len;
          const nextLine = text.slice(peek, pnl);
          const indented = nextLine.startsWith("  ") || nextLine.startsWith("\t");
          const nextIsList = LIST_ITEM_RE.test(nextLine.trimStart());
          const nextIsQuote = nextLine.trimStart().startsWith(">");
          const nextIsRefDef = /^ {0,3}\[[^\]]+\]:/.test(nextLine);
          if (!indented && !nextIsRefDef && !(prevWasList && nextIsList) && !(prevWasQuote && nextIsQuote)) {
            blocks.push(text.slice(blockStart, pos).trimEnd());
            blockStart = peek;
            hasContent = false;
            prevWasList = false;
            prevWasQuote = false;
            pos = peek;
            continue;
          }
        }
      }
      pos = nextPos;
      continue;
    }

    hasContent = true;
    const openFence = FENCE_RE.exec(rawLine);
    if (openFence) {
      fenceChar = openFence[1][0];
      fenceLen = openFence[1].length;
      prevWasList = false;
      prevWasQuote = false;
    } else if (trimmed === "$$" || (trimmed.startsWith("$$") && !trimmed.slice(2).includes("$$"))) {
      inDollarMath = true;
      prevWasList = false;
      prevWasQuote = false;
    } else if (trimmed.includes("\\[") && !trimmed.includes("\\]")) {
      inBracketMath = true;
      prevWasList = false;
      prevWasQuote = false;
    } else {
      const leadTrimmed = rawLine.trimStart();
      if (LIST_ITEM_RE.test(leadTrimmed)) {
        prevWasList = true;
        prevWasQuote = false;
      } else if (leadTrimmed.startsWith(">")) {
        prevWasQuote = true;
        prevWasList = false;
      } else if (!rawLine.startsWith("  ") && !rawLine.startsWith("\t")) {
        prevWasList = false;
        prevWasQuote = false;
      }
    }
    pos = nextPos;
  }

  if (blockStart < len) blocks.push(text.slice(blockStart));
  return blocks.length ? blocks : [text];
}

const StaticBlock = memo(function StaticBlock({ text }: { text: string }) {
  const source = normalizeMath(text);
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={rehypePlugins} components={components} urlTransform={urlTransform}>
      {source}
    </ReactMarkdown>
  );
});

const StreamingTail = memo(function StreamingTail({ text, animate }: { text: string; animate: boolean }) {
  const source = normalizeMath(text);
  const batches = useStreamingFade(source, true, animate);
  const plugins = batches.length ? [...rehypePlugins, () => (tree: HastNode) => markStreamingText(tree, source, batches)] : rehypePlugins;
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={plugins} components={components} urlTransform={urlTransform}>
      {source}
    </ReactMarkdown>
  );
});

function FullMarkdown({
  text,
  streaming,
  finding,
  needle,
  activeOccurrence,
  animate,
}: {
  text: string;
  streaming?: boolean;
  finding: boolean;
  needle?: string;
  activeOccurrence?: number | null;
  animate: boolean;
}) {
  const source = normalizeMath(text);
  const batches = useStreamingFade(source, streaming, animate);
  const plugins = finding
    ? [...rehypePlugins, () => (tree: HastNode) => markHast(tree, source, needle!, activeOccurrence ?? null)]
    : batches.length
      ? [...rehypePlugins, () => (tree: HastNode) => markStreamingText(tree, source, batches)]
      : rehypePlugins;
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={plugins} components={components} urlTransform={urlTransform}>
      {source}
    </ReactMarkdown>
  );
}

export const Markdown = memo(function Markdown({
  text,
  streaming,
  incremental,
  base,
  openRelativeLinks,
  needle,
  activeOccurrence,
}: {
  text: string;
  streaming?: boolean;
  /** The text is still growing: parse only its last block on each update, without the typing indicator or fade */
  incremental?: boolean;
  base?: string;
  /** Resolve relative links (e.g. `./guide.md`) against `base` and open them in a file pane */
  openRelativeLinks?: boolean;
  /** Find query. Marks the matches; `activeOccurrence` is the one the find bar is on, within this message */
  needle?: string;
  activeOccurrence?: number | null;
}) {
  const finding = !!needle && needle.trim().length >= 2;
  const reduced = useReducedMotion();
  const animate = !reduced && !finding;
  const blocks = (streaming || incremental) && !finding ? splitStreamingBlocks(text) : null;
  const body = useRef<HTMLDivElement>(null);
  useNewLineFade(body, !!streaming && animate);
  return (
    <div lang={contentLang(text)} className="min-w-0 break-words select-text">
      <div ref={body} className={cn("flow-root", streaming && "md-streaming")}>
        <ImageBase.Provider value={base}>
          <LinkBase.Provider value={openRelativeLinks ? base : undefined}>
            <PreviewGroup>
              {blocks && blocks.length > 1 ? (
                <>
                  {blocks.slice(0, -1).map((block, i) => (
                    <StaticBlock key={i} text={block} />
                  ))}
                  <StreamingTail key={blocks.length - 1} text={blocks[blocks.length - 1]} animate={animate && !!streaming} />
                </>
              ) : (
                <FullMarkdown text={text} streaming={streaming} finding={finding} needle={needle} activeOccurrence={activeOccurrence} animate={animate} />
              )}
            </PreviewGroup>
          </LinkBase.Provider>
        </ImageBase.Provider>
      </div>
    </div>
  );
});
