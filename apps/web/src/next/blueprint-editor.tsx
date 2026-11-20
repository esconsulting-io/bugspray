import { blueprintKinds, checkMethods, probeLabels, type BlueprintDetail, type BlueprintExample, type BlueprintKind, type ChecklistPoint, type ResolvedBlueprintContent } from "@shared/blueprints";
import { ArrowDown, ArrowUp, GripVertical, Plus, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ApiError, errorMessage } from "../api";
import { isVersionConflict, requestIdFor } from "../catalog-workflow-state";
import { blueprintApi } from "./blueprint-api";
import {
  BLUEPRINTS_PATH, ExampleImage, KindTag, LoadFailure, LoadingBlock, MethodChip, SectionHeading, VerdictLabel, blueprintCrumbs, blueprintPath, exampleFrame
} from "./blueprint-common";
import { inheritedNote } from "./blueprint-detail";
import { AgentPreviewDialog, ArchiveDialog, DiscardDialog, PublishDialog } from "./blueprint-dialogs";
import { ExampleDialog, type ResolvedExample } from "./blueprint-example-dialog";
import { LIMITS, canAddExample, contentProblems, kindSingular, methodChoices, moveItem, newItemId, plural, pointNumber, savableContent } from "./blueprint-model";
import { AcornButton, Callout, FilterSelect, ShellHeader, formatRelativeTime, secondaryText, useLoad, useSubmission } from "./shared";

/* ----------------------------------------------------------------------------------------------
 * Draft state and autosave
 * -------------------------------------------------------------------------------------------- */

type SaveState =
  | { kind: "idle" } | { kind: "dirty" } | { kind: "saving" } | { kind: "saved"; at: string }
  | { kind: "invalid" } | { kind: "error"; message: string } | { kind: "conflict" };

const AUTOSAVE_DELAY = 900;
const startingContent = (detail: BlueprintDetail) => detail.draft?.content ?? detail.published!.content;

/**
 * The editor's copy of the draft. Edits save after a pause, one save at a time, through PUT …/draft with the last
 * version read. Responses update the version, the change list and the recheck count but never the content, so a
 * save landing while someone types can't undo their typing. A version conflict stops saving until a reload.
 */
function useDraft(initial: BlueprintDetail) {
  const [detail, setDetail] = useState(initial);
  const [content, setContent] = useState(() => startingContent(initial));
  const [state, setState] = useState<SaveState>({ kind: "idle" });
  const contentRef = useRef(content);
  const versionRef = useRef(initial.version);
  const dirty = useRef(false);
  const blocked = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const chain = useRef<Promise<boolean>>(Promise.resolve(true));
  const request = useRef<Parameters<typeof requestIdFor>[0]["current"]>(null);

  const saveOnce = useCallback(async (): Promise<boolean> => {
    if (blocked.current) return false;
    if (!dirty.current) return true;
    if (Object.keys(contentProblems(contentRef.current)).length) { setState({ kind: "invalid" }); return false; }
    const body = savableContent(contentRef.current);
    const expectedVersion = versionRef.current;
    const requestId = requestIdFor(request, JSON.stringify({ body, expectedVersion }));
    dirty.current = false;
    setState({ kind: "saving" });
    try {
      const saved = await blueprintApi.saveDraft(initial.id, { requestId, expectedVersion, content: body });
      versionRef.current = saved.version;
      setDetail(saved);
      setState(dirty.current ? { kind: "dirty" } : { kind: "saved", at: new Date().toISOString() });
      return !dirty.current;
    } catch (failure) {
      dirty.current = true;
      if (isVersionConflict(failure)) { blocked.current = true; setState({ kind: "conflict" }); }
      else setState({ kind: "error", message: failure instanceof ApiError && failure.status < 500 ? failure.message : "The connection dropped. Your edits are still here." });
      return false;
    }
  }, [initial.id]);

  const save = useCallback(() => (chain.current = chain.current.then(saveOnce, saveOnce)), [saveOnce]);

  const edit = useCallback((update: (current: ResolvedBlueprintContent) => ResolvedBlueprintContent) => {
    const next = update(contentRef.current);
    contentRef.current = next;
    setContent(next);
    dirty.current = true;
    if (!blocked.current) setState({ kind: "dirty" });
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void save(), AUTOSAVE_DELAY);
  }, [save]);

  /** Saves anything pending now; resolves false when the draft could not be saved. */
  const flush = useCallback(() => { window.clearTimeout(timer.current); return save(); }, [save]);

  const reset = useCallback((next: BlueprintDetail) => {
    window.clearTimeout(timer.current);
    blocked.current = false;
    dirty.current = false;
    request.current = null;
    versionRef.current = next.version;
    contentRef.current = startingContent(next);
    setContent(contentRef.current);
    setDetail(next);
    setState({ kind: "idle" });
  }, []);

  /** Keeps the editor's state in step after a dialog changed the blueprint on the server. */
  const adopt = useCallback((next: BlueprintDetail) => { versionRef.current = next.version; setDetail(next); }, []);

  // Leaving with unsaved edits: warn on reload or close, and save on the way out of the page.
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (dirty.current) event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.clearTimeout(timer.current);
      // Through the save chain, so a save already in flight finishes first and this one uses its new version.
      if (dirty.current && !blocked.current) void save();
    };
  }, [save]);

  return { detail, content, state, edit, flush, reset, adopt, retry: save };
}

