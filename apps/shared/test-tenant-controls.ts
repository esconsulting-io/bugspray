import { z } from "zod";

const identifier = z.string().min(1).max(120).regex(/^[a-zA-Z0-9_.:-]+$/);
export const testTenantRequestSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("capabilities") }).strict(),
  z.object({ operation: z.literal("setup"), scenarioId: identifier, requestId: identifier }).strict(),
  z.object({ operation: z.literal("reset"), requestId: identifier }).strict(),
  z.object({ operation: z.literal("release"), requestId: identifier }).strict()
]);
export type TestTenantRequest = z.infer<typeof testTenantRequestSchema>;

export const testTenantResultSchema = z.object({
  sessionId: z.string().min(1).max(200),
  applicationOrigin: z.url(),
  isolation: z.literal("disposable"),
  outboundEffects: z.literal("contained"),
  scenarios: z.array(z.object({ id: identifier, name: z.string().min(1).max(200), description: z.string().max(1000).optional() }).strict()).max(50),
  workspace: z.object({
    id: identifier,
    scenarioId: identifier,
    startUrl: z.url(),
    revision: z.string().min(1).max(100)
  }).strict().nullable()
}).strict();
