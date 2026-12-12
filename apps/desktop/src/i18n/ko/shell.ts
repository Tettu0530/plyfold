import type { shell as source } from "../ja/shell";

export const shell: Record<keyof typeof source, string> = {
  stop: "명령을 중단하세요",
  stopped: "정지됨",
  exit: "종료 코드 {code}",
  sendOn: "에이전트에게 전송하기",
  truncated: "출력이 길어 나머지는 생략했습니다",
};
