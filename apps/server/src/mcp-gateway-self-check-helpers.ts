import { once } from "node:events";
import type express from "express";
import { exportJWK, generateKeyPair } from "jose";

export const privacyBrowserNavigationHeaders = {
  Origin: "null",
  "Sec-Fetch-Site": "same-origin",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-User": "?1"
};

export async function brokerSigningFixture() {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const publicJwkValue = { ...await exportJWK(publicKey), alg: "ES256", use: "sig" };
  return {
    privateKey,
    publicJwkValue,
    publicJwk: JSON.stringify(publicJwkValue),
    privateJwk: JSON.stringify({ ...await exportJWK(privateKey), alg: "ES256", use: "sig" })
  };
}

export async function listenSelfCheckApp(app: express.Express) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("The self-check server did not bind a TCP port.");
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}
