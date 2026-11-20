import { blueprintKindLabels, blueprintKinds, type BlueprintKind, type BlueprintList, type BlueprintRef, type BlueprintSummary } from "@shared/blueprints";
import { Plus } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { editedSearchParams } from "../findings-query";
import { blueprintApi, blueprintAssetUrl, type BlueprintStatusFilter, type CreateBlueprint } from "./blueprint-api";
import {
  BLUEPRINTS_PATH, BlueprintCover, BlueprintSketch, EmptyPanel, HealthLine, LoadFailure, LoadingBlock, UnderlineTabs, blueprintCrumbs, blueprintPath, type SketchTemplate
} from "./blueprint-common";
import { LIMITS, kindDescriptions, kindSingular } from "./blueprint-model";
import { AcornButton, FormSelect, FormText, ModalForm, PageHeading, SearchField, ShellHeader, Tag, secondaryText, useLoad, useSubmission } from "./shared";

type KindTab = "all" | BlueprintKind;
const views: Array<{ value: BlueprintStatusFilter; label: string }> = [{ value: "active", label: "In use" }, { value: "suggested", label: "Agent suggestions" }, { value: "archived", label: "Archived" }];

function matches(item: BlueprintSummary, query: string) {
  const needle = query.trim().toLowerCase();
  return !needle || item.name.toLowerCase().includes(needle) || item.useWhen.toLowerCase().includes(needle) || (item.parent?.name.toLowerCase().includes(needle) ?? false);
}

/* ----------------------------------------------------------------------------------------------
 * Cards
 * -------------------------------------------------------------------------------------------- */

function BlueprintCard({ item }: { item: BlueprintSummary }) {
  const to = item.status === "suggested" ? blueprintPath(item.id, "/draft") : blueprintPath(item.id);
  return (
    <li className="min-w-0">
      <Link to={to} className="group flex h-full flex-col gap-3 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#2563eb]">
        <BlueprintCover cover={item.cover} assetUrl={blueprintAssetUrl} />
        <span className="flex flex-col gap-1">
          <span className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold leading-5 group-hover:underline">{item.name}</h3>
            {item.status === "suggested" && <Tag tone="info">Agent suggestion</Tag>}
            {item.status === "archived" && <Tag>Archived</Tag>}
            {item.status === "active" && item.hasDraft && <Tag tone="warning">Draft</Tag>}
          </span>
          {item.parent && <span className={`text-xs leading-4 ${secondaryText}`}>Specific version of {item.parent.name}</span>}
          <span className={`text-[13px] leading-[18px] ${secondaryText}`}>{item.useWhen}</span>
        </span>
        {item.status !== "suggested" && <HealthLine health={item.health} />}
      </Link>
    </li>
  );
}

function SpecificVersionCard({ onStart }: { onStart: () => void }) {
  return (
    <li className="flex min-h-[156px] min-w-0 flex-col justify-center gap-2.5 self-start rounded-lg border border-dashed border-[#e0e0e0] p-5">
      <h3 className="text-sm font-semibold leading-5">Need something more specific?</h3>
      <p className={`text-[13px] leading-[18px] ${secondaryText}`}>Start from any blueprint and narrow it down, like “Transactions” built on List with inline details.</p>
      <button type="button" className="self-start text-[13px] font-medium leading-[18px] text-[#2563eb] hover:underline" onClick={onStart}>Make a specific version →</button>
    </li>
  );
}

const cardGrid = "grid grid-cols-[repeat(auto-fill,minmax(232px,1fr))] gap-x-4 gap-y-8";

