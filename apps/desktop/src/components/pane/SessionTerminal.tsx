import { Channel, invoke } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";

import { useT } from "@/i18n";

/** A shell in the session's folder, or (`cli`) the session's conversation in its agent's own CLI */
export function SessionTerminal({ session, cli = false }: { session: string; cli?: boolean }) {
  const t = useT();
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [exited, setExited] = useState(false);
  // The CLI opened a copy of the conversation, because the session was in a turn
  const [forked, setForked] = useState(false);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const fit = new FitAddon();
    const term = new Terminal({ fontSize: 13, scrollback: 2000 });
    term.loadAddon(fit);
    term.open(element);
    fit.fit();
    term.focus();

    let disposed = false;
    let finished = false;
    let input = Promise.resolve();
    const fail = (cause: unknown) => {
      if (!disposed && !finished) setError(String(cause));
    };
    const output = new Channel<ArrayBuffer>();
    output.onmessage = (buf) => {
      if (disposed) return;
      if (buf.byteLength > 0) term.write(new Uint8Array(buf));
      else {
        finished = true;
        setExited(true);
      }
    };
    const start = cli
      ? invoke<{ terminal: number; forked: boolean }>("start_agent_cli", { session, rows: term.rows, cols: term.cols, output }).then((r) => {
          if (!disposed) setForked(r.forked);
          return r.terminal;
        })
      : invoke<number>("start_terminal", { session, rows: term.rows, cols: term.cols, output });
    void start.catch(fail);
    const encoder = new TextEncoder();
    const send = (data: Uint8Array) => {
      input = input
        .then(async () => {
          const terminal = await start;
          if (!disposed && !finished) await invoke("write_terminal", { terminal, data: Array.from(data) });
        })
        .catch(fail);
    };
    const keys = term.onData((data) => send(encoder.encode(data)));
    const binary = term.onBinary((data) => send(Uint8Array.from(data, (char) => char.charCodeAt(0))));
    const resize = term.onResize(({ rows, cols }) => {
      void start
        .then((terminal) => {
          if (!disposed && !finished) return invoke("resize_terminal", { terminal, rows, cols });
        })
        .catch(fail);
    });
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (element.clientWidth && element.clientHeight) fit.fit();
      });
    });
    observer.observe(element);
    return () => {
      disposed = true;
      output.onmessage = () => {};
      observer.disconnect();
      cancelAnimationFrame(frame);
      keys.dispose();
      binary.dispose();
      resize.dispose();
      term.dispose();
      void start.then((terminal) => invoke("stop_terminal", { terminal })).catch(() => {});
    };
  }, [session, cli]);

  return (
    <div className="relative h-full min-w-0 overflow-hidden bg-black p-2" onKeyDown={(event) => event.stopPropagation()}>
      {forked && (
        <p role="status" className="absolute top-2 right-2 z-10 rounded bg-background px-2 py-1 text-xs text-muted-foreground">
          {t("pane.cliForked")}
        </p>
      )}
      <div ref={host} className="h-full min-w-0" />
      {(error || exited) && (
        <p role="status" className="absolute right-2 bottom-2 left-2 rounded bg-background px-2 py-1 text-xs text-muted-foreground">
          {error ?? t("pane.terminalExited")}
        </p>
      )}
    </div>
  );
}
