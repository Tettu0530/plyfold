import type { shell as source } from "../ja/shell";

export const shell: Record<keyof typeof source, string> = {
  stop: "Parar o comando",
  stopped: "parado",
  exit: "saída {code}",
  sendOn: "Enviar ao agente",
  truncated: "A saída foi longa, portanto o restante foi omitido",
};
