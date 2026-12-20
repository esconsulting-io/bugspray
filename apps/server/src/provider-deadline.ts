export const PROVIDER_DEADLINE_MS = 15_000;

// Race the operation as well as signalling cancellation because some adapters ignore abort.
export async function withProviderDeadline<T>(operation: (signal: AbortSignal) => Promise<T>, timeoutError: () => Error) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timeoutError());
    }, PROVIDER_DEADLINE_MS);
  });
  try {
    return await Promise.race([operation(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
