import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";

export function parseSecretsMasterKey(value: string): Buffer {
  const key = Buffer.from(value, "base64url");
  if (key.length !== 32) {
    throw new Error("Secrets master key must be a base64url-encoded 32-byte key");
  }
  return key;
}

export class SecretCipher {
  private readonly key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error("Secret encryption key must contain 32 bytes");
    this.key = key;
  }

  encrypt(value: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return [
      VERSION,
      nonce.toString("base64url"),
      cipher.getAuthTag().toString("base64url"),
      ciphertext.toString("base64url"),
    ].join(".");
  }

  decrypt(envelope: string): string {
    const [version, nonceValue, tagValue, ciphertextValue, extra] = envelope.split(".");
    if (version !== VERSION || !nonceValue || !tagValue || ciphertextValue === undefined || extra) {
      throw new Error("Stored secret envelope is invalid");
    }
    const nonce = Buffer.from(nonceValue, "base64url");
    const tag = Buffer.from(tagValue, "base64url");
    if (nonce.length !== 12 || tag.length !== 16)
      throw new Error("Stored secret envelope is invalid");
    const decipher = createDecipheriv("aes-256-gcm", this.key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertextValue, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  }
}
