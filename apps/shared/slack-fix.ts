import { z } from "zod";

export const slackFixActions = ["cursor", "claude", "codex-local", "cursor-local", "claude-local", "copy-prompt"] as const;
export const slackFixLabels: Record<typeof slackFixActions[number], string> = {
  cursor: "Cursor Cloud", claude: "Claude Code cloud", "codex-local": "Open in Codex",
  "cursor-local": "Open in Cursor", "claude-local": "Open in Claude Code", "copy-prompt": "Copy prompt"
};
export const cursorSelectionSchema = z.object({ id: z.string().trim().min(1).max(200),
  params: z.array(z.object({ id: z.string().min(1).max(100), value: z.string().max(200) }).strict()).max(20) }).strict();
export const slackFixSettingsSchema = z.object({
  action: z.enum(slackFixActions), repository: z.string().trim().max(1000),
  branch: z.string().trim().min(1).max(255), model: cursorSelectionSchema,
  claudeRoutineUrl: z.string().trim().max(1000), instructions: z.string().trim().max(5000), version: z.number().int().nonnegative()
}).strict();
export type SlackFixSettings = z.infer<typeof slackFixSettingsSchema>;
export type CursorSelection = z.infer<typeof cursorSelectionSchema>;
export type CursorModel = { id: string; displayName: string; parameters?: Array<{
  id: string; displayName?: string; values: Array<{ value: string; displayName?: string }>
}>; variants?: Array<{ params: CursorSelection["params"]; isDefault?: boolean }> };
export type SlackFixSettingsResponse = {
  settings: SlackFixSettings; canManage: boolean; cursorConnected: boolean; claudeConnected: boolean;
};
