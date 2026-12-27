// pane/Attachments.tsx (attachments, the + menu)
import type { attach as source } from "../ja/attach";

export const attach: Record<keyof typeof source, string> = {
  removeItem: "{name} 제거",
  add: "첨부 파일",
  pasteHint: "{keys}는 이미지를 붙여넣습니다. 패널에 드롭된 파일들도 함께 첨부됩니다.",
  pickTitle: "파일 또는 이미지 첨부하기",
  attachFiles: "파일 또는 이미지 첨부하기",
  preview: "{name} 보기",
  closePreview: "닫기",
  previousImage: "이전 이미지",
  nextImage: "다음 이미지",
  otherComputer: "{name}은(는) 다른 컴퓨터에 있어 첨부할 수 없습니다. 이미지만 보낼 수 있습니다.",
  fileElsewhere: "다른 컴퓨터에 있는 파일이라 여기서 열 수 없습니다",
};
