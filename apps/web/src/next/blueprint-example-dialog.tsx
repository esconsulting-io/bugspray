import { sketchTemplates, type BlueprintCheck, type BlueprintExample, type ImageRegion, type ResolvedBlueprintContent } from "@shared/blueprints";
import { Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { errorMessage } from "../api";
import { blueprintApi, blueprintAssetUrl } from "./blueprint-api";
import { BlueprintSketch, sketchLabels, type SketchTemplate } from "./blueprint-common";
import { ASSET_TYPES, LIMITS, MAX_ASSET_BYTES, boxBetween, nudgeBox, pointNumber, toNaturalRegion } from "./blueprint-model";
import { FormCheckbox, FormSelect, FormText, ModalForm, formatRelativeTime, secondaryText } from "./shared";

export type ResolvedExample = ResolvedBlueprintContent["examples"][number];
type Source = "check" | "upload" | "sketch" | "current";
type FailedCheck = { check: BlueprintCheck; failure: BlueprintCheck["results"][number] | undefined };

/** How many failed checks the "From a recent check" tab reads in full; the list endpoint has no images (see contract gaps). */
const MAX_FAILED_CHECKS = 6;

/* ----------------------------------------------------------------------------------------------
 * Redaction: boxes are kept as image fractions (0–1) and baked into a new image on a canvas
 * -------------------------------------------------------------------------------------------- */

function loadImage(url: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("The image could not be read."));
    // Images served from another origin must allow CORS, or the canvas can't be read back to upload a copy.
    if (/^https?:/i.test(url) && new URL(url).origin !== window.location.origin) image.crossOrigin = "anonymous";
    image.src = url;
  });
}

const toBlob = (canvas: HTMLCanvasElement, type: string, quality?: number) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));

/**
 * Draws the image at its natural size, paints every box solid, and encodes the result. PNG first; a JPEG
 * fallback keeps large screenshots under the asset limit. The server only ever receives the baked copy.
 */
export async function bakeRedactedImage(url: string, boxes: ImageRegion[]) {
  const image = await loadImage(url);
  const natural = { width: image.naturalWidth, height: image.naturalHeight };
  const canvas = document.createElement("canvas");
  canvas.width = natural.width;
  canvas.height = natural.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This browser can't prepare the image.");
  context.drawImage(image, 0, 0);
  context.fillStyle = "#171717";
  boxes.forEach((box) => {
    const region = toNaturalRegion(box, { width: 1, height: 1 }, natural);
    context.fillRect(region.x, region.y, region.width, region.height);
  });
  for (const [type, quality] of [["image/png", undefined], ["image/jpeg", 0.9], ["image/jpeg", 0.75]] as const) {
    const blob = await toBlob(canvas, type, quality);
    if (blob && blob.size <= MAX_ASSET_BYTES) return blob;
  }
  throw new Error("The screenshot is too large to use, even compressed. Try a smaller screenshot.");
}

