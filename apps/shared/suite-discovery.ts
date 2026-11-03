export type SuiteDiscoverySettings = {
  enabled: boolean;
  source: "workspace" | "deployment" | "default";
  version: number;
  productId: string | null;
  manifestPath: string;
  repository: { id: number; fullName: string } | null;
  boundRepository: { id: number; fullName: string } | null;
  canManage: boolean;
  connectionReady: boolean;
  /** Configured provider, not a live permission or manifest check. */
  providerReady: boolean;
  webhookReady: boolean;
  status: "disabled" | "ready" | "configuration_error";
  reason?: string;
};
export type SuiteDiscoveryUpdate = {
  enabled: boolean;
  expectedVersion: number;
  productId?: string;
  manifestPath?: string;
  repositoryId?: number;
};
