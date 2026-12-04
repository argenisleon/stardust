import assert from "node:assert/strict";
import { test } from "node:test";
import { backupConfig } from "../src/backup.js";

const env = {
  STARDUST_BACKUP_ENDPOINT: "nyc3.digitaloceanspaces.com",
  STARDUST_BACKUP_BUCKET: "my-backups",
  STARDUST_BACKUP_ACCESS_KEY: "ACCESSKEY",
  STARDUST_BACKUP_SECRET_KEY: "SECRETKEY",
  STARDUST_BACKUP_PASSWORD: "a-long-enough-password",
};

test("backups are optional, but half a configuration is refused", () => {
  assert.equal(backupConfig({}), undefined);
  assert.equal(backupConfig(env)!.bucket, "my-backups");
  assert.throws(() => backupConfig({ ...env, STARDUST_BACKUP_SECRET_KEY: "" }), /missing: STARDUST_BACKUP_SECRET_KEY/);
  assert.throws(() => backupConfig({ ...env, STARDUST_BACKUP_ENDPOINT: "https://x.com" }), /without https/);
  assert.throws(() => backupConfig({ ...env, STARDUST_BACKUP_BUCKET: "No_Bucket" }), /bucket name/);
  assert.throws(() => backupConfig({ ...env, STARDUST_BACKUP_PASSWORD: "short" }), /at least 16/);
});
