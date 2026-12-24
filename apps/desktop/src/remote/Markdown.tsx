// What an agent wrote, for a small screen
import { Check, Copy } from "lucide-react";
import { isValidElement, memo, useEffect, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { useT } from "@/i18n";
import { highlightCode, langFor, type Token } from "@/lib/highlight";
import { cn } from "@/lib/utils";

export function CopyButton({ text, className }: { text: string; className?: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const Icon = copied ? Check : Copy;
  return (
    <button
      type="button"
      aria-label={t(copied ? "remote.copied" : "remote.copy")}
      onClick={() =>
        void navigator.clipboard?.writeText(text).then(
          () => setCopied(true),
          () => {},
        )
      }
      className={cn("grid size-11 shrink-0 place-items-center rounded-md text-muted-foreground active:bg-accent", className)}
    >
      <Icon className="size-4" aria-hidden />
    </button>
  );
}

/** While an answer is being written its last block changes many times a second */
const SETTLE_MS = 300;

export function Code({ code, lang }: { code: string; lang: string | null }) {
  const [colored, setColored] = useState<{ code: string; lines: Token[][] } | null>(null);
  useEffect(() => {
    if (!lang || code.length > 50_000) return;
    let gone = false;
    const timer = setTimeout(() => void highlightCode(code, lang).then((lines) => !gone && lines && setColored({ code, lines })), SETTLE_MS);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [code, lang]);
  return (
    <div className="relative my-2 rounded-md bg-muted">
      <pre className="mr-11 overflow-x-auto py-3 pl-3 font-mono text-xs leading-5">
        {colored?.code === code
          ? colored.lines.map((line, i) => (
              <span key={i} className="block min-h-5">
                {line.map((token, j) => (
                  <span key={j} style={{ color: token.color }}>
                    {token.content}
                  </span>
                ))}
              </span>
            ))
          : code}
      </pre>
      <CopyButton text={code} className="absolute top-0 right-0" />
    </div>
  );
}

// Images are not fetched (their server would learn the conversation was opened), and only web links open
const components: Components = {
  a: ({ href, children }) =>
    href && /^https?:/i.test(href) ? (
      <a href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ alt }) => <span className="text-muted-foreground">{alt}</span>,
  pre: ({ children }) => {
    const props = isValidElement<{ className?: string; children?: React.ReactNode }>(children) ? children.props : {};
    const code = typeof props.children === "string" ? props.children.replace(/\n$/, "") : "";
    return <Code code={code} lang={langFor(/language-(\S+)/.exec(props.className ?? "")?.[1])} />;
  },
  code: ({ children }) => <code className="rounded-sm bg-muted px-1 font-mono text-[0.9em]">{children}</code>,
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto">
      <table className="text-xs">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border-b px-2 py-1 text-left font-medium">{children}</th>,
  td: ({ children }) => <td className="min-w-24 border-b px-2 py-1 align-top">{children}</td>,
};

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="min-w-0 shrink-0 leading-relaxed break-words [&_h1]:text-base [&_h1]:font-medium [&_h2]:text-base [&_h2]:font-medium [&_h3]:font-medium [&_li]:my-1 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:my-2 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
