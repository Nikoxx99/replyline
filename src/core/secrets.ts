// Post-quantum encryption at rest for the secrets Replyline stores in the database
// (Chatwoot bot tokens, webhook secrets, tool headers).
//
// Scheme "pq1", hybrid, so a value stays safe as long as either half holds:
//   - ML-KEM-1024 (FIPS 203, the parameter set NSA's CNSA 2.0 requires) encapsulates a fresh secret
//     for every value, protecting it against quantum computers.
//   - X25519 with an ephemeral key adds a classical secret, so a future break of the lattice
//     problems behind ML-KEM would still not expose the data.
//   - Both shared secrets go through HKDF-SHA-512, bound to a digest of both ciphertexts and both public
//     keys and to the field name (an X-Wing-style combiner); the result keys AES-256-GCM.
// Everything comes from node:crypto (OpenSSL 3.5); there are no third-party crypto dependencies.
//
// Keys: REPLYLINE_SECRET_KEY holds the private key (64-byte ML-KEM seed + 32-byte X25519 key).
// A machine that only needs to save secrets can hold REPLYLINE_PUBLIC_KEY instead.
import {
  createHash, createPrivateKey, createPublicKey, createCipheriv, createDecipheriv, decapsulate, diffieHellman, encapsulate,
  generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual, type KeyObject,
} from "node:crypto";

const PREFIX = "pq1:", PRIVATE_PREFIX = "rlsk1_", PUBLIC_PREFIX = "rlpk1_";
const LABEL = Buffer.from("replyline/pq1 ML-KEM-1024+X25519 HKDF-SHA-512 AES-256-GCM");
const NO_KEY = "REPLYLINE_SECRET_KEY is not set. Generate one with `replyline secrets generate-key` and add it to your .env.";

export type PublicKeys = { mlkem: KeyObject; x25519: KeyObject; mlkemRaw: Buffer; x25519Raw: Buffer };
export type PrivateKeys = { mlkem: KeyObject; x25519: KeyObject; public: PublicKeys };

export const isEncrypted = (value: string | null | undefined) => typeof value === "string" && value.startsWith(PREFIX);
export const hasKey = () => Boolean(process.env.REPLYLINE_SECRET_KEY);
export const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const b64 = (b: Buffer) => b.toString("base64url");
const unb64 = (s: string) => Buffer.from(s, "base64url");
const x25519Public = (raw: Buffer) => createPublicKey({ key: { kty: "OKP", crv: "X25519", x: b64(raw) }, format: "jwk" });
const x25519Raw = (key: KeyObject) => unb64(key.export({ format: "jwk" }).x!);
const publicFrom = (mlkem: KeyObject, x25519: KeyObject): PublicKeys => ({
  mlkem, x25519, mlkemRaw: mlkem.export({ format: "der", type: "spki" }) as Buffer, x25519Raw: x25519Raw(x25519),
});

/** Generates a new private key, ready to paste into REPLYLINE_SECRET_KEY. */
export function generateKey(): string {
  const mlkem = generateKeyPairSync("ml-kem-1024").privateKey.export({ format: "raw-seed" }) as Buffer;
  const x = generateKeyPairSync("x25519").privateKey.export({ format: "jwk" });
  return PRIVATE_PREFIX + b64(Buffer.concat([mlkem, unb64(x.d!)]));
}

export function parsePrivateKey(raw: string): PrivateKeys {
  const v = raw.trim();
  const bytes = v.startsWith(PRIVATE_PREFIX) ? unb64(v.slice(PRIVATE_PREFIX.length)) : Buffer.alloc(0);
  if (bytes.length !== 96) throw new Error(`The secret key must look like ${PRIVATE_PREFIX}… (generate one with: replyline secrets generate-key).`);
  const mlkem = createPrivateKey({ key: bytes.subarray(0, 64), format: "raw-seed", asymmetricKeyType: "ml-kem-1024" });
  // PKCS#8 wrapper for a raw X25519 private key (RFC 8410).
  const x25519 = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), bytes.subarray(64)]), format: "der", type: "pkcs8",
  });
  return { mlkem, x25519, public: publicFrom(createPublicKey(mlkem), createPublicKey(x25519)) };
}

export function parsePublicKey(raw: string): PublicKeys {
  const v = raw.trim();
  if (!v.startsWith(PUBLIC_PREFIX)) throw new Error(`The public key must look like ${PUBLIC_PREFIX}… (print it with: replyline secrets public-key).`);
  const bytes = unb64(v.slice(PUBLIC_PREFIX.length));
  const mlkem = createPublicKey({ key: bytes.subarray(0, bytes.length - 32), format: "der", type: "spki" });
  if (mlkem.asymmetricKeyType !== "ml-kem-1024") throw new Error("The public key is not an ML-KEM-1024 key.");
  return publicFrom(mlkem, x25519Public(bytes.subarray(bytes.length - 32)));
}

export const formatPublicKey = (keys: PublicKeys) => PUBLIC_PREFIX + b64(Buffer.concat([keys.mlkemRaw, keys.x25519Raw]));

