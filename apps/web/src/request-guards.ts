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
