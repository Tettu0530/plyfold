import type { shell as source } from "../ja/shell";

export const shell: Record<keyof typeof source, string> = {
  stop: "Arrêter la commande",
  stopped: "arrêté",
  exit: "code de sortie {code}",
  sendOn: "Envoyer à l'agent",
  truncated: "La sortie était longue, la suite a été omise.",
};
