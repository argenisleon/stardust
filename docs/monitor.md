# Monitor de sincronía

Una réplica en otro clúster ([PostgreSQL](postgresql.md#réplica-síncrona-en-otro-clúster), [MySQL](mysql.md#réplica-en-otro-clúster)) solo protege los datos mientras está conectada. Si se corta, la base principal sigue sola sin avisar. El monitor avisa **por correo**:

| Cuándo | Asunto |
|---|---|
| Un clúster informa que una réplica no está en sincronía | `[stardust] <clúster>: sin sincronía` |
| Un clúster deja de informar durante 3 minutos (se cayó su nube, su red o el clúster) | `[stardust] <clúster>: no responde` |
| Vuelve a estar todo bien | `[stardust] <clúster>: resuelto` |

Un correo por incidente, no uno por minuto.

## Cómo funciona

- **Fuera de los clústeres**: un Worker de Cloudflare (`stardust-monitor`) con una base D1. Cada minuto revisa el último informe de cada clúster y envía los correos con Email Routing. Si vigilara desde uno de los clústeres, no avisaría cuando se cae ese.
- **En cada clúster**: una tarea cada minuto en el espacio `databases` que busca sola qué mirar y lo informa al Worker:
  - PostgreSQL principal con una réplica de otro clúster: `sync_state = 'sync'`.
  - Réplica de PostgreSQL: que reciba (`streaming`) y que el certificado copiado no venza en menos de 15 días.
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
