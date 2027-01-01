// A new project: its name and where its folder goes
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FolderOpen, FolderPlus } from "lucide-react";
import { useRef, useState } from "react";

import { useT } from "@/i18n";
import { inTauri } from "@/lib/api";
import { isImeKey } from "@/lib/keys";
import { closeNewProject, createProject, projectParent, useNewProject } from "@/state/newProject";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";

export function NewProjectDialog() {
  const open = useNewProject((s) => s.open);
  return open ? <NewProject /> : null;
}

function NewProject() {
  const t = useT();
  const draft = useNewProject((s) => s.draft);
  const [name, setName] = useState("");
  const [parent, setParent] = useState(projectParent);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Once made, the session's message box takes the focus, not what opened the dialog
  const made = useRef(false);
  const ready = !!name.trim() && !!parent.trim() && !busy;

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    made.current = true;
    try {
      await createProject(name.trim(), parent.trim(), draft);
    } catch (e) {
      made.current = false;
      setError(String(e));
      setBusy(false);
    }
  };
  const browse = async () => {
    const start = parent.trim();
    const picked = await openDialog({
      directory: true,
      multiple: false,
      title: t("draft.newProjectParent"),
      defaultPath: start.startsWith("/") || /^[A-Za-z]:[\\/]/.test(start) ? start : undefined,
    }).catch(() => null);
    if (typeof picked === "string" && picked) setParent(picked);
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && closeNewProject()}>
      <DialogContent className="sm:max-w-md" onCloseAutoFocus={(e) => made.current && e.preventDefault()}>
        <form
          className="contents"
          onKeyDown={(e) => e.key === "Enter" && isImeKey(e) && e.preventDefault()}
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <DialogHeader className="text-left">
            <DialogTitle className="text-base">{t("draft.newProject")}</DialogTitle>
            <DialogDescription className="text-xs leading-relaxed">{t("draft.newProjectHint")}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="np-name" className="text-xs text-muted-foreground">
              {t("draft.newProjectName")}
            </label>
            <Input id="np-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} className="h-8 px-2 text-[13px] md:text-[13px]" />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="np-parent" className="text-xs text-muted-foreground">
              {t("draft.newProjectParent")}
            </label>
            <div className="flex gap-1">
              <Input id="np-parent" value={parent} onChange={(e) => setParent(e.target.value)} className="h-8 px-2 font-mono text-xs md:text-xs" />
              {inTauri && (
                <button
                  type="button"
                  aria-label={t("draft.newProjectBrowse")}
                  title={t("draft.newProjectBrowse")}
                  onClick={() => void browse()}
                  className="flex size-8 shrink-0 items-center justify-center rounded-md border border-input text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <FolderOpen className="size-3.5" aria-hidden />
                </button>
              )}
            </div>
          </div>
          {error && (
            <p role="alert" className="m-0 text-xs whitespace-pre-wrap text-error">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={closeNewProject}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" size="sm" disabled={!ready}>
              <FolderPlus className="size-3.5" aria-hidden />
              {t("draft.newProjectCreate")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
