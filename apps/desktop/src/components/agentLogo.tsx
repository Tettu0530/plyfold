// Agents' logos and names, and the working spinner. Free of the app's store, so the phone's page (src/remote) uses them too
import { SquareTerminal, type LucideIcon, type LucideProps } from "lucide-react";
import { forwardRef } from "react";

import antigravityIcon from "@/assets/antigravity.svg?raw";
import claudeLogo from "@/assets/claude.svg";
import codexLogo from "@/assets/codex.svg";
import opencodeLogo from "@/assets/opencode.svg";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";

/** Icons that take the text color (drawn as a mask), for agents Plyfold ships with that are not in PROVIDER_LOGOS */
const BUNDLED_MASKS: Record<string, string> = { "antigravity-acp": antigravityIcon };

const PROVIDER_LOGOS = new Map([
  ["claude", claudeLogo],
  ["codex", codexLogo],
  ["opencode", opencodeLogo],
]);

const AGENT_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  "antigravity-acp": "Google Antigravity",
  // Look up in the current language at render time (resolving at load time would ignore language changes)
  get mock() {
    return t("status.agentMock");
  },
};

export const builtInAgentName = (agent: string): string | undefined => AGENT_NAMES[agent];

/** `icon`: the SVG text of an agent Plyfold does not ship with */
export function AgentLogo({ agent, icon: given, className }: { agent: string; icon?: string | null; className?: string }) {
  const logo = PROVIDER_LOGOS.get(agent);
  const icon = given ?? (logo ? null : (BUNDLED_MASKS[agent] ?? null));
  const size = cn("size-3.5 shrink-0", className);
  if (logo) return <img src={logo} alt="" aria-hidden className={cn("object-contain", agent === "opencode" && "logo-for-dark", size)} />;
  // Registry icons inherit the text color.
  if (icon) {
    const url = `url("data:image/svg+xml;utf8,${encodeURIComponent(icon)}")`;
    return (
      <span
        aria-hidden
        className={cn("inline-block size-3.5 shrink-0 bg-current", className)}
        style={{
          maskImage: url,
          WebkitMaskImage: url,
          maskSize: "contain",
          WebkitMaskSize: "contain",
          maskRepeat: "no-repeat",
          WebkitMaskRepeat: "no-repeat",
          maskPosition: "center",
        }}
      />
    );
  }
  return <SquareTerminal aria-hidden className={size} />;
}

/**
 * The working spinner: twelve short bars around a circle, fading from the leading one. The bars keep fixed opacities and
 * the whole icon turns a bar at a time (one composited transform, ten steps a second), instead of twelve fading
 * animations that each repaint. Takes the same props as a lucide icon (size and color from className, currentColor)
 */
export const Spinner = forwardRef<SVGSVGElement, LucideProps>(function Spinner({ className, strokeWidth: _w, ...rest }, ref) {
  return (
    <svg ref={ref} viewBox="0 0 24 24" fill="currentColor" className={cn("spinner size-3.5", className)} {...rest}>
      {Array.from({ length: 12 }, (_, i) => (
        <rect key={i} x="11" y="1.5" width="2" height="6" rx="1" transform={`rotate(${i * 30} 12 12)`} opacity={0.15 + (0.85 * i) / 11} />
      ))}
    </svg>
  );
}) as unknown as LucideIcon;
