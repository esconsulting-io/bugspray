import {
  canonicalProbes, isCanonicalProbe, probeObservationId,
  type DesignRule, type DesignRuleManifest, type RuleSelectionChange
} from "../../shared/design-rules.js";
import type { RuleSetRef } from "../../shared/design-rule-sets.js";

/**
 * Rules plus where they came from. `database` is a workspace rule set (each rule carries the revision that last
 * changed it); `github` was read at `commit`; `submitted` is agent-supplied text. A github or submitted manifest
 * that replaces a database set for one request keeps that set's `ruleSet` identity but has no revisions.
 */
export type LoadedManifest = {
  // Null for a database rule set that is not bound to a repository.
  repository: string | null;
  path: string | null;
  commit?: string;
  // Database sets bound to a repository: relative prose links resolve against this branch (default branch when unset).
  branch?: string;
  provenance: "github" | "submitted" | "database";
  ruleSet?: RuleSetRef | null;
  headRevisionId?: string | null;
  // Rule ID to the revision that last changed it; database provenance only.
  revisionIds?: Readonly<Record<string, string>>;
  manifest: DesignRuleManifest;
};

export type RuleSource = { url: string | null; revision: string; provenance: LoadedManifest["provenance"]; manifest: string };
export type SelectedRule = {
  id: string;
  summary: string;
  priority: DesignRule["priority"];
  enforcement: DesignRule["enforcement"];
  ruleSet: RuleSetRef | null;
  revisionId: string | null;
  source: RuleSource;
  matchedBy: string[];
  instructions: Record<string, unknown>;
};
export type RuleSelection = Record<DesignRule["enforcement"], SelectedRule[]> & { considered: number; skipped: number };

const STYLE_FILE = /\.(?:css|scss|sass|less|pcss|styl)$/i;
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;
const priorityOrder = { P0: 0, P1: 1, P2: 2, P3: 3 } as const;

/**
 * Picks the rules a change can affect and says how to enforce each one. Pure: no I/O, no clock.
 * `appliesTo` conditions are OR-ed; a rule without any condition applies to every change.
 */
export function selectDesignRules(manifests: LoadedManifest[], change: RuleSelectionChange): RuleSelection {
  const selection: RuleSelection = { lint: [], probe: [], judge: [], agent: [], considered: 0, skipped: 0 };
  const seen = new Set<string>();
  for (const loaded of manifests) {
    for (const rule of loaded.manifest.rules) {
      selection.considered++;
      // The first manifest listed wins a duplicated ID, so an app manifest cannot shadow a shared rule silently.
      if (seen.has(rule.id)) { selection.skipped++; continue; }
      seen.add(rule.id);
      const match = matchRule(rule, change);
      if (!match) { selection.skipped++; continue; }
      selection[rule.enforcement].push({
        id: rule.id,
        summary: rule.summary,
        priority: rule.priority,
        enforcement: rule.enforcement,
        ruleSet: loaded.ruleSet ?? null,
        revisionId: loaded.revisionIds?.[rule.id] ?? null,
        source: ruleSource(loaded, rule.source),
        matchedBy: match.reasons,
        instructions: instructionsFor(rule, match.files)
      });
    }
  }
  for (const tier of ["lint", "probe", "judge", "agent"] as const) {
    selection[tier].sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority] || a.id.localeCompare(b.id));
  }
  return selection;
}

export function matchRule(rule: DesignRule, change: RuleSelectionChange): { reasons: string[]; files: string[] } | null {
  const applies = rule.appliesTo;
  if (!applies || !([applies.components, applies.surfaces, applies.paths].some(list => list?.length) || applies.css)) return { reasons: ["global"], files: [...change.changedFiles] };
  const reasons: string[] = [];
  const files = new Set<string>();
  for (const component of applies.components ?? []) {
    if (change.components?.includes(component)) reasons.push(`component:${component}`);
  }
  for (const surface of applies.surfaces ?? []) {
    if (change.surfaces?.includes(surface)) reasons.push(`surface:${surface}`);
  }
  for (const pattern of applies.paths ?? []) {
    const glob = globToRegExp(pattern);
    const hits = change.changedFiles.filter(file => glob.test(file));
    if (hits.length) {
      reasons.push(`path:${pattern}`);
      hits.forEach(file => files.add(file));
    }
  }
  if (applies.css) {
    const styles = change.changedFiles.filter(file => STYLE_FILE.test(file));
    if (styles.length || change.styleChanged) {
      reasons.push("css");
      styles.forEach(file => files.add(file));
    }
  }
  if (!reasons.length) return null;
  // Component and surface matches carry no file list; fall back to every changed file.
  return { reasons, files: files.size ? [...files] : [...change.changedFiles] };
}

