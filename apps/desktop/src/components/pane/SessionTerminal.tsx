import { Channel, invoke } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";

import { useT } from "@/i18n";
import { useTheme } from "@/lib/theme";

/** The theme's colors for xterm, which draws on its own and takes plain values. Programs pick from xterm's palette, made
 * for dark: on a light theme each color is darkened until it can be read */
function terminalColors(element: HTMLElement) {
  const style = getComputedStyle(element);
  const color = (name: string) => style.getPropertyValue(name).trim();
  const background = color("--terminal");
  const foreground = color("--foreground");
  const light = document.documentElement.classList.contains("light");
  return {
    theme: { background, foreground, cursor: foreground, cursorAccent: background, selectionBackground: light ? "#00000026" : "#ffffff4d" },
    minimumContrastRatio: light ? 4.5 : 1,
  };
}

export function SessionTerminal({ session }: { session: string }) {
  const t = useT();
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [exited, setExited] = useState(false);
  const terminal = useRef<Terminal | null>(null);
  const theme = useTheme();
  useEffect(() => {
    if (terminal.current && host.current) Object.assign(terminal.current.options, terminalColors(host.current));
  }, [theme]);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const fit = new FitAddon();
    const term = new Terminal({ fontSize: 13, scrollback: 2000, ...terminalColors(element) });
    terminal.current = term;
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
    const start = invoke<number>("start_terminal", { session, rows: term.rows, cols: term.cols, output });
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
      terminal.current = null;
      term.dispose();
      void start.then((terminal) => invoke("stop_terminal", { terminal })).catch(() => {});
    };
  }, [session]);

  return (
    <div className="relative h-full min-w-0 overflow-hidden bg-terminal p-2" onKeyDown={(event) => event.stopPropagation()}>
      <div ref={host} className="h-full min-w-0" />
      {(error || exited) && (
        <p role="status" className="absolute right-2 bottom-2 left-2 rounded bg-background px-2 py-1 text-xs text-muted-foreground">
          {error ?? t("pane.terminalExited")}
        </p>
      )}
    </div>
  );
}
