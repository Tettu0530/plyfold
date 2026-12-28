// A photo over the whole screen. Two fingers or a double tap make it larger, a finger moves it, and pulled down it closes
import { Share, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { useRef, useState } from "react";

import { useT } from "@/i18n";
import { shares, shareFile } from "./share";
import { IconButton } from "./ui";

export interface Shown {
  src: string;
  /** Another computer sends it only to a request that says which page it is from */
  crossOrigin?: "use-credentials";
  /** Written here and not sent yet: it is on this phone already */
  own?: boolean;
}

const MOST = 6;
const TAP_LARGER = 2.5;
const DOUBLE_MS = 300;
/** A tap may slip this far */
const SLIP = 12;
const CLOSE_AFTER = 110;
const TURN_AFTER = 60;

const between = (low: number, n: number, high: number) => Math.min(high, Math.max(low, n));

export function PhotoViewer({ photos, at, onAt }: { photos: Shown[]; at: number | null; onAt: (at: number | null) => void }) {
  const t = useT();
  const image = useRef<HTMLImageElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const view = useRef({ scale: 1, x: 0, y: 0 });
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  /** How one finger began, or two */
  const start = useRef<{ x: number; y: number; view: { scale: number; x: number; y: number }; apart: number; moved: boolean } | null>(null);
  const tapped = useRef<{ x: number; y: number; at: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const photo = at === null ? undefined : photos[at];

  const place = (slide = false) => {
    const { scale, x, y } = view.current;
    if (!image.current) return;
    image.current.style.transition = slide ? "transform 180ms ease-out" : "none";
    image.current.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
  };
  const show = (next: { scale: number; x: number; y: number }, slide = false) => {
    view.current = next;
    place(slide);
  };
  /** Its edges do not come further in than the screen's */
  const held = ({ scale, x, y }: { scale: number; x: number; y: number }) => {
    if (scale <= 1 || !image.current || !area.current) return { scale: 1, x: 0, y: 0 };
    const roomX = Math.max(0, (image.current.offsetWidth * scale - area.current.clientWidth) / 2);
    const roomY = Math.max(0, (image.current.offsetHeight * scale - area.current.clientHeight) / 2);
    return { scale, x: between(-roomX, x, roomX), y: between(-roomY, y, roomY) };
  };
  /** From the middle of the screen, which the photo grows from */
  const middle = (x: number, y: number) => {
    const box = area.current!.getBoundingClientRect();
    return { x: x - box.left - box.width / 2, y: y - box.top - box.height / 2 };
  };
  /** What is under the point stays under it */
  const scaled = (from: { scale: number; x: number; y: number }, scale: number, point: { x: number; y: number }) => ({
    scale,
    x: point.x - ((point.x - from.x) * scale) / from.scale,
    y: point.y - ((point.y - from.y) * scale) / from.scale,
  });
  const begin = () => {
    const [a, b] = [...fingers.current.values()];
    if (!a) start.current = null;
    else if (!b) start.current = { ...a, view: view.current, apart: 0, moved: start.current?.moved ?? false };
    else start.current = { ...middle((a.x + b.x) / 2, (a.y + b.y) / 2), view: view.current, apart: Math.hypot(a.x - b.x, a.y - b.y), moved: true };
  };
  const close = () => onAt(null);
  const turn = (by: number) => {
    show({ scale: 1, x: 0, y: 0 });
    onAt(at! + by);
  };

  return (
    <Dialog.Root open={!!photo} onOpenChange={(open) => !open && close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="remote-scrim fixed inset-0 z-50 bg-background" />
        <Dialog.Content aria-describedby={undefined} className="remote-note fixed inset-0 z-50 flex flex-col text-sm text-foreground outline-none">
          <Dialog.Title className="sr-only">{t("remote.image")}</Dialog.Title>
          <div
            ref={area}
            className="absolute inset-0 grid touch-none place-items-center overflow-hidden"
            onPointerDown={(e) => {
              if (e.button) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              if (!fingers.current.size) start.current = null;
              fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
              begin();
            }}
            onPointerMove={(e) => {
              if (!fingers.current.has(e.pointerId)) return;
              fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
              const from = start.current;
              if (!from) return;
              const [a, b] = [...fingers.current.values()];
              if (b) {
                const point = middle((a.x + b.x) / 2, (a.y + b.y) / 2);
                const next = scaled(from.view, between(0.7, (from.view.scale * Math.hypot(a.x - b.x, a.y - b.y)) / from.apart, MOST), from);
                show({ ...next, x: next.x + point.x - from.x, y: next.y + point.y - from.y });
                return;
              }
              const x = a.x - from.x;
              const y = a.y - from.y;
              if (Math.hypot(x, y) > SLIP) from.moved = true;
              if (!from.moved) return;
              if (from.view.scale > 1) show({ ...from.view, x: from.view.x + x, y: from.view.y + y });
              // Down to close, or aside to the next one
              else if (Math.abs(y) > Math.abs(x)) show({ scale: 1, x: 0, y: Math.max(0, y) });
              else show({ scale: 1, x: photos.length > 1 ? x : 0, y: 0 });
            }}
            onPointerUp={(e) => {
              fingers.current.delete(e.pointerId);
              const from = start.current;
              if (!from) return;
              if (fingers.current.size) return begin();
              start.current = null;
              const now = view.current;
              if (from.moved) {
                tapped.current = null;
                if (now.scale > 1) return show(held(now), true);
                if (now.y > CLOSE_AFTER) return close();
                if (now.x < -TURN_AFTER && at! < photos.length - 1) return turn(1);
                if (now.x > TURN_AFTER && at! > 0) return turn(-1);
                return show({ scale: 1, x: 0, y: 0 }, true);
              }
              const before = tapped.current;
              tapped.current = { x: e.clientX, y: e.clientY, at: e.timeStamp };
              if (!before || e.timeStamp - before.at > DOUBLE_MS || Math.hypot(e.clientX - before.x, e.clientY - before.y) > 40) return;
              tapped.current = null;
              show(now.scale > 1 ? { scale: 1, x: 0, y: 0 } : held(scaled(now, TAP_LARGER, middle(e.clientX, e.clientY))), true);
            }}
            onPointerCancel={(e) => {
              fingers.current.delete(e.pointerId);
              start.current = null;
              show(held(view.current), true);
            }}
          >
            {photo && (
              <img
                ref={image}
                key={photo.src}
                src={photo.src}
                crossOrigin={photo.crossOrigin}
                alt=""
                draggable={false}
                className="max-h-full max-w-full object-contain"
              />
            )}
          </div>
          <div className="relative flex items-center gap-1 pt-[calc(env(safe-area-inset-top)+0.5rem)] pr-2 pl-2">
            <Dialog.Close asChild>
              <IconButton Icon={X} label={t("remote.close")} className="bg-card/80 text-foreground" />
            </Dialog.Close>
            <span className="grow text-center font-mono text-xs tabular">{photos.length > 1 && at !== null && `${at + 1} / ${photos.length}`}</span>
            {photo && !photo.own && shares() ? (
              <IconButton
                Icon={Share}
                label={t("remote.share")}
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  await shareFile(photo.src);
                  setBusy(false);
                }}
                className="bg-card/80 text-foreground"
              />
            ) : (
              <span className="size-11" />
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
