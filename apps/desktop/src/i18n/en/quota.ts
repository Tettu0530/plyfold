// QuotaSection.tsx (remaining limit windows)
export const quota = {
  title: "Usage",
  defaultProfile: "Default profile",
  refresh: "Refresh",
  updatedAt: "Updated {time}",
  remaining: "{percent}% remaining",
  loading: "Loading",
  fiveHours: "5 hours",
  week: "Weekly",
  weekShort: "wk",
  month: "Monthly",
  used: "{percent}% used",
  resetsIn: "Resets in {time}",
  timeElapsed: "{percent}% of the time has passed",
  signed_out: "Not signed in",
  unsupported: "Usage limits aren’t available for this profile.",
  unavailable: "Could not read usage limits. Check the CLI installation and sign-in.",
} satisfies Record<string, string>;
