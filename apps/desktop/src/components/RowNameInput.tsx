import { focusAndSelect, PLAIN_TEXT } from "@/lib/fields";
import { isImeKey } from "@/lib/keys";

/** A sidebar row's name while it is changed: ⏎ or leaving it saves, esc does not */
export function RowNameInput({ label, name, onSave, onClose }: { label: string; name: string; onSave: (name: string) => void; onClose: () => void }) {
  return (
    <input
      aria-label={label}
      defaultValue={name}
      ref={focusAndSelect}
      {...PLAIN_TEXT}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter" && !isImeKey(e)) {
          const v = e.currentTarget.value;
          onClose();
          if (v.trim() && v !== name) onSave(v);
        } else if (e.key === "Escape") onClose();
      }}
      onBlur={(e) => {
        const v = e.currentTarget.value;
        onClose();
        if (v.trim() && v !== name) onSave(v);
      }}
      className="min-w-0 grow rounded-sm bg-background px-1 outline outline-ring"
    />
  );
}
