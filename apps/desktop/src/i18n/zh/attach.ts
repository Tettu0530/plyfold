// pane/Attachments.tsx (attachments, the + menu)
import type { attach as source } from "../ja/attach";

export const attach: Record<keyof typeof source, string> = {
  removeItem: "移除 {name}",
  add: "附加",
  // {keys} is replaced by a key combination (the Keys component)
  pasteHint: "按 {keys} 粘贴图片。也可以把文件拖到窗格中附加。",
  pickTitle: "添加文件或图片",
  attachFiles: "添加文件或图片",
  preview: "查看 {name}",
  closePreview: "关闭",
  previousImage: "上一张",
  nextImage: "下一张",
  otherComputer: "{name} 位于另一台电脑上，无法添加。只能发送图片。",
  fileElsewhere: "此文件位于另一台电脑上，无法在此打开",
};
