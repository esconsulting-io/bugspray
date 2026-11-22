import type { BlueprintKind, BlueprintRef, BlueprintScreenRef, BlueprintSelection, ResolvedBlueprintContent } from "../../shared/blueprints.js";

/**
 * Deterministic ranking of published blueprints for a screen, like select_ui_rules: no model call, so it behaves the
 * same locally (no Workers AI) and hosted, and the agent can see why each candidate was offered. The screen's purpose
 * and route are compared word by word with each blueprint's name and "use this when" sentence, with a few words per
 * kind ("queue" suggests a list, "wizard" a step-by-step flow); checklist wording counts a little. A blueprint this
 * screen was already checked against ranks higher.
 */
export type SelectionCandidate = { ref: BlueprintRef; content: ResolvedBlueprintContent; checkedHere: boolean };

export const MAX_CANDIDATES = 3;
/** Below this ranking threshold, inspect the wider library before deciding whether anything fits. */
export const FIT_THRESHOLD = 0.25;

const kindWords: Record<BlueprintKind, string[]> = {
  list: ["list", "table", "queue", "inbox", "result", "record", "item", "row", "browse", "search", "directory", "feed", "triage", "one at a time", "exception"],
  page: ["setting", "profile", "detail", "preference", "account", "form", "configuration", "config", "overview", "page"],
  workspace: ["editor", "workspace", "canvas", "dashboard", "builder", "board", "compose", "design", "split", "tool"],
  step: ["step", "wizard", "onboarding", "setup", "checkout", "flow", "sequence", "signup", "guided", "import"]
};
const stopWords = new Set(("a an and are as at be by can for from has have in into is it its of on one or so that the their them then " +
  "they this to up use used user users when where which who with work works you your our we screen view people staff can't each").split(" "));

function stem(word: string) {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("es") && /(?:ch|sh|x|ss)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  return word;
}
/** Lowercased, stemmed words; routes split on /, -, _ and camelCase. */
export function words(text: string) {
  return text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/)
    .filter(word => word.length > 1 && !stopWords.has(word) && !/^\d+$/.test(word)).map(stem);
}

export function rankBlueprints(candidates: SelectionCandidate[], input: { screen: BlueprintScreenRef; purpose: string; includeLibrary?: boolean }): BlueprintSelection {
  const asked = [...new Set([...words(input.purpose), ...words(input.screen.route)])];
  const phrase = input.purpose.toLowerCase();
  const scored = candidates.map(candidate => {
    const { content } = candidate;
    const main = new Set(words(`${content.name} ${content.useWhen}`));
    const kind = new Set(kindWords[content.kind].filter(word => !word.includes(" ")).map(stem));
    const detail = new Set(words(content.checklist.map(point => point.text).join(" ")));
    const matched: string[] = [], hinted: string[] = [];
    let points = 0;
    for (const word of asked) {
      if (main.has(word)) { points += 1; matched.push(word); }
      else if (kind.has(word)) { points += 0.75; hinted.push(word); }
      else if (detail.has(word)) points += 0.25;
    }
    for (const kindPhrase of kindWords[content.kind].filter(word => word.includes(" "))) {
      if (phrase.includes(kindPhrase)) { points += 1; hinted.push(kindPhrase); }
    }
    const score = (asked.length ? points / asked.length : 0) + (candidate.checkedHere ? 0.2 : 0);
    const reasons = [
      matched.length ? `Its “use this when” sentence shares ${list(matched)} with this screen's purpose.` : "",
      hinted.length ? `${list(hinted)} usually ${hinted.length > 1 ? "mean" : "means"} a ${content.kind === "step" ? "step-by-step flow" : content.kind}.` : "",
      candidate.checkedHere ? "This screen was checked against it before." : ""
    ].filter(Boolean);
    return { candidate, score, why: reasons.join(" ") };
  }).filter(entry => entry.score > 0).sort((a, b) => b.score - a.score || a.candidate.ref.name.localeCompare(b.candidate.ref.name));
  const top = scored.slice(0, MAX_CANDIDATES);
  return {
    candidates: top.map(({ candidate, why }) => ({ blueprint: candidate.ref, useWhen: candidate.content.useWhen, why })),
    noneFit: !top.length || top[0].score < FIT_THRESHOLD,
    ...(input.includeLibrary ? {
      library: candidates.map(({ ref, content }) => ({ blueprint: ref, useWhen: content.useWhen }))
        .sort((a, b) => a.blueprint.name.localeCompare(b.blueprint.name) || a.blueprint.id.localeCompare(b.blueprint.id))
    } : {})
  };
}

const list = (items: string[]) => {
  const quoted = [...new Set(items)].slice(0, 4).map(item => `“${item}”`);
  return quoted.length > 1 ? `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}` : quoted[0];
};
