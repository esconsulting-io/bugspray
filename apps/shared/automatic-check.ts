import { RECORDS_WORKFLOW } from "./records-pilot.js";

/** One suite CI request for the PR, with the snc-spa run that carries its evidence when known. */
export type AutomaticCheckRequest = {
  requestId: string; candidate: string; createdAt: string;
  /** Title of the e2e-evals.yml workflow_dispatch run for this request. */
  runTitle: string;
  status?: string; deliveryStatus?: string; blockers: string[];
  suites: { suiteId: string; status: string }[];
  run?: { runId: number; status: string; conclusion: string | null; url: string };
};
export type AutomaticCheck = {
  pullRequestNumber: number; candidate: string; repository: string; state: string; reason: string | null; createdAt: string; updatedAt: string; requestId: string | null;
  attempt: { status: string; blockers: string[]; suites: { suiteId: string; status: string }[]; runUrl: string | null; deliveryStatus: string } | null;
  attemptError: string | null;
  /** Every request and commit Bugspray evaluated for this PR, newest first. */
  history?: {
    requests: AutomaticCheckRequest[];
    commits: { candidate: string; state: string; reason: string | null; updatedAt: string }[];
    workflowUrl: string; workflowName: string;
    /** Codes for live reads that failed; the stored result above is still current. */
    unavailable: string[];
  };
};

export const RECORDS_WORKFLOW_URL = `https://github.com/SynclyUS/snc-spa/actions/workflows/${RECORDS_WORKFLOW.split("/").at(-1)}`;
export const RECORDS_WORKFLOW_NAME = "Evaluations browser E2E";
const RUN_URL = /^https:\/\/github\.com\/SynclyUS\/snc-spa\/actions\/runs\/[0-9]+(?:\/attempts\/[0-9]+)?$/i;
/** Only exact snc-spa run links are rendered; anything else is dropped. */
export const recordsRunUrl = (url: string | null | undefined) => url && RUN_URL.test(url) ? url : null;
export const recordsRunTitle = (requestId: string) => `Records request ${requestId}`;
