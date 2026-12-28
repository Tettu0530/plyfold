import { type LucideIcon, TriangleAlert } from "lucide-react";
import { useRef } from "react";

import { useT } from "@/i18n";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";

/** What the person reads before something that lets go of a limit. Leaving it as it is comes first */
export function WarningDialog({
  title,
  body,
  points,
  action,
  Icon,
  onCancel,
  onConfirm,
}: {
  title: string;
  body: string;
  points: string[];
  action: string;
  Icon: LucideIcon;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      {/* Above the popover the choice may be in (z-58) */}
      <DialogContent
        role="alertdialog"
        className="z-[60] sm:max-w-md"
        overlayClassName="z-[60]"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          cancel.current?.focus();
        }}
      >
        <DialogHeader className="text-left">
          <DialogTitle className="flex items-center gap-2 text-base">
            <TriangleAlert className="size-4 shrink-0 text-permission" aria-hidden />
            {title}
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">{body}</DialogDescription>
        </DialogHeader>
        <ul className="m-0 flex list-disc flex-col gap-1 pl-4 text-xs">
          {points.map((point) => (
            <li key={point}>{point}</li>
          ))}
        </ul>
        <DialogFooter>
          <Button ref={cancel} type="button" size="sm" variant="ghost" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          <Button type="button" size="sm" variant="destructive" onClick={onConfirm}>
            <Icon className="size-3.5" aria-hidden />
            {action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