function Redactor({ imageUrl, boxes, onChange, alt }: { imageUrl: string; boxes: ImageRegion[]; onChange: (boxes: ImageRegion[]) => void; alt: string }) {
  const surface = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ start: { x: number; y: number }; box: ImageRegion } | null>(null);
  const point = (event: ReactPointerEvent) => {
    const rect = surface.current!.getBoundingClientRect();
    return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
  };
  const bounds = { width: 1, height: 1 };
  return (
    <div className="flex flex-col gap-2">
      <div
        ref={surface}
        className="relative cursor-crosshair touch-none select-none overflow-hidden rounded-md border border-[#e5e5e5]"
        onPointerDown={(event) => {
          if ((event.target as HTMLElement).closest("button")) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          const start = point(event);
          setDrag({ start, box: { x: start.x, y: start.y, width: 0, height: 0 } });
        }}
        onPointerMove={(event) => { if (drag) setDrag({ ...drag, box: boxBetween(drag.start, point(event), bounds) }); }}
        onPointerUp={() => {
          if (drag && drag.box.width > 0.01 && drag.box.height > 0.01) onChange([...boxes, drag.box]);
          setDrag(null);
        }}
      >
        <img src={imageUrl} alt={alt} draggable={false} className="block w-full" />
        {[...boxes, ...(drag ? [drag.box] : [])].map((box, index) => (
          <button
            key={index}
            type="button"
            tabIndex={index < boxes.length ? 0 : -1}
            aria-label={`Hidden area ${index + 1}. Arrow keys move it, Shift with arrow keys resizes it, Delete removes it.`}
            className="absolute bg-[#171717] outline-offset-1 focus-visible:outline-2 focus-visible:outline-[#2563eb]"
            style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.width * 100}%`, height: `${box.height * 100}%` }}
            onKeyDown={(event) => {
              if (index >= boxes.length) return;
              if (event.key === "Delete" || event.key === "Backspace") { event.preventDefault(); onChange(boxes.filter((_, position) => position !== index)); return; }
              if (!event.key.startsWith("Arrow")) return;
              event.preventDefault();
              onChange(boxes.map((entry, position) => position === index ? nudgeBox(entry, event.key, event.shiftKey) : entry));
            }}
          />
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`text-xs leading-4 ${secondaryText}`}>Drag across names, emails or anything private. The boxes are painted into the image before it's saved.</span>
        <acorn-button variant="secondary" size="xs"><button type="button" onClick={() => onChange([...boxes, { x: 0.4, y: 0.4, width: 0.2, height: 0.08 }])}><Plus aria-hidden="true" className="h-3 w-3" />Add a box</button></acorn-button>
      </div>
      {boxes.length > 0 && (
        <ul aria-label="Hidden areas" className="flex flex-wrap gap-2">
          {boxes.map((_, index) => (
            <li key={index} className="flex items-center gap-1 rounded-md bg-[#f4f4f5] py-0.5 pl-2 pr-0.5 text-xs">
              Hidden area {index + 1}
              <acorn-button variant="ghost" size="icon-sm"><button type="button" aria-label={`Remove hidden area ${index + 1}`} title="Remove" onClick={() => onChange(boxes.filter((__, position) => position !== index))}><Trash2 aria-hidden="true" className="h-3.5 w-3.5" /></button></acorn-button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Sources
 * -------------------------------------------------------------------------------------------- */

/** Recent failed checks, newest per screen; a check the person came from is fetched directly and listed first. */
function useFailedChecks(blueprintId: string, active: boolean, pinnedId?: string) {
  const [state, setState] = useState<{ items: FailedCheck[] | null; error: string }>({ items: null, error: "" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setState({ items: null, error: "" });
    void (async () => {
      try {
        // One tile per screen: its most recent failure.
        const seen = new Set<string>();
        const summaries = (await blueprintApi.failedChecks(blueprintId, 30, controller.signal))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .filter((summary) => { const key = `${summary.screen.repository ?? ""} ${summary.screen.route}`; if (seen.has(key)) return false; seen.add(key); return true; })
          .filter((summary) => summary.id !== pinnedId)
          .slice(0, pinnedId ? MAX_FAILED_CHECKS - 1 : MAX_FAILED_CHECKS);
        const full = await Promise.all([...(pinnedId ? [pinnedId] : []), ...summaries.map((summary) => summary.id)].map((id) => blueprintApi.check(id, controller.signal)));
        if (!controller.signal.aborted) setState({ items: full.map((check) => ({ check, failure: check.results.find((result) => result.outcome === "fail") })), error: "" });
      } catch (failure) {
        if (!controller.signal.aborted) setState({ items: null, error: errorMessage(failure) });
      }
    })();
    return () => controller.abort();
  }, [blueprintId, active, pinnedId, attempt]);
  return { ...state, retry: () => setAttempt((n) => n + 1) };
}

function CheckTile({ entry, selected, onSelect, name, checklist }: { entry: FailedCheck; selected: boolean; onSelect: () => void; name: string; checklist: ResolvedBlueprintContent["checklist"] }) {
  const image = entry.check.images.find((candidate) => candidate.id === entry.failure?.imageId) ?? entry.check.images[0];
  const pointIndex = checklist.findIndex((point) => point.id === entry.failure?.pointId);
  return (
    <label className={`flex min-w-0 cursor-pointer flex-col gap-2 rounded-lg p-2 ${selected ? "border-2 border-[#2563eb] bg-[#eff6ff] p-[7px]" : "border border-[#e0e0e0]"} has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[#2563eb]`}>
      <input type="radio" name={name} checked={selected} onChange={onSelect} className="sr-only" />
      <span className="flex h-24 overflow-hidden rounded border border-[#e5e5e5] bg-white">{image && <img src={image.url} alt="" className="h-full w-full object-cover object-left-top" />}</span>
      <span className="flex flex-col gap-px text-xs leading-4">
        <span className="bugspray-next-mono truncate">{entry.check.screen.route}</span>
        <span className="text-[#b91c1c]">Failed {pointIndex >= 0 ? `point ${pointNumber(pointIndex)}` : "a point"} · {formatRelativeTime(entry.check.createdAt)}</span>
      </span>
    </label>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Dialog
 * -------------------------------------------------------------------------------------------- */

export type ExampleDialogProps = {
  blueprintId: string;
  verdict: BlueprintExample["verdict"];
  checklist: ResolvedBlueprintContent["checklist"];
  /** The example being edited or replaced; its ID is kept so checklist links still point at it. */
  editing?: ResolvedExample;
  exampleId: string;
  initialCheckId?: string;
  onClose: () => void;
  onSave: (example: ResolvedExample) => void;
};

export function ExampleDialog({ blueprintId, verdict, checklist, editing, exampleId, initialCheckId, onClose, onSave }: ExampleDialogProps) {
  const name = useId();
  const [source, setSource] = useState<Source>(editing ? "current" : verdict === "avoid" ? "check" : "upload");
  const [checkId, setCheckId] = useState(initialCheckId ?? "");
  const [file, setFile] = useState<{ file: File; url: string } | null>(null);
  const [fileError, setFileError] = useState("");
  const [template, setTemplate] = useState<SketchTemplate>(editing?.image.type === "sketch" ? editing.image.template : "custom");
  const [caption, setCaption] = useState(editing?.caption ?? "");
  const [captionError, setCaptionError] = useState("");
  const [pointId, setPointId] = useState(editing?.pointId ?? "");
  const [hidePrivate, setHidePrivate] = useState(false);
  const [boxes, setBoxes] = useState<ImageRegion[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const failed = useFailedChecks(blueprintId, source === "check", initialCheckId);
  const chosen = failed.items?.find((entry) => entry.check.id === checkId);

  useEffect(() => () => { if (file) URL.revokeObjectURL(file.url); }, [file]);
  // A check picked from the list fills in the point it failed and what the agent built, so editing starts from real words.
  useEffect(() => {
    if (!chosen) return;
    if (verdict !== "avoid") return;
    if (chosen.failure && !pointId) setPointId(chosen.failure.pointId);
    if (chosen.failure?.now && !caption) setCaption(chosen.failure.now);
    // Only when the chosen check changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chosen?.check.id]);
  useEffect(() => { if (failed.items && !checkId && failed.items[0]) setCheckId(failed.items[0].check.id); }, [failed.items, checkId]);

  const currentAsset = editing?.image.type === "asset" ? editing.imageUrl ?? blueprintAssetUrl(editing.image.assetId) : null;
  const chosenImage = chosen ? chosen.check.images.find((image) => image.id === chosen.failure?.imageId) ?? chosen.check.images[0] : undefined;
  const previewUrl = source === "check" ? chosenImage?.url : source === "upload" ? file?.url : source === "current" ? currentAsset ?? undefined : undefined;
  const ready = source === "sketch" || source === "current" ? true : Boolean(previewUrl);

  function pickFile(next: File | null) {
    setFileError("");
    setBoxes([]);
    if (!next) { setFile(null); return; }
    if (!(ASSET_TYPES as readonly string[]).includes(next.type)) { setFileError("Use a PNG, JPEG or WebP screenshot."); return; }
    if (next.size > MAX_ASSET_BYTES) { setFileError("This screenshot is larger than 2 MB. Crop it or save it as JPEG."); return; }
    setFile({ file: next, url: URL.createObjectURL(next) });
  }

  async function submit() {
    if (!caption.trim()) { setCaptionError("Describe what agents should see in this example."); document.getElementById(`${name}-caption`)?.focus(); return; }
    if (caption.trim().length > LIMITS.sentence) { setCaptionError(`Keep this under ${LIMITS.sentence} characters.`); return; }
    if (!ready) { setError(source === "upload" ? "Choose a screenshot to upload." : "Choose a screen to use."); return; }
    setBusy(true);
    setError("");
    try {
      let image: BlueprintExample["image"];
      let imageUrl: string | null = null;
      if (source === "sketch") image = { type: "sketch", template };
      else if (source === "current" && editing && !(hidePrivate && boxes.length)) { image = editing.image; imageUrl = editing.imageUrl; }
      else {
        // A check's screenshot always becomes a new asset; an upload is sent as-is unless boxes were drawn on it.
        const blob = source === "upload" && file && !(hidePrivate && boxes.length) ? file.file : await bakeRedactedImage(previewUrl!, hidePrivate ? boxes : []);
        const { assetId } = await blueprintApi.uploadAsset(blob);
        image = { type: "asset", assetId };
        imageUrl = URL.createObjectURL(blob);
      }
      const fromCheckId = source === "check" ? checkId : source === "current" ? editing?.fromCheckId : undefined;
      onSave({ id: exampleId, verdict, caption: caption.trim(), image, imageUrl, ...(pointId ? { pointId } : {}), ...(fromCheckId ? { fromCheckId } : {}) });
    } catch (failure) {
      setError(`Couldn't add the example. ${errorMessage(failure)}`);
      setBusy(false);
    }
  }

  const verdictWord = verdict === "do" ? "“Do this”" : "“Not this”";
  const tabs: Array<{ value: Source; label: string }> = [
    ...(editing ? [{ value: "current" as const, label: "Keep this image" }] : []),
    { value: "check", label: "From a recent check" }, { value: "upload", label: "Upload a screenshot" }, { value: "sketch", label: "Draw a quick sketch" }
  ];

  return (
    <ModalForm
      title={editing ? `Edit the ${verdictWord} example` : `Add a ${verdictWord} example`}
      description={verdict === "avoid" ? "Show agents a mistake to avoid. Real screenshots teach better than sketches." : "Show agents what good looks like. Real screenshots teach better than sketches."}
      size="wide"
      submission={{ busy, error, conflict: false }}
      submitLabel={editing ? "Save example" : "Add example"}
      note="Added to your draft. Nothing changes for agents until you publish."
      onClose={onClose}
      onSubmit={() => void submit()}
    >
      <div className="bugspray-blueprint-example-dialog flex flex-col gap-4">
        <div role="radiogroup" aria-label="Where the picture comes from" className="flex flex-wrap gap-1.5">
          {tabs.map((tab) => (
            <label key={tab.value} className={`inline-flex h-[30px] cursor-pointer items-center rounded-md px-3 text-[13px] leading-4 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[#2563eb] ${source === tab.value ? "bg-[#171717] font-medium text-[#fafafa]" : "border border-[#e0e0e0]"}`}>
              <input type="radio" name={`${name}-source`} className="sr-only" checked={source === tab.value} onChange={() => { setSource(tab.value); setBoxes([]); }} />
              {tab.label}
            </label>
          ))}
        </div>

        {source === "check" && (
          <div className="flex flex-col gap-2.5">
            <p className={`text-xs leading-4 ${secondaryText}`}>Screens that failed a point on this blueprint in the last 30 days</p>
            {failed.error ? <p className="text-[13px] text-red-700">Recent checks could not be loaded. {failed.error} <button type="button" className="underline" onClick={failed.retry}>Retry</button></p>
              : !failed.items ? <div role="status" className={`flex items-center gap-2 text-[13px] ${secondaryText}`}><acorn-loading-indicator></acorn-loading-indicator>Loading recent checks…</div>
                : !failed.items.length ? <p className={`rounded-lg border border-dashed border-[#e0e0e0] p-4 text-[13px] ${secondaryText}`}>No screen has failed a point on this blueprint in the last 30 days. Upload a screenshot or draw a sketch instead.</p>
                  : (
                    <div role="radiogroup" aria-label="Failed checks" className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                      {failed.items.map((entry) => <CheckTile key={entry.check.id} name={`${name}-check`} entry={entry} checklist={checklist} selected={entry.check.id === checkId} onSelect={() => { setCheckId(entry.check.id); setBoxes([]); }} />)}
                    </div>
                  )}
          </div>
        )}

        {source === "upload" && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${name}-file`} className="text-sm font-medium leading-5">Screenshot</label>
            <input id={`${name}-file`} type="file" accept={ASSET_TYPES.join(",")} aria-describedby={`${name}-file-help`} className="text-[13px] file:mr-3 file:h-8 file:rounded-md file:border file:border-[#e0e0e0] file:bg-white file:px-3 file:text-[13px]" onChange={(event) => pickFile(event.target.files?.[0] ?? null)} />
            <p id={`${name}-file-help`} role={fileError ? "alert" : undefined} className={`text-xs leading-4 ${fileError ? "text-red-700" : secondaryText}`}>{fileError || "PNG, JPEG or WebP, up to 2 MB."}</p>
          </div>
        )}

        {source === "sketch" && (
          <fieldset className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            <legend className={`mb-2 text-xs leading-4 ${secondaryText}`}>Pick the sketch closest to the example</legend>
            {sketchTemplates.map((option) => (
              <label key={option} className={`flex cursor-pointer flex-col gap-1.5 rounded-lg p-2 ${template === option ? "border-2 border-[#2563eb] bg-[#eff6ff] p-[7px]" : "border border-[#e0e0e0]"} has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[#2563eb]`}>
                <input type="radio" name={`${name}-sketch`} className="sr-only" checked={template === option} onChange={() => setTemplate(option)} />
                <BlueprintSketch template={option} height={64} padding={6} />
                <span className="text-xs leading-4">{sketchLabels[option]}</span>
              </label>
            ))}
          </fieldset>
        )}

        {source === "current" && editing?.image.type === "sketch" && <BlueprintSketch template={editing.image.template} height={160} label={sketchLabels[editing.image.template]} />}

        {previewUrl && (hidePrivate
          ? <Redactor imageUrl={previewUrl} boxes={boxes} onChange={setBoxes} alt="The screenshot to use. Drag to hide private details." />
          : <img src={previewUrl} alt="The screenshot to use" className="max-h-[260px] w-full rounded-md border border-[#e5e5e5] object-contain object-left-top" />)}
      </div>

      <div className="bugspray-next-form-section">
        <FormText id={`${name}-caption`} label={verdict === "avoid" ? "What's wrong here? (agents read this)" : "What does this show? (agents read this)"} rows={2} value={caption} maxLength={LIMITS.sentence} error={captionError} onChange={(value) => { setCaption(value); setCaptionError(""); }} />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormSelect
            id={`${name}-point`} label={verdict === "avoid" ? "Which checklist point does it break?" : "Which checklist point does it show?"} value={pointId || "none"}
            options={[{ value: "none", label: "None in particular" }, ...checklist.map((point, index) => ({ value: point.id, label: `${pointNumber(index)} · ${point.text}` }))]}
            onChange={(value) => setPointId(value === "none" ? "" : value)}
          />
          {source !== "sketch" && (previewUrl || source === "current") && editing?.image.type !== "sketch" ? (
            <div className="bugspray-next-field">
              <span className="text-sm font-medium leading-5">Hide anything private?</span>
              <div className="flex min-h-9 items-center"><FormCheckbox label="Cover names, emails and other private details" checked={hidePrivate} onChange={(checked) => { setHidePrivate(checked); if (!checked) setBoxes([]); }} /></div>
            </div>
          ) : null}
        </div>
      </div>
    </ModalForm>
  );
}
