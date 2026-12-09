import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { losesMetrics } from "../src/apply-guards.js";
import { startupScript } from "../src/witness/boot.js";
import { compileWitness, witnessCost } from "../src/witness/compile.js";
import { parseWitness } from "../src/witness/spec.js";
import { telemetryFiles } from "../src/witness/telemetry.js";
import { tempDir } from "./tmp.js";

type Obj = Record<string, any>;

const witness = (provider: string, region: string, extra = "") => parseWitness(`witness:\n  name: w\n  provider: ${provider}\n  region: ${region}\n  ${extra}\n`);
const setupOf = (provider: string, region: string, extra = "telemetry: {}") =>
  telemetryFiles(witness(provider, region, extra)).find(([p]) => p === "/opt/stardust-witness/telemetry-setup.sh")![1];

test("witness spec: Google Cloud in the regions of the catalog, and the volume no smaller than the region allows", () => {
  assert.equal(witness("gcp", "us-east1").provider, "gcp");
  assert.throws(() => witness("gcp", "asia-east9"), /witness.region: on Google Cloud, one of us-central1/);
  // Vultr has NVMe in ewr; in mia, only HDD of 40 GiB or more.
  assert.equal(witness("vultr", "ewr", "telemetry: { disk: 10 }").telemetry?.disk, 10);
  assert.throws(() => witness("vultr", "mia", "telemetry: { disk: 20 }"), /witness.telemetry.disk: at least 40 GiB in vultr mia/);
  assert.equal(witness("vultr", "mia", "telemetry: { disk: 40 }").telemetry?.disk, 40);
  assert.equal(witness("gcp", "us-central1", "telemetry: {}").telemetry?.disk, 20);
});

test("compileWitness on Vultr with telemetry: a volume attached live to a bigger instance, NVMe where there is", () => {
  const tf = compileWitness(witness("vultr", "ewr", "telemetry: { disk: 30 }")) as Obj;
  assert.equal(tf.resource.vultr_instance.this.plan, "vc2-1c-2gb");
  // Vultr would change the user data in place, without booting again: a change of it replaces the machine.
  assert.deepEqual(tf.resource.vultr_instance.this.lifecycle, { replace_triggered_by: ["terraform_data.boot"] });
  assert.equal(tf.resource.terraform_data.boot.input, tf.resource.vultr_instance.this.user_data);
  const volume = tf.resource.vultr_block_storage.telemetry;
  assert.deepEqual(
    [volume.label, volume.size_gb, volume.block_type, volume.attached_to_instance, volume.live],
    ["stardust-telemetry-w", 30, "high_perf", "${vultr_instance.this.id}", true],
  );
  // The instance does not point to the volume: the volume points to it, so a new instance gets it.
  assert.doesNotMatch(JSON.stringify(tf.resource.vultr_instance.this), /block_storage/);
  assert.equal((compileWitness(witness("vultr", "mia", "telemetry: { disk: 40 }")) as Obj).resource.vultr_block_storage.telemetry.block_type, "storage_opt");
  assert.equal((compileWitness(witness("vultr", "ewr")) as Obj).resource.vultr_block_storage, undefined);
});