function ruleSource(loaded: LoadedManifest, source: string): RuleSource {
  const manifest = loaded.repository && loaded.path ? `${loaded.repository}:${loaded.path}` : `rule-set:${loaded.ruleSet?.name ?? loaded.manifest.owner}`;
  if (source.startsWith("https://")) return { url: source, revision: "external", provenance: loaded.provenance, manifest };
  const [file, anchor] = source.split("#");
  const directory = (loaded.path ?? "").split("/").slice(0, -1);
  const relative = [...directory, ...file.split("/")].filter(part => part && part !== ".").join("/");
  // Database sets follow their bound branch (HEAD is GitHub's default branch); other sources are pinned to a commit.
  const revision = loaded.commit ?? (loaded.provenance === "database" ? (loaded.repository ? loaded.branch ?? "HEAD" : "unbound") : "uncommitted");
  const linkable = loaded.repository && (loaded.commit || loaded.provenance === "database");
  return {
    url: linkable ? `https://github.com/${loaded.repository}/blob/${revision}/${relative}${anchor ? `#${anchor}` : ""}` : null,
    revision,
    provenance: loaded.provenance,
    manifest
  };
}

function instructionsFor(rule: DesignRule, files: string[]): Record<string, unknown> {
  switch (rule.enforcement) {
    case "lint": {
      const pattern = rule.lint.tool === "stylelint" ? /\.(?:css|scss|sass|less|pcss|vue|svelte)$/i : SCRIPT_FILE;
      const targets = files.filter(file => pattern.test(file));
      return {
        tool: rule.lint.tool,
        rule: rule.lint.rule,
        files: targets,
        command: targets.length ? `pnpm exec ${rule.lint.tool} ${targets.map(shellQuote).join(" ")}` : null,
        check: targets.length
          ? `Run locally and confirm ${[rule.lint.rule].flat().join(", ")} report nothing. Bugspray does not run lint.`
          : `No changed file is linted by ${rule.lint.tool}; nothing to run.`
      };
    }
    case "probe": {
      const canonical = isCanonicalProbe(rule.probe.id) ? canonicalProbes[rule.probe.id] : undefined;
      if (!canonical) {
        return {
          probeId: rule.probe.id, canonical: false, steps: rule.probe.steps,
          check: "Bugspray ships no helper for this probe id yet; review_ui reports the rule unverified. Exercise the steps and report the outcome yourself."
        };
      }
      return {
        probeId: rule.probe.id,
        canonical: true,
        helperVersion: canonical.version,
        steps: rule.probe.steps,
        supply: canonical.targets,
        observations: canonical.expect.map(item => probeObservationId(rule.probe.id, item.observation)),
        call: `await probes.run(${JSON.stringify(rule.probe.id)}, { ${Object.keys(canonical.targets).join(", ")} })`,
        check: "Run the Bugspray helper from a verified baseline and submit its stamped observations to review_ui. Hand-written observations are unverified."
      };
    }
    case "judge":
      return {
        criterion: rule.judge.criterion,
        requiredText: rule.judge.requiredText,
        ...(rule.judge.requiredImages ? { requiredImages: rule.judge.requiredImages } : {}),
        ...(rule.judge.appliesWhen ? { appliesWhen: rule.judge.appliesWhen } : {}),
        check: "Collect each listed visible text ID with capture.readText (and images with capture.readImage), then submit to review_ui for Clef."
      };
    case "agent":
      return { check: rule.agent.check, note: "Not machine-checked. Inspect the rendered flow and report your judgment with evidence." };
  }
}

const shellQuote = (value: string) => /^[A-Za-z0-9_./@+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

/** Minimal glob: `**` spans directories, `*` and `?` stay within one segment, `{a,b}` alternates. */
export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index];
    if (char === "*" && glob[index + 1] === "*") {
      const slash = glob[index + 2] === "/";
      source += slash ? "(?:.*/)?" : ".*";
      index += slash ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else if (char === "{") {
      const end = glob.indexOf("}", index);
      if (end < 0) { source += "\\{"; continue; }
      source += `(?:${glob.slice(index + 1, end).split(",").map(part => part.replace(/[.+^$()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")).join("|")})`;
      index = end;
    } else source += char.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}
