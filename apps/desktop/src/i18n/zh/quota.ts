// QuotaSection.tsx (remaining limit windows)
export const quota = {
  title: "使用情况",
  defaultProfile: "默认配置文件",
  refresh: "重新获取",
  updatedAt: "最后更新：{time}",
  remaining: "剩余 {percent}%",
  loading: "获取中",
  fiveHours: "5 小时",
  week: "每周",
  weekShort: "周",
  month: "每月",
  used: "已用 {percent}%",
  resetsIn: "{time}后重置",
  timeElapsed: "时间已过 {percent}%",
  signed_out: "未登录",
  unsupported: "此配置文件无法显示使用额度。",
  unavailable: "无法获取使用额度。请检查 CLI 是否已安装并登录。",
} satisfies Record<string, string>;