test("compileWitness on Google Cloud: its own network, a static address, only its ports open, and a startup script", () => {
  const w = witness("gcp", "us-east1", "dns: { zone: apps.example.com, nameserver: ns1.example.org }");
  const tf = compileWitness(w) as Obj;
  const r = tf.resource;
  assert.deepEqual(tf.terraform.required_providers.google, { source: "hashicorp/google", version: "~> 8.12" });
  // us-east1 has no zone a (catalog.ts gcpZone).
  assert.deepEqual(tf.provider.google, { region: "us-east1", zone: "us-east1-b" });
  assert.equal(r.google_compute_network.this.auto_create_subnetworks, false);
  assert.equal(r.google_compute_subnetwork.this.network, "${google_compute_network.this.id}");
  assert.deepEqual(r.google_compute_address.this, { name: "stardust-witness-w", region: "us-east1" });
  assert.deepEqual(Object.keys(r.google_compute_firewall).sort(), ["dns_tcp", "dns_udp", "https"]);
  for (const f of Object.values(r.google_compute_firewall) as Obj[]) {
    assert.equal(f.network, "${google_compute_network.this.id}");
    assert.equal(f.direction, "INGRESS");
  }
  assert.deepEqual(r.google_compute_firewall.dns_udp.allow, [{ protocol: "udp", ports: ["53"] }]);
  assert.equal(r.google_compute_firewall.https.name, "stardust-witness-w-https");
  const vm = r.google_compute_instance.this;
  assert.equal(vm.machine_type, "e2-small");
  assert.equal(vm.zone, "us-east1-b");
  assert.equal(vm.boot_disk[0].initialize_params[0].image, "debian-cloud/debian-13");
  assert.deepEqual(vm.network_interface, [{ subnetwork: "${google_compute_subnetwork.this.id}", access_config: [{ nat_ip: "${google_compute_address.this.address}" }] }]);
  assert.equal(vm.metadata_startup_script, startupScript(w));
  assert.equal(vm.attached_disk, undefined);
  assert.equal(vm.service_account, undefined, "no service account: the witness calls no Google API");
  assert.equal(r.google_compute_disk, undefined);
  assert.equal(tf.output.url.value, "https://${google_compute_address.this.address}");
  assert.deepEqual(r.tls_self_signed_cert.this.ip_addresses, ["${google_compute_address.this.address}"]);
});

test("compileWitness on Google Cloud with telemetry: a disk of its own, attached by name", () => {
  const tf = compileWitness(witness("gcp", "us-central1", "telemetry: { disk: 25 }")) as Obj;
  const disk = tf.resource.google_compute_disk.telemetry;
  assert.deepEqual([disk.name, disk.size, disk.type, disk.zone], ["stardust-telemetry-w", 25, "pd-balanced", "us-central1-a"]);
  const vm = tf.resource.google_compute_instance.this;
  assert.equal(vm.machine_type, "e2-medium");
  assert.deepEqual(vm.attached_disk, [{ source: "${google_compute_disk.telemetry.self_link}", device_name: "stardust-telemetry" }]);
  assert.match(setupOf("gcp", "us-central1"), /^DEVICE=\/dev\/disk\/by-id\/google-stardust-telemetry$/m);
});

test("startupScript: the boot of cloud-init as a script that runs once, in a unit of its own, with its secrets from OpenTofu", () => {
  const w = witness("gcp", "us-central1", "telemetry: {}");
  const s = startupScript(w);
  assert.ok(s.startsWith("#!/bin/sh\n"));
  assert.match(s, /^\[ -e \/var\/lib\/stardust-witness-boot\.done \] && exit 0$/m);
  assert.match(s, /^systemd-run --unit=stardust-witness-boot --collect sh \/opt\/stardust-witness\/boot\.sh$/m);
  assert.match(s, /^base64 -d > \/etc\/stardust-witness\/env <<'STARDUST_FILE'\n\$\{base64encode\(var\.settings\)\}\nSTARDUST_FILE\nchmod 0600 \/etc\/stardust-witness\/env$/m);
  assert.match(s, /^apt-get install -y curl unzip unattended-upgrades$/m);
  assert.match(s, /^sh \/opt\/stardust-witness\/telemetry-setup\.sh$/m);
  assert.match(s, /^systemctl enable --now stardust-witness$/m);
  // The files are written before the packages, and the mark is left last.
  assert.ok(s.includes("base64 -d | gunzip > /opt/stardust-witness/server.js") && s.indexOf("base64 -d | gunzip > /opt/stardust-witness/server.js") < s.indexOf("apt-get update"));
  assert.ok(s.indexOf("touch /var/lib/stardust-witness-boot.done") > s.indexOf("systemctl enable --now stardust-witness"));
  // OpenTofu reads ${...} as its own: only the three secrets it fills may appear.
  assert.deepEqual([...new Set(s.match(/\$\{[^}]*\}/g))].sort(), [
    "${base64encode(tls_private_key.this.private_key_pem)}", "${base64encode(tls_self_signed_cert.this.cert_pem)}", "${base64encode(var.settings)}",
  ]);
  assert.doesNotMatch(s, /%\{/);
});