let cachedPrivate: { raw: string; keys: PrivateKeys } | undefined;
export function currentPrivateKey(): PrivateKeys {
  const raw = process.env.REPLYLINE_SECRET_KEY;
  if (!raw) throw new Error(NO_KEY);
  if (cachedPrivate?.raw !== raw) cachedPrivate = { raw, keys: parsePrivateKey(raw) };
  return cachedPrivate.keys;
}

/** Key used to encrypt: the private key's public half, or REPLYLINE_PUBLIC_KEY on encrypt-only machines. */
export function currentPublicKey(): PublicKeys {
  if (process.env.REPLYLINE_SECRET_KEY) return currentPrivateKey().public;
  if (process.env.REPLYLINE_PUBLIC_KEY) return parsePublicKey(process.env.REPLYLINE_PUBLIC_KEY);
  throw new Error(NO_KEY);
}

function deriveKey(ssMlkem: Buffer, ssX: Buffer, ctMlkem: Buffer, ephX: Buffer, recipient: PublicKeys, field: string): Buffer {
  // HKDF's info is capped at 1024 bytes, so the ciphertexts and public keys enter through their SHA-512 digest.
  const transcript = createHash("sha512").update(ctMlkem).update(ephX).update(recipient.mlkemRaw).update(recipient.x25519Raw).digest();
  const info = Buffer.concat([LABEL, Buffer.from([0]), Buffer.from(field), Buffer.from([0]), transcript]);
  return Buffer.from(hkdfSync("sha512", Buffer.concat([ssMlkem, ssX]), Buffer.alloc(0), info, 32));
}

export function encryptSecret(plain: string, field: string, recipient: PublicKeys = currentPublicKey()): string {
  const { sharedKey, ciphertext } = encapsulate(recipient.mlkem);
  const eph = generateKeyPairSync("x25519");
  const ssX = diffieHellman({ privateKey: eph.privateKey, publicKey: recipient.x25519 });
  const ephRaw = x25519Raw(eph.publicKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(sharedKey, ssX, ciphertext, ephRaw, recipient, field), iv);
  cipher.setAAD(Buffer.from(field));
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return PREFIX + [ciphertext, ephRaw, iv, cipher.getAuthTag(), data].map(b64).join(":");
}

// Pure decryption cache keyed by PrivateKeys object (automatic invalidation on key change) + (field, ciphertext).
// Capped per key (evicting the oldest insertion) so rotated tool headers or secrets cannot grow memory without limit.
const decryptCache = new WeakMap<PrivateKeys, Map<string, string>>();
const DECRYPT_CACHE_MAX = 1000;

/**
 * Decrypts a stored value. Values saved before encryption existed (plain text) come back as they are,
 * so an installation keeps working until `replyline db migrate` or `replyline secrets encrypt` encrypts them.
 */
export function decryptSecret(value: string, field: string, keys: PrivateKeys[] = [currentPrivateKey()]): string {
  if (!isEncrypted(value)) return value;
  const cacheKey = `${field}\0${value}`;
  for (const k of keys) {
    const hit = decryptCache.get(k)?.get(cacheKey);
    if (hit !== undefined) return hit;
  }
  const parts = value.slice(PREFIX.length).split(":").map(unb64);
  if (parts.length !== 5) throw new Error(`The stored value of ${field} is damaged.`);
  const [ct, ephRaw, iv, tag, data] = parts;
  for (const k of keys) {
    try {
      const ssMlkem = decapsulate(k.mlkem, ct);
      const ssX = diffieHellman({ privateKey: k.x25519, publicKey: x25519Public(ephRaw) });
      const decipher = createDecipheriv("aes-256-gcm", deriveKey(ssMlkem, ssX, ct, ephRaw, k.public, field), iv);
      decipher.setAAD(Buffer.from(field));
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
      let map = decryptCache.get(k);
      if (!map) decryptCache.set(k, (map = new Map()));
      if (map.size >= DECRYPT_CACHE_MAX) map.delete(map.keys().next().value!);
      map.set(cacheKey, plain);
      return plain;
    } catch { /* try next key */ }
  }
  throw new Error(`Could not decrypt ${field}: REPLYLINE_SECRET_KEY is not the key it was encrypted with.`);
}

export const decryptOptional = (value: string | null, field: string) => (value === null ? null : decryptSecret(value, field));

/**
 * For machines without the private key (encrypt-only, with REPLYLINE_PUBLIC_KEY): the secret fields of a row
 * throw a clear error when read, and are left out of spreads and JSON, so the rest of the row stays usable.
 */
export function sealed<T extends object>(obj: T, fields: Record<string, string>): T {
  for (const [prop, field] of Object.entries(fields)) {
    Object.defineProperty(obj, prop, {
      enumerable: false, configurable: true,
      get() { throw new Error(`${field} is encrypted: set REPLYLINE_SECRET_KEY to read it.`); },
    });
  }
  return obj;
}
