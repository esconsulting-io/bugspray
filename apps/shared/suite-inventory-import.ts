import type { RegistryScope, SuiteInventory } from "./suite-registry.js";
export type CandidateInventoryView = {
  status: string;
  reason?: string | null;
  scope?: RegistryScope;
  candidateCommit?: string;
  manifestPath?: string;
  manifestDigest?: string | null;
  checkedAt?: string;
  freshness?: string;
  inventory?: SuiteInventory | null;
};
export type CandidateInventoryList = {
  status: string;
  reason?: string;
  scope?: RegistryScope;
  manifestPath?: string;
  candidates: { candidateCommit: string; pullRequestNumber: number; status: string; checkedAt: string }[];
};
