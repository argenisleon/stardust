/**
 * Alerts from the metrics the witness keeps (docs/telemetry.md): every
 * minute its server asks its own VictoriaMetrics each rule, and tells by the
 * witness's channels (ntfy, email) what started and what is over. A rule must
 * hold some minutes in a row before it is told (two for most), so a spike says nothing.
 */

export interface AlertRule {
  name: string;
  /** Said in the alert, in Spanish as the witness's other alerts. */
  title: string;
  /** PromQL (LogsQL stats for the logs): each series it returns is one thing in trouble; its value is shown. */
  query: string;
  /** Asked of VictoriaLogs instead of VictoriaMetrics. */
  source?: "logs";
  /** The labels that name the thing, besides cluster. */
  labels: string[];
  unit: string;
  /** Minutes in a row it must hold before it is told. */
  minutes: number;
}

export interface AlertThresholds {
  diskPercent: number;
  memoryPercent: number;
  restarts: number;
  logErrors?: { perMinute: number; minutes: number };
}

/**
 * The lines of each app in the last minute that say error, fatal or panic, by
 * word and in any case ("production.ERROR:" of Laravel too), above perMinute.
 */
const logErrorsQuery = (perMinute: number): string =>
  `_time:1m (i(error) OR i(fatal) OR i(panic)) app:~".+" | stats by (cluster, app) count() as errors | filter errors:>${perMinute}`;

/** The rules of a witness with telemetry, with its thresholds. */
export function alertRules(t: AlertThresholds): AlertRule[] {
  const fs = 'fstype=~"ext4|xfs"';
  const rule = (name: string, title: string, query: string, labels: string[], unit = "", minutes = 2): AlertRule => ({ name, title, query, labels, unit, minutes });
  return [
    // Nothing else can be told of a cluster that sends nothing: its nodes may be down, or vmagent.
    rule("cluster-silent", "el clúster dejó de enviar métricas", 'time() - max by (cluster) (tlast_over_time(up{job="kube-state-metrics"}[24h])) > 180', [], " s sin métricas", 1),
    rule("node-disk", `disco de un nodo por encima del ${t.diskPercent} %`, `100 * (1 - node_filesystem_avail_bytes{${fs}} / node_filesystem_size_bytes{${fs}}) > ${t.diskPercent}`, ["instance", "mountpoint"], " %"),
    rule("volume", `volumen por encima del ${t.diskPercent} %`, `100 * kubelet_volume_stats_used_bytes / kubelet_volume_stats_capacity_bytes > ${t.diskPercent}`, ["namespace", "persistentvolumeclaim"], " %"),
    rule("node-memory", `memoria de un nodo por encima del ${t.memoryPercent} %`, `100 * (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes) > ${t.memoryPercent}`, ["instance"], " %"),
    rule("node-not-ready", "nodo que no está listo", 'kube_node_status_condition{condition="Ready",status="true"} == 0', ["node"]),
    // The database or its exporter: either way nobody sees inside it.
    rule("database-down", "base de datos que no responde", 'min by (cluster, database) ({__name__=~"mysql_up|redis_up|cnpg_collector_up|up",job="databases"}) == 0', ["database"]),
    rule("restarts", `contenedor que reinició ${t.restarts} veces o más en 15 minutos`, `sum by (cluster, namespace, pod) (increase(kube_pod_container_status_restarts_total[15m])) >= ${t.restarts}`, ["namespace", "pod"], " reinicios"),
    // Ten minutes in a row, longer than a rollout.
    rule("replicas", "despliegue con réplicas que faltan desde hace 10 minutos", "kube_deployment_spec_replicas - kube_deployment_status_replicas_available > 0", ["namespace", "deployment"], " réplicas", 10),
    ...(t.logErrors ? [{ ...rule("log-errors", `app con más de ${t.logErrors.perMinute} líneas de error por minuto`, logErrorsQuery(t.logErrors.perMinute), ["app"], " líneas de error en el último minuto", t.logErrors.minutes), source: "logs" as const }] : []),
  ];
}


