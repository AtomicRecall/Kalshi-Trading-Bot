import { createPrivateKey, sign, constants, type KeyObject } from "node:crypto";

/** Kalshi request signing. Supports both key types Kalshi issues (RSA-PSS/SHA-256 and Ed25519). */
export interface LoadedKey {
  key: KeyObject;
  type: "rsa" | "ed25519";
}

export function loadPrivateKey(pem: string): LoadedKey {
  // Pasted keys often arrive with literal "\n" sequences or stray whitespace.
  const text = pem.includes("\\n") ? pem.replace(/\\n/g, "\n") : pem;
  let key: KeyObject;
  try {
    key = createPrivateKey(text.trim());
  } catch {
    throw new Error("could not read the private key: paste the full PEM including the BEGIN/END lines");
  }
  const type = key.asymmetricKeyType;
  if (type !== "rsa" && type !== "ed25519") throw new Error(`unsupported key type "${type}" (Kalshi uses RSA or Ed25519)`);
  return { key, type };
}

export function signMessage(k: LoadedKey, message: string): string {
  const data = Buffer.from(message, "utf8");
  if (k.type === "ed25519") return sign(null, data, k.key).toString("base64");
  return sign("sha256", data, { key: k.key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }).toString("base64");
}

/**
 * Headers for one request. The signed string is timestamp(ms) + METHOD + path, where the path includes the
 * `/trade-api/v2` prefix and excludes the query string. The base URL is not signed.
 */
export function authHeaders(keyId: string, k: LoadedKey, method: string, pathWithPrefix: string, now = Date.now()): Record<string, string> {
  const path = pathWithPrefix.split("?")[0];
  const ts = String(now);
  return {
    "KALSHI-ACCESS-KEY": keyId,
    "KALSHI-ACCESS-TIMESTAMP": ts,
    "KALSHI-ACCESS-SIGNATURE": signMessage(k, ts + method.toUpperCase() + path),
  };
}
