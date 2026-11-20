/** Classic routes that have a new-view equivalent; everything else opens the new view's home. */
export function nextPathFor(classicPath: string) {
  if (classicPath.startsWith("/findings/") || classicPath.startsWith("/products")) return `/next${classicPath}`;
  if (classicPath === "/settings") return "/next/settings";
  if (classicPath === "/suite-inventory") return "/next/test-suites";
  return "/next";
}

export function classicPathFor(nextPath: string) {
  const path = nextPath.replace(/^\/next/, "");
  if (path === "/test-suites") return "/suite-inventory";
  // Design rules and blueprints exist only in the new view.
  if (path === "/rules" || path.startsWith("/rules/") || path === "/blueprints" || path.startsWith("/blueprints/")) return "/";
  return path === "" ? "/" : path;
}