type Draft = ReturnType<typeof useDraft>;

/* ----------------------------------------------------------------------------------------------
 * Header pieces
 * -------------------------------------------------------------------------------------------- */

function useTick(ms: number) {
  const [, setTick] = useState(0);
  useEffect(() => { const id = window.setInterval(() => setTick((n) => n + 1), ms); return () => window.clearInterval(id); }, [ms]);
}

function SaveStatus({ draft }: { draft: Draft }) {
  useTick(30_000);
  const { state, detail } = draft;
  let text: ReactNode;
  if (state.kind === "saving") text = "Saving…";
  else if (state.kind === "dirty") text = "Unsaved changes";
  else if (state.kind === "saved") text = Date.now() - Date.parse(state.at) < 45_000 ? "Saved a few seconds ago" : `Saved ${formatRelativeTime(state.at).toLowerCase()}`;
  else if (state.kind === "invalid") text = <span className="text-[#854d0e]">Not saved: fix the highlighted fields</span>;
  else if (state.kind === "conflict") text = <span className="text-[#b91c1c]">Not saved: someone else changed it</span>;
  else if (state.kind === "error") text = <span className="flex items-center gap-2 text-[#b91c1c]">Couldn't save<button type="button" className="font-medium underline" onClick={() => void draft.retry()}>Retry</button></span>;
  else text = detail.draft ? `Saved ${formatRelativeTime(detail.draft.updatedAt).toLowerCase()}` : "Saves as you edit";
  return <span role="status" aria-live="polite" className={`text-xs leading-4 ${secondaryText}`}>{text}</span>;
}

function DraftBanner({ detail }: { detail: BlueprintDetail }) {
  const live = detail.published;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-[#fde68a] bg-[#fffbeb] px-7 py-2.5">
      <p className="flex items-center gap-2.5 text-[13px] leading-[18px] text-[#713f12]">
        <span className="inline-flex h-[22px] shrink-0 items-center rounded-lg bg-[#fef3c7] px-2 text-xs font-semibold text-[#854d0e]">{detail.status === "suggested" ? "Suggestion" : "Draft"}</span>
        {live ? `You're editing a draft. Agents keep using the version published ${formatRelativeTime(live.publishedAt)} until you publish.`
          : detail.status === "suggested" ? "An agent suggested this blueprint. Agents can't pick it until you publish it."
            : "This blueprint isn't published yet. Agents can't pick it until you publish it."}
      </p>
      {live && <Link to={blueprintPath(detail.id)} className="text-[13px] font-medium leading-[18px] text-[#713f12] hover:underline">See live version</Link>}
    </div>
  );
}

const fieldBox = "rounded-md border border-[#e0e0e0] focus-within:border-[#93b4f5] focus-within:shadow-[0_0_0_1px_#93b4f5]";

