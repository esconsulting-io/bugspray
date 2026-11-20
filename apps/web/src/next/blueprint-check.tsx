import { PHONE_MAX_WIDTH, type BlueprintCheck, type BlueprintPointResult } from "@shared/blueprints";
import { Check, ChevronRight, PanelsTopLeft } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { editedSearchParams } from "../findings-query";
import { formatDateTime } from "../format";
import { blueprintApi } from "./blueprint-api";
import { BLUEPRINTS_PATH, EmptyPanel, LoadFailure, LoadingBlock, SampleDataTag, UnderlineTabs, blueprintCrumbs, blueprintPath, checkPath } from "./blueprint-common";
import { checkStatus, regionPercent, toneDot, toneText } from "./blueprint-model";
import { AcornButton, Callout, ManagementTable, ModalTask, Pager, ShellHeader, formatRelativeTime, secondaryText, useLoad } from "./shared";

const viewportLabel = (viewport: { width: number }) => `${viewport.width <= PHONE_MAX_WIDTH ? "Phone" : "Desktop"} · ${viewport.width} wide`;

/** Plain-text instructions an agent can act on, for "Copy fix for the agent". */
export function fixInstructions(check: Pick<BlueprintCheck, "blueprint" | "screen">, failures: BlueprintPointResult[]) {
  const lines = failures.map((result, index) => [`${index + 1}. ${result.pointText}`, result.now ? `   Now: ${result.now}` : null, result.shouldBe ? `   Should be: ${result.shouldBe}` : null].filter(Boolean).join("\n"));
  return `Bugspray checked ${check.screen.route} against the “${check.blueprint.name}” blueprint. Fix these, then check the screen again:\n\n${lines.join("\n\n")}`;
}

