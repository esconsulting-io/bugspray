import { planningInputSchema } from "./suite-planning.js";
import { z } from "zod";
export const suiteEvidenceSchema = z.object({
  candidate: planningInputSchema.shape.candidate,
  changes: planningInputSchema.shape.changes,
  ...planningInputSchema.shape.providerSources.unwrap().shape
}).strict();
export type SuiteEvidence = z.infer<typeof suiteEvidenceSchema>;
