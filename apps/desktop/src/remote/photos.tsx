// Photos for a message. The phone makes them smaller before sending: agents need no more, and a photo is several MB
import { ImagePlus, X } from "lucide-react";
import { useRef, useState } from "react";

import { useT } from "@/i18n";

export const MAX_PHOTOS = 4;
const LONGEST = 1600;

/** The size a picture is sent at */
export function fit(width: number, height: number): [number, number] {
  const scale = Math.min(1, LONGEST / Math.max(width, height));
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

async function shrink(file: File): Promise<string> {
  const picture = await createImageBitmap(file, { imageOrientation: "from-image" });
  const canvas = document.createElement("canvas");
  [canvas.width, canvas.height] = fit(picture.width, picture.height);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("no canvas");
  // JPEG has no transparency, which would come out black
  context.fillStyle = "white";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(picture, 0, 0, canvas.width, canvas.height);
  picture.close();
  return canvas.toDataURL("image/jpeg", 0.85);
}

/** Pictures as data URLs, and what the computer is sent (their base64) */
export function usePhotos(onChange: () => void, initial: string[] = []) {
  const [photos, setPhotos] = useState(initial);
  const [reading, setReading] = useState(false);
  const [failed, setFailed] = useState(false);
  const change = (next: (all: string[]) => string[]) => {
    onChange();
    setPhotos(next);
  };
  return {
    photos,
    reading,
    failed,
    images: photos.map((p) => p.slice(p.indexOf(",") + 1)),
    add: async (files: File[]) => {
      setReading(true);
      const read = await Promise.allSettled(files.slice(0, MAX_PHOTOS - photos.length).map(shrink));
      setReading(false);
      setFailed(read.some((r) => r.status === "rejected"));
      change((all) => [...all, ...read.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []))]);
    },
    remove: (at: number) => change((all) => all.filter((_, i) => i !== at)),
    clear: () => {
      setPhotos([]);
      setFailed(false);
    },
  };
}

type Photos = ReturnType<typeof usePhotos>;

export function AddPhoto({ photos, disabled }: { photos: Photos; disabled: boolean }) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          // The same photo can be picked again
          e.target.value = "";
          if (files.length) void photos.add(files);
        }}
      />
      <button
        type="button"
        aria-label={t("remote.addPhoto")}
        disabled={disabled || photos.reading || photos.photos.length >= MAX_PHOTOS}
        onClick={() => input.current?.click()}
        className="grid size-11 shrink-0 place-items-center text-muted-foreground disabled:opacity-50"
      >
        <ImagePlus className="size-5" aria-hidden />
      </button>
    </>
  );
}

export function PhotoRow({ photos, disabled }: { photos: Photos; disabled: boolean }) {
  const t = useT();
  if (!photos.photos.length && !photos.failed) return null;
  return (
    <div className="flex flex-col gap-2">
      {photos.photos.length > 0 && (
        <ul className="flex gap-2">
          {photos.photos.map((photo, i) => (
            <li key={i} className="relative">
              <img src={photo} alt={t("remote.photo", { n: i + 1 })} className="size-16 rounded-md border object-cover" />
              <button
                type="button"
                aria-label={t("remote.removePhoto", { n: i + 1 })}
                disabled={disabled}
                onClick={() => photos.remove(i)}
                className="absolute -top-2 -right-2 grid size-11 place-items-start justify-items-end"
              >
                <span className="grid size-6 place-items-center rounded-md border bg-popover">
                  <X className="size-3.5" aria-hidden />
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {photos.failed && (
        <p role="alert" className="text-xs text-error">
          {t("remote.photoFailed")}
        </p>
      )}
    </div>
  );
}
