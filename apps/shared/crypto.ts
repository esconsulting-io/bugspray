export function base64Url(value: Uint8Array) {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function sha256Base64Url(value: BufferSource) {
  const digest = await crypto.subtle.digest("SHA-256", value);
  return base64Url(new Uint8Array(digest));
}

export function sha256TextBase64Url(value: string) {
  return sha256Base64Url(new TextEncoder().encode(value));
}
