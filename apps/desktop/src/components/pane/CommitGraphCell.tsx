import { useLayoutEffect, useRef } from "react";

import type { CommitLanes } from "@/lib/commitGraph";

const LANE_STEP = 14;
const FIRST_LANE = 9;
export const graphWidth = (lanes: number) => FIRST_LANE * 2 + Math.max(0, lanes - 1) * LANE_STEP;

const laneX = (lane: number) => FIRST_LANE + lane * LANE_STEP;

export function CommitGraphCell({ row, width, height, head, merge }: { row: CommitLanes; width: number; height: number; head: boolean; merge: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const scale = window.devicePixelRatio || 1;
    el.width = Math.ceil(width * scale);
    el.height = Math.ceil(height * scale);
    const context = el.getContext("2d");
    if (!context) return;
    const style = getComputedStyle(el);
    const accent = style.color;
    const neutral = style.getPropertyValue("--muted-foreground").trim();
    context.scale(scale, scale);
    context.lineWidth = 1.5;
    const center = height / 2;
    // Keep the first-parent route visible at crossings with parallel branches.
    for (const primary of [false, true]) {
      context.strokeStyle = primary ? accent : neutral;
      context.globalAlpha = primary ? 0.8 : 0.65;
      context.beginPath();
      for (const edge of row.edges) {
        if (edge.primary !== primary) continue;
        const x = laneX(edge.from);
        const to = laneX(edge.to);
        const start = edge.part === "below" ? center : 0;
        const end = edge.part === "above" ? center : height;
        const middle = (start + end) / 2;
        context.moveTo(x, start);
        if (x === to) context.lineTo(to, end);
        else context.bezierCurveTo(x, middle, to, middle, to, end);
      }
      context.stroke();
    }

    const x = laneX(row.lane);
    context.globalAlpha = 1;
    context.fillStyle = row.primary ? accent : neutral;
    context.beginPath();
    if (merge) {
      context.moveTo(x, center - 4);
      context.lineTo(x + 4, center);
      context.lineTo(x, center + 4);
      context.lineTo(x - 4, center);
      context.closePath();
    } else context.arc(x, center, 3, 0, Math.PI * 2);
    context.fill();
    if (head) {
      context.strokeStyle = accent;
      context.beginPath();
      context.arc(x, center, 6, 0, Math.PI * 2);
      context.stroke();
    }
  }, [row, width, height, head, merge]);

  return <canvas ref={canvas} aria-hidden className="block shrink-0 text-working" style={{ width, height }} />;
}
