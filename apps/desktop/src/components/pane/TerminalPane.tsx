import { isAgentCli, terminalSessionOf, useStore } from "@/state/store";
import { SessionTerminal } from "./SessionTerminal";

/** One shell, or a session's conversation in its agent's CLI. Both are tabs of the pane, like any other tab */
export default function TerminalPane({ index, id }: { index: number; id: string }) {
  const focusPane = useStore.getState().focusPane;
  return (
    <section onMouseDown={() => focusPane(index)} className="flex min-h-0 min-w-0 grow flex-col">
      <div className="relative min-h-0 min-w-0 grow bg-black">
        <div className="absolute inset-0">
          <SessionTerminal session={terminalSessionOf(id)} cli={isAgentCli(id)} />
        </div>
      </div>
    </section>
  );
}
