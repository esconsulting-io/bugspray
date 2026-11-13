// GitHub's tree listing for the PR gate's routes-manifest preflight, for offline self-checks.
// With the manifest it is larger than a manifest blob read allows, so the preflight sees `invalid`,
// never fetches it, and must still analyse. Without it the repository looks like a Python service.
// Subtree ids no head commit in the self-checks uses.
const SRC = "ab01".repeat(10), ROUTER = "ab02".repeat(10);
export function routesManifestTree(pathname: string, repository: string, present = true): Response | null {
  const tree = new RegExp(`^/repos/${repository}/git/trees/([0-9a-f]{40})$`).exec(pathname);
  if (!tree) return null;
  const entry = (path: string, sha: string, size?: number) => ({ path, type: size === undefined ? "tree" : "blob", mode: size === undefined ? "040000" : "100644", sha, ...(size === undefined ? {} : { size }) });
  const trees: Record<string, unknown[]> = { [SRC]: [entry("router", ROUTER)], [ROUTER]: [entry("routes.ts", "ab03".repeat(10), 300 * 1024)] };
  return Response.json({ truncated: false, tree: trees[tree[1]] ?? (present ? [entry("src", SRC)] : [entry("pyproject.toml", "ab04".repeat(10), 10)]) });
}
