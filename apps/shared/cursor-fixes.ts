import { z } from "zod";

export const cursorModelSelection = z.object({
  id: z.string().trim().min(1).max(200),
  params: z.array(z.object({ id: z.string().min(1).max(100), value: z.string().max(200) })).max(20)
}).strict();
export const cursorFixSettings = z.object({
  enabled: z.boolean(), repository: z.string().trim().max(1000),
  branch: z.string().trim().min(1).max(255), model: cursorModelSelection,
  version: z.number().int().nonnegative()
}).strict();
export type CursorFixSettings = z.infer<typeof cursorFixSettings>;
export type CursorModelSelection = z.infer<typeof cursorModelSelection>;
export const cursorModels = z.object({ items: z.array(z.object({
  id: z.string(), displayName: z.string(),
  parameters: z.array(z.object({ id: z.string(), displayName: z.string().optional(),
    values: z.array(z.object({ value: z.string(), displayName: z.string().optional() })) })).optional(),
  variants: z.array(z.object({ params: cursorModelSelection.shape.params, displayName: z.string(), isDefault: z.boolean().optional() })).optional()
})) });
export type CursorModel = z.infer<typeof cursorModels>["items"][number];
export type CursorFixRun = {
  id: string; findingNumber: number; title: string; status: string; requestedBy: string; createdAt: string;
  agentUrl: string | null; prUrl: string | null; configuration: Omit<CursorFixSettings, "version" | "enabled"> | null;
  canCancel: boolean;
};
export type CursorFixSettingsResponse = { settings: CursorFixSettings; available: boolean; canManage: boolean };
