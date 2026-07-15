import assert from "node:assert/strict";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createCloudflareAccessVerifier } from "./cloudflare-access.js";

const issuer = "https://syncly.cloudflareaccess.com";
const audience = "bugspray-access-audience";
const { privateKey, publicKey } = await generateKeyPair("RS256");
const publicJwk = { ...await exportJWK(publicKey), alg: "RS256", kid: "self-check", use: "sig" };
const verifier = createCloudflareAccessVerifier(issuer, audience, createLocalJWKSet({ keys: [publicJwk] }));
const assertion = await new SignJWT({ email: "Owner@Example.com", name: "Tenant Owner" })
  .setProtectedHeader({ alg: "RS256", kid: "self-check" })
  .setIssuer(issuer)
  .setAudience(audience)
  .setSubject("access-user-1")
  .setIssuedAt()
  .setExpirationTime("5m")
  .sign(privateKey);

assert.deepEqual(await verifier(assertion), {
  id: "access-user-1",
  email: "owner@example.com",
  name: "Tenant Owner"
});
await assert.rejects(
  () => createCloudflareAccessVerifier(issuer, "wrong-audience", createLocalJWKSet({ keys: [publicJwk] }))(assertion),
  /aud/i
);

console.log("Cloudflare Access self-check passed");