function HeadingFields({ draft, problems, locked }: { draft: Draft; problems: Record<string, string>; locked: boolean }) {
  const { content, edit, detail } = draft;
  const id = useId();
  return (
    <div className="flex min-w-0 max-w-[720px] flex-[1_1_480px] flex-col gap-2.5">
      <div className="flex items-center gap-2 text-xs leading-4">
        {locked || detail.parent
          ? <KindTag>{kindSingular[content.kind]}</KindTag>
          : <FilterSelect label="Kind of page" value={content.kind} options={blueprintKinds.map((kind) => ({ value: kind, label: kindSingular[kind] }))} onChange={(kind) => edit((current) => ({ ...current, kind: kind as BlueprintKind }))} />}
        <span aria-hidden="true" className={secondaryText}>Kind of page</span>
        {detail.parent && <span className={secondaryText}>· Specific version of <Link className="text-[#2563eb] hover:underline" to={blueprintPath(detail.parent.id)}>{detail.parent.name}</Link></span>}
      </div>
      <div className={`${fieldBox} px-2.5 py-1`}>
        <h1 className="m-0">
          <input
            id={`${id}-name`} aria-label="Blueprint name" value={content.name} maxLength={LIMITS.name} disabled={locked}
            aria-invalid={problems.name ? true : undefined} aria-describedby={problems.name ? `${id}-name-error` : undefined}
            className="w-full bg-transparent text-[32px] font-bold leading-[38px] tracking-[-0.02em] outline-none"
            onChange={(event) => edit((current) => ({ ...current, name: event.target.value }))}
          />
        </h1>
      </div>
      {problems.name && <p id={`${id}-name-error`} role="alert" className="text-xs text-red-700">{problems.name}</p>}
      <div className={`${fieldBox} flex flex-col gap-1 px-2.5 py-2`}>
        <textarea
          aria-label="Use this when…" rows={2} value={content.useWhen} maxLength={LIMITS.sentence} disabled={locked}
          aria-invalid={problems.useWhen ? true : undefined} aria-describedby={`${id}-use-help`}
          className="min-h-12 w-full resize-y bg-transparent text-base leading-6 text-[#404040] outline-none [field-sizing:content]"
          onChange={(event) => edit((current) => ({ ...current, useWhen: event.target.value }))}
        />
        <p id={`${id}-use-help`} className={`text-xs leading-4 ${problems.useWhen ? "text-red-700" : secondaryText}`}>{problems.useWhen ?? "“Use this when…” — agents read this sentence to decide if the blueprint fits."}</p>
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Examples
 * -------------------------------------------------------------------------------------------- */

type ExampleTarget = { verdict: BlueprintExample["verdict"]; editing?: ResolvedExample; checkId?: string };

function ExamplesEditor({ draft, publishedIds, onOpen }: { draft: Draft; publishedIds: Map<string, string>; onOpen: (target: ExampleTarget) => void }) {
  const { content, edit } = draft;
  const ordered = [...content.examples].sort((a, b) => (a.verdict === b.verdict ? 0 : a.verdict === "do" ? -1 : 1));
  const remove = (exampleId: string) => edit((current) => ({
    ...current,
    examples: current.examples.filter((example) => example.id !== exampleId),
    checklist: current.checklist.map((point) => point.exampleId === exampleId ? (({ exampleId: _e, ...rest }) => rest)(point) : point)
  }));
  const pointFor = (pointId?: string) => { const index = content.checklist.findIndex((point) => point.id === pointId); return index < 0 ? null : pointNumber(index); };
  return (
    <section aria-labelledby="examples-heading" className="flex flex-col gap-3.5">
      <h2 id="examples-heading" className="text-base font-semibold leading-5">What it should look like</h2>
      {ordered.length > 0 ? (
        <ul className="grid grid-cols-1 gap-5 md:grid-cols-2">
          {ordered.map((example) => {
            const state = example.inheritedFrom ? null : !publishedIds.has(example.id) ? "New in this draft" : publishedIds.get(example.id) !== JSON.stringify({ ...example, imageUrl: undefined }) ? "Changed in this draft" : null;
            const point = pointFor(example.pointId);
            return (
              <li key={example.id} className="flex min-w-0 flex-col gap-3">
                <div className={`relative flex flex-col rounded-[10px] border p-5 ${exampleFrame(example.verdict)}`}>
                  <ExampleImage image={example.image} imageUrl={example.imageUrl} alt={`${example.verdict === "do" ? "Do this" : "Not this"}: ${example.caption}`} />
                  {state && <span className="absolute left-4 top-0 inline-flex h-[22px] -translate-y-1/2 items-center gap-1.5 rounded-md bg-[#dbeafe] px-2 text-xs font-medium text-[#1e40af]"><span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#2563eb]" />{state}</span>}
                  {!example.inheritedFrom && (
                    <span className="absolute right-4 top-0 flex -translate-y-1/2 gap-1.5">
                      <AcornButton size="xs" onClick={() => onOpen({ verdict: example.verdict, editing: example })}>Edit<span className="sr-only"> the example “{example.caption}”</span></AcornButton>
                      <AcornButton size="xs" onClick={() => remove(example.id)}>Remove<span className="sr-only"> the example “{example.caption}”</span></AcornButton>
                    </span>
                  )}
                </div>
                <div className="flex flex-col gap-1">
                  <span className="flex flex-wrap items-center gap-2"><VerdictLabel verdict={example.verdict} />{inheritedNote(example.inheritedFrom)}{point && <span className={`text-xs ${secondaryText}`}>Shows point {point}</span>}</span>
                  <p className="text-[13px] leading-[18px] text-[#404040]">{example.caption}</p>
                </div>
              </li>
            );
          })}
        </ul>
      ) : <p className={`text-[13px] ${secondaryText}`}>No examples yet. One “Do this” and one “Not this” teach agents the most.</p>}
      <div className="flex flex-wrap items-center gap-3">
        {(["do", "avoid"] as const).map((verdict) => (
          <button
            key={verdict} type="button" disabled={!canAddExample({ examples: content.examples.filter((example) => !example.inheritedFrom) }, verdict)} onClick={() => onOpen({ verdict })}
            className={`inline-flex h-[30px] items-center gap-1.5 rounded-md border border-dashed border-[#e0e0e0] px-3 text-[13px] leading-4 hover:bg-[#fafafa] disabled:cursor-not-allowed disabled:text-[#9e9e9e] ${verdict === "do" ? "text-[#166534]" : "text-[#b91c1c]"}`}
          >
            <Plus aria-hidden="true" className="h-3.5 w-3.5" />Add a {verdict === "do" ? "“Do this”" : "“Not this”"} example
          </button>
        ))}
        <span className={`text-xs leading-4 ${secondaryText}`}>Up to 3 of each. The first “Do this” shows on the card in the library.</span>
      </div>
    </section>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Checklist
 * -------------------------------------------------------------------------------------------- */

function PointEditor({ point, number, examples, error, canMoveUp, canMoveDown, onChange, onMove, onDelete, onDone }: {
  point: ChecklistPoint; number: string; examples: ResolvedExample[]; error?: string; canMoveUp: boolean; canMoveDown: boolean;
  onChange: (point: ChecklistPoint) => void; onMove: (offset: -1 | 1) => void; onDelete: () => void; onDone: () => void;
}) {
  const id = useId();
  const textRef = useRef<HTMLTextAreaElement>(null);
  // Open with the caret after the existing words; a frame later, so the page's own first render can't take focus back.
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const element = textRef.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(element.value.length, element.value.length);
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);
  const probeOptions = [{ value: "none", label: "No click-through yet" }, ...Object.entries(probeLabels).map(([value, label]) => ({ value, label }))];
  const options = [{ value: "none", label: "No example" }, ...examples.map((example) => ({ value: example.id, label: `${example.verdict === "do" ? "Do this" : "Not this"}: ${example.caption}` }))];
  return (
    <li className="my-1.5 flex gap-3 rounded-lg border border-[#93b4f5] bg-[#fafafa] pb-[18px] pl-1.5 pr-4 pt-4" onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onDone(); } }}>
      <div className="flex w-5 shrink-0 flex-col items-center gap-1 pt-2.5">
        <GripVertical aria-hidden="true" className="h-4 w-4 text-[#a3a3a3]" />
        <AcornButton size="icon-sm" variant="ghost" label={`Move point ${number} up`} disabled={!canMoveUp} icon={<ArrowUp className="h-3.5 w-3.5" />} onClick={() => onMove(-1)} />
        <AcornButton size="icon-sm" variant="ghost" label={`Move point ${number} down`} disabled={!canMoveDown} icon={<ArrowDown className="h-3.5 w-3.5" />} onClick={() => onMove(1)} />
      </div>
      <div className="flex min-w-0 grow basis-0 flex-col gap-3.5">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-text`} className={`text-xs font-medium leading-4 ${secondaryText}`}>Point {number} — what must be true</label>
          <acorn-textarea class="block" size="sm">
            <textarea
              id={`${id}-text`} rows={2} value={point.text} maxLength={LIMITS.sentence}
              ref={textRef}
              aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-error` : `${id}-help`}
              placeholder="Something you could see is true or false, like “The open item is highlighted in the list.”"
              onChange={(event) => onChange({ ...point, text: event.target.value })}
            />
          </acorn-textarea>
          <p id={error ? `${id}-error` : `${id}-help`} role={error ? "alert" : undefined} className={`text-xs leading-4 ${error ? "text-red-700" : secondaryText}`}>{error ?? "Write it so anyone looking at the screen could say yes or no."}</p>
        </div>
        <fieldset className="flex flex-col gap-1.5">
          <legend className={`pb-1.5 text-xs font-medium leading-4 ${secondaryText}`}>How Bugspray checks it</legend>
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            {checkMethods.map((method) => {
              const selected = point.method === method;
              return (
                <label key={method} className={`flex cursor-pointer flex-col gap-0.5 rounded-md bg-white p-2.5 ${selected ? "border-2 border-[#171717] p-[9px]" : "border border-[#e0e0e0]"} has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[#2563eb]`}>
                  <input type="radio" name={`${id}-method`} value={method} checked={selected} className="sr-only" onChange={() => onChange(method === "interaction" ? { ...point, method } : (({ probe: _p, ...rest }) => ({ ...rest, method }))(point))} />
                  <span className={`text-[13px] leading-[18px] ${selected ? "font-semibold" : ""}`}>{methodChoices[method].label}</span>
                  <span className={`text-xs leading-4 ${secondaryText}`}>{methodChoices[method].hint}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
        {point.method === "interaction" && (
          <div className="flex flex-col gap-1.5">
            <FilterSelect label={`Click-through for point ${number}`} value={point.probe ?? "none"} options={probeOptions}
              onChange={(value) => onChange(value === "none" ? (({ probe: _p, ...rest }) => rest)(point) : { ...point, probe: value as NonNullable<ChecklistPoint["probe"]> })} />
            <p className={`text-xs leading-4 ${point.probe ? secondaryText : "text-[#854d0e]"}`}>
              {point.probe ? "Agents run this click-through and send the result; Bugspray grades it." : "Without a click-through, Bugspray can't check this point, so it always shows as couldn't tell."}
            </p>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-1.5 text-[13px] leading-[18px]">
              <acorn-switch size="sm"><input type="checkbox" role="switch" checked={point.required} onChange={(event) => onChange({ ...point, required: event.target.checked })} /></acorn-switch>
              Must pass before hand-off
            </label>
            {examples.length > 0 && (
              <span className="flex items-center gap-2 text-[13px]">
                <FilterSelect label={`Example for point ${number}`} value={point.exampleId ?? "none"} options={options} onChange={(value) => onChange(value === "none" ? (({ exampleId: _e, ...rest }) => rest)(point) : { ...point, exampleId: value })} />
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <AcornButton variant="ghost" onClick={onDelete}><span className="text-[#b91c1c]">Delete point</span></AcornButton>
            <AcornButton variant="primary" size="xs" onClick={onDone}>Done</AcornButton>
          </div>
        </div>
      </div>
    </li>
  );
}

function ChecklistEditor({ draft, problems, publishedPoints, openId, setOpenId }: {
  draft: Draft; problems: Record<string, string>; publishedPoints: Map<string, ChecklistPoint>; openId: string | null; setOpenId: (id: string | null) => void;
}) {
  const { content, edit } = draft;
  const inherited = content.checklist.filter((point) => point.inheritedFrom);
  const own = content.checklist.filter((point) => !point.inheritedFrom);
  const atLimit = own.length >= LIMITS.points;
  const announce = useRef<HTMLParagraphElement>(null);
  const say = (message: string) => { if (announce.current) announce.current.textContent = message; };

  const setOwn = (next: ChecklistPoint[]) => edit((current) => ({ ...current, checklist: [...current.checklist.filter((point) => point.inheritedFrom), ...next] }));
  const update = (point: ChecklistPoint) => setOwn(own.map((entry) => entry.id === point.id ? point : entry));
  function add() {
    const id = newItemId("point", content.checklist.map((point) => point.id));
    setOwn([...own, { id, text: "", method: "screenshot", required: true }]);
    setOpenId(id);
  }
  function remove(point: ChecklistPoint, number: string) {
    edit((current) => ({
      ...current,
      checklist: current.checklist.filter((entry) => entry.id !== point.id),
      examples: current.examples.map((example) => example.pointId === point.id ? (({ pointId: _p, ...rest }) => rest)(example) : example)
    }));
    setOpenId(null);
    say(`Point ${number} deleted.`);
    window.setTimeout(() => document.getElementById("add-point")?.focus(), 0);
  }
  function close(id: string) {
    setOpenId(null);
    window.setTimeout(() => document.getElementById(`point-row-${id}`)?.focus(), 0);
  }

  return (
    <section aria-labelledby="checklist-heading" className="flex flex-col gap-1.5">
      <div className="pb-2"><SectionHeading id="checklist-heading" title="The checklist" description="What every page built on this blueprint must do. Agents are graded on these." /></div>
      <p ref={announce} role="status" aria-live="polite" className="sr-only" />
      <ol className="flex flex-col border-t border-[#e5e5e5]">
        {inherited.map((point, index) => (
          <li key={point.id} className="flex items-center gap-4 border-b border-[#e5e5e5] py-3.5">
            <span className="bugspray-next-mono w-5 shrink-0 text-xs text-[#9e9e9e]">{pointNumber(index)}</span>
            <span className="flex min-w-0 grow basis-0 flex-col gap-0.5"><span className="text-sm leading-5 text-[#404040]">{point.text}</span><span className={`text-xs ${secondaryText}`}>From {point.inheritedFrom!.name} · edit it there</span></span>
            <span className="flex w-[170px] shrink-0 justify-end"><MethodChip method={point.method} /></span>
          </li>
        ))}
        {own.map((point, position) => {
          const number = pointNumber(inherited.length + position);
          if (point.id === openId) {
            return (
              <PointEditor
                key={point.id} point={point} number={number} error={problems[`point:${point.id}`]}
                examples={content.examples} canMoveUp={position > 0} canMoveDown={position < own.length - 1}
                onChange={update}
                onMove={(offset) => { setOwn(moveItem(own, position, offset)); say(`Point moved to position ${pointNumber(inherited.length + position + offset)}.`); }}
                onDelete={() => remove(point, number)}
                onDone={() => close(point.id)}
              />
            );
          }
          const old = publishedPoints.get(point.id);
          const changed = !old || old.text !== point.text || old.method !== point.method || old.required !== point.required;
          const invalid = problems[`point:${point.id}`];
          return (
            <li key={point.id} className="border-b border-[#e5e5e5]">
              <button
                id={`point-row-${point.id}`} type="button" aria-expanded={false} aria-label={`Edit point ${number}: ${point.text || "empty"}`}
                className={`flex w-full items-center gap-4 py-3.5 text-left hover:bg-[#fafafa] ${changed ? "bg-[#eff6ff] hover:bg-[#e6f0ff]" : ""}`}
                onClick={() => setOpenId(point.id)}
              >
                <span className={`bugspray-next-mono w-5 shrink-0 pl-0 text-xs ${changed ? "text-[#2563eb]" : "text-[#9e9e9e]"}`}>{number}</span>
                <span className="flex min-w-0 grow basis-0 flex-col gap-0.5">
                  <span className={`text-sm leading-5 ${point.text ? "" : secondaryText}`}>{point.text || "Empty point"}</span>
                  {(invalid || !point.text.trim() || !point.required || (changed && !old)) && <span className={`text-xs ${invalid ? "text-red-700" : secondaryText}`}>{invalid ?? (!point.text.trim() ? "Not saved until you write what must be true" : [!old && "New in this draft", !point.required && "Optional: reported, never blocks hand-off"].filter(Boolean).join(" · "))}</span>}
                </span>
                <span className="flex w-[170px] shrink-0 justify-end pr-1"><MethodChip method={point.method} /></span>
              </button>
            </li>
          );
        })}
      </ol>
      <button id="add-point" type="button" disabled={atLimit} onClick={add} className="flex items-center gap-4 py-3.5 text-left disabled:cursor-not-allowed">
        <Plus aria-hidden="true" className="h-4 w-5 shrink-0 text-[#2563eb]" />
        <span className="text-sm font-medium leading-5 text-[#2563eb]">Add a point</span>
        <span className={`text-[13px] leading-[18px] ${secondaryText}`}>{atLimit ? `A blueprint can have up to ${LIMITS.points} points.` : "— write it as something you could see is true or false"}</span>
      </button>
    </section>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Side panel
 * -------------------------------------------------------------------------------------------- */

function AlternativesEditor({ draft, problems }: { draft: Draft; problems: Record<string, string> }) {
  const { content, edit, detail } = draft;
  const id = useId();
  const others = useLoad((signal) => blueprintApi.list({ status: "active" }, signal), []);
  const targets = (others.data?.items ?? []).filter((item) => item.id !== detail.id);
  const ownStart = content.alternatives.filter((alternative) => alternative.inheritedFrom).length;
  const ownCount = content.alternatives.length - ownStart;
  const update = (index: number, change: Partial<{ when: string; blueprintId: string }>) => edit((current) => ({
    ...current,
    alternatives: current.alternatives.map((alternative, position) => {
      if (position !== index) return alternative;
      const next = { ...alternative, ...change };
      const target = targets.find((item) => item.id === next.blueprintId);
      return { ...next, blueprint: target ? { id: target.id, name: target.name, kind: target.kind } : alternative.blueprint };
    })
  }));
  function add() {
    const first = targets[0];
    if (!first) return;
    edit((current) => ({ ...current, alternatives: [...current.alternatives, { when: "", blueprintId: first.id, blueprint: { id: first.id, name: first.name, kind: first.kind } }] }));
    window.setTimeout(() => document.getElementById(`${id}-when-${content.alternatives.length}`)?.focus(), 0);
  }
  return (
    <section aria-labelledby={`${id}-heading`} className="flex flex-col gap-3">
      <h2 id={`${id}-heading`} className="text-[13px] font-semibold leading-[18px]">Pick a different blueprint when</h2>
      {content.alternatives.map((alternative, index) => alternative.inheritedFrom ? (
        <div key={index} className="flex flex-col gap-0.5 text-[13px] leading-[18px]">
          <span className="text-[#404040]">{alternative.when}</span>
          <span className="text-[#2563eb]">→ {alternative.blueprint?.name ?? "A blueprint that no longer exists"}</span>
          {inheritedNote(alternative.inheritedFrom)}
        </div>
      ) : (
        <div key={index} className="flex flex-col gap-1.5 rounded-md border border-[#e0e0e0] p-2.5">
          <div className="flex items-start gap-1">
            <label htmlFor={`${id}-when-${index}`} className="sr-only">When to pick a different blueprint</label>
            <textarea
              id={`${id}-when-${index}`} rows={2} value={alternative.when} maxLength={LIMITS.alternativeWhen} placeholder="e.g. Each item needs several tabs of detail"
              aria-invalid={problems[`alternative:${index}`] ? true : undefined}
              className="min-w-0 grow resize-none bg-transparent text-[13px] leading-[18px] text-[#404040] outline-none"
              onChange={(event) => update(index, { when: event.target.value })}
            />
            <AcornButton size="icon-sm" variant="ghost" label="Remove this alternative" icon={<X className="h-3.5 w-3.5" />} onClick={() => edit((current) => ({ ...current, alternatives: current.alternatives.filter((_, position) => position !== index) }))} />
          </div>
          {problems[`alternative:${index}`] && <p role="alert" className="text-xs text-red-700">{problems[`alternative:${index}`]}</p>}
          <span className="flex items-center gap-1 text-[13px] text-[#2563eb]">→
            <FilterSelect label="Blueprint to pick instead" value={alternative.blueprintId} options={targets.length ? targets.map((item) => ({ value: item.id, label: item.name })) : [{ value: alternative.blueprintId, label: alternative.blueprint?.name ?? "Loading…" }]} onChange={(value) => update(index, { blueprintId: value })} />
          </span>
        </div>
      ))}
      {ownCount < LIMITS.alternatives && (
        <button type="button" disabled={!targets.length} onClick={add} className="self-start text-[13px] leading-[18px] text-[#2563eb] hover:underline disabled:text-[#9e9e9e]">
          {others.error ? "Blueprints could not be loaded" : `+ ${content.alternatives.length ? "Add another" : "Add one"}`}
        </button>
      )}
    </section>
  );
}

function DraftSidePanel({ draft, problems, onArchive }: { draft: Draft; problems: Record<string, string>; onArchive?: () => void }) {
  const { detail, state } = draft;
  const changes = detail.draft?.changes ?? [];
  const recheck = detail.draft?.screensToRecheck ?? 0;
  return (
    <div className="flex w-full shrink-0 flex-col gap-7 min-[1100px]:w-[300px] min-[1100px]:pt-[34px]">
      <section aria-labelledby="draft-changes" className="flex flex-col gap-1 rounded-lg border border-[#e5e5e5] p-4">
        <h2 id="draft-changes" className="pb-2 text-[13px] font-semibold leading-[18px]">In this draft</h2>
        {changes.length ? (
          <ul>{changes.map((change, index) => <li key={index} className="flex gap-2.5 py-1.5 text-[13px] leading-[18px] text-[#404040]"><span aria-hidden="true" className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[#2563eb]" />{change.summary}</li>)}</ul>
        ) : <p className={`text-[13px] leading-[18px] ${secondaryText}`}>No changes yet. Edits save automatically as you go.</p>}
        {(state.kind === "dirty" || state.kind === "saving") && <p className={`pt-1 text-xs ${secondaryText}`}>Your latest edits are being saved…</p>}
      </section>
      <section aria-labelledby="when-publish" className="flex flex-col gap-2 text-[13px] leading-[19px] text-[#404040]">
        <h2 id="when-publish" className="font-semibold text-[#171717]">When you publish</h2>
        {detail.published
          ? <p>Agents use the new version from their next check. Screens checked before keep their old result until they're checked again.</p>
          : <p>Agents can pick this blueprint for new screens from their next check.</p>}
        {recheck > 0 && <p>This draft changes the checklist, so <strong className="font-semibold">{plural(recheck, "recently checked screen", "recently checked screens")}</strong> {recheck === 1 ? "hasn't" : "haven't"} been graded on it yet.</p>}
      </section>
      <AlternativesEditor draft={draft} problems={problems} />
      {onArchive && (
        <div className="flex flex-col items-start gap-1 border-t border-[#e5e5e5] pt-3">
          <button type="button" className="text-[13px] leading-[18px] text-[#b91c1c] hover:underline" onClick={onArchive}>Archive this blueprint</button>
          <p className={`text-xs leading-4 ${secondaryText}`}>Agents stop using it. Past checks stay readable.</p>
        </div>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Page
 * -------------------------------------------------------------------------------------------- */

type Dialog = { kind: "publish" | "discard" | "archive" | "preview" } | { kind: "example"; target: ExampleTarget };

function DraftEditor({ initial }: { initial: BlueprintDetail }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const draft = useDraft(initial);
  const { detail, content, state } = draft;
  const [openId, setOpenId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [notice, setNotice] = useState("");
  const problems = useMemo(() => contentProblems(content), [content]);
  const own = detail.published?.content;
  const publishedPoints = useMemo(() => new Map((own?.checklist ?? []).filter((point) => !point.inheritedFrom).map(({ inheritedFrom: _i, ...point }) => [point.id, point])), [own]);
  const publishedExamples = useMemo(() => new Map((own?.examples ?? []).filter((example) => !example.inheritedFrom).map((example) => [example.id, JSON.stringify({ ...example, imageUrl: undefined })])), [own]);
  const suggestion = detail.status === "suggested";

  // Entry points from other pages: "Add a point" on the published page and "Use as a “Not this” example" on a check.
  const arrived = useRef(false);
  useEffect(() => {
    const add = params.get("add"), verdict = params.get("example"), fromCheck = params.get("fromCheck");
    // Once per visit, even when development mode runs effects twice.
    if ((!add && !verdict) || arrived.current) return;
    arrived.current = true;
    if (add === "point" && content.checklist.filter((point) => !point.inheritedFrom).length < LIMITS.points) {
      const id = newItemId("point", content.checklist.map((point) => point.id));
      draft.edit((current) => ({ ...current, checklist: [...current.checklist, { id, text: "", method: "screenshot", required: true }] }));
      setOpenId(id);
    }
    if (verdict === "avoid" || verdict === "do") setDialog({ kind: "example", target: { verdict, checkId: fromCheck ?? undefined } });
    setParams({}, { replace: true });
    // Only on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Dialogs that act on the server version must see every edit saved first. */
  async function openAfterSave(next: Dialog) {
    setPreparing(true);
    setNotice("");
    const saved = await draft.flush();
    setPreparing(false);
    if (saved) setDialog(next);
    else setNotice("Save your edits before you publish, discard or archive: fix what's highlighted, or reload if someone else changed the blueprint.");
  }

  async function reload() {
    try {
      draft.reset(await blueprintApi.get(detail.id));
      setOpenId(null);
    } catch (failure) {
      setNotice(`The saved blueprint could not be loaded. ${errorMessage(failure)}`);
    }
  }

  function saveExample(example: ResolvedExample) {
    draft.edit((current) => {
      const exists = current.examples.some((entry) => entry.id === example.id);
      return { ...current, examples: exists ? current.examples.map((entry) => entry.id === example.id ? example : entry) : [...current.examples, example] };
    });
    setDialog(null);
  }

  const changeCount = detail.draft?.changes.length ?? 0;
  const pending = state.kind === "dirty" || state.kind === "saving";
  const canPublish = Boolean(detail.draft) || pending;
  const actions = (
    <div className="flex shrink-0 flex-wrap items-center gap-2 pt-7">
      {(detail.draft || suggestion) && <AcornButton variant="ghost" disabled={preparing} onClick={() => void openAfterSave({ kind: "discard" })}><span className={secondaryText}>{suggestion ? "Dismiss suggestion" : detail.published ? "Discard draft" : "Archive draft"}</span></AcornButton>}
      <AcornButton onClick={() => setDialog({ kind: "preview" })}>Preview as an agent sees it</AcornButton>
      <acorn-button variant="primary" size="sm" loading={preparing}>
        <button type="button" disabled={!canPublish || preparing || state.kind === "conflict"} onClick={() => void openAfterSave({ kind: "publish" })}>
          {suggestion ? "Accept and publish" : "Publish"}
          {changeCount > 0 && <span className="ml-2 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[#404040] px-[5px] text-[11px] font-semibold leading-[14px] text-[#fafafa]"><span className="sr-only">, </span>{changeCount}<span className="sr-only"> {changeCount === 1 ? "change" : "changes"}</span></span>}
        </button>
      </acorn-button>
    </div>
  );

  return (
    <div className="flex flex-col">
      <ShellHeader crumbs={blueprintCrumbs([{ label: content.name || "Untitled blueprint", to: detail.published ? blueprintPath(detail.id) : undefined }, { label: suggestion ? "Suggestion" : "Draft" }])} actions={<SaveStatus draft={draft} />} />
      <DraftBanner detail={detail} />
      <div className="flex flex-col gap-5 px-7 pb-12 pt-8">
        {state.kind === "conflict" && (
          <Callout tone="warning" title="Someone else changed this blueprint while you were editing." actions={<AcornButton onClick={() => void reload()}>Load the saved version</AcornButton>}>
            <p>Your edits since the last save aren't saved. Loading the saved version replaces them, so copy anything you want to keep first.</p>
          </Callout>
        )}
        {notice && <Callout tone="critical" title="Not ready yet."><p>{notice}</p></Callout>}
        {detail.draft?.proposal && (
          <Callout tone="neutral" title={`${detail.draft.proposal.agent} suggested this while building ${detail.draft.proposal.screen.route}${detail.draft.proposal.screen.repository ? ` in ${detail.draft.proposal.screen.repository}` : ""}.`}>
            <p>“{detail.draft.proposal.reason}” Review it, add examples, then publish it to make it available to agents, or dismiss it.</p>
          </Callout>
        )}
        <div className="flex flex-wrap items-start justify-between gap-x-10 gap-y-2">
          <HeadingFields draft={draft} problems={problems} locked={false} />
          {actions}
        </div>
        <div className="flex flex-col gap-12 pt-5 min-[1100px]:flex-row">
          <div className="flex min-w-0 grow basis-0 flex-col gap-10">
            <ExamplesEditor draft={draft} publishedIds={publishedExamples} onOpen={(target) => setDialog({ kind: "example", target })} />
            <ChecklistEditor draft={draft} problems={problems} publishedPoints={publishedPoints} openId={openId} setOpenId={setOpenId} />
          </div>
          <DraftSidePanel draft={draft} problems={problems} onArchive={detail.published && detail.status === "active" ? () => void openAfterSave({ kind: "archive" }) : undefined} />
        </div>
      </div>

      {dialog?.kind === "publish" && <PublishDialog detail={draft.detail} name={content.name} onClose={() => setDialog(null)} onDone={(next) => navigate(blueprintPath(next.id))} />}
      {dialog?.kind === "discard" && <DiscardDialog detail={draft.detail} onClose={() => setDialog(null)} onDone={(next) => navigate(next.published && next.status !== "archived" ? blueprintPath(next.id) : BLUEPRINTS_PATH)} />}
      {dialog?.kind === "archive" && <ArchiveDialog detail={draft.detail} name={content.name} onClose={() => setDialog(null)} onDone={(next) => navigate(blueprintPath(next.id))} />}
      {dialog?.kind === "preview" && <AgentPreviewDialog content={content} onClose={() => setDialog(null)} />}
      {dialog?.kind === "example" && (
        <ExampleDialog
          blueprintId={detail.id}
          verdict={dialog.target.verdict}
          checklist={content.checklist}
          editing={dialog.target.editing}
          exampleId={dialog.target.editing?.id ?? newItemId("example", content.examples.map((example) => example.id))}
          initialCheckId={dialog.target.checkId}
          onClose={() => setDialog(null)}
          onSave={saveExample}
        />
      )}
    </div>
  );
}

export function BlueprintEditorPage({ canAuthor }: { canAuthor: boolean }) {
  const { blueprintId = "" } = useParams();
  const detail = useLoad((signal) => blueprintApi.get(blueprintId, signal), [blueprintId]);
  const restore = useSubmission("Couldn't restore the blueprint.");
  const data = detail.data;
  const crumbs = blueprintCrumbs([{ label: data?.published?.content.name ?? data?.draft?.content.name ?? "Blueprint" }, { label: "Draft" }]);
  if (detail.error) return <div className="flex flex-col gap-6 px-7 pt-9"><ShellHeader crumbs={crumbs} /><LoadFailure title="This blueprint could not be loaded." error={detail.error} retry={detail.retry} /></div>;
  if (!data) return <div className="px-7 pt-9"><ShellHeader crumbs={crumbs} /><LoadingBlock label="Loading draft" /></div>;
  if (!canAuthor || !data.capabilities.canEdit || data.status === "archived" || (!data.draft && !data.published)) {
    // A never-published blueprint has no page of its own (it opens here), so an archived one is restored here.
    const restorable = canAuthor && data.capabilities.canEdit && data.status === "archived" && !data.published;
    const reason = restorable ? "Archived blueprints can't be edited. Restore it to edit it again."
      : data.status === "archived" ? "Archived blueprints can't be edited. Restore it from its page first." : !data.draft && !data.published ? "This blueprint has nothing to edit." : "You can read blueprints, but your role can't edit them.";
    async function restoreDraft() {
      const body = { expectedVersion: data!.version };
      const restored = await restore.submit(body, (requestId) => blueprintApi.restore(data!.id, { ...body, requestId }));
      if (restored) detail.retry();
    }
    return (
      <div className="flex flex-col gap-6 px-7 pt-9">
        <ShellHeader crumbs={crumbs} />
        <Callout
          tone="neutral" title="This draft can't be edited."
          actions={<>{restorable && <AcornButton loading={restore.busy} onClick={() => void restoreDraft()}>Restore</AcornButton>}<Link className="font-medium underline" to={data.published ? blueprintPath(data.id) : BLUEPRINTS_PATH}>Go back</Link></>}
        >
          <p>{reason}</p>
          {restore.error && <p className="text-red-700">{restore.conflict ? "Someone changed this blueprint. Reload the page and try again." : restore.error}</p>}
        </Callout>
      </div>
    );
  }
  return <DraftEditor key={data.id} initial={data} />;
}
