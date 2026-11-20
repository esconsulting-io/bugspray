import { checkMethodLabels, type BlueprintExample, type BlueprintHealth, type CheckMethod, type sketchTemplates } from "@shared/blueprints";
import { ArrowRight } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { editedSearchParams } from "../findings-query";
import { healthSummary, plural, toneDot, toneText } from "./blueprint-model";
import { AcornButton, Callout, secondaryText, type Crumb } from "./shared";

export const BLUEPRINTS_PATH = "/next/blueprints";
export const blueprintPath = (id: string, rest = "") => `${BLUEPRINTS_PATH}/${encodeURIComponent(id)}${rest}`;
export const checkPath = (blueprintId: string, checkId: string) => blueprintPath(blueprintId, `/checks/${encodeURIComponent(checkId)}`);
export const blueprintCrumbs = (extra: Crumb[] = []): Crumb[] => [{ label: "Catalog" }, { label: "Blueprints", to: BLUEPRINTS_PATH }, ...extra];

/** A page's tab, kept in the URL's `tab` parameter; the default (first) tab leaves the parameter out. */
export function useTabParam<T extends string>(tabs: readonly [T, ...T[]]) {
  const [params, setParams] = useSearchParams();
  const [fallback] = tabs;
  const current = params.get("tab");
  const tab = (tabs as readonly string[]).includes(current ?? "") ? current as T : fallback;
  const setTab = (value: string) => setParams((search) => editedSearchParams(search, (next) => { if (value === fallback) next.delete("tab"); else next.set("tab", value); }));
  return [tab, setTab] as const;
}

export type SketchTemplate = (typeof sketchTemplates)[number];

/* ----------------------------------------------------------------------------------------------
 * Sketches: the built-in wireframes for blueprints without a real screenshot
 * -------------------------------------------------------------------------------------------- */

const bar = (width: string, height: number, color: string, extra: CSSProperties = {}): CSSProperties => ({ width, height, borderRadius: 2, flexShrink: 0, background: color, ...extra });
const Bar = ({ w = "100%", h, c, style }: { w?: string; h: number; c: string; style?: CSSProperties }) => <div style={bar(w, h, c, style)} />;
/** A run of same-height bars, such as a paragraph of muted text lines. */
const Bars = ({ widths, h, c }: { widths: string[]; h: number; c: string }) => <>{widths.map((w, index) => <Bar key={index} w={w} h={h} c={c} />)}</>;
const ROW = "#f0f0f0", MUTED = "#e5e5e5", LINE = "#d4d4d4", TITLE = "#a3a3a3", INK = "#171717", OPEN = "#dbeafe";
const openRow: CSSProperties = { borderLeft: "2px solid #2563eb" };
/** A heading bar over muted text lines; `children` sit between them, such as a row of tabs. */
const TextBlock = ({ title, lines, children }: { title: string; lines: string[]; children?: ReactNode }) => (
  <><Bar w={title} h={8} c={TITLE} />{children}<Bars widths={lines} h={5} c={MUTED} /></>
);
/** A list's heading bar and four rows of height `h`, the second one open (selected) unless `open` is false. */
const ListRows = ({ heading, h, open = true }: { heading: string; h: number; open?: boolean }) => (
  <><Bar w={heading} h={6} c={LINE} />{[0, 1, 2, 3].map((row) => open && row === 1 ? <Bar key={row} h={h} c={OPEN} style={openRow} /> : <Bar key={row} h={h} c={ROW} />)}</>
);
const frame = "flex min-w-0 grow basis-0 overflow-hidden rounded-[4px] border border-[#e5e5e5] bg-white";

