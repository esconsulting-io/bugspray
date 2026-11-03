export type CatalogTransferPart = { partNumber: number; sizeBytes: number; etag: string };
export interface CatalogMultipartStorage {
  initialize(key: string, mimeType: string): Promise<string>;
  writePart(key: string, multipartId: string, partNumber: number, bytes: Uint8Array): Promise<string>;
  complete(key: string, multipartId: string, parts: CatalogTransferPart[]): Promise<void>;
  abort(key: string, multipartId: string | null): Promise<void>;
  cleanupParts(key: string, multipartId: string): Promise<void>;
  head(key: string): Promise<number | null>;
  read(key: string, offset: number, length: number): Promise<Uint8Array>;
}
