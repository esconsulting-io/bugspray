import { importJWK, type JWK } from "jose";

export type BrokerSigningBindings = {
  BUGSPRAY_BROKER_PUBLIC_JWK: string;
  BUGSPRAY_BROKER_SIGNING_JWK: string;
};

export async function importBrokerSigningKeys(env: BrokerSigningBindings) {
  let privateJwk: JWK;
  let publicJwk: JWK;
  try {
    privateJwk = JSON.parse(env.BUGSPRAY_BROKER_SIGNING_JWK) as JWK;
    publicJwk = JSON.parse(env.BUGSPRAY_BROKER_PUBLIC_JWK) as JWK;
  } catch {
    throw new Error("Broker signing keys must be valid JSON Web Keys.");
  }
  if (
    privateJwk.kty !== "EC" || privateJwk.crv !== "P-256" || typeof privateJwk.d !== "string" ||
    publicJwk.kty !== "EC" || publicJwk.crv !== "P-256" || publicJwk.d ||
    privateJwk.x !== publicJwk.x || privateJwk.y !== publicJwk.y
  ) {
    throw new Error("Broker public and private signing keys do not match.");
  }
  const privateKey = await importJWK(privateJwk, "ES256");
  const publicKey = await importJWK(publicJwk, "ES256");
  if (!(privateKey instanceof CryptoKey) || !(publicKey instanceof CryptoKey)) {
    throw new Error("Broker signing keys must use ES256.");
  }
  return { privateKey, publicKey };
}
