import { AsyncLocalStorage } from "node:async_hooks";

// Read sharing inside one evaluation pass of an automatic-PR provider. A pass verifies the same request many times
// (readiness, attestation, collection, report, publication), and each verification was a chain of serial broker
// reads. Inside a pass:
// - evidence reads (run listings, artifacts, ...) are read once and shared until a write, or a barrier
//   (`firstHand`: the verifications that dispatch a run or publish success), drops them;
// - head reads (main, the PR, ...) are shared only while in flight, so every verification still sees a merge,
//   a push or a policy edit. Concurrent identical reads share one request, which observes the same moment either
//   read would have.
// Writes always go straight through and drop shared evidence; the broker re-verifies on its own before each.
type PassStore = { evidence: Map<string, Promise<unknown>>; inFlight: Map<string, Promise<unknown>> };
export function createPassReads(kinds: { evidence: readonly string[]; head: readonly string[]; /** Neither shared nor a write. */ neutral: readonly string[] }) {
  const storage = new AsyncLocalStorage<PassStore>();
  const evidence = new Set(kinds.evidence), head = new Set(kinds.head), neutral = new Set(kinds.neutral);
  return {
    /** Runs one evaluation pass with its own shared reads. */
    pass: <T>(evaluate: () => Promise<T>) => storage.run({ evidence: new Map(), inFlight: new Map() }, evaluate),
    /** Drop shared evidence: what follows dispatches a run or publishes success, so it reads first-hand. */
    firstHand: () => { storage.getStore()?.evidence.clear(); },
    shared<O extends { kind: string }>(actions: (operation: O, signal: AbortSignal) => Promise<unknown>) {
      return (operation: O, signal: AbortSignal): Promise<unknown> => {
        const pass = storage.getStore(), memo = !pass ? undefined : evidence.has(operation.kind) ? pass.evidence : head.has(operation.kind) ? pass.inFlight : undefined;
        if (!memo) {
          // A write changes what the listings show (a dispatched run appears), so nothing read before it is reused.
          if (pass && !neutral.has(operation.kind)) pass.evidence.clear();
          return actions(operation, signal);
        }
        const key = JSON.stringify(operation), found = memo.get(key);
        if (found) return found;
        const read = actions(operation, signal);
        memo.set(key, read);
        // A failed read is never reused, and a head read is only shared while it is in flight.
        const forget = () => { if (memo.get(key) === read) memo.delete(key); };
        read.then(memo === pass!.inFlight ? forget : () => {}, forget);
        return read;
      };
    }
  };
}
