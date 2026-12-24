/** Whether version `a` comes after `b`: number by number, and a pre-release ("1.0.0-beta") before its release */
export function isNewer(a: string, b: string | null): boolean {
  if (!b) return true;
  const parts = (v: string) => {
    const [core, ...pre] = v.split("+")[0].split("-");
    return { nums: core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre: pre.join("-") };
  };
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d) return d > 0;
  }
  if (!x.pre || !y.pre) return !x.pre && !!y.pre;
  return x.pre.localeCompare(y.pre, "en", { numeric: true }) > 0;
}
