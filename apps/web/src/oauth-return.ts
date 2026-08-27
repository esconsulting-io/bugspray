export function oauthReturnPath(search: string) {
  const value = new URLSearchParams(search).get("oauth_return");
  if (!value) return null;
  const base = new URL("https://bugspray.invalid");
  let target: URL;
  try {
    target = new URL(value, base);
  } catch {
    return null;
  }
  if (target.origin !== base.origin || target.pathname !== "/oauth/authorize") return null;
  return `${target.pathname}${target.search}`;
}
