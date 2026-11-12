import type { AuthProfile } from "@shared/types";

export const authStatusLabels: Record<AuthProfile["status"], string> = {
  not_authenticated: "Not authenticated",
  authenticating: "Authenticating",
  ready: "Ready",
  expired: "Expired",
  invalid: "Invalid"
};

export function authStatusLabel(status: AuthProfile["status"]) {
  return authStatusLabels[status];
}

export function authenticateActionLabel(status: AuthProfile["status"]) {
  if (status === "authenticating") return "Authenticating…";
  return status === "not_authenticated" ? "Authenticate" : "Reauthenticate";
}

/** A saved session can be checked once authentication has finished at least once. */
export function canCheckSession(profile: AuthProfile) {
  return profile.status !== "authenticating" && profile.status !== "not_authenticated";
}

export function automaticReauthActionLabel(profile: AuthProfile) {
  return profile.automaticReauthConfigured ? "Replace sign-in" : "Set up automatic sign-in";
}
