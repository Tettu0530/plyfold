import type { shell as source } from "../ja/shell";

export const shell: Record<keyof typeof source, string> = {
  stop: "Detener el comando",
  stopped: "detenido",
  exit: "salida {code}",
  sendOn: "Enviar al agente",
  truncated: "La salida era larga, por lo que se omitió el resto.",
};
