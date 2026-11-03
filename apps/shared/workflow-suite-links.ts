export type WorkflowSuiteLinks = {
  status: "available" | "unavailable";
  items: { inventoryId: string; repository: string; candidateCommit: string; manifestPath: string; manifestDigest: string; importedAt: string; pullRequestNumber: number; suites: { id: string; name: string }[]; url: string }[];
  nextCursor: string | null;
};
