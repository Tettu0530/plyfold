// Notifications.tsx (bell notification panel)
import type { notifications as source } from "../ja/notifications";

export const notifications: Record<keyof typeof source, string> = {
  awaitingPermission: "Aguardando permissão",
  awaitingAnswer: "Aguardando resposta",
  stalled: "Sem resposta",
  stoppedWithError: "Parado com erro",
  turnEndedWithError: "Turno encerrado com erro",
  turnEnded: "Turno encerrado",
  markRead: "Marcar como lida",
  markAllRead: "Marcar todas como lidas",
  backgroundCompleted: "Tarefa em segundo plano concluída",
  backgroundFailed: "Falha na tarefa em segundo plano",
  backgroundStopped: "Tarefa em segundo plano parada",
  monitorCompleted: "Monitor concluído",
  monitorFailed: "Falha no monitor",
  monitorStopped: "Monitor parado",
  urgentLabel: "{count, plural, =0 {# sessões precisam de atenção} one {# sessão precisa de atenção} other {# sessões precisam de atenção}}",
  newLabel: "{count, plural, =0 {# novas notificações} one {# nova notificação} other {# novas notificações}}",
  title: "Notificações",
  empty: "Nenhuma notificação",
};
