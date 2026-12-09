import type { App } from "../spec.js";

/**
 * What the plain `env` of the apps in a spec says about what they talk to.
 * Only that: never a secrets file nor Infisical, so a host kept there is not
 * seen (the call names it with `external` instead). Simple cases only:
 *
 * - Another app of the same cluster: a value that is a URL or host:port whose
 *   host is the name of that app, with or without `.stardust-apps`, `.svc`
 *   or `.svc.cluster.local` (http://orders, orders:3000), or the bare name
 *   under a key ending in HOST, SERVICE or ADDR.
 * - A database or broker outside stardust: a URL whose scheme is one
 *   (mysql://, postgres://, redis://, mongodb://, amqp://...), or a host name
 *   with a dot under a key such as DB_HOST, DATABASE_URL, REDIS_HOST,
 *   MONGO_URI or ANALYTICS_DB_HOST. Who and the password in the URL are never kept: only the host.
 */

const DB_SCHEMES: Record<string, string> = {
  mysql: "MySQL", mariadb: "MySQL", postgres: "PostgreSQL", postgresql: "PostgreSQL", redis: "Redis", rediss: "Redis",
  mongodb: "MongoDB", "mongodb+srv": "MongoDB", amqp: "RabbitMQ", amqps: "RabbitMQ", kafka: "Kafka", memcached: "Memcached",
};

const DB_KEY = /^([A-Z0-9]+_)*(DB|DATABASE|MYSQL|MARIADB|POSTGRES|POSTGRESQL|PG|REDIS|MONGO|MONGODB|ELASTICSEARCH|RABBITMQ|AMQP|KAFKA|MEMCACHED)(_[A-Z0-9]+)*_(HOST|HOSTNAME|URL|URI|ENDPOINT|ADDR|ADDRESS)$/;
const KEY_KINDS: [RegExp, string][] = [
  [/(^|_)(MYSQL|MARIADB)_/, "MySQL"], [/(^|_)(POSTGRES|POSTGRESQL|PG)_/, "PostgreSQL"], [/(^|_)REDIS_/, "Redis"], [/(^|_)MONGO(DB)?_/, "MongoDB"],
  [/(^|_)ELASTICSEARCH_/, "Elasticsearch"], [/(^|_)(RABBITMQ|AMQP)_/, "RabbitMQ"], [/(^|_)KAFKA_/, "Kafka"], [/(^|_)MEMCACHED_/, "Memcached"],
  [/(^|_)(DB|DATABASE)_/, "Database"],
];
const HOST_KEY = /(HOST|HOSTNAME|SERVICE|ADDR|ADDRESS)$/;
const IN_CLUSTER = /\.(stardust-apps(\.svc(\.cluster\.local)?)?|svc(\.cluster\.local)?|cluster\.local)$/;

/** The scheme and host of a URL (without who and the password), or of host:port. */
function parseTarget(value: string): { scheme?: string; host: string } | undefined {
  const url = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/\s]*@)?(\[[^\]]+\]|[A-Za-z0-9.-]+)(?::\d+)?(?:[/?#]\S*)?$/.exec(value.trim());
  if (url) return { scheme: url[1]!.toLowerCase(), host: url[2]!.toLowerCase() };
  const hostPort = /^([A-Za-z0-9.-]+):\d+$/.exec(value.trim());
  return hostPort ? { host: hostPort[1]!.toLowerCase() } : undefined;
}

/** The names of other apps of the cluster an app reaches, with the variable that says so. */
export function appCalls(app: App, appNames: Set<string>): { app: string; via: string }[] {
  const out: { app: string; via: string }[] = [];
  for (const [key, value] of Object.entries(app.env)) {
    const host = parseTarget(value)?.host ?? (HOST_KEY.test(key) ? value.trim().toLowerCase() : undefined);
    const name = host?.replace(IN_CLUSTER, "");
    if (name && name !== app.name && appNames.has(name) && !out.some((o) => o.app === name)) out.push({ app: name, via: key });
  }
  return out;
}

export interface Outside {
  host: string;
  /** MySQL, PostgreSQL, Redis..., when the scheme or the variable says. */
  what?: string;
  via: string;
}

const kindOfKey = (key: string): string | undefined => KEY_KINDS.find(([re]) => re.test(key))?.[1];

/** A URL, host:port or bare host name, outside the cluster and this machine. */
function outsideTarget(value: string): { scheme?: string; host: string } | undefined {
  const bare = value.trim();
  const target = parseTarget(value) ?? (/^[A-Za-z0-9.-]+$/.test(bare) ? { host: bare.toLowerCase() } : undefined);
  const inside = !target || !target.host.includes(".") || IN_CLUSTER.test(target.host) || target.host.startsWith("127.");
  return inside ? undefined : target;
}

function outsideOf(key: string, value: string): Outside | undefined {
  const target = outsideTarget(value);
  if (!target) return undefined;
  const what = (target.scheme ? DB_SCHEMES[target.scheme] : undefined) ?? (DB_KEY.test(key) ? kindOfKey(key) ?? "" : undefined);
  if (what === undefined) return undefined;
  const found: Outside = { host: target.host, via: key };
  if (what) found.what = what;
  return found;
}

/** The databases and brokers outside stardust an app's plain env points to. */
export function outsideHosts(app: App): Outside[] {
  const out: Outside[] = [];
  for (const [key, value] of Object.entries(app.env)) {
    const found = outsideOf(key, value);
    if (found && !out.some((o) => o.host === found.host)) out.push(found);
  }
  return out;
}
