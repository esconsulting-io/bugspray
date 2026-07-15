import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const HEADER = Buffer.from("BSPRAY1");
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function parseBackupKey(value: string) {
  const key = Buffer.from(value, "base64url");
  if (!/^[A-Za-z0-9_-]+$/.test(value) || key.byteLength !== 32) {
    throw new Error("BUGSPRAY_BACKUP_KEY must be a base64url-encoded 32-byte key.");
  }
  return key;
}

export function encryptBackupBytes(plaintext: Uint8Array, key: Uint8Array) {
  if (key.byteLength !== 32) throw new Error("The backup encryption key must contain 32 bytes.");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([HEADER, iv, cipher.getAuthTag(), ciphertext]);
}

export function decryptBackupBytes(encrypted: Uint8Array, key: Uint8Array) {
  if (key.byteLength !== 32) throw new Error("The backup encryption key must contain 32 bytes.");
  const bytes = Buffer.from(encrypted);
  const ciphertextOffset = HEADER.byteLength + IV_BYTES + TAG_BYTES;
  if (!bytes.subarray(0, HEADER.byteLength).equals(HEADER) || bytes.byteLength <= ciphertextOffset) {
    throw new Error("The backup is not a supported bugspray encrypted D1 export.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    bytes.subarray(HEADER.byteLength, HEADER.byteLength + IV_BYTES)
  );
  decipher.setAuthTag(bytes.subarray(HEADER.byteLength + IV_BYTES, ciphertextOffset));
  return Buffer.concat([decipher.update(bytes.subarray(ciphertextOffset)), decipher.final()]);
}