function CopyButton({ text, label, variant = "secondary" }: { text: string; label: string; variant?: "primary" | "secondary" }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
    window.setTimeout(() => setState("idle"), 2500);
  }
  return (
    <>
      <AcornButton variant={variant} size="xs" onClick={() => void copy()}>{state === "copied" ? "Copied" : label}</AcornButton>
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

function ResultGroups({ check, failures, canAuthor }: { check: BlueprintCheck; failures: BlueprintPointResult[]; canAuthor: boolean }) {
  const unclear = check.results.filter((result) => result.outcome === "unverified");
  const passing = check.results.filter((result) => result.outcome === "pass");
  return (
    <div className="flex min-w-0 grow basis-0 flex-col gap-7">
      {failures.length > 0 && (
        <section aria-labelledby="needs-fix" className="flex flex-col gap-2.5">
          <h2 id="needs-fix" className="text-[13px] font-semibold leading-[18px] text-[#b91c1c]">Needs a fix</h2>
          <ol className="flex flex-col gap-2.5">{failures.map((result, index) => <FixCard key={result.pointId} check={check} result={result} number={index + 1} canAuthor={canAuthor} />)}</ol>
        </section>
      )}
      {unclear.length > 0 && (
        <section aria-labelledby="couldnt-tell" className="flex flex-col gap-2.5">
          <h2 id="couldnt-tell" className={`text-[13px] font-semibold leading-[18px] ${secondaryText}`}>Couldn't tell</h2>
          <ul className="flex flex-col gap-2.5">
            {unclear.map((result) => (
              <li key={result.pointId} className="flex gap-3 rounded-lg border border-[#e5e5e5] px-4 py-3.5">
                <span aria-hidden="true" className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border-[1.5px] border-dashed border-[#a3a3a3] text-[11px] font-bold text-[#6b6b6b]">?</span>
                <div className="flex min-w-0 flex-col gap-1">
                  <h3 className="text-sm font-semibold leading-5">{result.pointText}</h3>
                  <p className="text-[13px] leading-[19px] text-[#404040]">{result.reason ?? "Bugspray didn't get enough to decide this point."}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {passing.length > 0 && (
        <section aria-labelledby="passing" className="flex flex-col gap-1.5">
          <h2 id="passing" className="pb-1 text-[13px] font-semibold leading-[18px] text-[#166534]">Passing</h2>
          <ul>{passing.map((result) => <li key={result.pointId} className="flex items-center gap-2.5 py-1.5 text-[13px] leading-[18px] text-[#404040]"><Check aria-hidden="true" className="h-4 w-4 shrink-0 text-[#166534]" />{result.pointText}</li>)}</ul>
        </section>
      )}
      {!check.results.length && <EmptyPanel heading="No results">This check has no checklist results.</EmptyPanel>}
    </div>
  );
}

function Summary({ check }: { check: BlueprintCheck }) {
  const { pass, fail, unverified } = check.counts;
  const total = pass + fail + unverified;
  const segments = [{ count: pass, color: "bg-[#166534]", label: `${pass} pass` }, { count: fail, color: "bg-[#b91c1c]", label: `${fail} ${fail === 1 ? "needs" : "need"} a fix` }, { count: unverified, color: "bg-[#d4d4d4]", label: `${unverified} couldn't tell` }];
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
      <ManagementTable caption={`Checks of ${check.screen.route}`} minWidth="560px" columns={[{ label: "Checked" }, { label: "Result", width: "170px" }, { label: "Points", width: "180px" }, { label: "Version", width: "110px" }, { label: "Open", width: "44px", hidden: true }]}>
        {items.map((item) => {
          const status = checkStatus(item), to = checkPath(item.blueprint.id, item.id), current = item.id === check.id;
          return (
            <tr key={item.id} data-muted={current || undefined} className="cursor-pointer hover:bg-[#fafafa]" onClick={() => navigate(to)}>
              <th scope="row" className="font-normal"><Link to={to} className="text-[13px] hover:underline" onClick={(event) => event.stopPropagation()}>{formatDateTime(item.createdAt)}</Link>{current && <span className={`ml-2 text-xs ${secondaryText}`}>(this check)</span>}</th>
              <td><span className={`flex items-center gap-2 text-[13px] ${toneText[status.tone]}`}><span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${toneDot[status.tone]}`} />{status.label}</span></td>
              <td className={`text-[13px] ${secondaryText}`}>{item.counts.pass} pass · {item.counts.fail} fail · {item.counts.unverified} unclear</td>
              <td className={`text-[13px] ${secondaryText}`}>v{item.revisionSequence}</td>
              <td><ChevronRight aria-hidden="true" className="ml-auto h-4 w-4 text-[#6b6b6b]" /></td>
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

function WrongBlueprintDialog({ check, onClose }: { check: BlueprintCheck; onClose: () => void }) {
  const navigate = useNavigate();
  return (
    <ModalTask title="Wrong blueprint?" busy={false} onClose={onClose} footer={<>
      <AcornButton onClick={() => navigate(BLUEPRINTS_PATH)}>Browse blueprints</AcornButton>
      <AcornButton variant="primary" onClick={() => navigate(blueprintPath(check.blueprint.id, "/draft"))}>Edit {check.blueprint.name}</AcornButton>
    </>}>
      <p className="text-sm leading-5 text-[#404040]">The agent picked “{check.blueprint.name}” by matching the screen against each blueprint's “Use this when…” sentence.</p>
      <ul className="list-disc pl-5 text-sm leading-5 text-[#404040]">
        <li>If another blueprint fits better, tell the agent which one and ask it to check the screen again.</li>
        <li>To stop agents picking this one for screens like {check.screen.route}, edit its “Use this when…” or add a “Pick a different blueprint when” line.</li>
      </ul>
    </ModalTask>
  );
}

export function BlueprintCheckPage({ canAuthor }: { canAuthor: boolean }) {
  const { blueprintId = "", checkId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "earlier" ? "earlier" : "latest";
  const [wrong, setWrong] = useState(false);
  const check = useLoad((signal) => blueprintApi.check(checkId, signal), [checkId]);
  const earlier = useLoad((signal) => check.data ? blueprintApi.checks(blueprintId, { route: check.data.screen.route, limit: 50 }, signal) : Promise.resolve(null), [blueprintId, check.data?.screen.route]);
  const data = check.data;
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
            <SampleDataTag />
          </p>
          {data.screen.file && <p className={`bugspray-next-mono text-xs ${secondaryText}`}>{data.screen.file}</p>}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2 pt-1">
          <AcornButton onClick={() => setWrong(true)}>Wrong blueprint?</AcornButton>
          {failures.length > 0 && <CopyButtonLarge text={fixInstructions(data, failures)} />}
        </div>
      </div>

      <UnderlineTabs label="Check views" value={tab} onChange={(value) => setParams((current) => editedSearchParams(current, (next) => { if (value === "earlier") next.set("tab", "earlier"); else next.delete("tab"); }))}
        tabs={[{ value: "latest", label: "This check" }, { value: "earlier", label: "Earlier checks", count: earlierCount }]}>
        <div className="flex flex-col gap-7 pt-7">
          {tab === "earlier" ? <EarlierChecks check={data} /> : (
            <>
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
                <ResultGroups check={data} failures={failures} canAuthor={canAuthor} />
              </div>
              <p className={`text-xs ${secondaryText}`}>Checked {formatDateTime(data.createdAt)} against version {data.revisionSequence}.{data.source?.sessionId && <> Agent session <span className="bugspray-next-mono">{data.source.sessionId}</span>.</>}</p>
            </>
          )}
        </div>
      </UnderlineTabs>
      {wrong && <WrongBlueprintDialog check={data} onClose={() => setWrong(false)} />}
    </div>
  );
}

/** The header's primary action: every fix on this check as one message for the agent. */
function CopyButtonLarge({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <AcornButton variant="primary" onClick={() => void navigator.clipboard.writeText(text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 2500); }, () => setCopied(false))}>{copied ? "Copied" : "Copy all fixes for the agent"}</AcornButton>
      <span role="status" className="sr-only">{copied ? "All fixes copied to the clipboard." : ""}</span>
    </>
  );
}
