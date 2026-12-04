import { SpecError } from "./spec.js";

/**
 * Where the backups of the databases are kept: S3-compatible storage such as
 * DigitalOcean Spaces, outside the cluster. See postgres.ts.
 */

const VARS = {
  endpoint: "STARDUST_BACKUP_ENDPOINT",
  bucket: "STARDUST_BACKUP_BUCKET",
  accessKey: "STARDUST_BACKUP_ACCESS_KEY",
  secretKey: "STARDUST_BACKUP_SECRET_KEY",
  password: "STARDUST_BACKUP_PASSWORD",
} as const;

export type BackupConfig = Record<keyof typeof VARS, string>;

/** Undefined when backups are not configured at all; half a configuration is an error. */
export function backupConfig(env: Record<string, string | undefined> = process.env): BackupConfig | undefined {
  const entries = Object.entries(VARS).map(([key, name]) => [key, name, env[name]?.trim() ?? ""] as const);
  if (entries.every(([, , value]) => !value)) return undefined;
  const missing = entries.filter(([, , value]) => !value).map(([, name]) => name);
  if (missing.length) throw new SpecError(`Backups need all their variables; missing: ${missing.join(", ")}.`);
  const config = Object.fromEntries(entries.map(([key, , value]) => [key, value])) as BackupConfig;
  if (!/^[a-z0-9.-]+$/i.test(config.endpoint)) throw new SpecError(`${VARS.endpoint} is a host name such as nyc3.digitaloceanspaces.com, without https:// or the bucket.`);
  if (!/^[a-z0-9][a-z0-9.-]{1,62}$/.test(config.bucket)) throw new SpecError(`${VARS.bucket} is not a bucket name.`);
  if (config.password.length < 16) throw new SpecError(`${VARS.password} must have at least 16 characters.`);
  return config;
}
