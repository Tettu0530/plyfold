// pane/MessageActions.tsx (message actions, edit box, generating indicator)
import type { message as source } from "../ja/message";

export const message: Record<keyof typeof source, string> = {
  copy: "Copier",
  copied: "Copié",
  editAndSend: "Modifier et envoyer",
  editAndSendHint: "Modifier et envoyer (démarre un nouveau tour)",
  resend: "Renvoyer",
  resendHint: "Renvoyer (démarre un nouveau tour)",
  editLabel: "Modifier le message",
  sendsAsNewTurn: "Envoie dans un nouveau tour",
  cancel: "Annuler",
  send: "Envoyer",
  running: "Exécution",
  thinking: "Réflexion",
  writing: "Rédaction",
  planning: "Planification",
  waitingSubagents: "En attente des sous-agents",
  rewind: "Rembobiner jusqu'ici",
  rewindHint: "Une nouvelle session reprend juste avant ce message. La session d'origine reste telle quelle.",
  rewindConversation: "Conversation seule",
  rewindFiles: "Conversation et fichiers",
  rewindFilesHint: "Remet aussi les fichiers du worktree dans leur état d'avant ce message",
  rewindNeedsWorktree: "Seuls les fichiers d'une session avec worktree peuvent être rembobinés",
  rewindBusy: "Rembobinez une fois le tour terminé",
};
