import type { BlueprintDetail, BlueprintScreen, ResolvedBlueprintContent } from "@shared/blueprints";
import { ChevronRight } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { editedSearchParams } from "../findings-query";
import { formatDateTime } from "../format";
import { blueprintApi } from "./blueprint-api";
import {
  EmptyPanel, ExampleImage, KindTag, LoadFailure, LoadingBlock, MethodChip, SampleDataTag, SectionHeading, UnderlineTabs, VerdictLabel, blueprintCrumbs, blueprintPath, checkPath, exampleFrame
} from "./blueprint-common";
import { SpecificVersionDialog } from "./blueprint-library";
import { checkStatus, kindSingular, plural, pointNumber, toneDot, toneText } from "./blueprint-model";
import { AcornButton, Callout, ManagementTable, ShellHeader, formatRelativeTime, secondaryText, useLoad, useSubmission } from "./shared";

/* ----------------------------------------------------------------------------------------------
 * Pieces shared with the draft editor
 * -------------------------------------------------------------------------------------------- */

export const inheritedNote = (from: { name: string } | undefined) => from ? <span className={`text-xs leading-4 ${secondaryText}`}>From {from.name}</span> : null;

/** The published "What it should look like" pair grid, read-only. */
export function ExampleGrid({ content }: { content: ResolvedBlueprintContent }) {
  const ordered = [...content.examples].sort((a, b) => (a.verdict === b.verdict ? 0 : a.verdict === "do" ? -1 : 1));
  if (!ordered.length) return <p className={`text-[13px] ${secondaryText}`}>No examples yet. Agents learn fastest from one “Do this” and one “Not this”.</p>;
  return (
    <ul className="grid grid-cols-1 gap-5 md:grid-cols-2">
      {ordered.map((example) => (
        <li key={example.id} className="flex min-w-0 flex-col gap-3">
          <div className={`flex flex-col rounded-[10px] border p-5 ${exampleFrame(example.verdict)}`}>
            <ExampleImage image={example.image} imageUrl={example.imageUrl} alt={`${example.verdict === "do" ? "Do this" : "Not this"}: ${example.caption}`} />
          </div>
          <div className="flex flex-col gap-1">
            <span className="flex flex-wrap items-center gap-2"><VerdictLabel verdict={example.verdict} />{inheritedNote(example.inheritedFrom)}</span>
            <p className="text-[13px] leading-[18px] text-[#404040]">{example.caption}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

function ChecklistRows({ content }: { content: ResolvedBlueprintContent }) {
  if (!content.checklist.length) return <p className={`border-t border-[#e5e5e5] pt-4 text-[13px] ${secondaryText}`}>No checklist points yet.</p>;
  return (
    <ol className="flex flex-col border-t border-[#e5e5e5]">
      {content.checklist.map((point, index) => (
        <li key={point.id} id={`point-${point.id}`} className="flex scroll-mt-24 flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-[#e5e5e5] py-3.5 target:bg-[#eff6ff]">
          <span aria-hidden="true" className="bugspray-next-mono w-5 shrink-0 text-xs leading-4 text-[#9e9e9e]">{pointNumber(index)}</span>
          <span className="flex min-w-0 grow basis-[260px] flex-col gap-0.5">
            <span className="text-sm leading-5"><span className="sr-only">Point {index + 1}: </span>{point.text}</span>
            {(point.inheritedFrom || !point.required) && (
              <span className={`flex gap-2 text-xs leading-4 ${secondaryText}`}>
                {!point.required && <span>Optional: reported, never blocks hand-off</span>}
                {point.inheritedFrom && <span>From {point.inheritedFrom.name}</span>}
              </span>
            )}
          </span>
          <span className="flex w-[170px] shrink-0 justify-end"><MethodChip method={point.method} /></span>
        </li>
      ))}
    </ol>
  );
}

export function Alternatives({ content }: { content: ResolvedBlueprintContent }) {
  return (
    <section aria-labelledby="alternatives-heading" className="flex flex-col gap-3">
      <h2 id="alternatives-heading" className="text-[13px] font-semibold leading-[18px]">Pick a different blueprint when</h2>
      {content.alternatives.length ? content.alternatives.map((alternative, index) => (
        <div key={`${alternative.blueprintId}-${index}`} className="flex flex-col gap-0.5 text-[13px] leading-[18px]">
          <span className="text-[#404040]">{alternative.when}</span>
          {alternative.blueprint
            ? <Link className="text-[#2563eb] hover:underline" to={blueprintPath(alternative.blueprint.id)}>→ {alternative.blueprint.name}</Link>
            : <span className={secondaryText}>→ A blueprint that no longer exists</span>}
          {inheritedNote(alternative.inheritedFrom)}
        </div>
      )) : <p className={`text-[13px] leading-[18px] ${secondaryText}`}>No alternatives yet.</p>}
    </section>
  );
}

function ScreenStatus({ screen }: { screen: BlueprintScreen }) {
  const status = checkStatus(screen.latest);
  return <span className={`text-xs leading-4 ${status.tone === "danger" ? toneText.danger : secondaryText}`}>{status.label}</span>;
}

const screenMeta = (screen: BlueprintScreen) => [screen.screen.repository?.split("/")[1] ?? screen.screen.repository, formatRelativeTime(screen.latest.createdAt)].filter(Boolean).join(" · ");

function ScreensPreview({ blueprintId, screens, onSeeAll }: { blueprintId: string; screens: ReturnType<typeof useLoad<BlueprintScreen[]>>; onSeeAll: () => void }) {
  const items = screens.data;
  return (
    <section aria-labelledby="screens-heading" className="flex flex-col gap-1">
      <div className="flex justify-between pb-2 text-[13px] leading-[18px]">
        <h2 id="screens-heading" className="font-semibold">Screens checked against it</h2>
        {items && <span className={secondaryText}>{items.length}</span>}
      </div>
      {screens.error ? <p className="text-[13px] text-red-700">Screens could not be loaded. <button type="button" className="underline" onClick={screens.retry}>Retry</button></p>
        : !items ? <LoadingBlock label="Loading screens" />
          : !items.length ? <p className={`border-t border-[#e5e5e5] pt-3 text-[13px] leading-[18px] ${secondaryText}`}>No agent has checked a screen against it yet.</p>
            : (
              <ul className="border-b border-[#e5e5e5]">
                {items.slice(0, 4).map((screen) => (
                  <li key={screen.latest.id} className="border-t border-[#e5e5e5]">
                    <Link to={checkPath(blueprintId, screen.latest.id)} className="flex items-center gap-2.5 py-2 hover:bg-[#fafafa]">
                      <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${toneDot[checkStatus(screen.latest).tone]}`} />
                      <span className="flex min-w-0 grow flex-col">
                        <span className="bugspray-next-mono truncate text-[13px] leading-[18px]">{screen.screen.route}</span>
                        <span className={`truncate text-xs leading-4 ${secondaryText}`}>{screenMeta(screen)}</span>
                      </span>
                      <ScreenStatus screen={screen} />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
      {items && items.length > 4 && <button type="button" className="self-start pt-1.5 text-[13px] leading-[18px] text-[#2563eb] hover:underline" onClick={onSeeAll}>See all {items.length}</button>}
    </section>
  );
}

export function HowAgentsGetThis() {
  return (
    <aside className="flex flex-col gap-2 rounded-lg bg-[#f4f4f5] p-4">
      <h2 className="text-[13px] font-semibold leading-[18px]">How agents get this</h2>
      <p className="text-[13px] leading-[19px] text-[#404040]">When an agent is about to build a screen that matches “Use this when…”, Bugspray hands it this blueprint. The agent follows the examples and checklist, then sends screenshots back to be checked. Each check lands in the list above.</p>
    </aside>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Tabs
 * -------------------------------------------------------------------------------------------- */

function ScreensTable({ blueprintId, screens }: { blueprintId: string; screens: ReturnType<typeof useLoad<BlueprintScreen[]>> }) {
  const navigate = useNavigate();
  if (screens.error) return <LoadFailure title="Screens could not be loaded." error={screens.error} retry={screens.retry} />;
  if (!screens.data) return <LoadingBlock label="Loading screens" />;
  if (!screens.data.length) return <EmptyPanel heading="No screens checked yet">When an agent builds a screen with this blueprint and sends screenshots, the check appears here.</EmptyPanel>;
  return (
    <ManagementTable caption="Screens checked against this blueprint" minWidth="640px" columns={[{ label: "Screen" }, { label: "Latest result", width: "150px" }, { label: "Checked", width: "140px" }, { label: "Earlier checks", width: "120px", end: true }, { label: "Open", width: "44px", hidden: true }]}>
      {screens.data.map((screen) => {
        const to = checkPath(blueprintId, screen.latest.id), status = checkStatus(screen.latest);
        return (
          <tr key={screen.latest.id} className="cursor-pointer hover:bg-[#fafafa]" onClick={() => navigate(to)}>
            <th scope="row" className="font-normal">
              <span className="flex min-w-0 flex-col">
                <Link to={to} className="bugspray-next-mono truncate text-[13px] leading-[18px] hover:underline" onClick={(event) => event.stopPropagation()}>{screen.screen.route}</Link>
                <span className={`truncate text-xs leading-4 ${secondaryText}`}>{screen.screen.repository ?? "No repository given"}</span>
              </span>
            </th>
            <td><span className={`flex items-center gap-2 text-[13px] ${toneText[status.tone]}`}><span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${toneDot[status.tone]}`} />{status.label}</span></td>
            <td className={`text-[13px] ${secondaryText}`}>{formatRelativeTime(screen.latest.createdAt)}</td>
            <td data-end className="text-[13px]">{screen.earlierChecks}</td>
            <td><ChevronRight aria-hidden="true" className="ml-auto h-4 w-4 text-[#6b6b6b]" /></td>
          </tr>
        );
      })}
    </ManagementTable>
  );
}

function SpecificVersions({ detail, canEdit, onMake }: { detail: BlueprintDetail; canEdit: boolean; onMake: () => void }) {
  if (!detail.children.length) {
    return <EmptyPanel heading="No specific versions" action={canEdit ? <AcornButton onClick={onMake}>Make a specific version</AcornButton> : undefined}>A specific version keeps everything from this blueprint and adds what one kind of screen needs, like “Transactions”.</EmptyPanel>;
  }
  return (
    <ul className="flex flex-col border-t border-[#e5e5e5]">
      {detail.children.map((child) => (
        <li key={child.id} className="border-b border-[#e5e5e5]">
          <Link to={blueprintPath(child.id)} className="flex items-center justify-between gap-4 py-3.5 hover:bg-[#fafafa]">
            <span className="flex flex-col"><span className="text-sm font-medium">{child.name}</span><span className={`text-xs ${secondaryText}`}>Keeps everything from {detail.published?.content.name ?? "this blueprint"} and adds its own points</span></span>
            <ChevronRight aria-hidden="true" className="h-4 w-4 text-[#6b6b6b]" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

function History({ blueprintId }: { blueprintId: string }) {
  const revisions = useLoad((signal) => blueprintApi.revisions(blueprintId, signal), [blueprintId]);
  if (revisions.error) return <LoadFailure title="History could not be loaded." error={revisions.error} retry={revisions.retry} />;
  if (!revisions.data) return <LoadingBlock label="Loading history" />;
  if (!revisions.data.length) return <EmptyPanel heading="Not published yet">Each time this blueprint is published, the version and what changed appear here.</EmptyPanel>;
  return (
    <ol className="flex max-w-[820px] flex-col border-t border-[#e5e5e5]">
      {revisions.data.map((revision, index) => (
        <li key={revision.id} className="flex flex-col gap-1.5 border-b border-[#e5e5e5] py-4">
          <p className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium">Version {revision.sequence}</span>
            {index === 0 && <span className="inline-flex h-5 items-center rounded-lg bg-[#dcfce7] px-2 text-xs font-medium text-[#166534]">Live</span>}
            <span className={`text-[13px] ${secondaryText}`}>Published by {revision.publishedBy} · {formatDateTime(revision.publishedAt)}</span>
          </p>
          {revision.note && <p className="text-[13px] leading-[18px] text-[#404040]">“{revision.note}”</p>}
          {revision.changes.length > 0 && <ul className={`list-disc pl-5 text-[13px] leading-[19px] ${secondaryText}`}>{revision.changes.map((change, position) => <li key={position}>{change.summary}</li>)}</ul>}
        </li>
      ))}
    </ol>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Page
 * -------------------------------------------------------------------------------------------- */

type Tab = "overview" | "screens" | "versions" | "history";
const TABS: Tab[] = ["overview", "screens", "versions", "history"];

export function BlueprintDetailPage({ canAuthor }: { canAuthor: boolean }) {
  const { blueprintId = "" } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab = (TABS as string[]).includes(params.get("tab") ?? "") ? params.get("tab") as Tab : "overview";
  const setTab = (value: string) => setParams((current) => editedSearchParams(current, (next) => { if (value === "overview") next.delete("tab"); else next.set("tab", value); }));
  const detail = useLoad((signal) => blueprintApi.get(blueprintId, signal), [blueprintId]);
  const screens = useLoad((signal) => blueprintApi.screens(blueprintId, signal), [blueprintId]);
  const [making, setMaking] = useState(false);
  const restore = useSubmission("Couldn't restore the blueprint.");
  const data = detail.data;

  if (detail.error) {
    return (
      <div className="flex flex-col gap-6 px-7 pb-10 pt-9">
        <ShellHeader crumbs={blueprintCrumbs([{ label: "Blueprint" }])} />
        <LoadFailure title="This blueprint could not be loaded." error={detail.error} retry={detail.retry} />
      </div>
    );
  }
  if (!data) return <div className="px-7 pt-9"><ShellHeader crumbs={blueprintCrumbs([{ label: "Blueprint" }])} /><LoadingBlock label="Loading blueprint" /></div>;
  // Suggestions and brand-new blueprints have nothing published yet; their page is the draft.
  if (!data.published) return <Navigate to={blueprintPath(blueprintId, "/draft")} replace />;

  const content = data.published.content;
  const canEdit = canAuthor && data.capabilities.canEdit && data.status !== "archived";
  const editLabel = data.draft ? "Continue editing" : "Edit";
  const actions = canEdit ? (
    <>
      <AcornButton onClick={() => navigate(blueprintPath(blueprintId, "/draft"))}>{editLabel}</AcornButton>
      {!data.parent && <AcornButton variant="primary" onClick={() => setMaking(true)}>Make a specific version</AcornButton>}
    </>
  ) : null;

  async function restoreBlueprint() {
    const body = { expectedVersion: data!.version };
    const restored = await restore.submit(body, (requestId) => blueprintApi.restore(blueprintId, { ...body, requestId }));
    if (restored) detail.retry();
  }

  const tabs = [
    { value: "overview", label: "Overview" },
    { value: "screens", label: "Screens checked", count: screens.data?.length ?? data.health.screens },
    ...(data.parent ? [] : [{ value: "versions", label: "Specific versions", count: data.children.length }]),
    { value: "history", label: "History" }
  ];

  let panel: ReactNode;
  if (tab === "screens") panel = <ScreensTable blueprintId={blueprintId} screens={screens} />;
  else if (tab === "versions" && !data.parent) panel = <SpecificVersions detail={data} canEdit={canEdit} onMake={() => setMaking(true)} />;
  else if (tab === "history") panel = <History blueprintId={blueprintId} />;
  else {
    panel = (
      <div className="flex flex-col gap-12 min-[1100px]:flex-row">
        <div className="flex min-w-0 grow basis-0 flex-col gap-10">
          <section aria-labelledby="examples-heading" className="flex flex-col gap-3.5">
            <h2 id="examples-heading" className="text-base font-semibold leading-5">What it should look like</h2>
            <ExampleGrid content={content} />
          </section>
          <section aria-labelledby="checklist-heading" className="flex flex-col gap-1.5">
            <div className="pb-2">
              <SectionHeading
                id="checklist-heading" title="The checklist" description="What every page built on this blueprint must do. Agents are graded on these."
                action={canEdit ? <Link to={`${blueprintPath(blueprintId, "/draft")}?add=point`} className="text-[13px] font-medium leading-[18px] text-[#2563eb] hover:underline">Add a point</Link> : undefined}
              />
            </div>
            <ChecklistRows content={content} />
          </section>
        </div>
        <div className="flex w-full shrink-0 flex-col gap-8 min-[1100px]:w-[300px] min-[1100px]:pt-[34px]">
          <Alternatives content={content} />
          <ScreensPreview blueprintId={blueprintId} screens={screens} onSeeAll={() => setTab("screens")} />
          <HowAgentsGetThis />
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5 px-7 pb-12 pt-8">
      <ShellHeader crumbs={blueprintCrumbs([{ label: content.name }])} />
      <div className="flex flex-wrap items-start justify-between gap-x-10 gap-y-4">
        <div className="flex min-w-0 max-w-[700px] flex-[1_1_420px] flex-col gap-2.5">
          <p className="flex flex-wrap items-center gap-2 text-xs leading-4">
            <KindTag>{kindSingular[content.kind]}</KindTag>
            <span className={secondaryText}>Published by {data.published.publishedBy} · {formatRelativeTime(data.published.publishedAt)}</span>
            <SampleDataTag />
          </p>
          <acorn-heading size="2xl"><h1 className="tracking-[-0.02em]">{content.name}</h1></acorn-heading>
          {data.parent && <p className={`text-sm ${secondaryText}`}>A specific version of <Link className="text-[#2563eb] hover:underline" to={blueprintPath(data.parent.id)}>{data.parent.name}</Link>. Its checklist and examples are included.</p>}
          <p className="text-base leading-6 text-[#404040]">{content.useWhen}</p>
        </div>
        {actions && <div className="flex shrink-0 flex-wrap gap-2 pt-7">{actions}</div>}
      </div>

      {data.status === "archived" && (
        <Callout
          tone="warning"
          title="This blueprint is archived."
          actions={canAuthor && data.capabilities.canEdit ? <AcornButton loading={restore.busy} onClick={() => void restoreBlueprint()}>Restore</AcornButton> : undefined}
        >
          <p>Agents no longer pick it for new screens. Past checks stay readable.{data.archivedRedirect && <> Agents are pointed to <Link className="underline" to={blueprintPath(data.archivedRedirect.id)}>{data.archivedRedirect.name}</Link> instead.</>}</p>
          {restore.error && <p className="text-red-700">{restore.conflict ? "Someone changed this blueprint. Reload the page and try again." : restore.error}</p>}
        </Callout>
      )}
      {data.draft && data.status !== "archived" && (
        <Callout tone="neutral" title="A draft is waiting.">
          <p>{plural(data.draft.changes.length, "change", "changes")} by {data.draft.updatedBy}, {formatRelativeTime(data.draft.updatedAt)}. Agents keep using this published version until the draft is published.</p>
        </Callout>
      )}

      <UnderlineTabs label="Blueprint views" tabs={tabs} value={tab} onChange={setTab}>
        <div className="pt-7">{panel}</div>
      </UnderlineTabs>

      {making && <SpecificVersionDialog parent={{ id: blueprintId, name: content.name, kind: content.kind }} onClose={() => setMaking(false)} onCreated={(id) => navigate(blueprintPath(id, "/draft"))} />}
    </div>
  );
}
