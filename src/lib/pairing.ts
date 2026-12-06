/**
 * Phone sign-in encryption. The Deck makes a fresh AES-GCM key for each sign-in and puts it
 * in the QR code's URL fragment, which a phone reads with its camera and browsers never send
 * over the network. The sign-in page encrypts Apple's token with it before handing it to the
 * Deck over plain HTTP, so only this UI, which kept the key in memory, can read it. The
 * pairing code is the additional data: a sealed token opens only for the sign-in it was
 * made for, and any change to it fails. site/signin/signin.js holds the other half.
 */

const IV_BYTES = 12;
const TAG_BYTES = 16;

function toBase64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function subtle(): SubtleCrypto {
  if (!globalThis.crypto?.subtle) throw new Error("Steam's browser has no Web Crypto, so sign-in can't be secured");
  return globalThis.crypto.subtle;
}

/** A new 256-bit key for one sign-in, base64url-encoded for the QR code. */
export function newPairingKey(): string {
  subtle();
  return toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

/** Decrypts what the phone sent: base64url of a 12-byte IV followed by AES-GCM ciphertext. */
export async function openSealedToken(key: string, code: string, sealed: string): Promise<string> {
  const raw = fromBase64Url(sealed);
  if (raw.length <= IV_BYTES + TAG_BYTES) throw new Error("The phone sent an empty sign-in");
  const k = await subtle().importKey("raw", fromBase64Url(key), "AES-GCM", false, ["decrypt"]);
  const plain = await subtle().decrypt(
    { name: "AES-GCM", iv: raw.slice(0, IV_BYTES), additionalData: new TextEncoder().encode(code) },
    k,
    raw.slice(IV_BYTES),
  );
  const token = new TextDecoder().decode(plain).trim();
  if (!token) throw new Error("Apple didn't return a sign-in token");
  return token;
}
