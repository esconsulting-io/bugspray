import type { McpOAuthAuthorizationRequest } from "@shared/types";
import type { FormEvent } from "react";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "./api";
import { AFButton, AFCard, AFCardContent, AFCardHeader, AFEmpty } from "@useagentflow/ui/react/primitives";

export function OAuthReturn({ target }: { target: string }) {
  useEffect(() => window.location.replace(target), [target]);
  return <div role="status" aria-live="polite" className="flex min-h-screen items-center justify-center text-sm text-slate-500">Continuing MCP authorization…</div>;
}

export function OAuthConsentPage() {
  const [searchParams] = useSearchParams();
  const requestId = searchParams.get("request_id") || "";
  const [request, setRequest] = useState<McpOAuthAuthorizationRequest | null>(null);
  const [error, setError] = useState("");
  const [submissionError, setSubmissionError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let active = true;
    if (!requestId) {
      setError("The authorization request is missing.");
      return () => { active = false; };
    }
    void api<McpOAuthAuthorizationRequest>(`/oauth/authorization-request?request_id=${encodeURIComponent(requestId)}`)
      .then((value) => {
        if (active) setRequest(value);
      })
      .catch((reason) => {
        if (active) setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => { active = false; };
  }, [requestId]);

  async function submitDecision(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    setSubmissionError("");
    setSubmitting(true);
    try {
      const response = await fetch("/oauth/authorize", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({
          request_id: requestId,
          decision: submitter?.value === "approve" ? "approve" : "deny"
        })
      });
      const result = await response.json() as { redirectTo?: string; error_description?: string };
      if (!response.ok || !result.redirectTo) {
        throw new Error(result.error_description || "Bugspray could not complete the authorization request.");
      }
      window.location.assign(result.redirectTo);
    } catch (reason) {
      setSubmissionError(reason instanceof Error ? reason.message : String(reason));
      setSubmitting(false);
    }
  }

  if (error) {
    return <div role="alert" className="mx-auto max-w-lg rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</div>;
  }
  if (!request) return <AFCard className="mx-auto max-w-lg" role="status"><AFCardContent><AFEmpty loading /></AFCardContent></AFCard>;

  return (
    <AFCard className="mx-auto max-w-lg" data-testid="mcp-oauth-consent">
      <AFCardHeader>
        <h1 className="text-lg font-semibold text-slate-950">Connect {request.clientName} to Bugspray</h1>
      </AFCardHeader>
      <AFCardContent className="space-y-4">
        <p className="text-sm leading-6 text-slate-600">
          <strong className="font-medium text-slate-900">{request.clientName}</strong> is requesting access to the {request.tenantName} Bugspray tenant. The client supplied this name.
        </p>
        <p className="text-sm leading-6 text-slate-600">
          After approval, Bugspray returns to <strong className="font-medium text-slate-900">{request.redirectOrigin}</strong>.
        </p>
        <ul className="list-disc space-y-1 pl-5 text-sm leading-6 text-slate-700">
          <li>Read this tenant&apos;s findings and reporting configuration</li>
          <li>Use reporting and automation tools permitted by your {request.actorRole.replace("_", " ")} role</li>
        </ul>
        <p className="text-xs text-slate-500">Signed in as {request.actorName} ({request.actorRole.replace("_", " ")})</p>
        {submissionError && <p role="alert" className="text-sm text-red-700">{submissionError}</p>}
        <form method="post" action="/oauth/authorize" className="flex gap-3 pt-2" onSubmit={(event) => void submitDecision(event)}>
          <input type="hidden" name="request_id" value={request.requestId} />
          <AFButton className="flex-1" type="submit" name="decision" value="deny" variant="secondary" disabled={submitting}>Cancel</AFButton>
          <AFButton className="flex-1" type="submit" name="decision" value="approve" disabled={submitting} variant="primary">{submitting ? "Connecting…" : "Connect"}</AFButton>
        </form>
      </AFCardContent>
    </AFCard>
  );
}
