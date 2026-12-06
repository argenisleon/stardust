/**
 * The rules of the alerts, the same wherever the monitor runs: from the last
 * report of each cluster, which incidents open and which close.
 */

export interface Check {
  name: string;
  last_seen: number;
  ok: number;
  detail: string;
  alerted: number;
}

export interface Alert {
  name: string;
  /** "down" opens an incident; "up" closes it. */
  kind: "down" | "up";
  subject: string;
  text: string;
}

/**
 * What to tell, and to whom, from the last report of each cluster. Runs in the
 * Worker: it must stay self-contained, because its source is copied there.
 */
export function decide(checks: Check[], now: number, staleMs: number): Alert[] {
  const alerts: Alert[] = [];
  for (const c of checks) {
    const silent = now - c.last_seen > staleMs;
    const bad = silent || !c.ok;
    const minutes = Math.round((now - c.last_seen) / 60000);
    if (bad && !c.alerted) {
      alerts.push({
        name: c.name, kind: "down",
        subject: silent ? `[stardust] ${c.name}: no responde` : `[stardust] ${c.name}: sin sincronía`,
        text: silent
          ? `El clúster ${c.name} no ha dado señal desde hace ${minutes} minutos. Puede haberse caído su nube: revise si hay que promover la réplica del otro clúster.\n\nÚltimo estado que informó: ${c.ok ? "todo en sincronía" : c.detail}`
          : `El clúster ${c.name} sigue respondiendo, pero informa:\n\n${c.detail}\n\nMientras dure, perder ese clúster puede costar datos.`,
      });
    } else if (!bad && c.alerted) {
      alerts.push({ name: c.name, kind: "up", subject: `[stardust] ${c.name}: resuelto`, text: `El clúster ${c.name} vuelve a informar que todo está en sincronía.` });
    }
  }
  return alerts;
}
