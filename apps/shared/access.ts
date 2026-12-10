/** Recovery details for a rejected browser session; these never grant tenant access. */
export type AccessRecovery = {
  email: string | null;
  workspaceName: string | null;
  workspaceDomain: string | null;
};
