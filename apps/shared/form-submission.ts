type HeaderReader = (name: string) => string | null | undefined;

export function isSameOriginFormSubmission(
  expectedOrigin: string,
  header: HeaderReader
) {
  const origin = header("origin");
  if (origin === expectedOrigin) return true;
  return origin === "null" &&
    header("sec-fetch-site") === "same-origin" &&
    header("sec-fetch-mode") === "navigate" &&
    header("sec-fetch-dest") === "document" &&
    header("sec-fetch-user") === "?1";
}
