// SessionMenu.tsx (row context menu)
import type { sessionMenu as source } from "../ja/sessionMenu";

export const sessionMenu: Record<keyof typeof source, string> = {
  rename: "Renommer",
  stop: "Arrêter",
  fork: "Forker…",
  forkTitle: "Forker « {title} »",
  forkNew: "Forker dans un nouveau worktree",
  forkSame: "Forker dans cet espace de travail",
  forkNeedsConversation: "Aucune conversation à forker pour l'instant",
  forkBusy: "Un tour est en cours",
  forkStopFirst: "Arrêtez d'abord l'agent",
  delete: "Mettre à la corbeille",
  deleteWithWorktree: "Supprimer aussi le worktree et la branche",
  deleteRecordOnly: "Supprimer uniquement la session (conserver le worktree)",
  deleteRecord: "Supprimer la session",
  cancel: "Annuler",
  handOver: "Transférer…",
  handOverTitle:
    "Transférer « {title} » à un autre agent. L'agent actuel rédige une note de transfert et s'arrête, puis une nouvelle session prend le relais dans le même espace de travail.",
  rerun: "Relancer…",
  rerunTitle: "Exécuter la même instruction que « {title} » avec un autre profil dans un nouveau worktree et les comparer côte à côte.",
  rerunModelTitle: "Choisir un modèle pour « {profile} »",
  rerunDefaultModel: "Modèle par défaut",
  pin: "Épingler en haut",
  unpin: "Désépingler",
  handOverConfirm: "Transférer « {title} » à « {target} » ? L'agent actuel rédige une note de transfert et s'arrête.",
  rerunConfirm: "Exécuter la même instruction que « {title} » avec « {target} » dans un nouveau worktree ?",
  handOverRun: "Transférer",
  rerunRun: "Relancer",
  cleanUpWorktrees: "Nettoyer les worktrees",
  rerunSetup: "Relancer la préparation",
};
