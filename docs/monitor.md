# Monitor de sincronía

> **[Probado en DigitalOcean](#prueba) el 5 de diciembre de 2026**, con una réplica síncrona de PostgreSQL entre Nueva York y Toronto: llegaron los avisos de réplica cortada, de vuelta a la normalidad y de clúster perdido. Sin probar con clústeres: las revisiones de MySQL (probadas solo con pruebas automáticas).

Una réplica en otro clúster ([PostgreSQL](postgresql.md#réplica-síncrona-en-otro-clúster), [MySQL](mysql.md#réplica-en-otro-clúster)) solo protege los datos mientras está conectada. Si se corta, la base principal sigue sola sin avisar. El monitor avisa **por correo**:

| Cuándo | Asunto |
|---|---|
| Un clúster informa que una réplica no está en sincronía | `[stardust] <clúster>: sin sincronía` |
| Un clúster deja de informar durante 3 minutos (se cayó su nube, su red o el clúster) | `[stardust] <clúster>: no responde` |
| Vuelve a estar todo bien | `[stardust] <clúster>: resuelto` |

Un correo por incidente, no uno por minuto.

## Cómo funciona

> El monitor también puede vivir en un **[testigo](witness.md)**: una máquina pequeña en un tercer proveedor, con software abierto, en lugar de Cloudflare. Se elige en el spec del clúster con `monitor: { witness: testigo.yaml }`; sin esa línea es Cloudflare. Lo que corre en los clústeres es lo mismo en los dos casos.

- **Fuera de los clústeres**: un Worker de Cloudflare (`stardust-monitor`) con una base D1. Cada minuto revisa el último informe de cada clúster y envía los correos con Email Routing. Si vigilara desde uno de los clústeres, no avisaría cuando se cae ese.
- **En cada clúster**: una tarea cada minuto en el espacio `databases` que busca sola qué mirar y lo informa al Worker:
  - PostgreSQL principal con una réplica de otro clúster: `sync_state = 'sync'`.
  - Réplica de PostgreSQL: que reciba (`streaming`) y que el certificado copiado no venza en menos de 15 días. La fecha la anota `postgres-replica --sync` en el secreto (`stardust.dev/expires`); las copias hechas antes de esta versión no se revisan hasta repetir la orden.
  - MySQL principal con commits semisíncronos: al menos una réplica conectada.
  - Réplica de MySQL sin promover: que reciba de la principal.
- **Permisos de la tarea**: leer las bases y entrar en sus pods, como las órdenes de stardust. Nada fuera de `databases`.
- **Clave**: los clústeres se identifican con una clave derivada de `STARDUST_BACKUP_PASSWORD`, que ya tienen todos. No hay otro secreto que guardar.
- **Costo**: 0. El Worker, D1 y los correos a una dirección verificada entran en el plan gratuito de Cloudflare (unas 2.900 llamadas por día por clúster, con un límite de 100.000).

## Preparar Cloudflare, una vez

1. En la zona del dominio, **Email Routing** en un subdominio (por ejemplo `alertas.ejemplo.com`), para no tocar el correo del dominio principal.
2. En **Email Routing → Destination addresses**, añadir la dirección que recibe los avisos y abrir el enlace que Cloudflare le envía. Sin verificar, `monitor` se niega.
3. Un token de API de la cuenta con **Workers Scripts: Edit**, **D1: Edit** y **Email Routing Addresses: Read**.

| Variable | Qué |
|---|---|
| `STARDUST_CLOUDFLARE_TOKEN` | El token |
| `STARDUST_CLOUDFLARE_ACCOUNT` | El id de la cuenta (32 caracteres) |
| `STARDUST_MONITOR_FROM` | Remitente, en el subdominio con Email Routing: `stardust@alertas.ejemplo.com` |
| `STARDUST_MONITOR_TO` | La dirección verificada |

También necesita las variables `STARDUST_BACKUP_*`.

## Órdenes

| Orden | Qué hace |
|---|---|
| `monitor a.yaml` | Muestra lo que haría |
| `monitor a.yaml --yes` | Crea o actualiza el Worker y su base, e instala la tarea en el clúster `a`. Se repite sin problema |
| `monitor b.yaml --yes` | Lo mismo para `b`: el Worker es uno solo para todos los clústeres |
| `monitor a.yaml --remove --yes` | Deja de vigilar `a` (si se destruye, sin esto se enviaría un "no responde") |

Para ver el último informe de cada clúster:

```bash
curl -H "authorization: Bearer <clave>" https://stardust-monitor.<subdominio>.workers.dev/status
```

## Límites

- El Worker revisa cada minuto y un clúster se da por perdido a los 3 minutos sin informar: el aviso llega en unos **4 minutos**.
- El monitor avisa, **no promueve**: decidir si la otra nube está perdida sigue siendo de una persona (`postgres-promote`, `mysql-promote`).
- Si cae Cloudflare, no hay avisos.
- Un incidente da un solo correo aunque cambie lo que se informa; el detalle actual está en `/status`.

## Prueba

2026-12-05: A (`mon-a`) en `nyc3` y B (`mon-b`) en `tor1`, cada uno con 1 control plane y 2 nodos `web` `medium`. Base `tienda` en A con 2 instancias y su réplica `--sync` en B.

| Prueba | Resultado |
|---|---|
| Worker solo, con un clúster ficticio | Llegaron "no responde" y "resuelto". El primer aviso tardó unos minutos más: el cron recién creado tarda en arrancar |
| `monitor a.yaml --yes` y `monitor b.yaml --yes` | Los dos informaron "en sincronía" en su primera ejecución, 21 y 26 s |
| Réplica de B apagada (hibernada) | Al minuto A informó "la réplica mon-b-tienda no está en sincronía" y B "no recibe del otro clúster"; un correo por clúster |
| Réplica de B encendida | Al minuto, los dos "resuelto" |
| Revisión del certificado | **Falló**: la imagen no trae `openssl`, así que nunca se revisaba. Ahora se lee la fecha anotada en el secreto. Con 1 día lo avisó; con 60 días, no |
| Destruir A (33 s) | B avisó "no recibe" en 40 s; "mon-a: no responde" llegó **3 min 40 s** después del último informe de A |
| `monitor --remove --yes` en los dos | El monitor quedó sin clústeres; A ya no existía y solo se quitó del Worker |

## Desde Claude Code

Con las herramientas MCP `monitor_plan` y `monitor_apply` (con `remove: true` para dejar de vigilar), en dos pasos. Probado por el MCP el 6 de diciembre de 2026 en DigitalOcean, con un clúster y su suplente (`mcpfo-a` en nyc3, `mcpfo-b` en tor1): los dos informaron `ok` al minuto de `monitor_apply` y, con `remove: true`, se borró la tarea de cada clúster y su fila en D1. Una vez, quitar el monitor falló con `ECONNRESET` al hablar con el Worker; con otro `monitor_plan` funcionó. Sin probar por el MCP: el monitor con testigo y las alertas (se probaron desde la línea de comandos, arriba).