test("telemetry setup: Vultr's volume is the one disk besides the system's; DigitalOcean's and Google's by their path", () => {
  const vultr = setupOf("vultr", "ewr");
  assert.match(vultr, /lsblk -dno NAME,TYPE/);
  assert.doesNotMatch(vultr, /by-id/);
  assert.match(setupOf("digitalocean", "nyc3"), /^DEVICE=\/dev\/disk\/by-id\/scsi-0DO_Volume_stardust-telemetry-w$/m);
  for (const s of [vultr, setupOf("gcp", "us-central1"), setupOf("digitalocean", "nyc3")]) {
    // mkfs only where blkid found nothing at all (exit 2); mounted by UUID.
    assert.match(s, /if \[ "\$PROBE" -eq 2 \]; then\n {2}mkfs\.ext4 -q -L stardust-tel "\$DEVICE"\nelif/);
    assert.equal(s.match(/mkfs/g)!.length, 1);
    assert.match(s, /echo "UUID=\$UUID \/var\/lib\/stardust-telemetry ext4/);
  }
});

/** Runs a piece of the setup with fake disk tools; undefined where there is no sh (the shell of the tests). */
function runWithFakes(script: string, fakes: Record<string, string>, env: Record<string, string> = {}): { status: number; out: string; log: string } | undefined {
  if (!Bun.which("sh")) return undefined;
  const dir = tempDir("witness-disk-");
  for (const [name, body] of Object.entries(fakes)) {
    writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(dir, name), 0o755);
  }
  const log = path.join(dir, "log");
  const run = Bun.spawnSync(["sh", "-c", script], { env: { ...process.env, ...env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, LOG: log } });
  return { status: run.exitCode, out: run.stdout.toString(), log: existsSync(log) ? readFileSync(log, "utf8") : "" };
}

const FAKE_BLKID = `case "$*" in *"-s TYPE"*) echo "$FAKE_TYPE"; exit 0;; *"-s UUID"*) echo 1234-abcd; exit 0;; esac
exit "$FAKE_PROBE"`;

test("telemetry setup: formats a blank volume, keeps an ext4 one, and never formats anything else", () => {
  const setup = setupOf("gcp", "us-central1");
  const format = setup.slice(setup.indexOf("set +e"), setup.indexOf("mkdir -p /var/lib/stardust-telemetry"));
  const script = `set -eu\nDEVICE=/dev/sdb\n${format}\necho "uuid=$UUID"`;
  const fakes = { blkid: FAKE_BLKID, "mkfs.ext4": 'echo "mkfs $*" >> "$LOG"' };
  const blank = runWithFakes(script, fakes, { FAKE_PROBE: "2", FAKE_TYPE: "" });
  if (!blank) return; // No sh here.
  assert.equal(blank.status, 0);
  assert.equal(blank.log, "mkfs -q -L stardust-tel /dev/sdb\n");
  assert.match(blank.out, /uuid=1234-abcd/);
  const ext4 = runWithFakes(script, fakes, { FAKE_PROBE: "0", FAKE_TYPE: "ext4" })!;
  assert.deepEqual([ext4.status, ext4.log], [0, ""]);
  for (const [probe, type] of [["0", "xfs"], ["0", ""], ["4", ""]]) {
    // Another filesystem, a partition table (a signature with no TYPE), or blkid failing: stop, untouched.
    const other = runWithFakes(script, fakes, { FAKE_PROBE: probe!, FAKE_TYPE: type! })!;
    assert.notEqual(other.status, 0, `${probe} ${type}`);
    assert.equal(other.log, "", `${probe} ${type}`);
  }
});

