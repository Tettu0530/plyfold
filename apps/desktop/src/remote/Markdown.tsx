// What an agent wrote, drawn with the window's parts
import { isValidElement, memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { remarkLinkEnd } from "@/lib/linkEnd";
import { CodeBlock, InlineCode, plainText, TEXT_COMPONENTS } from "@/components/pane/markdownParts";

const isWeb = (href: string) => /^https?:/i.test(href);
export const openLink = (href: string) => {
  if (isWeb(href)) window.open(href, "_blank", "noopener,noreferrer");
};

// Images are not fetched (their server would learn the conversation was opened), and only web links open
const components: Components = {
  ...TEXT_COMPONENTS,
  a: ({ href, children }) =>
    href && isWeb(href) ? (
      <a href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ alt }) => <span className="text-muted-foreground">{alt}</span>,
  pre: ({ children }) => {
    const props = isValidElement<{ className?: string; children?: React.ReactNode }>(children) ? children.props : {};
    return <CodeBlock lang={/language-(\S+)/.exec(props.className ?? "")?.[1] ?? null} code={plainText(props.children).replace(/\n$/, "")} />;
  },
  code: ({ children }) => <InlineCode>{children}</InlineCode>,
};

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="min-w-0 wrap-anywhere select-text">
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkLinkEnd]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
