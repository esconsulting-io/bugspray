import { checkMethodLabels, type BlueprintChange, type BlueprintDetail, type ResolvedBlueprintContent } from "@shared/blueprints";
import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import { blueprintApi } from "./blueprint-api";
import { LIMITS, plural, pointNumber } from "./blueprint-model";
import { AcornButton, FormSelect, FormText, ModalForm, ModalTask, secondaryText, useLoad, useSubmission } from "./shared";

const changeKindLabels: Record<BlueprintChange["kind"], string> = { example: "Example", checklist: "Checklist", details: "Details", alternative: "Alternatives" };
const conflictMessage = "Someone else changed this blueprint since you opened it. Close this, reload the blueprint and try again.";
/** A conflict in these dialogs reads as one instruction: close, reload and try again. */
const withConflictMessage = (submission: ReturnType<typeof useSubmission>) => ({ ...submission, error: submission.conflict ? conflictMessage : submission.error });

/** E4: confirm publishing the draft, with what changes and which screens need checking again. */
export function PublishDialog({ detail, name, onClose, onDone }: { detail: BlueprintDetail; name: string; onClose: () => void; onDone: (detail: BlueprintDetail) => void }) {
  const [note, setNote] = useState("");
  const submission = useSubmission("Couldn't publish the blueprint.");
  const changes = detail.draft?.changes ?? [];
  const recheck = detail.draft?.screensToRecheck ?? 0;
  const firstPublish = !detail.published;
  const count = changes.length;

  async function submit() {
    const body = { expectedVersion: detail.version, ...(note.trim() ? { note: note.trim() } : {}) };
    const published = await submission.submit(body, (requestId) => blueprintApi.publish(detail.id, { ...body, requestId }));
    if (published) onDone(published);
  }

  return (
    <ModalForm
      title={`Publish “${name}”?`}
      description={firstPublish ? "Agents can pick it for new screens from their next check." : "Agents start using these changes on their next check."}
      submission={withConflictMessage(submission)}
      submitLabel={firstPublish ? "Publish blueprint" : `Publish ${plural(count, "change", "changes")}`}
      onClose={onClose}
      onSubmit={submit}
    >
      {changes.length > 0 && (
        <ul aria-label="Changes in this draft" className="flex flex-col rounded-lg bg-[#f4f4f5] px-3.5 py-1">
          {changes.map((change, index) => (
            <li key={index} className="flex items-center justify-between gap-3 border-b border-[#e5e5e5] py-2.5 text-[13px] leading-[18px] last:border-b-0">
              <span>{change.summary}</span><span className={`shrink-0 text-xs ${secondaryText}`}>{changeKindLabels[change.kind]}</span>
            </li>
          ))}
        </ul>
      )}
      {recheck > 0 && (
        <div role="note" className="flex gap-2.5 rounded-lg border border-[#fde68a] bg-[#fffbeb] p-3.5 text-[13px] leading-[19px] text-[#854d0e]">
          <TriangleAlert aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          <p>{plural(recheck, "screen was", "screens were")} last checked before these changes. {recheck === 1 ? "It'll" : "They'll"} show “Not checked against the latest version” until an agent checks {recheck === 1 ? "it" : "them"} again.</p>
        </div>
      )}
      <FormText id="publish-note" label="Note for the history (optional)" placeholder="e.g. Agents kept hiding the list behind the panel" value={note} maxLength={LIMITS.note} onChange={setNote} />
    </ModalForm>
  );
}

/**
 * Confirm throwing the draft away. A blueprint that was never published (a new one, or an agent's suggestion) has
 * nothing to fall back to, so it is archived instead: it leaves the library and agents, and can be restored.
 */
export function DiscardDialog({ detail, onClose, onDone }: { detail: BlueprintDetail; onClose: () => void; onDone: (detail: BlueprintDetail) => void }) {
  const suggestion = detail.status === "suggested";
  const submission = useSubmission(suggestion ? "Couldn't dismiss the suggestion." : "Couldn't discard the draft.");
  async function submit() {
    const body = { expectedVersion: detail.version };
    const result = await submission.submit(body, (requestId) => detail.published
      ? blueprintApi.discardDraft(detail.id, { ...body, requestId })
      : blueprintApi.archive(detail.id, { ...body, requestId }));
    if (result) onDone(result);
  }
  return (
    <ModalForm
      title={suggestion ? "Dismiss this suggestion?" : detail.published ? "Discard this draft?" : "Archive this draft?"}
      submission={withConflictMessage(submission)}
      submitLabel={suggestion ? "Dismiss suggestion" : detail.published ? "Discard draft" : "Archive draft"}
      submitVariant="destructive"
      onClose={onClose}
      onSubmit={submit}
    >
      <p className="text-sm leading-5 text-[#404040]">
        {suggestion ? "The suggestion moves to Archived, and agents never see it. You can restore it from there."
          : detail.published ? `Every change in this draft is deleted. Agents keep using the version published ${new Date(detail.published.publishedAt).toLocaleDateString()}.`
            : "This blueprint was never published, so it moves to Archived. You can restore it from there."}
      </p>
    </ModalForm>
  );
}