function SketchBody({ template }: { template: SketchTemplate }) {
  switch (template) {
    case "list-side-panel":
      return (
        <div className={frame}>
          <div className="flex w-[52%] flex-col gap-[6px] border-r border-[#e5e5e5] p-[10px]">
            <ListRows heading="60%" h={14} />
          </div>
          <div className="flex grow basis-0 flex-col gap-[6px] p-[10px]">
            <TextBlock title="70%" lines={["90%", "80%", "60%"]} />
          </div>
        </div>
      );
    case "list-inline":
      return (
        <div className={`${frame} flex-col gap-[6px] p-[10px]`}>
          <Bar w="30%" h={6} c={LINE} /><Bar h={14} c={ROW} />
          <div className="flex flex-col gap-[5px] rounded-[2px] px-[8px] py-[6px]" style={{ background: OPEN, ...openRow }}>
            <Bar w="40%" h={5} c="#93c5fd" /><Bar w="70%" h={5} c="#bfdbfe" /><Bar w="55%" h={5} c="#bfdbfe" />
          </div>
          <Bar h={14} c={ROW} />
        </div>
      );
    case "list-full-page":
      return (
        <div className="flex min-w-0 grow items-center gap-[10px]">
          <div className={`${frame} h-full flex-col gap-[6px] p-[10px]`}>
            <ListRows heading="40%" h={12} />
          </div>
          <ArrowRight aria-hidden="true" className="h-4 w-4 shrink-0 text-[#a3a3a3]" />
          <div className={`${frame} h-full flex-col gap-[6px] p-[10px]`}>
            <TextBlock title="70%" lines={["90%", "75%", "85%"]}>
              <div className="flex gap-[4px]"><Bar w="16px" h={4} c="#525252" /><Bar w="16px" h={4} c={MUTED} /><Bar w="16px" h={4} c={MUTED} /></div>
            </TextBlock>
          </div>
        </div>
      );
    case "list-popup":
      return (
        <div className={`${frame} relative flex-col gap-[6px] p-[10px]`}>
          <ListRows heading="30%" h={14} open={false} />
          <div className="absolute inset-0 bg-[#1717172e]" />
          <div className="absolute left-1/4 top-[20%] flex w-1/2 flex-col gap-[6px] rounded-[4px] bg-white p-[10px]">
            <Bar w="60%" h={6} c={TITLE} /><Bar h={10} c={ROW} style={{ border: "1px solid #e5e5e5" }} />
            <div className="flex justify-end"><Bar w="34px" h={10} c={INK} /></div>
          </div>
        </div>
      );
    case "settings":
      return (
        <div className={`${frame} flex-col gap-[10px] p-[10px]`}>
          <Bar w="36%" h={8} c={TITLE} />
          {[0, 1].map((section) => (
            <div key={section} className="flex flex-col gap-[10px]">
              {section === 1 && <Bar h={1} c={ROW} />}
              <div className="flex gap-[10px]">
                <div className="flex w-[36%] flex-col gap-[4px]"><Bar w="80%" h={5} c={TITLE} /><Bar w="95%" h={4} c={MUTED} /></div>
                <div className="flex grow basis-0 flex-col gap-[5px]">
                  <div className="h-[10px] rounded-[2px] border border-[#e5e5e5]" />
                  {section === 0 && <div className="h-[10px] rounded-[2px] border border-[#e5e5e5]" />}
                </div>
              </div>
            </div>
          ))}
        </div>
      );
    case "tabs":
      return (
        <div className={`${frame} flex-col gap-[8px] p-[10px]`}>
          <Bar w="40%" h={8} c={TITLE} />
          <div className="flex gap-[8px] border-b border-[#f0f0f0] pb-[4px]"><Bar w="26px" h={5} c={INK} /><Bar w="26px" h={5} c={LINE} /><Bar w="26px" h={5} c={LINE} /></div>
          <div className="flex gap-[6px]"><Bar h={24} c={ROW} /><Bar h={24} c={ROW} /><Bar h={24} c={ROW} /></div>
          <div className="grow rounded-[2px] bg-[#f0f0f0]" />
        </div>
      );
    case "side-menu":
      return (
        <div className={`${frame} gap-[10px] p-[10px]`}>
          <div className="flex w-[28%] flex-col gap-[6px]"><Bar w="80%" h={5} c={INK} /><Bar w="70%" h={5} c={LINE} /><Bar w="85%" h={5} c={LINE} /><Bar w="60%" h={5} c={LINE} /></div>
          <div className="flex grow basis-0 flex-col gap-[6px]"><TextBlock title="50%" lines={["95%", "85%"]} /><Bar h={30} c={ROW} /><Bar w="70%" h={5} c={MUTED} /></div>
        </div>
      );
    case "workspace-split":
      return (
        <div className={`${frame} gap-[8px] p-[10px]`}>
          <div className="flex grow basis-0 flex-col gap-[6px]"><Bar w="50%" h={6} c={TITLE} /><div className="h-[12px] rounded-[2px] border border-[#e5e5e5]" /><div className="h-[12px] rounded-[2px] border border-[#e5e5e5]" /><div className="h-[24px] rounded-[2px] border border-[#e5e5e5]" /></div>
          <div className="w-[2px] shrink-0 rounded bg-[#d4d4d4]" />
          <div className="flex grow basis-0 flex-col gap-[6px] rounded-[2px] bg-[#f4f4f5] p-[8px]"><Bar w="60%" h={6} c={TITLE} /><Bar w="90%" h={5} c={MUTED} /><Bar w="70%" h={5} c={MUTED} /></div>
        </div>
      );
    case "steps":
      return (
        <div className={`${frame} flex-col gap-[10px] p-[10px]`}>
          <div className="flex items-center gap-[4px]">
            <div className="h-[10px] w-[10px] shrink-0 rounded-full bg-[#171717]" /><div className="h-[2px] grow bg-[#d4d4d4]" />
            <div className="h-[10px] w-[10px] shrink-0 rounded-full bg-[#d4d4d4]" /><div className="h-[2px] grow bg-[#d4d4d4]" />
            <div className="h-[10px] w-[10px] shrink-0 rounded-full bg-[#d4d4d4]" />
          </div>
          <Bar w="45%" h={8} c={TITLE} />
          <div className="h-[12px] rounded-[2px] border border-[#e5e5e5]" /><div className="h-[12px] rounded-[2px] border border-[#e5e5e5]" />
          <div className="mt-auto flex justify-between"><Bar w="30px" h={10} c={ROW} /><Bar w="40px" h={10} c={INK} /></div>
        </div>
      );
    case "custom":
      return (
        <div className={`${frame} items-center justify-center border-dashed`}>
          <span className={`text-xs ${secondaryText}`}>Sketch</span>
        </div>
      );
  }
}

