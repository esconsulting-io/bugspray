import { useState, type FormEvent } from "react";
import type { AccessRecovery } from "@shared/access";
import { Button, Input } from "./ui";
import { SignInCard } from "./sign-in-card";

const workspacePattern = /^[a-z](?:[a-z0-9]|-){1,38}[a-z0-9]$/;

/** Lets a rejected browser session change accounts or navigate to another hosted workspace. */
export function AccessRecoveryScreen({ recovery }: { recovery?: AccessRecovery }) {
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);
  const [workspace, setWorkspace] = useState("");
  const workspaceName = recovery?.workspaceName || "this workspace";

  function useAnotherAccount() {
    const logout = new URL("/cdn-cgi/access/logout", window.location.origin);
    logout.searchParams.set("returnTo", window.location.href);
    window.location.assign(logout.href);
  }

  function openWorkspace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!event.currentTarget.reportValidity() || !workspacePattern.test(workspace) || !recovery?.workspaceDomain) return;
    window.location.assign(`https://${workspace}.${recovery.workspaceDomain}/`);
  }

  return (
    <SignInCard description={recovery?.email ? <>
      You’re signed in as <strong className="break-all font-medium text-slate-900">{recovery.email}</strong>,
      but this account doesn’t have access to {workspaceName}.
    </> : <>We couldn’t verify your sign-in for {workspaceName}.</>}>
      <Button className="w-full" onClick={useAnotherAccount} data-testid="access-change-account">
        Use another account
      </Button>
      <p className="text-xs leading-5 text-slate-500">
        This signs you out of other apps using the same Cloudflare Access sign-in.
      </p>
      {recovery?.workspaceDomain && <>
        <Button className="w-full" variant="secondary" onClick={() => setSwitchingWorkspace(!switchingWorkspace)}
          aria-expanded={switchingWorkspace} aria-controls="workspace-switch-form" data-testid="access-switch-workspace">
          {switchingWorkspace ? "Cancel" : "Switch workspace"}
        </Button>
        {switchingWorkspace && <form id="workspace-switch-form" className="grid gap-3 border-t border-slate-200 pt-3" onSubmit={openWorkspace}>
          <label className="grid gap-2" htmlFor="workspace-name">
            <span className="text-sm font-medium text-slate-700">Workspace</span>
            <Input id="workspace-name" value={workspace} onChange={event => setWorkspace(event.target.value.trim().toLowerCase())}
              required pattern={workspacePattern.source} maxLength={40} autoComplete="organization"
              autoCapitalize="none" spellCheck={false} placeholder="your-workspace" aria-describedby="workspace-domain" />
          </label>
          <p id="workspace-domain" className="text-xs text-slate-500">Opens {workspace || "your-workspace"}.{recovery.workspaceDomain}</p>
          <Button type="submit" className="w-full" variant="secondary" data-testid="access-open-workspace">Open workspace</Button>
        </form>}
      </>}
    </SignInCard>
  );
}
