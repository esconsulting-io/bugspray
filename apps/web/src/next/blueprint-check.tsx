import { BLUEPRINT_RETURN_NOTE_MAX, PHONE_MAX_WIDTH, type BlueprintCheck, type BlueprintPointResult } from "@shared/blueprints";
import { Check, PanelsTopLeft } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useCopyStatus } from "../components/ui";
import { formatDateTime } from "../format";
import { blueprintApi } from "./blueprint-api";
import { EmptyPanel, LoadFailure, LoadingBlock, UnderlineTabs, blueprintCrumbs, blueprintPath, checkPath, useTabParam } from "./blueprint-common";
import { checkStatus, fixInstructions, plural, pointCounts, regionPercent, sendBackNote, toneDot, toneText } from "./blueprint-model";
import { AcornButton, Callout, FormSelect, FormText, ManagementTable, ModalForm, Pager, RowChevron, ShellHeader, formatRelativeTime, secondaryText, useLoad, useSubmission } from "./shared";

const viewportLabel = (viewport: { width: number }) => `${viewport.width <= PHONE_MAX_WIDTH ? "Phone" : "Desktop"} · ${viewport.width} wide`;

/** "2 hr. ago" reads inside a sentence; "Just now" needs lowering. */
const sinceText = (at: string) => { const text = formatRelativeTime(at); return text === "Just now" ? "just now" : text; };