export const sketchLabels: Record<SketchTemplate, string> = {
  "list-side-panel": "List with side panel", "list-inline": "List with inline details", "list-full-page": "List that opens a full page", "list-popup": "List with a popup",
  settings: "Settings page", tabs: "Page with tabs", "side-menu": "Long page with a side menu", "workspace-split": "Split workspace", steps: "Steps", custom: "Blank sketch"
};

/** A wireframe of a template on the design's subtle ground; decorative unless given a label. */
export function BlueprintSketch({ template, height = 156, padding = 18, label }: { template: SketchTemplate; height?: number; padding?: number; label?: string }) {
  return (
    <div role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true} className="flex shrink-0 rounded-lg bg-[#f4f4f5]" style={{ height, padding }}>
      <SketchBody template={template} />
    </div>
  );
}

/** An example's picture: the uploaded screenshot, or its sketch. */
export function ExampleImage({ image, imageUrl, alt, height = 220 }: { image: BlueprintExample["image"]; imageUrl: string | null; alt: string; height?: number }) {
  if (image.type === "sketch" || !imageUrl) {
    return <BlueprintSketch template={image.type === "sketch" ? image.template : "custom"} height={height} padding={20} label={alt} />;
  }
  return (
    <div className="flex shrink-0 items-center justify-center overflow-hidden rounded-lg border border-[#e5e5e5] bg-white" style={{ height }}>
      <img src={imageUrl} alt={alt} className="h-full w-full object-cover object-left-top" />
    </div>
  );
}

/** A library card's cover: its first "Do this" example, or a blank sketch. */
export function BlueprintCover({ cover, assetUrl }: { cover: BlueprintExample["image"] | null; assetUrl: (assetId: string) => string }) {
  if (cover?.type === "asset") {
    return (
      <div className="flex h-[156px] shrink-0 rounded-lg bg-[#f4f4f5] p-[18px]" aria-hidden="true">
        <img src={assetUrl(cover.assetId)} alt="" className="h-full w-full rounded-[4px] border border-[#e5e5e5] bg-white object-cover object-left-top" />
      </div>
    );
  }
  return <BlueprintSketch template={cover?.type === "sketch" ? cover.template : "custom"} />;
}

/* ----------------------------------------------------------------------------------------------
 * Small pieces
 * -------------------------------------------------------------------------------------------- */

