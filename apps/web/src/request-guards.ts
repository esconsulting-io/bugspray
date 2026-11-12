import { errorMessage } from "./api";

export function applyWhileActive(signal: AbortSignal, apply: () => void) {
  if (signal.aborted) return false;
  apply();
  return true;
}

export function createActionGate() {
  let active = false;
  return {
    start() {
      if (active) return false;
      active = true;
      return true;
    },
    finish() {
      active = false;
    },
    get active() {
      return active;
    }
  };
}

type LatestRequestState = { setLoading: (loading: boolean) => void; setError: (message: string) => void };

/** Runs a load whose result, failure and loading flag only apply while it is the newest load started on `counter`. */
export async function loadLatest<T>(counter: { current: number }, state: LatestRequestState, request: () => Promise<T>, apply: (result: T) => void) {
  const requestId = ++counter.current;
  state.setLoading(true);
  try {
    const result = await request();
    if (requestId === counter.current) apply(result);
  } catch (err) {
    if (requestId === counter.current) state.setError(errorMessage(err));
  } finally {
    if (requestId === counter.current) state.setLoading(false);
  }
}