function CopyButton({ text, label, variant = "secondary" }: { text: string; label: string; variant?: "primary" | "secondary" }) {
  const [state, copy] = useCopyStatus(2500, { resetFailure: true });
  return (
    <>
      <AcornButton variant={variant} size="xs" onClick={() => void copy(text)}>{state === "copied" ? "Copied" : label}</AcornButton>
      <span role="status" className="sr-only">{state === "copied" ? "Copied to the clipboard." : state === "failed" ? "Couldn't copy. Select the text and copy it yourself." : ""}</span>
    </>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Screenshot with numbered markers
 * -------------------------------------------------------------------------------------------- */

function Screenshot({ check, failures, onMarker }: { check: BlueprintCheck; failures: BlueprintPointResult[]; onMarker: (pointId: string) => void }) {
  const [imageId, setImageId] = useState(() => failures.find((result) => result.imageId)?.imageId ?? check.images[0]?.id);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const image = check.images.find((entry) => entry.id === imageId) ?? check.images[0];
  if (!image) return <EmptyPanel heading="No screenshot">The agent didn't send a screenshot with this check.</EmptyPanel>;
  const markers = failures.map((result, index) => ({ result, number: index + 1 })).filter(({ result }) => result.imageId === image.id && result.region);

  return (
    <section aria-labelledby="screenshot-heading" className="flex min-w-0 flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[13px] leading-[18px]">
        <h2 id="screenshot-heading" className="font-semibold">What the agent built</h2>
        {check.images.length > 1 ? (
          <div role="group" aria-label="Screenshots" className="flex flex-wrap gap-1">
            {check.images.map((entry) => (
              <button key={entry.id} type="button" aria-pressed={entry.id === image.id} onClick={() => { setImageId(entry.id); setNatural(null); setFailed(false); }}
                className={`h-7 rounded-md px-2 text-xs ${entry.id === image.id ? "bg-[#f4f4f5] font-medium" : secondaryText}`}>{entry.label} · {entry.viewport.width} wide</button>
            ))}
          </div>
        ) : <span className={secondaryText}>{viewportLabel(image.viewport)}</span>}
      </div>
      <div className="flex justify-center rounded-[10px] bg-[#f4f4f5] p-4">
        {failed ? <p className={`py-16 text-[13px] ${secondaryText}`}>The screenshot could not be loaded.</p> : (
          <div className="relative inline-block max-w-full">
            <img
              key={image.id} src={image.url} alt={`${image.label}, ${viewportLabel(image.viewport)}`}
              className={`block max-w-full rounded-md border border-[#e5e5e5] bg-white ${image.viewport.width <= PHONE_MAX_WIDTH ? "max-h-[640px]" : ""}`}
              onLoad={(event) => setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
              onError={() => setFailed(true)}
            />
            {/* Regions are in image pixels, so markers use the image's natural size, not the viewport (screenshots may be 2×). */}
            {natural && markers.map(({ result, number }) => {
              const box = regionPercent(result.region!, natural);
              return (
                <div key={result.pointId} className="pointer-events-none absolute rounded-[4px] border-2 border-[#b91c1c]" style={{ left: `${box.left}%`, top: `${box.top}%`, width: `${box.width}%`, height: `${box.height}%` }}>
                  <button
                    type="button" aria-label={`Problem ${number}: ${result.pointText}`}
                    className="pointer-events-auto absolute -right-2.5 -top-2.5 flex h-[22px] w-[22px] items-center justify-center rounded-full bg-[#b91c1c] text-[11px] font-bold leading-[14px] text-white ring-2 ring-white"
                    onClick={() => onMarker(result.pointId)}
                  >{number}</button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Results
 * -------------------------------------------------------------------------------------------- */

function FixCard({ check, result, number, canAuthor }: { check: BlueprintCheck; result: BlueprintPointResult; number: number; canAuthor: boolean }) {
  return (
    <li id={`result-${result.pointId}`} tabIndex={-1} className="flex gap-3 rounded-lg border border-[#fecaca] bg-[#fffbfb] p-4 focus:outline-2 focus:outline-[#2563eb]">
      <span aria-hidden="true" className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full bg-[#b91c1c] text-[11px] font-bold leading-[14px] text-white">{number}</span>
      <div className="flex min-w-0 grow basis-0 flex-col gap-2.5">
        <h3 className="text-sm font-semibold leading-5"><span className="sr-only">Problem {number}: </span>{result.pointText}{!result.required && <span className={`ml-2 text-xs font-normal ${secondaryText}`}>Optional</span>}</h3>
        {result.now && <div className="flex flex-col gap-0.5"><span className={`text-xs font-medium leading-4 ${secondaryText}`}>Now</span><p className="text-[13px] leading-[19px] text-[#404040]">{result.now}</p></div>}
        {result.shouldBe && <div className="flex flex-col gap-0.5"><span className={`text-xs font-medium leading-4 ${secondaryText}`}>Should be</span><p className="text-[13px] leading-[19px] text-[#404040]">{result.shouldBe}</p></div>}
        <div className="flex flex-wrap gap-2 pt-1">
          <CopyButton variant="primary" label="Copy fix for the agent" text={fixInstructions(check, [result])} />
          <Link to={`${blueprintPath(check.blueprint.id)}#point-${result.pointId}`} className="inline-flex h-7 items-center rounded-md border border-[#e0e0e0] px-2.5 text-xs hover:bg-[#fafafa]">See in the blueprint</Link>
          {canAuthor && <Link to={`${blueprintPath(check.blueprint.id, "/draft")}?example=avoid&fromCheck=${encodeURIComponent(check.id)}`} className="inline-flex h-7 items-center rounded-md px-2.5 text-xs text-[#2563eb] hover:underline">Use as a “Not this” example</Link>}
        </div>
      </div>
    </li>
  );
}

/** One outcome group on the results side; `tone` colours its heading and `compact` tightens it for one-line rows. */
function ResultSection({ id, heading, tone, compact = false, children }: { id: string; heading: string; tone: string; compact?: boolean; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className={`flex flex-col ${compact ? "gap-1.5" : "gap-2.5"}`}>
      <h2 id={id} className={`${compact ? "pb-1 " : ""}text-[13px] font-semibold leading-[18px] ${tone}`}>{heading}</h2>
      {children}
    </section>
  );
}

/** Points that come back with a reason rather than a fix (couldn't tell, out of scope): the point, then why. */
function NoteList({ results, fallback, frame, marker, showOptional = false }: { results: BlueprintPointResult[]; fallback: string; frame: string; marker: ReactNode; showOptional?: boolean }) {
  const optional = (result: BlueprintPointResult) => showOptional && !result.required && <span className={`ml-2 text-xs font-normal ${secondaryText}`}>Optional</span>;
  return <ul className="flex flex-col gap-2.5">{results.map((result) => (
    <li key={result.pointId} className={`flex gap-3 rounded-lg border px-4 py-3.5 ${frame}`}>
      {marker}
      <div className="flex min-w-0 flex-col gap-1"><h3 className="text-sm font-semibold leading-5">{result.pointText}{optional(result)}</h3><p className="text-[13px] leading-[19px] text-[#404040]">{result.reason ?? fallback}</p></div>
    </li>
  ))}</ul>;
}

function ResultGroups({ check, failures, canAuthor }: { check: BlueprintCheck; failures: BlueprintPointResult[]; canAuthor: boolean }) {
  const unclear = check.results.filter((result) => result.outcome === "unverified");
  const scopedOut = check.results.filter((result) => result.outcome === "out-of-scope");
  const passing = check.results.filter((result) => result.outcome === "pass");
  return (
    <div className="flex min-w-0 grow basis-0 flex-col gap-7">
      {failures.length > 0 && (
        <ResultSection id="needs-fix" heading="Needs a fix" tone="text-[#b91c1c]">
          <ol className="flex flex-col gap-2.5">{failures.map((result, index) => <FixCard key={result.pointId} check={check} result={result} number={index + 1} canAuthor={canAuthor} />)}</ol>
        </ResultSection>
      )}
      {unclear.length > 0 && (
        <ResultSection id="couldnt-tell" heading="Couldn't tell" tone={secondaryText}>
          <NoteList results={unclear} fallback="Bugspray didn't get enough to decide this point." frame="border-[#e5e5e5]"
            marker={<span aria-hidden="true" className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border-[1.5px] border-dashed border-[#a3a3a3] text-[11px] font-bold text-[#6b6b6b]">?</span>} />
        </ResultSection>
      )}
      {scopedOut.length > 0 && (
        <ResultSection id="out-of-scope" heading="Out of scope" tone={secondaryText}>
          <NoteList results={scopedOut} fallback="This point doesn't apply at the widths the screen is built for." frame="border-dashed border-[#d4d4d4]" showOptional
            marker={<span aria-hidden="true" className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full bg-[#f4f4f5] text-[13px] font-bold text-[#6b6b6b]">–</span>} />
        </ResultSection>
      )}
      {passing.length > 0 && (
        <ResultSection id="passing" heading="Passing" tone="text-[#166534]" compact>
          <ul>{passing.map((result) => <li key={result.pointId} className="flex items-center gap-2.5 py-1.5 text-[13px] leading-[18px] text-[#404040]"><Check aria-hidden="true" className="h-4 w-4 shrink-0 text-[#166534]" />{result.pointText}</li>)}</ul>
        </ResultSection>
      )}
      {!check.results.length && <EmptyPanel heading="No results">This check has no checklist results.</EmptyPanel>}
    </div>
  );
}

function Summary({ check }: { check: BlueprintCheck }) {
  const { pass, fail, unverified, "out-of-scope": scopedOut } = check.counts;
  const total = pass + fail + unverified + scopedOut;
  // Out-of-scope points are listed only when a check has them, and never with the passes.
  const segments = [{ count: pass, color: "bg-[#166534]", label: `${pass} pass` }, { count: fail, color: "bg-[#b91c1c]", label: `${fail} ${fail === 1 ? "needs" : "need"} a fix` }, { count: unverified, color: "bg-[#d4d4d4]", label: `${unverified} couldn't tell` },
    ...(scopedOut ? [{ count: scopedOut, color: "bg-[#94a3b8]", label: `${scopedOut} out of scope` }] : [])];
  return (
    <div className="flex flex-wrap items-center gap-x-10 gap-y-4">
      <p className="flex shrink-0 items-baseline gap-2.5">
        <span className="text-[40px] font-bold leading-[44px] tracking-[-0.02em]">{pass} of {total}</span>
        <span className={`text-[15px] leading-5 ${secondaryText}`}>checklist points pass</span>
      </p>
      <div className="flex min-w-[240px] grow basis-0 flex-col gap-2.5">
        <div aria-hidden="true" className="flex h-2 gap-[3px]">
          {segments.filter((segment) => segment.count).map((segment) => <div key={segment.label} className={`rounded-sm ${segment.color}`} style={{ flexGrow: segment.count, flexBasis: 0 }} />)}
        </div>
        <ul className="flex flex-wrap gap-x-5 gap-y-1">
          {segments.map((segment) => <li key={segment.label} className="flex items-center gap-1.5 text-[13px] leading-[18px] text-[#404040]"><span aria-hidden="true" className={`h-2 w-2 rounded-sm ${segment.color}`} />{segment.label}</li>)}
          <li className={`text-[13px] leading-[18px] font-medium ${check.handoffReady ? "text-[#166534]" : "text-[#854d0e]"}`}>{check.handoffReady ? "Ready to hand off" : "Not ready to hand off"}</li>
        </ul>
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Earlier checks
 * -------------------------------------------------------------------------------------------- */

function EarlierChecks({ check }: { check: BlueprintCheck }) {
  const navigate = useNavigate();
  const [cursors, setCursors] = useState<Array<string | null>>([null]);
  const cursor = cursors.at(-1) ?? null;
  const page = useLoad((signal) => blueprintApi.checks(check.blueprint.id, { route: check.screen.route, limit: 20, cursor }, signal), [check.blueprint.id, check.screen.route, cursor]);
  if (page.error) return <LoadFailure title="Earlier checks could not be loaded." error={page.error} retry={page.retry} />;
  if (!page.data) return <LoadingBlock label="Loading checks" />;
  const items = page.data.items.filter((item) => !check.screen.repository || item.screen.repository === check.screen.repository);
  if (!items.length) return <EmptyPanel heading="No other checks">This is the only time this screen has been checked against the blueprint.</EmptyPanel>;
  return (
    <div className="flex flex-col gap-3">
      <ManagementTable caption={`Checks of ${check.screen.route}`} minWidth="620px" columns={[{ label: "Checked" }, { label: "Result", width: "170px" }, { label: "Points", width: "240px" }, { label: "Version", width: "110px" }, { label: "Open", width: "44px", hidden: true }]}>
        {items.map((item) => {
          const status = checkStatus(item), to = checkPath(item.blueprint.id, item.id), current = item.id === check.id;
          return (
            <tr key={item.id} data-muted={current || undefined} className="cursor-pointer hover:bg-[#fafafa]" onClick={() => navigate(to)}>
              <th scope="row" className="font-normal"><Link to={to} className="text-[13px] hover:underline" onClick={(event) => event.stopPropagation()}>{formatDateTime(item.createdAt)}</Link>{current && <span className={`ml-2 text-xs ${secondaryText}`}>(this check)</span>}</th>
              <td>
                <span className={`flex items-center gap-2 text-[13px] ${toneText[status.tone]}`}><span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${toneDot[status.tone]}`} />{status.label}</span>
                {(item.movedTo || item.returned) && <span className={`block pl-3.5 text-xs ${secondaryText}`}>{item.movedTo ? `Re-checked against ${item.movedTo.blueprint.name}` : "Sent back"}</span>}
              </td>
              <td className={`text-[13px] ${secondaryText}`}>{pointCounts(item.counts)}</td>
              <td className={`text-[13px] ${secondaryText}`}>v{item.revisionSequence}</td>
              <td><RowChevron /></td>
            </tr>
          );
        })}
      </ManagementTable>
      <Pager label="Earlier checks pages" summary={`${items.length} checks on this page`} first={cursors.length > 1 ? () => setCursors([null]) : undefined} next={page.data.nextCursor ? () => setCursors((list) => [...list, page.data!.nextCursor]) : undefined} />
    </div>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Page
 * -------------------------------------------------------------------------------------------- */

/** Records a note on the check that the agent reads from list_blueprint_checks before it hands off. */
function SendBackDialog({ check, onClose, onDone }: { check: BlueprintCheck; onClose: () => void; onDone: (check: BlueprintCheck) => void }) {
  const [note, setNote] = useState(() => check.returned?.note ?? sendBackNote(check));
  const submission = useSubmission("Couldn't send the check back.");
  const length = note.trim().length, tooLong = length > BLUEPRINT_RETURN_NOTE_MAX;
  async function submit() {
    if (!length || tooLong) return;
    const body = { note: note.trim() };
    const saved = await submission.submit(body, (requestId) => blueprintApi.returnCheck(check.id, { ...body, requestId }));
    if (saved) onDone(saved);
  }
  return (
    <ModalForm
      title="Send back to the agent"
      description={<>The agent reads this note before it hands off {check.screen.route}, when it lists the checks for its screen.{check.returned ? " It replaces the note sent earlier." : ""}</>}
      submission={submission}
      submitLabel="Send back"
      blocked={!length || tooLong}
      note={<CopyButton text={note} label="Copy" />}
      onClose={onClose}
      onSubmit={submit}
    >
      <FormText
        id="send-back-note" label="What should the agent do?" rows={10} value={note} onChange={setNote}
        error={tooLong ? `Keep the note to ${BLUEPRINT_RETURN_NOTE_MAX} characters. It's ${length} now.` : submission.fieldErrors.note?.join(" ")}
        help={`${length} of ${BLUEPRINT_RETURN_NOTE_MAX} characters. To paste it into an agent session yourself, use Copy.`}
      />
    </ModalForm>
  );
}

/** Re-grades this check's screenshots, wording and click-throughs against another blueprint, then opens the new check. */
function WrongBlueprintDialog({ check, onClose }: { check: BlueprintCheck; onClose: () => void }) {
  const navigate = useNavigate();
  const [target, setTarget] = useState("");
  const submission = useSubmission("Couldn't check the screen again.");
  const active = useLoad((signal) => blueprintApi.list({ status: "active" }, signal), []);
  const options = (active.data?.items ?? []).filter((item) => item.id !== check.blueprint.id)
    .map((item) => ({ value: item.id, label: item.parent ? `${item.parent.name}: ${item.name}` : item.name }));
  async function submit() {
    if (!target) return;
    const moved = await submission.submit({ target }, (requestId) => blueprintApi.recheck(check.id, { requestId, blueprintId: target }));
    if (!moved) return;
    // The page stays mounted across the route change, so close first or the dialog reopens on the new check.
    onClose();
    navigate(checkPath(moved.blueprint.id, moved.id));
  }
  return (
    <ModalForm
      title="Wrong blueprint?"
      description="Bugspray checks the same screenshots, wording and click-throughs against the blueprint you pick. This check then links to the new one."
      submission={submission}
      submitLabel="Check against it"
      blocked={!target}
      onClose={onClose}
      onSubmit={submit}
    >
      <FormSelect
        id="recheck-blueprint" label="Blueprint this screen should follow" value={target || "none"}
        error={submission.fieldErrors.blueprintId?.join(" ")}
        help={active.error ? `Blueprints could not be loaded. ${active.error}` : "Only published blueprints can be checked against."}
        options={[{ value: "none", label: active.data ? "Choose a blueprint" : "Loading blueprints…" }, ...options]}
        onChange={(value) => setTarget(value === "none" ? "" : value)}
      />
      <p className={`text-[13px] leading-[19px] ${secondaryText}`}>
        The agent picked “{check.blueprint.name}” by matching the screen against each blueprint's “Use this when…” sentence. To stop agents picking it for screens like {check.screen.route}, <Link to={blueprintPath(check.blueprint.id, "/draft")} className="text-[#2563eb] hover:underline">edit its “Use this when…”</Link>.
      </p>
    </ModalForm>
  );
}

export function BlueprintCheckPage({ canAuthor }: { canAuthor: boolean }) {
  const { blueprintId = "", checkId = "" } = useParams();
  const [tab, setTab] = useTabParam(["latest", "earlier"]);
  const [dialog, setDialog] = useState<"wrong" | "send-back" | null>(null);
  const check = useLoad((signal) => blueprintApi.check(checkId, signal), [checkId]);
  // A sent-back note answers with the updated check; show it without reading the check again.
  const [updated, setUpdated] = useState<BlueprintCheck | null>(null);
  const earlier = useLoad((signal) => check.data ? blueprintApi.checks(blueprintId, { route: check.data.screen.route, limit: 50 }, signal) : Promise.resolve(null), [blueprintId, check.data?.screen.route]);
  // useLoad keeps the previous check while the next loads; never show (or act on) another check's data.
  const data = updated?.id === checkId ? updated : check.data?.id === checkId ? check.data : undefined;
  const crumbs = blueprintCrumbs([{ label: data?.blueprint.name ?? "Blueprint", to: blueprintPath(blueprintId) }, { label: "Checks", to: `${blueprintPath(blueprintId)}?tab=screens` }, { label: data?.screen.route ?? "Check" }]);

  if (check.error) return <div className="flex flex-col gap-6 px-7 pt-9"><ShellHeader crumbs={crumbs} /><LoadFailure title="This check could not be loaded." error={check.error} retry={check.retry} /></div>;
  if (!data) return <div className="px-7 pt-9"><ShellHeader crumbs={crumbs} /><LoadingBlock label="Loading check" /></div>;

  const failures = data.results.filter((result) => result.outcome === "fail");
  const earlierCount = earlier.data ? earlier.data.items.filter((item) => item.id !== data.id && (!data.screen.repository || item.screen.repository === data.screen.repository)).length : null;
  const focusResult = (pointId: string) => {
    const element = document.getElementById(`result-${pointId}`);
    element?.scrollIntoView({ behavior: "smooth", block: "center" });
    element?.focus({ preventScroll: true });
  };
  const meta: ReactNode[] = [data.screen.repository?.split("/")[1] ?? data.screen.repository, data.source ? `${data.source.agent} · ${formatRelativeTime(data.createdAt)}` : formatRelativeTime(data.createdAt)].filter(Boolean);

  return (
    <div className="flex flex-col gap-5 px-7 pb-12 pt-8">
      <ShellHeader crumbs={crumbs} />
      <div className="flex flex-wrap items-start justify-between gap-x-10 gap-y-4">
        <div className="flex min-w-0 flex-col gap-2.5">
          <acorn-heading size="2xl"><h1 className="break-all tracking-[-0.02em]">{data.screen.route}</h1></acorn-heading>
          <p className={`flex flex-wrap items-center gap-2.5 text-sm leading-5 ${secondaryText}`}>
            Checked against
            <Link to={blueprintPath(data.blueprint.id)} className="inline-flex h-[26px] items-center gap-1.5 rounded-md border border-[#e0e0e0] px-2.5 text-[13px] font-medium text-[#171717] hover:bg-[#fafafa]"><PanelsTopLeft aria-hidden="true" className="h-3.5 w-3.5" />{data.blueprint.name}</Link>
            <span>· {meta.join(" · ")}</span>
          </p>
          {data.screen.file && <p className={`bugspray-next-mono text-xs ${secondaryText}`}>{data.screen.file}</p>}
        </div>
        {!data.movedTo && (
          <div className="flex shrink-0 flex-wrap gap-2 pt-1">
            {canAuthor && <AcornButton onClick={() => setDialog("wrong")}>Wrong blueprint?</AcornButton>}
            {/* A desktop-only check can be ready to hand off and still need sending back, when the screen is used on phones too. */}
            {canAuthor && (!data.handoffReady || data.widths === "desktop")
              ? <AcornButton variant="primary" onClick={() => setDialog("send-back")}>{data.returned ? "Send back again" : "Send back to the agent"}</AcornButton>
              : failures.length > 0 && <CopyButtonLarge text={fixInstructions(data, failures)} />}
          </div>
        )}
      </div>

      <UnderlineTabs label="Check views" value={tab} onChange={setTab}
        tabs={[{ value: "latest", label: "This check" }, { value: "earlier", label: "Earlier checks", count: earlierCount }]}>
        <div className="flex flex-col gap-7 pt-7">
          {tab === "earlier" ? <EarlierChecks check={data} /> : (
            <>
              {data.movedTo && (
                <Callout tone="neutral" title={`Re-checked against ${data.movedTo.blueprint.name}`} actions={<Link to={checkPath(data.movedTo.blueprint.id, data.movedTo.checkId)} className="whitespace-nowrap font-medium underline">Open the new check</Link>}>
                  <p>A reviewer decided this screen follows “{data.movedTo.blueprint.name}”, so Bugspray checked the same screenshots against it. This result no longer applies.</p>
                </Callout>
              )}
              {data.returned && (
                <Callout tone="neutral" title={`Sent back ${sinceText(data.returned.at)} by ${data.returned.by}`}>
                  <p className="whitespace-pre-wrap">{data.returned.note}</p>
                </Callout>
              )}
              {data.widths === "desktop" && (
                <Callout tone="neutral" title="Checked at desktop width only">
                  <p>The agent said this screen is built for desk use, so {scopedOutPoints(data)}. If people use it on a phone, send it back and ask for a check that includes phone size.</p>
                </Callout>
              )}
              {data.outdated && (
                <Callout tone="warning" title="Not checked against the latest version." actions={<Link to={blueprintPath(data.blueprint.id)} className="whitespace-nowrap font-medium underline">See the latest version</Link>}>
                  <p>This check used version {data.revisionSequence} of “{data.blueprint.name}”. The blueprint has changed since, so this result may no longer apply until an agent checks the screen again.</p>
                </Callout>
              )}
              <Summary check={data} />
              <div className="flex flex-col gap-10 min-[1100px]:flex-row">
                <div className="min-w-0 min-[1100px]:w-[600px] min-[1100px]:shrink-0">
                  <Screenshot check={data} failures={failures} onMarker={focusResult} />
                </div>
                {/* A moved check was graded on the wrong blueprint, so its failures aren't examples of this one's mistakes. */}
                <ResultGroups check={data} failures={failures} canAuthor={canAuthor && !data.movedTo} />
              </div>
              <p className={`text-xs ${secondaryText}`}>Checked {formatDateTime(data.createdAt)} against version {data.revisionSequence}.{data.source?.sessionId && <> Agent session <span className="bugspray-next-mono">{data.source.sessionId}</span>.</>}</p>
            </>
          )}
        </div>
      </UnderlineTabs>
      {dialog === "wrong" && <WrongBlueprintDialog check={data} onClose={() => setDialog(null)} />}
      {dialog === "send-back" && <SendBackDialog check={data} onClose={() => setDialog(null)} onDone={(saved) => { setUpdated(saved); setDialog(null); }} />}
    </div>
  );
}

/** "Bugspray didn't check its 2 phone-size points", or that none were affected. */
function scopedOutPoints(check: BlueprintCheck) {
  const count = check.results.filter(result => result.outcome === "out-of-scope" && result.method === "phone").length;
  return count ? `Bugspray didn't check its ${plural(count, "phone-size point", "phone-size points")}` : "phone-size points weren't checked (this blueprint has none)";
}

/** The header's primary action: every fix on this check as one message for the agent. */
function CopyButtonLarge({ text }: { text: string }) {
  const [status, copy] = useCopyStatus(2500);
  const copied = status === "copied";
  return (
    <>
      <AcornButton variant="primary" onClick={() => void copy(text)}>{copied ? "Copied" : "Copy all fixes for the agent"}</AcornButton>
      <span role="status" className="sr-only">{copied ? "All fixes copied to the clipboard." : ""}</span>
    </>
  );
}
