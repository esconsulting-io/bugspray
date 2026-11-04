import type { SuitePlan } from "./suite-planning.js";
import type { SuiteCiReport } from "./suite-ci-delivery.js";

/** Read-only projection. Neither selection nor a historical runner pass grants merge authority. */
export type PrSuiteReport = {
  repository: string; pullRequestNumber: number; candidate: string;
  mode: "observation"; blockers: string[];
  plans: { plan: SuitePlan; freshness: "current" | "superseded" | "unverified"; reasons: string[] }[];
  ci: SuiteCiReport;
  canSkip: false; canAutoMerge: false;
};
