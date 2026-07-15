import assert from "node:assert/strict";
import { decryptBackupBytes, encryptBackupBytes, parseBackupKey } from "./backup-crypto.js";

const key = parseBackupKey("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
const plaintext = Buffer.from("CREATE TABLE findings (id TEXT PRIMARY KEY);\n");
const encrypted = encryptBackupBytes(plaintext, key);
assert.notDeepEqual(encrypted, plaintext);
assert.deepEqual(decryptBackupBytes(encrypted, key), plaintext);

const tampered = Buffer.from(encrypted);
tampered[tampered.length - 1] ^= 1;
assert.throws(() => decryptBackupBytes(tampered, key));
assert.throws(() => parseBackupKey("too-short"), /32-byte key/);

console.log("backup crypto self-check passed");
