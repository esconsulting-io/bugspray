import { findingSeverityLevel, type FindingSeverityLevel } from "@shared/severity";

export const findingSeverityClasses: Record<FindingSeverityLevel, string> = {
  Negligible: "!border-slate-200 !bg-slate-50 !text-slate-700",
  Low: "!border-emerald-200 !bg-emerald-50 !text-emerald-800",
  Medium: "!border-amber-200 !bg-amber-50 !text-amber-800",
  High: "!border-orange-200 !bg-orange-50 !text-orange-800",
  Critical: "!border-red-200 !bg-red-50 !text-red-800"
};

export function findingSeverityPresentation(severity: number) {
  const level = findingSeverityLevel(severity);
  return { level, classes: findingSeverityClasses[level] };
}
