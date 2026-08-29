type FormSubmitShortcutEvent = {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat: boolean;
  preventDefault: () => void;
  currentTarget: { form: { requestSubmit: () => void } | null };
};

type SubmissionLock = { current: boolean };

export async function runFormSubmissionOnce(lock: SubmissionLock, submit: () => Promise<void>) {
  if (lock.current) return;
  lock.current = true;
  try {
    await submit();
  } finally {
    lock.current = false;
  }
}

export function submitFormOnCommandOrControlEnter(event: FormSubmitShortcutEvent) {
  if (event.key !== "Enter" || (!event.ctrlKey && !event.metaKey) || event.shiftKey || event.altKey) return;

  event.preventDefault();
  if (!event.repeat) event.currentTarget.form?.requestSubmit();
}
