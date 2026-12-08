#!/usr/bin/env bun
import { kubernetesApi, runRounds } from "./in-cluster.js";
import { exporterChanges, TELEMETRY } from "./telemetry.js";

/**
 * Entry point of the exporters' watcher, which runs from the agent image in
 * the telemetry namespace: an exporter for each MySQL and Redis that appears,
 * between applies too, and none for those that are gone.
 */

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
const deployments = `/apis/apps/v1/namespaces/${TELEMETRY.databases}/deployments`;

async function round(): Promise<void> {
  const sets = await (await kubernetesApi("GET", `/apis/apps/v1/namespaces/${TELEMETRY.databases}/statefulsets`)).text();
  const exporters = await (await kubernetesApi("GET", `${deployments}?labelSelector=${encodeURIComponent(TELEMETRY.exporterLabel)}`)).text();
  const { create, remove } = exporterChanges(sets, exporters);
  for (const d of create) {
    await kubernetesApi("POST", deployments, { contentType: "application/json", body: d });
    // SAFETY: exporter() always gives a name.
    log(`added ${(d.metadata as { name: string }).name}`);
  }
  for (const name of remove) {
    await kubernetesApi("DELETE", `${deployments}/${encodeURIComponent(name)}`);
    log(`removed ${name}: its database is gone`);
  }
}

log("stardust watching the MySQL and Redis databases to keep an exporter next to each");
await runRounds(round, TELEMETRY.watchIntervalMs, log, "check the databases");
