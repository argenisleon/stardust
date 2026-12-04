import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { SpecError } from "./spec.js";

/**
 * Secret variables of apps, kept encrypted in the repository next to the spec,
 * so the repository and one password recreate them in any cluster.
 *
 * Each value is encrypted on its own with AES-256-GCM, bound to its name, and
 * the names stay readable: a diff shows which variable changed, never its value.
 * The key comes from the password and a random salt of the file.
 */

export const PASSWORD_ENV = "STARDUST_SECRETS_PASSWORD";
const HEADER = "# stardust secrets v1";
const PREFIX = "enc:";
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Encrypted under this name, to tell a wrong password from a damaged value. */
const CHECK = "";

interface Parsed {
  salt: Buffer;
  check: string;
  values: Map<string, string>;
}

export function secretsPassword(env: Record<string, string | undefined> = process.env): string {
  const password = env[PASSWORD_ENV] ?? "";
  if (password.length < 16) throw new SpecError(`${PASSWORD_ENV} must hold the password of the secrets, of at least 16 characters.`);
  return password;
}

const keys = new Map<string, Buffer>();
/** Slow on purpose; once per file and password. */
function keyFor(password: string, salt: Buffer): Buffer {
  const id = createHash("sha256").update(password).update(salt).digest("hex");
  let key = keys.get(id);
  if (!key) {
    key = scryptSync(password, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    keys.set(id, key);
  }
  return key;
}

export function encryptValue(key: Buffer, name: string, value: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(name, "utf8"));
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([nonce, body, cipher.getAuthTag()]).toString("base64");
}

/** Undefined when the key or the name do not match what it was encrypted with. */
export function decryptValue(key: Buffer, name: string, token: string): string | undefined {
  if (!token.startsWith(PREFIX)) return undefined;
  const raw = Buffer.from(token.slice(PREFIX.length), "base64");
  if (raw.length < 28) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(name, "utf8"));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

export function parseSecrets(text: string, file = "the secrets file"): Parsed {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const header = /^# stardust secrets v1 salt=([A-Za-z0-9+/=]+) check=(enc:[A-Za-z0-9+/=]+)$/.exec(lines[0] ?? "");
  if (!header) throw new SpecError(`${file} is not a file of stardust secrets: its first line must be '${HEADER} salt=... check=...'.`);
  const values = new Map<string, string>();
  lines.slice(1).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(enc:[A-Za-z0-9+/=]+)$/.exec(line);
    if (!m) throw new SpecError(`Line ${i + 2} of ${file} is not NAME=enc:...; edit it with secrets-set and secrets-unset.`);
    if (values.has(m[1]!)) throw new SpecError(`${file} has ${m[1]} twice.`);
    values.set(m[1]!, m[2]!);
  });
  return { salt: Buffer.from(header[1]!, "base64"), check: header[2]!, values };
}

/** The names it holds, without the password. */
export const secretNames = (text: string, file?: string): string[] => [...parseSecrets(text, file).values.keys()].sort();

function openKey(parsed: Parsed, password: string, file: string): Buffer {
  const key = keyFor(password, parsed.salt);
  if (decryptValue(key, CHECK, parsed.check) === undefined) throw new SpecError(`${PASSWORD_ENV} does not open ${file}.`);
  return key;
}

export function decryptSecrets(text: string, password: string, file = "the secrets file"): Record<string, string> {
  const parsed = parseSecrets(text, file);
  const key = openKey(parsed, password, file);
  const out: Record<string, string> = {};
  for (const [name, token] of parsed.values) {
    const value = decryptValue(key, name, token);
    if (value === undefined) throw new SpecError(`The value of ${name} in ${file} is damaged, or was moved from another name.`);
    out[name] = value;
  }
  return out;
}

function format(salt: Buffer, check: string, values: Map<string, string>): string {
  return [
    `${HEADER} salt=${salt.toString("base64")} check=${check}`,
    "# Encrypted by stardust. Names are readable, values are not. Change it with secrets-set and secrets-unset.",
    ...[...values.keys()].sort().map((n) => `${n}=${values.get(n)}`),
    "",
  ].join("\n");
}

export interface Change {
  set?: Record<string, string>;
  unset?: string[];
}

/** The file with these changes; a new one when `text` is undefined. Values that do not change keep their encryption, so the diff only shows real changes. */
export function changeSecrets(text: string | undefined, password: string, change: Change, file = "the secrets file"): { text: string; added: string[]; changed: string[]; removed: string[] } {
  let parsed: Parsed;
  let key: Buffer;
  if (text === undefined) {
    const salt = randomBytes(16);
    key = keyFor(password, salt);
    parsed = { salt, check: encryptValue(key, CHECK, "stardust"), values: new Map() };
  } else {
    parsed = parseSecrets(text, file);
    key = openKey(parsed, password, file);
  }
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [name, value] of Object.entries(change.set ?? {})) {
    if (!NAME.test(name)) throw new SpecError(`'${name}' is not a variable name.`);
    const old = parsed.values.get(name);
    if (old !== undefined && decryptValue(key, name, old) === value) continue;
    (old === undefined ? added : changed).push(name);
    parsed.values.set(name, encryptValue(key, name, value));
  }
  for (const name of change.unset ?? []) {
    if (parsed.values.delete(name)) removed.push(name);
  }
  return { text: format(parsed.salt, parsed.check, parsed.values), added, changed, removed };
}

export async function readSecretsFile(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export async function updateSecretsFile(file: string, password: string, change: Change): Promise<string> {
  const before = await readSecretsFile(file);
  const result = changeSecrets(before, password, change, file);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, result.text);
  const parts = [
    result.added.length ? `added ${result.added.join(", ")}` : "",
    result.changed.length ? `changed ${result.changed.join(", ")}` : "",
    result.removed.length ? `removed ${result.removed.join(", ")}` : "",
  ].filter(Boolean);
  return `${before === undefined ? "Created" : "Updated"} ${file}: ${parts.join("; ") || "nothing changed"}.`;
}

/** Changes whenever the file changes, without revealing anything of the values. */
export const fileDigest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