function KindGroup({ kind, items, trailing }: { kind: BlueprintKind; items: BlueprintSummary[]; trailing?: ReactNode }) {
  const headingId = `blueprint-group-${kind}`;
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id={headingId} className="text-base font-semibold leading-5">{blueprintKindLabels[kind]}</h2>
        <p className={`text-[13px] leading-[18px] ${secondaryText}`}>{kindDescriptions[kind]}</p>
      </div>
      <ul className={cardGrid}>
        {items.map((item) => <BlueprintCard key={item.id} item={item} />)}
        {trailing}
      </ul>
    </section>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Page
 * -------------------------------------------------------------------------------------------- */

export function BlueprintLibraryPage({ canAuthor }: { canAuthor: boolean }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const view = (views.some((entry) => entry.value === params.get("view")) ? params.get("view") : "active") as BlueprintStatusFilter;
  const kindTab = ([...blueprintKinds, "all"] as string[]).includes(params.get("kind") ?? "") ? params.get("kind") as KindTab : "all";
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<"new" | "specific" | null>(null);
  const list = useLoad((signal) => blueprintApi.list({ status: view }, signal), [view]);
  const data = list.data;
  const canEdit = canAuthor && Boolean(data?.capabilities.canEdit);

  const setParam = (key: string, value: string | null) => setParams((current) => editedSearchParams(current, (next) => { if (value) next.set(key, value); else next.delete(key); }));
  const visible = useMemo(() => (data?.items ?? []).filter((item) => matches(item, query)), [data, query]);
  const countFor = (kind: BlueprintKind) => data?.items.filter((item) => item.kind === kind).length ?? null;

  const headerActions = (
    <>
      <AcornButton onClick={() => navigate(`${BLUEPRINTS_PATH}/how-it-works`)}>How agents use these</AcornButton>
      {canEdit && <AcornButton variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setDialog("new")}>New blueprint</AcornButton>}
    </>
  );

  let body: ReactNode;
  if (list.error) {
    body = <LoadFailure title="Blueprints could not be loaded." error={list.error} retry={list.retry} />;
  } else if (!data) {
    body = <LoadingBlock label="Loading blueprints" />;
  } else if (!data.items.length) {
    body = view === "active"
      ? <EmptyPanel heading="No blueprints yet" action={canEdit ? <AcornButton variant="secondary" onClick={() => setDialog("new")}>Create a blueprint</AcornButton> : undefined}>A blueprint is an approved page shape. Agents pick one before they build a screen, and Bugspray checks the screen against it.</EmptyPanel>
      : view === "suggested"
        ? <EmptyPanel heading="No suggestions waiting">When nothing in the library fits a screen, an agent can suggest a new blueprint. Suggestions wait here for you to review.</EmptyPanel>
        : <EmptyPanel heading="Nothing archived">Archived blueprints stay readable here, and you can restore them at any time.</EmptyPanel>;
  } else if (!visible.length) {
    body = <EmptyPanel heading={`No blueprints match “${query.trim()}”`} action={<AcornButton onClick={() => setQuery("")}>Clear search</AcornButton>}>Search checks names, “Use this when…” and the blueprint a specific version is built on.</EmptyPanel>;
  } else if (view !== "active") {
    body = <ul className={cardGrid}>{visible.map((item) => <BlueprintCard key={item.id} item={item} />)}</ul>;
  } else {
    const kinds = kindTab === "all" ? blueprintKinds.filter((kind) => visible.some((item) => item.kind === kind)) : [kindTab];
    const specificCard = canEdit ? <SpecificVersionCard key="specific" onStart={() => setDialog("specific")} /> : null;
    body = (
      <div className="flex flex-col gap-9">
        {kinds.map((kind, index) => {
          const items = visible.filter((item) => item.kind === kind);
          if (!items.length) return <EmptyPanel key={kind} heading={`No ${blueprintKindLabels[kind].toLowerCase()} blueprints yet`}>{kindDescriptions[kind]}</EmptyPanel>;
          return <KindGroup key={kind} kind={kind} items={items} trailing={index === kinds.length - 1 ? specificCard : null} />;
        })}
      </div>
    );
  }

  const tabs = [{ value: "all", label: "All", count: data?.items.length ?? null }, ...blueprintKinds.map((kind) => ({ value: kind, label: blueprintKindLabels[kind], count: countFor(kind) }))];

  return (
    <div className="flex flex-col gap-6 px-7 pb-10 pt-9">
      <ShellHeader crumbs={blueprintCrumbs()} />
      <PageHeading
        title="Blueprints"
        description="The approved shapes a screen can take. Agents pick the one that fits before they build, and Bugspray checks what they built against it."
        actions={headerActions}
      />

      <acorn-filter-bar style={{ gap: 8 }}>
        <SearchField className="w-[280px] max-w-full shrink" aria-label="Search blueprints" placeholder="Search blueprints" value={query} onChange={(event) => setQuery(event.target.value)} />
        <div role="group" aria-label="Which blueprints" className="flex flex-wrap items-center gap-1">
          {views.map((entry) => (
            <button
              key={entry.value}
              type="button"
              aria-pressed={view === entry.value}
              className={`inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] leading-4 ${view === entry.value ? "bg-[#f4f4f5] font-medium text-[#171717]" : `${secondaryText} hover:bg-[#fafafa]`}`}
              onClick={() => setParam("view", entry.value === "active" ? null : entry.value)}
            >
              {entry.label}
              {entry.value === "suggested" && data && data.suggestionsWaiting > 0 && (
                <span className="inline-flex h-5 items-center rounded-lg bg-[#dbeafe] px-[7px] text-[11px] font-semibold leading-[14px] text-[#1e40af]">{data.suggestionsWaiting} waiting</span>
              )}
            </button>
          ))}
        </div>
      </acorn-filter-bar>

      <div aria-busy={!data && !list.error ? true : undefined}>
        {view === "active" ? (
          <UnderlineTabs label="Kinds of blueprint" tabs={tabs} value={kindTab} onChange={(value) => setParam("kind", value === "all" ? null : value)}>
            <div className="pt-7">{body}</div>
          </UnderlineTabs>
        ) : body}
      </div>

      {dialog === "new" && data && (
        <NewBlueprintDialog
          suggestionsWaiting={data.suggestionsWaiting}
          onClose={() => setDialog(null)}
          onReviewSuggestions={() => { setDialog(null); setParam("view", "suggested"); }}
          onCreated={(id) => navigate(blueprintPath(id, "/draft"))}
        />
      )}
      {dialog === "specific" && <SpecificVersionDialog onClose={() => setDialog(null)} onCreated={(id) => navigate(blueprintPath(id, "/draft"))} />}
    </div>
  );
}

/* ----------------------------------------------------------------------------------------------
 * New blueprint (E1) and specific versions
 * -------------------------------------------------------------------------------------------- */

const kindSketch: Record<BlueprintKind, SketchTemplate> = { list: "list-side-panel", page: "settings", workspace: "workspace-split", step: "steps" };
type Start = "scratch" | "specific" | "suggestion";

/** A large radio choice with the design's ring indicator; the native radio stays focusable. */
function StartChoice({ name, value, checked, onSelect, title, description, badge, children }: {
  name: string; value: Start; checked: boolean; onSelect: (value: Start) => void; title: string; description: string; badge?: ReactNode; children?: ReactNode;
}) {
  return (
    <div className={`flex flex-col gap-3.5 rounded-[10px] p-4 ${checked ? "border-2 border-[#171717]" : "border border-[#e0e0e0]"}`}>
      <label className="flex cursor-pointer gap-3">
        <input type="radio" name={name} value={value} checked={checked} onChange={() => onSelect(value)} className="bugspray-blueprint-radio mt-0.5" />
        <span className="flex flex-col gap-0.5">
          <span className="flex items-center gap-2 text-sm font-semibold leading-5">{title}{badge}</span>
          <span className={`text-[13px] leading-[18px] ${secondaryText}`}>{description}</span>
        </span>
      </label>
      {checked && children}
    </div>
  );
}

function NewBlueprintDialog({ suggestionsWaiting, onClose, onReviewSuggestions, onCreated }: {
  suggestionsWaiting: number; onClose: () => void; onReviewSuggestions: () => void; onCreated: (id: string) => void;
}) {
  const name = useId();
  const [start, setStart] = useState<Start>("scratch");
  const [kind, setKind] = useState<BlueprintKind>("list");
  const specific = useSpecificVersionForm(start === "specific");
  const submission = useSubmission("Couldn't create the blueprint.");

  async function submit() {
    if (start === "suggestion") return onReviewSuggestions();
    if (start === "specific") return specific.submit(submission, onCreated);
    return createBlueprint(submission, { start: "scratch", kind }, onCreated);
  }

  return (
    <ModalForm
      title="New blueprint"
      description="How do you want to start? You can change everything afterwards."
      submission={submission}
      submitLabel={start === "suggestion" ? "Review suggestions" : "Continue"}
      blocked={start === "specific" && !specific.ready}
      onClose={onClose}
      onSubmit={submit}
    >
      <div className="bugspray-blueprint-new-dialog flex flex-col gap-2.5" role="radiogroup" aria-label="How to start">
        <StartChoice name={name} value="scratch" checked={start === "scratch"} onSelect={setStart} title="Start from scratch" description="Pick the kind of page. We'll fill in a starter checklist you can edit.">
          <fieldset className="grid grid-cols-2 gap-2 pl-7 sm:grid-cols-4">
            <legend className="sr-only">Kind of page</legend>
            {blueprintKinds.map((option) => (
              <label key={option} className={`flex cursor-pointer flex-col gap-2 rounded-lg p-2.5 ${kind === option ? "border-2 border-[#2563eb] bg-[#eff6ff]" : "border border-[#e0e0e0] p-[11px]"} has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[#2563eb]`}>
                <input type="radio" name={`${name}-kind`} value={option} checked={kind === option} onChange={() => setKind(option)} className="sr-only" />
                <BlueprintSketch template={kindSketch[option]} height={40} padding={4} />
                <span className={`text-[13px] leading-4 ${kind === option ? "font-semibold" : ""}`}>{kindSingular[option]}</span>
              </label>
            ))}
          </fieldset>
        </StartChoice>
        <StartChoice name={name} value="specific" checked={start === "specific"} onSelect={setStart} title="Narrow down an existing blueprint" description="Keeps everything from the one you pick. Use it for a specific kind of screen, like Transactions.">
          <div className="flex flex-col gap-3 pl-7">{specific.fields}</div>
        </StartChoice>
        <StartChoice
          name={name} value="suggestion" checked={start === "suggestion"} onSelect={setStart} title="Review an agent's suggestion"
          description="Agents propose a blueprint when nothing in the library fit the screen they were building."
          badge={suggestionsWaiting > 0 ? <span className="inline-flex h-5 items-center rounded-lg bg-[#dbeafe] px-[7px] text-[11px] font-semibold leading-[14px] text-[#1e40af]">{suggestionsWaiting} waiting</span> : undefined}
        />
      </div>
    </ModalForm>
  );
}

type CreateBlueprintBody = CreateBlueprint extends infer T ? T extends unknown ? Omit<T, "requestId"> : never : never;

/** Creates a blueprint draft (from scratch or as a specific version) and hands its ID on once it exists. */
async function createBlueprint(submission: ReturnType<typeof useSubmission>, body: CreateBlueprintBody, onCreated: (id: string) => void) {
  const created = await submission.submit(body, (requestId) => blueprintApi.create({ ...body, requestId }));
  if (created) onCreated(created.id);
}

/** Parent and name fields for a specific version, shared by the New blueprint dialog and a blueprint's own page. */
function useSpecificVersionForm(active: boolean, fixedParent?: BlueprintRef) {
  const [parentId, setParentId] = useState(fixedParent?.id ?? "");
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState("");
  const parents = useLoad((signal) => fixedParent || !active ? Promise.resolve<BlueprintList | null>(null) : blueprintApi.list({ status: "active" }, signal), [active, fixedParent?.id]);
  // A specific version is built on a published, top-level blueprint.
  const options = (parents.data?.items ?? []).filter((item) => !item.parent).map((item) => ({ value: item.id, label: item.name }));
  const ready = Boolean(parentId) && Boolean(name.trim());

  const fields = (
    <>
      {!fixedParent && (parents.error
        ? <p className="text-[13px] text-red-700">Blueprints could not be loaded. {parents.error}</p>
        : <FormSelect id="specific-parent" label="Built on" value={parentId} options={[{ value: "", label: parents.data ? "Choose a blueprint" : "Loading blueprints…" }, ...options]} onChange={setParentId} />)}
      <FormText id="specific-name" label="Name" help="Name it after the screens it's for, like “Transactions”." value={name} maxLength={LIMITS.name} error={nameError} onChange={(value) => { setName(value); setNameError(""); }} />
    </>
  );

  async function submit(submission: ReturnType<typeof useSubmission>, onCreated: (id: string) => void) {
    if (!name.trim()) { setNameError("Enter a name."); document.getElementById("specific-name")?.focus(); return; }
    return createBlueprint(submission, { start: "specific", parentId, name: name.trim() }, onCreated);
  }
  return { fields, submit, ready };
}

/** "Make a specific version": a new draft that inherits everything from its parent. */
export function SpecificVersionDialog({ parent, onClose, onCreated }: { parent?: BlueprintRef; onClose: () => void; onCreated: (id: string) => void }) {
  const form = useSpecificVersionForm(true, parent);
  const submission = useSubmission("Couldn't create the specific version.");
  return (
    <ModalForm
      title="Make a specific version"
      description={parent ? `It keeps everything from ${parent.name}. You only add what's different.` : "It keeps everything from the blueprint you pick. You only add what's different."}
      submission={submission}
      submitLabel="Create draft"
      blocked={!form.ready}
      note="Agents won't see it until you publish."
      onClose={onClose}
      onSubmit={() => void form.submit(submission, onCreated)}
    >
      {form.fields}
    </ModalForm>
  );
}

