// Where an agent with a custom provider could not start or answer: another model for its profile, and another try
import { useState } from "react";

import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { canChangeModel, changeSessionModel } from "@/state/profileModel";
import { useStore } from "@/state/store";
import { Spinner } from "../icons";
import { ModelPicker } from "../ModelPicker";

export function ModelFix({ profile, onPick }: { profile: string; onPick: (model: string) => Promise<void> }) {
  const t = useT();
  const summary = useStore((s) => s.profiles.find((p) => p.name === profile));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!canChangeModel(summary)) return null;
  const pick = async (model: string) => {
    setBusy(true);
    setError(null);
    try {
      await onPick(model);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-model-fix className="flex flex-col gap-1.5 rounded-[10px] border px-3 py-2 text-xs">
      <div className="flex items-center gap-2">
        <span className="min-w-0 grow leading-relaxed text-muted-foreground">{t("pane.modelFix", { profile: summary!.label })}</span>
        {busy && <Spinner className="size-3.5 shrink-0" />}
        <ModelPicker load={() => api.profileModels(profile)} value={null} disabled={busy} onPick={(m) => void pick(m)} />
      </div>
      {error && (
        <p role="alert" className="m-0 whitespace-pre-wrap wrap-anywhere text-error">
          {error}
        </p>
      )}
    </div>
  );
}

/** In a session: when its agent did not start, or the last message failed over the model */
export function SessionModelFix({ id }: { id: string }) {
  const profile = useStore((s) => s.sessions[id]?.record.profile);
  const failed = useStore((s) => {
    const v = s.sessions[id];
    return !!v && !v.reopening && !v.transcript.inTurn && (v.record.status === "error" || /model/i.test(v.lastError ?? ""));
  });
  if (!failed || !profile) return null;
  return <ModelFix profile={profile} onPick={(model) => changeSessionModel(id, model)} />;
}
