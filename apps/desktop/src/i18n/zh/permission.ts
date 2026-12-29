// pane/PermissionCard.tsx (permission prompts)
import type { permission as source } from "../ja/permission";

export const permission: Record<keyof typeof source, string> = {
  question: "智能体发来的问题",
  questionSend: "发送回答",
  questionSkip: "跳过",
  questionYes: "是",
  questionNo: "否",
  questionUnsupported: "暂不支持此字段类型",
  questionInvalid: "请填写必填项并检查回答格式",
  label: "权限请求",
  defaultTitle: "允许运行此工具吗？",
  details: "操作详情",
  allow: "允许",
  rememberAlways: "以后始终允许",
  allowOnce: "仅允许本次",
  allowAlways: "始终允许",
  denyAndEndTurn: "拒绝并结束本轮",
  deny: "拒绝",
  stop: "停止",
};