export interface AlertRow {
  key: string;
  rule: string;
  labels: Record<string, string>;
  value: number;
  /** Rounds in a row it held, and in a row it did not, once told. */
  held: number;
  gone: number;
  told: boolean;
}

export interface Firing {
  rule: string;
  labels: Record<string, string>;
  value: number;
}

export interface AlertMessage {
  subject: string;
  text: string;
  /** Rows to mark once sent: told (started) or dropped (over). */
  keys: string[];
  kind: "start" | "over";
}

/**
 * One round: the rows as they are now, and the messages to send, one per
 * cluster and rule. Copied into the witness's server, so it stays
 * self-contained. A row is marked only when its message goes out.
 */
export function alertRound(rows: AlertRow[], firing: Firing[], rules: { name: string; title: string; labels: string[]; unit: string; minutes: number }[]): { rows: AlertRow[]; messages: AlertMessage[] } {
  // Helpers inside: the server gets this function's source alone.
  const ruleOf = (name: string) => rules.find((x) => x.name === name) ?? { name, title: name, labels: [] as string[], unit: "", minutes: 2 };
  const keyOf = (rule: string, labels: Record<string, string>) => rule + JSON.stringify(Object.keys(labels).sort().map((k) => [k, labels[k]]));
  const now = new Map(firing.map((f) => [keyOf(f.rule, f.labels), f]));
  const advance = (r: AlertRow): AlertRow[] => {
    const f = now.get(r.key);
    if (f) return [{ ...r, value: f.value, held: r.held + 1, gone: 0 }];
    return r.told ? [{ ...r, gone: r.gone + 1 }] : [];
  };
  const fresh = [...now].filter(([key]) => !rows.some((r) => r.key === key)).map(([key, f]): AlertRow => ({ key, rule: f.rule, labels: f.labels, value: f.value, held: 1, gone: 0, told: false }));
  const out = [...rows.flatMap(advance), ...fresh];
  const kindOf = (r: AlertRow): "start" | "over" | null => {
    if (!r.told && r.gone === 0 && r.held >= (ruleOf(r.rule).minutes ?? 2)) return "start";
    return r.told && r.gone >= 2 ? "over" : null;
  };
  const groups = new Map<string, { rule: string; cluster: string; kind: "start" | "over"; rows: AlertRow[] }>();
  for (const r of out) {
    const kind = kindOf(r);
    if (!kind) continue;
    const id = kind + r.rule + (r.labels.cluster ?? "");
    const g = groups.get(id) ?? { rule: r.rule, cluster: r.labels.cluster ?? "?", kind, rows: [] };
    g.rows.push(r);
    groups.set(id, g);
  }
  const lineOf = (rule: ReturnType<typeof ruleOf>, start: boolean, cluster: string) => (r: AlertRow) => {
    const what = rule.labels.map((l) => r.labels[l]).filter(Boolean).join(" ");
    const value = start && rule.unit ? Math.round(r.value) + rule.unit : "";
    return "- " + (what && value ? what + ": " + value : what || value || cluster);
  };
  const since = (minutes: number) => "Desde hace " + minutes + (minutes === 1 ? " minuto" : " minutos") + ":\n";
  const messages: AlertMessage[] = [...groups.values()].map((g) => {
    const rule = ruleOf(g.rule);
    const start = g.kind === "start";
    return {
      subject: "[stardust] " + g.cluster + ": " + rule.title + (start ? "" : " (resuelto)"),
      text: (start ? since(rule.minutes ?? 2) : "Ya no pasa:\n") + g.rows.map(lineOf(rule, start, g.cluster)).join("\n"),
      keys: g.rows.map((r) => r.key),
      kind: g.kind,
    };
  });
  // Rows that never held long enough and are not firing now go.
  return { rows: out.filter((r) => r.told || now.has(r.key)), messages };
}
