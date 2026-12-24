// How Markdown looks: text, lists, tables and code. No store here: the phone's page (src/remote) draws its answers with
// the same parts
import { useEffect, useState } from "react";
import type { Components } from "react-markdown";

import { useT } from "@/i18n";
import { highlightCode, langFor, type Token } from "@/lib/highlight";
import { cn } from "@/lib/utils";
import { CopyButton } from "./messageParts";

/** Text of a React node, skipping the find marks wrapped around it */
export function plainText(node: React.ReactNode): string {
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
export function CodeBlock({ lang, code, shown }: { lang: string | null; code: string; shown?: React.ReactNode }) {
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

export function InlineCode({ children }: { children?: React.ReactNode }) {
  return <code className="rounded-[4px] bg-muted px-1 py-px font-mono text-[12px]">{children}</code>;
}

export const TEXT_COMPONENTS: Components = {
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
};
