/** Classic routes that have a new-view equivalent; everything else opens the new view's home. */
export function nextPathFor(classicPath: string) {
  if (classicPath.startsWith("/findings/")) return `/next${classicPath}`;
  if (classicPath === "/products" || classicPath === "/settings") return `/next${classicPath}`;
  return "/next";
}

export function classicPathFor(nextPath: string) {
  const path = nextPath.replace(/^\/next/, "");
  return path === "" ? "/" : path;
}