/** E4: confirm archiving, with what happens to screens and specific versions, and an optional redirect. */
export function ArchiveDialog({ detail, name, onClose, onDone }: { detail: BlueprintDetail; name: string; onClose: () => void; onDone: (detail: BlueprintDetail) => void }) {
  const [redirect, setRedirect] = useState("");
  const submission = useSubmission("Couldn't archive the blueprint.");
  const others = useLoad((signal) => blueprintApi.list({ status: "active" }, signal), []);
  const options = (others.data?.items ?? []).filter((item) => item.id !== detail.id && !detail.children.some((child) => child.id === item.id)).map((item) => ({ value: item.id, label: item.name }));
  const screens = detail.health.screens;

  async function submit() {
    const body = { expectedVersion: detail.version, ...(redirect ? { redirectTo: redirect } : {}) };
    const archived = await submission.submit(body, (requestId) => blueprintApi.archive(detail.id, { ...body, requestId }));
    if (archived) onDone(archived);
  }

  return (
    <ModalForm
      title={`Archive “${name}”?`}
      description="Agents will stop picking it for new screens."
      submission={withConflictMessage(submission)}
      submitLabel="Archive blueprint"
      submitVariant="destructive"
      onClose={onClose}
      onSubmit={submit}
    >
      <ul className="flex list-disc flex-col gap-2 pl-5 text-[13px] leading-[19px] text-[#404040]">
        <li>{screens ? `${plural(screens, "screen was", "screens were")} built with it. Their past checks stay readable, but they won't be checked against it again.` : "No screens have been checked against it yet."}</li>
        {detail.children.length > 0 && <li>{plural(detail.children.length, "specific version is", "specific versions are")} built on it ({detail.children.map((child) => `“${child.name}”`).join(", ")}). {detail.children.length === 1 ? "It" : "They"} will be archived too.</li>}
        {detail.draft && <li>The unpublished draft is kept with it.</li>}
        <li>You can restore it any time from the library's Archived view.</li>
      </ul>
      <FormSelect
        id="archive-redirect" label="Point agents somewhere else instead (optional)" value={redirect || "none"}
        help={others.error ? `Other blueprints could not be loaded. ${others.error}` : undefined}
        options={[{ value: "none", label: others.data ? "Don't point them anywhere" : "Loading blueprints…" }, ...options]}
        onChange={(value) => setRedirect(value === "none" ? "" : value)}
      />
    </ModalForm>
  );
}

/** What get_blueprint hands an agent once this draft is published, rendered from the draft itself. */
export function AgentPreviewDialog({ content, onClose }: { content: ResolvedBlueprintContent; onClose: () => void }) {
  return (
    <ModalTask title="Preview as an agent sees it" description="This is what an agent reads before it builds a screen, once you publish." size="wide" busy={false} onClose={onClose} footer={<AcornButton variant="primary" onClick={onClose}>Done</AcornButton>}>
      <article className="flex flex-col gap-4 rounded-lg border border-[#e5e5e5] bg-[#fafafa] p-4 text-[13px] leading-[19px]">
        <header className="flex flex-col gap-1">
          <h3 className="text-base font-semibold">{content.name}</h3>
          <p className="text-[#404040]">{content.useWhen}</p>
        </header>
        <section className="flex flex-col gap-1.5">
          <h4 className="font-semibold">Examples</h4>
          {content.examples.length ? (
            <ul className="flex flex-col gap-1">{content.examples.map((example) => <li key={example.id}><strong className={example.verdict === "do" ? "font-medium text-[#166534]" : "font-medium text-[#b91c1c]"}>{example.verdict === "do" ? "Do this" : "Not this"}:</strong> {example.caption} <span className={secondaryText}>({example.image.type === "asset" ? "screenshot" : "sketch"})</span></li>)}</ul>
          ) : <p className={secondaryText}>No examples.</p>}
        </section>
        <section className="flex flex-col gap-1.5">
          <h4 className="font-semibold">Checklist: it must pass these before handing off</h4>
          <ol className="flex flex-col gap-1">
            {content.checklist.map((point, index) => (
              <li key={point.id} className="flex gap-2">
                <span className={`bugspray-next-mono shrink-0 ${secondaryText}`}>{pointNumber(index)}</span>
                <span>{point.text} <span className={secondaryText}>· {checkMethodLabels[point.method]}{point.required ? "" : " · optional"}</span></span>
              </li>
            ))}
          </ol>
        </section>
        {content.alternatives.length > 0 && (
          <section className="flex flex-col gap-1.5">
            <h4 className="font-semibold">Pick a different blueprint when</h4>
            <ul className="flex flex-col gap-1">{content.alternatives.map((alternative, index) => <li key={index}>{alternative.when} → {alternative.blueprint?.name ?? "a blueprint that no longer exists"}</li>)}</ul>
          </section>
        )}
      </article>
    </ModalTask>
  );
}

/** Restoring an archived blueprint from its page or its draft: the Restore button and the error line shown under it. */
export function useRestoreBlueprint(detail: { data?: BlueprintDetail; retry: () => void }) {
  const submission = useSubmission("Couldn't restore the blueprint.");
  async function restore() {
    if (!detail.data) return;
    const body = { expectedVersion: detail.data.version };
    const restored = await submission.submit(body, (requestId) => blueprintApi.restore(detail.data!.id, { ...body, requestId }));
    if (restored) detail.retry();
  }
  return {
    button: <AcornButton loading={submission.busy} onClick={() => void restore()}>Restore</AcornButton>,
    error: submission.error ? <p className="text-red-700">{submission.conflict ? "Someone changed this blueprint. Reload the page and try again." : submission.error}</p> : null
  };
}
