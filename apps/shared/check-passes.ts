import { z } from "zod";
import type { CanonicalProbeId } from "./canonical-probes.js";

/**
 * Check passes: blueprint points and design rules are grouped by what it takes to check them, so an agent iterating on
 * a page can run the big layout and UX checks first and the rest when asked or before merging to the default branch.
 *
 * - `shape`: layout, wording and behavior a screenshot, the visible copy or a probe on the main path can show.
 * - `phone`: the page at phone width (screenshots at most PHONE_MAX_WIDTH wide, and narrow-width probes).
 * - `keyboard`: keyboard paths and focus.
 * - `micro`: small interactions, such as a whole row opening its record or a control disabling while unavailable.
 *
 * Requests may also name `refine` (keyboard and micro, not phone) and `all` (every pass). A point or rule whose pass was
 * not requested is `deferred`: it is never graded in that request, even when evidence for it was sent.
 */
export const checkPasses = ["shape", "phone", "keyboard", "micro"] as const;
export type CheckPass = (typeof checkPasses)[number];
/** Names a request may use: each pass, plus the shorthands. */
export const passRequestNames = [...checkPasses, "refine", "all"] as const;
export type PassRequestName = (typeof passRequestNames)[number];
const shorthands: Record<"refine" | "all", readonly CheckPass[]> = { refine: ["keyboard", "micro"], all: checkPasses };

/** Where a page is used. A page that is not used on phones has no phone pass: its phone points are not applicable. */
export const pageSettings = ["desk", "phone", "wall"] as const;
export type PageSetting = (typeof pageSettings)[number];
/** What a request that names no settings assumes, as before settings existed. */
export const DEFAULT_PAGE_SETTINGS: readonly PageSetting[] = ["desk", "phone"];

/** A phone-size viewport is at most this wide, in CSS pixels. */
export const PHONE_MAX_WIDTH = 480;
/** The width `no-horizontal-overflow` renders at when no width target is given (its helper's default). */
export const NARROW_WIDTH_DEFAULT = 360;

const quoted = (input: unknown) => typeof input === "string" ? `"${input}"` : String(input);
/** The `pass` a blueprint point or design rule declares. Anything else is refused by name. */
export const checkPassSchema = z.enum(checkPasses, {
  error: issue => `${quoted(issue.input)} is not a check pass. Use shape, phone, keyboard or micro.`
});
/** One entry of a request's `passes`. */
export const passRequestSchema = z.enum(passRequestNames, {
  error: issue => `${quoted(issue.input)} is not a check pass. Use shape, phone, keyboard, micro, refine (keyboard and micro) or all.`
});
export const passesRequestSchema = z.array(passRequestSchema).min(1).max(passRequestNames.length);
export const pageSettingSchema = z.enum(pageSettings, {
  error: issue => `${quoted(issue.input)} is not a page setting. Use desk, phone or wall.`
});
export const pageSettingsRequestSchema = z.array(pageSettingSchema).min(1).max(pageSettings.length);

/** The passes a request runs, in canonical order without repeats. Omitted means every pass, as before passes existed. */
export function resolvePasses(requested: readonly PassRequestName[] | undefined): CheckPass[] {
  if (!requested?.length) return [...checkPasses];
  const wanted = new Set(requested.flatMap(name => name === "refine" || name === "all" ? shorthands[name] : [name]));
  return checkPasses.filter(pass => wanted.has(pass));
}

/** The settings a request checks for, in canonical order without repeats. Omitted means desk and phone. */
export function resolveSettings(requested: readonly PageSetting[] | undefined): PageSetting[] {
  const wanted = new Set(requested?.length ? requested : DEFAULT_PAGE_SETTINGS);
  return pageSettings.filter(setting => wanted.has(setting));
}

/** Same passes, whatever order or shorthand named them. */
export const samePasses = (a: readonly CheckPass[], b: readonly CheckPass[]) => a.length === b.length && a.every(pass => b.includes(pass));

/** Each canonical probe's pass. `no-horizontal-overflow` follows its width target, so checkPassOf decides it. */
const probePasses: Record<CanonicalProbeId, CheckPass | "by-width"> = {
  "return-preserves-context": "micro",
  "select-visible-labels": "shape",
  "row-roles-aligned": "shape",
  "invalid-field-revealed": "shape",
  "dismissal-guards-draft": "shape",
  "focus-indicator-visible": "keyboard",
  "pending-action-blocks-repeat": "micro",
  "actions-reachable-short-host": "shape",
  "remove-last-filter": "shape",
  "row-opens-record": "micro",
  "keyboard-opens-record": "keyboard",
  "destructive-opens-confirmation": "shape",
  "dialog-restores-focus": "keyboard",
  "dismiss-returns-focus": "keyboard",
  "redundant-dismissal-controls": "shape",
  "failed-load-shows-error": "shape",
  "no-horizontal-overflow": "by-width",
  "drawer-header-scroll-fade": "micro",
  "disabled-when-unavailable": "micro"
};

/**
 * What decides a pass: a blueprint point's check method (`phone`, `screenshot`, `wording`, `interaction`), the probe a
 * point or probe-tier rule names, and a declared width target for `no-horizontal-overflow` (default 360).
 */
export type PassSubject = { pass?: CheckPass; method?: string; probe?: string; width?: number };

/**
 * The pass a blueprint point or design rule belongs to. A declared `pass` wins. Otherwise a phone point is `phone`; a
 * probe follows probePasses (`no-horizontal-overflow` is `phone` at a width target of at most PHONE_MAX_WIDTH, else
 * `shape`); everything else (screenshots, wording, other probes, lint, judge and agent rules) is `shape`.
 */
export function checkPassOf({ pass, method, probe, width }: PassSubject): CheckPass {
  if (pass) return pass;
  if (method === "phone") return "phone";
  const derived = probe && Object.hasOwn(probePasses, probe) ? probePasses[probe as CanonicalProbeId] : "shape";
  if (derived === "by-width") return (width ?? NARROW_WIDTH_DEFAULT) <= PHONE_MAX_WIDTH ? "phone" : "shape";
  return derived;
}

/** The pass a design rule belongs to (rules carry no check method; probe-tier rules name their probe). */
export const rulePassOf = (rule: { pass?: CheckPass; enforcement: string; probe?: { id: string } }) =>
  checkPassOf({ pass: rule.pass, probe: rule.enforcement === "probe" ? rule.probe?.id : undefined });

/** How a deferral reads in results, traces and feedback. */
export const deferredReason = (pass: CheckPass) => `Deferred to the ${pass} pass.`;
export const PHONE_NOT_USED_REASON = "The page is not used on phones, so this phone check doesn't apply.";
