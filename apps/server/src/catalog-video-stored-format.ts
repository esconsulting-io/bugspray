import { Buffer } from "node:buffer";
import { CatalogError } from "./catalog-common.js";
import type { CatalogMultipartStorage } from "./catalog-video-transfer-storage.js";
export function assertCatalogVideoLabel(filename: string, mimeType: string) {
  if (!(mimeType === "video/mp4" && /\.mp4$/i.test(filename)) && !(mimeType === "video/webm" && /\.webm$/i.test(filename))) throw new CatalogError(415, "unsupported_media", "Supply an MP4 or WebM with matching filename and media type.");
}
// Inspect structural headers using bounded reads; never buffer a whole large recording.
export async function validateStoredCatalogVideo(storage: CatalogMultipartStorage, key: string, filename: string, mimeType: string, size: number) {
  assertCatalogVideoLabel(filename, mimeType);
  const read = async (offset: number, length: number) => {
    const bytes = Buffer.from(await storage.read(key, offset, Math.min(length, size - offset)));
    if (bytes.length !== Math.min(length, size - offset)) throw new CatalogError(409, "size_mismatch", "Stored video bytes do not match the declared size.");
    return bytes;
  };
  const prefix = await read(0, Math.min(size, 65536));
  let valid = false;
  if (mimeType === "video/webm") {
    valid = size >= 16 && prefix.subarray(0, 4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3])) && prefix.subarray(0,4096).includes(Buffer.from([0x42,0x82,0x84,0x77,0x65,0x62,0x6d])) && prefix.includes(Buffer.from([0x18,0x53,0x80,0x67])) && /V_VP8|V_VP9|V_AV1/.test(prefix.toString("latin1"));
  } else if (size >= 24 && prefix.toString("ascii",4,8) === "ftyp") {
    const ftyp = prefix.readUInt32BE(0);
    let videoTrack = false, media = false, boxes = 0;
    valid = ftyp >= 16 && ftyp <= size && /isom|iso[2-9]|mp4[12]|avc1|dash|M4V /.test(prefix.subarray(8,Math.min(ftyp,256)).toString("ascii"));
    async function scan(start: number, end: number, depth = 0): Promise<void> {
      for (let offset = start; valid && offset + 8 <= end;) {
        if (++boxes > 4096) { valid = false; break; }
        const header = await read(offset, Math.min(16, end - offset));
        let length = header.readUInt32BE(0), headerSize = 8;
        const kind = header.toString("ascii",4,8);
        if (length === 1) { if (header.length < 16) { valid = false; break; } length = Number(header.readBigUInt64BE(8)); headerSize = 16; }
        else if (!length) length = end - offset;
        if (!Number.isSafeInteger(length) || length < headerSize || length > end - offset) { valid = false; break; }
        if (depth === 0 && kind === "mdat" && length > headerSize) media = true;
        if (kind === "hdlr" && depth === 3 && length >= headerSize + 12) videoTrack ||= (await read(offset + headerSize + 8, 4)).toString("ascii") === "vide";
        if ((depth === 0 && kind === "moov") || (depth === 1 && kind === "trak") || (depth === 2 && kind === "mdia")) await scan(offset + headerSize, offset + length, depth + 1);
        offset += length;
      }
    }
    if (valid) await scan(ftyp,size);
    valid &&= videoTrack && media;
  }
  if (!valid) throw new CatalogError(415, "unsupported_media", "The completed recording is not a supported MP4/WebM video. Start a new upload with a valid file.");
}
