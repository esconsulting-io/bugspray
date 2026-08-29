import type { FormEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import type { ServiceToken, ServiceTokenScope, TenantMember, TenantRole } from "@shared/types";
import { api } from "../api";
import { applyWhileActive, createActionGate } from "../request-guards";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input } from "./ui";

const roleLabels: Record<TenantRole, string> = {
  owner: "Owner",
  admin: "Admin",
  reviewer: "Reviewer",
  read_only: "Read only"
};
const productManagedRoles: Array<{ value: "reviewer" | "read_only"; label: string }> = [
  { value: "reviewer", label: "Reviewer" },
  { value: "read_only", label: "Read only" }
];
const scopeOptions: Array<{ value: ServiceTokenScope; label: string }> = [
  { value: "read", label: "Read findings and artifacts" },
  { value: "submit", label: "Submit findings and uploads" },
  { value: "auth_state", label: "Upload authentication state" },
  { value: "mcp", label: "Use all hosted MCP tools" }
];

export function TenantAccessCard({
  user
}: {
  user: { email: string; name: string | null; role?: TenantRole } | null;
}) {
  const [members, setMembers] = useState<TenantMember[]>([]);
  const [tokens, setTokens] = useState<ServiceToken[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<TenantRole>("reviewer");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [loading, setLoading] = useState(true);
  const actionGate = useRef(createActionGate()).current;
  const [tokenName, setTokenName] = useState("");
  const [tokenScopes, setTokenScopes] = useState<ServiceTokenScope[]>(["mcp"]);
  const [newToken, setNewToken] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (user?.role !== "owner") return;
    setLoading(true);
    const controller = new AbortController();
    void Promise.all([
      api<{ members: TenantMember[] }>("/api/members", { signal: controller.signal }),
      api<{ tokens: ServiceToken[] }>("/api/service-tokens", { signal: controller.signal })
    ])
      .then(([memberResponse, tokenResponse]) => {
        applyWhileActive(controller.signal, () => {
          setMembers(memberResponse.members);
          setTokens(tokenResponse.tokens);
        });
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => applyWhileActive(controller.signal, () => setLoading(false)));
    return () => controller.abort();
  }, [user?.role]);

  async function addMember(event: FormEvent) {
    event.preventDefault();
    if (!startBusy("add")) return;
    try {
      const member = await api<TenantMember>("/api/members", {
        method: "POST",
        body: JSON.stringify({ email, role })
      });
      setMembers((current) => [...current, member].sort((left, right) => left.email.localeCompare(right.email)));
      setEmail("");
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      stopBusy();
    }
  }

  async function updateMember(member: TenantMember, nextRole: TenantRole) {
    if (!startBusy(member.email)) return;
    try {
      const updated = await api<TenantMember>(`/api/members/${encodeURIComponent(member.email)}`, {
        method: "PATCH",
        body: JSON.stringify({ role: nextRole })
      });
      setMembers((current) => current.map((candidate) => candidate.email === updated.email ? updated : candidate));
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      stopBusy();
    }
  }

  async function removeMember(member: TenantMember) {
    if (actionGate.active) return;
    if (!window.confirm(`Remove ${member.email} from this bugspray tenant?`)) return;
    if (!startBusy(member.email)) return;
    try {
      await api<{ deleted: boolean }>(`/api/members/${encodeURIComponent(member.email)}`, { method: "DELETE" });
      setMembers((current) => current.filter((candidate) => candidate.email !== member.email));
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      stopBusy();
    }
  }

  async function createToken(event: FormEvent) {
    event.preventDefault();
    if (!startBusy("token")) return;
    try {
      const created = await api<{ token: ServiceToken; plaintext: string }>("/api/service-tokens", {
        method: "POST",
        body: JSON.stringify({ name: tokenName, scopes: tokenScopes })
      });
      setTokens((current) => [created.token, ...current]);
      setNewToken(created.plaintext);
      setCopied(false);
      setTokenName("");
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      stopBusy();
    }
  }

  async function revokeToken(token: ServiceToken) {
    if (actionGate.active) return;
    if (!window.confirm(`Revoke service token "${token.name}"? Connected agents will stop working.`)) return;
    if (!startBusy(token.id)) return;
    try {
      const revoked = await api<ServiceToken>(`/api/service-tokens/${encodeURIComponent(token.id)}`, { method: "DELETE" });
      setTokens((current) => current.map((candidate) => candidate.id === revoked.id ? revoked : candidate));
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      stopBusy();
    }
  }

  async function copyToken() {
    try {
      await navigator.clipboard.writeText(newToken);
      setCopied(true);
      setError("");
    } catch {
      setCopied(false);
      setError("Could not copy the token. Select it and copy it manually.");
    }
  }

  function startBusy(key: string) {
    if (!actionGate.start()) return false;
    setBusy(key);
    return true;
  }

  function stopBusy() {
    actionGate.finish();
    setBusy("");
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <CardTitle>Tenant access</CardTitle>
          {user?.role && <Badge className="border-slate-200 bg-slate-50 text-slate-700">{roleLabel(user.role)}</Badge>}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-slate-600">
          Signed in as <span className="font-medium text-slate-900">{user?.email}</span> through Cloudflare Access.
        </p>
        {error && <p role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</p>}
        {user?.role === "owner" && (
          <>
            {loading && <p role="status" className="text-sm text-slate-500">Loading tenant access…</p>}
            <p className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs leading-5 text-slate-600">
              Owners can add reviewers and read-only members here. Owner and admin access is assigned only by Bugspray developers through the tenant backend.
            </p>
            <form className="grid gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3 md:grid-cols-[1fr_10rem_auto]" onSubmit={(event) => void addMember(event)}>
              <label className="space-y-2">
                <span className="block text-sm font-medium text-slate-700">Member email</span>
                <Input required type="email" value={email} onChange={(event) => setEmail(event.target.value)} />
              </label>
              <label className="space-y-2">
                <span className="block text-sm font-medium text-slate-700">Role</span>
                <select
                  className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm"
                  value={role}
                  onChange={(event) => setRole(event.target.value as TenantRole)}
                >
                  {productManagedRoles.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <Button className="self-end" type="submit" disabled={Boolean(busy)}>{busy === "add" ? "Adding…" : "Add member"}</Button>
            </form>
            <div className="divide-y divide-slate-200 rounded-lg border border-slate-200">
              {members.map((member) => (
                <div key={member.email} className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between">
                  <span className="min-w-0 truncate text-sm font-medium text-slate-900">{member.email}</span>
                  <TenantMemberControls
                    member={member}
                    busy={Boolean(busy)}
                    onUpdate={updateMember}
                    onRemove={removeMember}
                  />
                </div>
              ))}
            </div>

            <div className="space-y-3 border-t border-slate-200 pt-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Agent service tokens</h3>
                <p className="mt-1 text-xs text-slate-500">Tokens are tenant-scoped, expire after 90 days by default, and are stored only as hashes.</p>
              </div>
              {newToken && (
                <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3">
                  <p role="status" aria-live="polite" className="text-sm font-medium text-amber-900">Copy this token now. Bugspray will not show it again.</p>
                  <code className="block break-all rounded bg-white p-2 text-xs text-slate-900">{newToken}</code>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="secondary" onClick={() => void copyToken()}>{copied ? "Copied" : "Copy token"}</Button>
                    <Button type="button" variant="ghost" onClick={() => { setNewToken(""); setCopied(false); }}>I've saved it</Button>
                  </div>
                </div>
              )}
              <form className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3" onSubmit={(event) => void createToken(event)}>
                <label className="block space-y-2">
                  <span className="block text-sm font-medium text-slate-700">Token name</span>
                  <Input required maxLength={100} value={tokenName} placeholder="Syncly QA agents" onChange={(event) => setTokenName(event.target.value)} />
                </label>
                <fieldset>
                  <legend className="text-sm font-medium text-slate-700">Scopes</legend>
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    {scopeOptions.map((option) => (
                      <label key={option.value} className="flex items-center gap-2 text-sm text-slate-700">
                        <input
                          type="checkbox"
                          checked={tokenScopes.includes(option.value)}
                          onChange={(event) => setTokenScopes((current) => event.target.checked
                            ? [...current, option.value]
                            : current.filter((scope) => scope !== option.value))}
                        />
                        {option.label}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <Button type="submit" disabled={Boolean(busy) || tokenScopes.length === 0}>{busy === "token" ? "Creating…" : "Create token"}</Button>
              </form>
              <div className="divide-y divide-slate-200 rounded-lg border border-slate-200">
                {tokens.map((token) => (
                  <div key={token.id} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-slate-900" title={token.name}>{token.name}</p>
                      <p className="text-xs text-slate-500">
                        {token.scopes.join(", ")} · expires {token.expiresAt ? new Date(token.expiresAt).toLocaleDateString() : "never"}
                      </p>
                    </div>
                    {token.revokedAt ? (
                      <Badge className="border-slate-200 bg-slate-50 text-slate-600">Revoked</Badge>
                    ) : (
                      <Button type="button" variant="danger" disabled={Boolean(busy)} onClick={() => void revokeToken(token)}>Revoke</Button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function TenantMemberControls({
  member,
  busy,
  onUpdate,
  onRemove
}: {
  member: TenantMember;
  busy: boolean;
  onUpdate: (member: TenantMember, role: TenantRole) => void | Promise<void>;
  onRemove: (member: TenantMember) => void | Promise<void>;
}) {
  if (isDeveloperManagedRole(member.role)) {
    return (
      <div className="flex items-center gap-2">
        <Badge className="border-slate-200 bg-slate-50 text-slate-700">{roleLabel(member.role)}</Badge>
        <span className="text-xs text-slate-500">Developer managed</span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <label className="sr-only" htmlFor={`member-role-${member.email}`}>Role for {member.email}</label>
      <select
        id={`member-role-${member.email}`}
        className="h-9 rounded-md border border-slate-200 bg-white px-3 text-sm"
        value={member.role}
        disabled={busy}
        onChange={(event) => void onUpdate(member, event.target.value as TenantRole)}
      >
        {productManagedRoles.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
      <Button
        aria-label={`Remove ${member.email}`}
        type="button"
        variant="danger"
        disabled={busy}
        onClick={() => void onRemove(member)}
      >
        <Trash2 className="h-4 w-4" /> Remove
      </Button>
    </div>
  );
}

function roleLabel(role: TenantRole) {
  return roleLabels[role];
}

function isDeveloperManagedRole(role: TenantRole) {
  return role === "owner" || role === "admin";
}
