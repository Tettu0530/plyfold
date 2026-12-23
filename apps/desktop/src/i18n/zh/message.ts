// pane/MessageActions.tsx (message actions, edit box, generating indicator)
import type { message as source } from "../ja/message";

export const message: Record<keyof typeof source, string> = {
  copy: "复制",
  copied: "已复制",
  editAndSend: "编辑并发送",
  editAndSendHint: "编辑并发送（开始新的一轮）",
  resend: "重新发送",
  resendHint: "重新发送（开始新的一轮）",
  editLabel: "编辑消息",
  sendsAsNewTurn: "将作为新的一轮发送",
  cancel: "取消",
  send: "发送",
  running: "运行中",
  thinking: "思考中",
  writing: "输出中",
  planning: "规划中",
  waitingSubagents: "正在等待子代理",
  rewind: "回退到这里",
  rewindHint: "在新会话中从这条消息之前继续。原会话保持不变。",
  rewindConversation: "仅对话",
  rewindFiles: "对话和文件",
  rewindFilesHint: "同时将 worktree 的文件恢复到这条消息之前的状态",
  rewindNeedsWorktree: "只有 worktree 会话才能回退文件",
  rewindBusy: "本轮结束后即可回退",
};
