import { useRef, useState } from "react";

import { PLAIN_TEXT } from "@/lib/fields";
import { isImeKey } from "@/lib/keys";
import { cn } from "@/lib/utils";

/** A name being changed in its place: ⏎ or leaving it saves, esc does not. It stays with the reason when the name is refused */
export function RenameField({
  name,
  label,
  onSave,
  onClose,
  className,
}: {
  name: string;
  label: string;
  onSave: (name: string) => Promise<void>;
  onClose: () => void;
  className?: string;
}) {
  const [value, setValue] = useState(name);
  const [error, setError] = useState<string | null>(null);
  // Leaving the field comes after ⏎ and esc too
  const done = useRef(false);
  const close = () => {
    done.current = true;
    onClose();
  };
  const save = async () => {
    if (done.current) return;
    const next = value.trim();
    if (!next || next === name) return close();
    done.current = true;
    try {
      await onSave(next);
      onClose();
    } catch (e) {
      done.current = false;
      setError(String(e));
    }
  };
  return (
    <span className={cn("flex min-w-0 grow flex-col gap-1", className)}>
      <input
        {...PLAIN_TEXT}
        autoFocus
        aria-label={label}
        aria-invalid={!!error}
        maxLength={40}
        value={value}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => void save()}
        onKeyDown={(e) => {
          if (isImeKey(e)) return;
          if (e.key === "Enter") void save();
          if (e.key === "Escape") {
            e.stopPropagation();
            close();
          }
        }}
        className="h-7 w-full min-w-0 rounded-md border border-input bg-transparent px-2 text-xs outline-none focus:border-ring"
      />
      {error && (
        <span role="alert" className="text-xs text-error">
          {error}
        </span>
      )}
    </span>
  );
}
