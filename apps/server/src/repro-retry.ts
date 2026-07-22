export const TRANSIENT_REPRO_RETRY_DELAY_SECONDS = 120;

export function isPlaywrightReadinessTimeout(error: string | null | undefined) {
  if (!error || !/(?:\bTimeout(?::)?|\bTimed out) \d+ms\b/i.test(error)) return false;
  return /(?:expect\((?:locator|page)\)|\bexpect\.poll\b|\blocator\.|\bLocator:|\bpage\.(?:goto|reload|waitFor(?:Function|LoadState|Response|Selector|URL)))/i
    .test(error);
}