test("telemetry setup on Vultr: takes the one disk besides the system's, and stops when there are two", () => {
  const setup = setupOf("vultr", "ewr");
  const find = setup.slice(setup.indexOf("SYSTEM="), setup.indexOf("set +e"));
  const script = `set -eu\n${find}\necho "device=$DEVICE"`;
  const fakes = (disks: string) => ({
    findmnt: "echo /dev/vda1",
    lsblk: `case "$*" in *PKNAME*) echo vda;; *) printf '${disks}';; esac`,
    sleep: "exit 0",
  });
  const one = runWithFakes(script, fakes("vda disk\\nvdb disk\\nsr0 rom\\n"));
  if (!one) return; // No sh here.
  assert.deepEqual([one.status, one.out.trim()], [0, "device=/dev/vdb"]);
  const two = runWithFakes(script, fakes("vda disk\\nvdb disk\\nvdc disk\\n"))!;
  assert.notEqual(two.status, 0);
  assert.doesNotMatch(two.out, /device=/);
});

test("witnessCost on Vultr and Google Cloud: machine, address, Google's boot disk and the volume at the region's price", () => {
  assert.equal(witnessCost(witness("vultr", "ewr", "telemetry: { disk: 20 }")).monthly, 10 + 3 + 2);
  assert.equal(witnessCost(witness("vultr", "mia", "telemetry: { disk: 40 }")).monthly, 10 + 3 + 1);
  const plain = witnessCost(witness("gcp", "us-central1"));
  assert.equal(plain.monthly.toFixed(2), (12.23 + 3.65 + 1).toFixed(2));
  assert.match(plain.lines.join("\n"), /Google Cloud e2-small: 12\.23 USD\nstatic IPv4 in use: 3\.65 USD\nboot disk of 10 GiB: 1\.00 USD/);
  assert.equal(witnessCost(witness("gcp", "us-central1", "telemetry: { disk: 20 }")).monthly.toFixed(2), (24.46 + 3.65 + 1 + 2).toFixed(2));
  // europe-west3 is billed above us-central1 (catalog.ts).
  assert.match(witnessCost(witness("gcp", "europe-west3")).lines[0]!, /e2-small: 15\.78 USD/);
});

test("losesMetrics: the volume of the metrics on Vultr and Google Cloud too", () => {
  assert.ok(losesMetrics({ replace: ["vultr_block_storage.telemetry"], delete: [] }));
  assert.ok(losesMetrics({ replace: [], delete: ["google_compute_disk.telemetry"] }));
  assert.ok(!losesMetrics({ replace: ["google_compute_instance.this", "vultr_instance.this"], delete: [] }));
});

test("the witness opens its ports in UFW when the image has it on, and does nothing when it is off or missing", async () => {
  const { hostFirewall } = await import("../src/witness/boot.js");
  const ufw = (status: string) => ({ ufw: `case "$1" in status) echo "${status}";; *) echo "ufw $*" >> "$LOG";; esac` });
  const on = runWithFakes(hostFirewall(true), ufw("Status: active"));
  if (!on) return; // No sh here.
  assert.deepEqual([on.status, on.log], [0, "ufw allow 443/tcp\nufw allow 53/tcp\nufw allow 53/udp\n"]);
  assert.deepEqual(runWithFakes(hostFirewall(false), ufw("Status: active"))!.log, "ufw allow 443/tcp\n");
  const off = runWithFakes(hostFirewall(false), ufw("Status: inactive"))!;
  assert.deepEqual([off.status, off.log], [0, ""]);
  assert.equal(runWithFakes(hostFirewall(false), {})!.status, 0, "no ufw at all");
});
