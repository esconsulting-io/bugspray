import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";

/** Advertise the installed SDK's versions so clients can negotiate without guessing from an HTTP error. */
export function unsupportedMcpProtocolError(version: string | null | undefined, body: unknown) {
  if (version == null || SUPPORTED_PROTOCOL_VERSIONS.includes(version)) return null;
  if (body instanceof ArrayBuffer) {
    try { body = JSON.parse(new TextDecoder().decode(body)); }
    catch { return null; } // Let the transport handle malformed JSON.
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const request = body as Record<string, unknown>;
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") return null;
  return {
    jsonrpc: "2.0",
    id: typeof request.id === "string" || typeof request.id === "number" ? request.id : null,
    error: {
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: [...SUPPORTED_PROTOCOL_VERSIONS], requested: version }
    }
  };
}
