import { inflateRawSync } from "node:zlib";

export class ResponseReadLimitError extends RangeError {}

export async function boundedBytes(response: Response, limit: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("actions_body_missing");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) throw new ResponseReadLimitError("Response exceeds the read limit.");
      chunks.push(part.value);
    }
  } finally { await reader.cancel(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

// Only the single, bounded JSON file produced by our fixed workflow is admitted. Never extract
// files to disk, follow archive paths, trust declared sizes, or decompress an unbounded archive.
export function readActionsJsonZip(bytes: Uint8Array, filename: string, limit: number): string {
  const b = Buffer.from(bytes);
  if (b.length < 22 || b.length > limit + 65536) throw new Error("actions_archive_budget_exhausted");
  const end = b.length - 22;
  if (b.readUInt32LE(end) !== 0x06054b50 || b.readUInt16LE(end + 20) !== 0 ||
      b.readUInt16LE(end + 4) !== 0 || b.readUInt16LE(end + 6) !== 0 ||
      b.readUInt16LE(end + 8) !== 1 || b.readUInt16LE(end + 10) !== 1) throw new Error("actions_archive_not_single_file");
  const central = b.readUInt32LE(end + 16), centralSize = b.readUInt32LE(end + 12);
  if (central + centralSize !== end || centralSize < 46 || b.readUInt32LE(central) !== 0x02014b50) throw new Error("actions_archive_invalid_directory");
  const flags = b.readUInt16LE(central + 8), method = b.readUInt16LE(central + 10);
  const packed = b.readUInt32LE(central + 20), size = b.readUInt32LE(central + 24);
  const nameSize = b.readUInt16LE(central + 28), extraSize = b.readUInt16LE(central + 30), commentSize = b.readUInt16LE(central + 32);
  if (centralSize !== 46 + nameSize + extraSize + commentSize || b.readUInt16LE(central + 34) !== 0 ||
      (flags & ~0x0808) !== 0 || ![0, 8].includes(method) || size > limit || packed > limit + 32768 ||
      b.subarray(central + 46, central + 46 + nameSize).toString("utf8") !== filename ||
      (b.readUInt32LE(central + 38) >>> 16 & 0xf000) === 0xa000) throw new Error("actions_archive_entry_rejected");
  const local = b.readUInt32LE(central + 42);
  if (local + 30 > central || b.readUInt32LE(local) !== 0x04034b50 || b.readUInt16LE(local + 6) !== flags || b.readUInt16LE(local + 8) !== method) throw new Error("actions_archive_invalid_header");
  const localName = b.readUInt16LE(local + 26), localExtra = b.readUInt16LE(local + 28), start = local + 30 + localName + localExtra;
  if (localName !== nameSize || b.subarray(local + 30, local + 30 + localName).toString("utf8") !== filename || start + packed > central) throw new Error("actions_archive_invalid_entry");
  const data = b.subarray(start, start + packed);
  const decoded = method === 0 ? data : inflateRawSync(data, { maxOutputLength: limit });
  if (decoded.length !== size) throw new Error("actions_archive_size_mismatch");
  let crc = 0xffffffff;
  for (const byte of decoded) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
  if ((crc ^ 0xffffffff) >>> 0 !== b.readUInt32LE(central + 16)) throw new Error("actions_archive_crc_mismatch");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(decoded);
}
