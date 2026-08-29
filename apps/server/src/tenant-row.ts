import type { TenantMember, TenantRole } from "../../shared/types.js";

export function asTenantMember(row: Record<string, unknown>): TenantMember {
  const { email, role, created_at: createdAt, updated_at: updatedAt } = row;
  return {
    email: String(email),
    role: String(role) as TenantRole,
    createdAt: String(createdAt),
    updatedAt: String(updatedAt)
  };
}