export function HealthLine({ health }: { health: BlueprintHealth }) {
  const { tone, label } = healthSummary(health);
  return (
    <p className="flex items-center gap-2 text-xs leading-4">
      <span className={secondaryText}>{plural(health.screens, "screen", "screens")}</span>
      <span aria-hidden="true" className="text-[#9e9e9e]">·</span>
      <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${toneDot[tone]}`} />
      <span className={toneText[tone]}>{label}</span>
    </p>
  );
}

/** The quiet grey chip naming how a checklist point is decided. */
export const MethodChip = ({ method }: { method: CheckMethod }) => (
  <span className="inline-flex h-[22px] shrink-0 items-center whitespace-nowrap rounded-lg bg-[#f4f4f5] px-2 text-xs leading-4 text-[#6b6b6b]">{checkMethodLabels[method]}</span>
);

export const KindTag = ({ children }: { children: ReactNode }) => (
  <span className="inline-flex h-[22px] items-center rounded-lg bg-[#f4f4f5] px-2 text-xs font-medium leading-4 text-[#6b6b6b]">{children}</span>
);

export type TabSpec = { value: string; label: string; count?: number | null };

/** Underlined text tabs (the design's tab row) on Acorn Tabs; only the selected panel renders its content. */
export function UnderlineTabs({ label, tabs, value, onChange, children, trailing }: {
  label: string; tabs: TabSpec[]; value: string; onChange: (value: string) => void; children: ReactNode; trailing?: ReactNode;
}) {
  return (
    <acorn-tabs label={label} controlled value={value} class="bugspray-blueprint-tabs" ontabs-change-request={(event: Event) => onChange((event as CustomEvent<{ value: string }>).detail.value)}>
      <div data-acorn-tabs-list>
        {tabs.map((tab) => (
          <button key={tab.value} type="button" data-acorn-tabs-tab={tab.value}>
            {tab.label}{tab.count != null && <span className="bugspray-blueprint-tab-count">{tab.count}</span>}
          </button>
        ))}
        {trailing ? <span className="bugspray-blueprint-tabs-trailing">{trailing}</span> : null}
      </div>
      <div data-acorn-tabs-panels>
        {tabs.map((tab) => <section key={tab.value} data-acorn-tabs-panel={tab.value}>{tab.value === value ? children : null}</section>)}
      </div>
    </acorn-tabs>
  );
}

export function LoadingBlock({ label }: { label: string }) {
  return <div role="status" className={`flex items-center gap-2 py-10 text-sm ${secondaryText}`}><acorn-loading-indicator></acorn-loading-indicator>{label}…</div>;
}

export function LoadFailure({ title, error, retry }: { title: string; error: string; retry: () => void }) {
  return <Callout tone="critical" title={title} actions={<AcornButton onClick={retry}>Retry</AcornButton>}><p>{error}</p></Callout>;
}

export function EmptyPanel({ heading, children, action }: { heading: string; children: ReactNode; action?: ReactNode }) {
  return (
    <acorn-empty-state variant="panel">
      <h2 slot="heading" className="text-sm font-medium">{heading}</h2>
      <p slot="description" className={`text-sm ${secondaryText}`}>{children}</p>
      {action ? <span slot="actions">{action}</span> : null}
    </acorn-empty-state>
  );
}

/** Section heading with an optional description and trailing action. */
export function SectionHeading({ id, title, description, action }: { id: string; title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
      <div className="flex flex-col gap-1">
        <h2 id={id} className="text-base font-semibold leading-5">{title}</h2>
        {description && <p className={`text-[13px] leading-[18px] ${secondaryText}`}>{description}</p>}
      </div>
      {action}
    </div>
  );
}

/** The design's green "Do this" / red "Not this" lead-in for an example. */
export function VerdictLabel({ verdict }: { verdict: BlueprintExample["verdict"] }) {
  const good = verdict === "do";
  return (
    <span className={`flex items-center gap-1.5 text-[13px] font-semibold leading-[18px] ${good ? "text-[#166534]" : "text-[#b91c1c]"}`}>
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" className="shrink-0">
        <circle cx="8" cy="8" r="7" fill={good ? "#166534" : "#b91c1c"} />
        {good ? <path d="M5 8.2l2 2 4-4.4" fill="none" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /> : <path d="M5.5 5.5l5 5M10.5 5.5l-5 5" fill="none" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />}
      </svg>
      {good ? "Do this" : "Not this"}
    </span>
  );
}

export const exampleFrame = (verdict: BlueprintExample["verdict"]) => verdict === "do" ? "border-[#bbf7d0] bg-[#f0fdf4]" : "border-[#fecaca] bg-[#fef2f2]";
