// pane/PermissionCard.tsx (permission prompts)
import type { permission as source } from "../ja/permission";

export const permission: Record<keyof typeof source, string> = {
  question: "Pregunta del agente",
  questionSend: "Enviar respuestas",
  questionSkip: "Omitir",
  questionYes: "Sí",
  questionNo: "No",
  questionUnsupported: "Este tipo de campo no está disponible.",
  questionInvalid: "Completa los campos obligatorios y revisa el formato de las respuestas.",
  label: "Solicitud de permiso",
  defaultTitle: "¿Permitir que se ejecute esta herramienta?",
  details: "Detalles de la operación",
  allow: "Permitir",
  rememberAlways: "Permitir siempre",
  allowOnce: "Permitir una vez",
  allowAlways: "Permitir siempre",
  denyAndEndTurn: "Denegar y terminar turno",
  deny: "Denegar",
  stop: "Detener",
};
