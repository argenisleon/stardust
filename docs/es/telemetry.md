# Telemetría

> **[Probado en DigitalOcean](#probado) el 7 y el 8 de diciembre de 2026**: testigo en San Francisco, clúster en Nueva York con MySQL, PostgreSQL y Redis. Llegaron las métricas de nodos, pods, volúmenes y las tres bases; el panel las mostró; reemplazar la máquina del testigo no perdió ninguna muestra. Probado también por el MCP, con un token limitado a la lista de `requirements`. El 8 de diciembre se [probó](#medición-automática) la medición automática: el campo `metrics` de las apps, los puertos llamados `metrics` y el vigilante que pone y quita los exporters. Ese mismo día, por el MCP, se probaron [dos clústeres en un testigo y el volumen lleno](#dos-clústeres-y-el-volumen-lleno): el testigo avisa, `telemetry_query` lo dice, y con más `disk` vuelve todo sin perder muestras. El 9 de diciembre, [los logs](#los-logs-en-digitalocean): con sus etiquetas, sin secretos antes de salir del clúster, guardados después de borrar el pod y el clúster, y en Grafana junto a las métricas.

Las métricas de los clústeres (CPU, memoria, disco y red de cada nodo; CPU, memoria y reinicios de cada pod; uso de los volúmenes; PostgreSQL, MySQL y Redis) y los logs de cada pod se guardan en el [testigo](witness.md), fuera de los clústeres, y se ven en Grafana. Un clúster caído no se lleva consigo las métricas y los logs que explican por qué cayó, y un pod reemplazado no se lleva sus últimas líneas.

Todo es software abierto: [VictoriaMetrics](https://victoriametrics.com) guarda las métricas y [VictoriaLogs](https://docs.victoriametrics.com/victorialogs/) los logs, [Grafana](https://grafana.com) los muestra y, en cada clúster, `vmagent` recoge y envía las métricas y [Vector](https://vector.dev) los logs.

## Cómo se activa

En el spec del testigo, en DigitalOcean, Vultr o Google Cloud:

```yaml
witness:
  name: vigia
  provider: vultr       # digitalocean, vultr o gcp; Hetzner no (ver abajo)
  region: ewr
  telemetry:
    disk: 20       # GiB del volumen de las métricas (de 10 a 1000; en Vultr con solo HDD, desde 40)
    retention: 30  # días que se guardan (de 7 a 3650)
    logs: { retention: 14 }   # días que se guardan los logs (de 1 a 3650; por omisión 14); logs: false no guarda ninguno
```

**Dónde ponerlo:** en una nube donde no esté ninguno de los clústeres que le envían métricas. Si el testigo comparte nube con el clúster principal, una caída de esa nube se lleva a la vez el clúster, sus métricas y los avisos: justo cuando más falta hacen. Con los clústeres en DigitalOcean, por ejemplo, el testigo de métricas va en Vultr o en Google Cloud.

| Proveedor | Telemetría | Volumen de las métricas |
|---|---|---|
| DigitalOcean | Sí (probado) | Volumen de DigitalOcean, ya formateado |
| Vultr | Sí ([probado](#en-vultr-y-en-google-cloud)) | Almacenamiento en bloque: NVMe (`high_perf`) en `ewr` y `ams`; en las demás regiones solo HDD (`storage_opt`), de 40 GiB como mínimo |
| Google Cloud | Sí ([probado](#en-vultr-y-en-google-cloud)) | Disco `pd-balanced` en la zona del testigo |
| Hetzner | No | stardust todavía no crea el volumen de un testigo en Hetzner. `witness_plan` lo rechaza con ese mensaje. |

En Vultr y en Google Cloud el volumen llega vacío: la máquina le da un sistema de archivos ext4 solo si no tiene nada (si tiene otro sistema de archivos o particiones, se detiene sin tocarlo) y lo monta por su UUID. En Google Cloud aparece con un nombre fijo (`/dev/disk/by-id/google-stardust-telemetry`). En Vultr el nombre del dispositivo sale del volumen y la máquina no puede saberlo de antemano (el volumen apunta a la máquina, no al revés), así que toma **el único disco aparte del del sistema**; si encuentra dos o ninguno en 10 minutos, no toca nada y falla.

`witness_plan` y `witness_apply` (o `stardust witness vigia.yaml`). Luego, en el spec de cada clúster:

```yaml
platform:
  telemetry: { witness: vigia.yaml }
```

y `platform_plan` / `platform_apply` (o `plan` y `apply`, que instalan la plataforma). La ruta va desde la carpeta del spec del clúster, como la de `monitor`.

Con eso se mide solo todo lo que hay y lo que se agregue después: cada nodo (también los que crea el autoscaler), cada pod, PostgreSQL, cada MySQL y Redis, y cualquier contenedor con un puerto llamado `metrics`. Dos partes se pueden apagar:

```yaml
platform:
  telemetry:
    witness: vigia.yaml
    metricsPorts: false   # no leer los puertos llamados metrics sin anotaciones (por omisión, true)
    exporters: false      # sin exporters de MySQL y Redis ni su vigilante (por omisión, true)
    logs: false           # no enviar los logs de este clúster (por omisión, true, si el testigo guarda logs)
```

**Las métricas propias de una app** (formato Prometheus) se piden en su entrada de `apps`:

```yaml
apps:
  - { name: web, image: ghcr.io/acme/shop, port: 8080, metrics: {} }                    # en su puerto, en /metrics
  - { name: worker, image: ghcr.io/acme/shop, command: [work], metrics: { port: 9100, path: /stats } }
  - { name: ruidosa, image: ghcr.io/acme/otra, port: 8080, metrics: { enabled: false } } # que no se lea aunque tenga un puerto metrics
```

stardust pone en sus pods las anotaciones `prometheus.io/scrape`, `prometheus.io/port` y `prometheus.io/path`, y declara el puerto cuando no es el de la app. Una app sin `port` necesita `metrics.port`. Agregarlo o cambiarlo reemplaza las réplicas de la app una vez, como una imagen nueva (`apps_plan` / `apps_apply`).

El skill de diseño pone la telemetría en todo clúster de producción y escribe el spec del testigo si no existe; quitar la línea `telemetry` la apaga.

Para dejar de enviar métricas, se quita `telemetry` del spec del clúster y se aplica de nuevo: se borra lo que se instaló en el clúster y las métricas y los logs ya enviados siguen en el testigo.

## Logs

Con `telemetry`, el testigo guarda también **los logs de cada pod** de los clústeres que le envían, por omisión 14 días (`logs.retention`). Sobreviven al pod que los escribió y al propio clúster: después de que se reemplaza un pod, o con el clúster caído o destruido, sus líneas siguen en el testigo.

| Qué | Cómo |
|---|---|
| Qué se guarda | Cada línea que cada contenedor escribe en su salida estándar o de error, en todos los espacios de nombres, con los campos `cluster`, `namespace`, `pod`, `container`, `app` (la app de stardust, por su etiqueta `stardust.dev/app`), `node` y `stream` (`stdout` o `stderr`). Los logs que se escriben en archivos dentro del contenedor no se recogen. |
| Secretos | Se quitan **en el clúster, antes de que salgan**, y otra vez al mostrar una línea: `password=`, `token:`, `secret`, `api_key`, `access_key`, `client_secret` (en texto, en parámetros de URL y en JSON), `Authorization: Bearer`/`Basic` y cualquier otro token bearer, y la contraseña de `usuario:contraseña@` en las URL. Quedan como `[REDACTED]`. Otros secretos que una app imprima con sus propias palabras no se reconocen: una app no debería escribirlos en el log. |
| Dónde | VictoriaLogs en el testigo, en el mismo volumen que las métricas, en su propia carpeta. Nunca ocupa más de **la mitad del volumen**: pasado eso borra sus días más viejos, así los logs nunca dejan sin espacio a las métricas. |
| Cuánto tiempo | `logs.retention` días (14 por omisión), o menos si antes se llena la mitad del volumen. |
| Mientras el testigo no responde | Vector guarda hasta 512 MiB por nodo en el disco del nodo (`/var/lib/stardust-vector`) y los envía cuando vuelve. Pasado eso descarta las líneas **más nuevas** (el búfer en disco de Vector conserva las más viejas). A un testigo que **rechaza** las líneas (una llave hecha con otra contraseña: 403) no se le espera: Vector las descarta y lo dice en su log (`kubectl -n stardust-telemetry logs ds/vector`). |

**Por qué Vector y no vlagent.** El recolector propio de VictoriaLogs (`vlagent`, estable) lee los pods de Kubernetes y guarda en disco, pero no puede cambiar el texto de una línea: los secretos habrían salido del clúster y solo se podrían ocultar al leerlos. La fuente `kubernetes_logs` de Vector es estable y su `remap` reescribe cada línea antes de enviarla. Fluent Bit también podría, pero con patrones de Lua, que no son expresiones regulares. Se comprobó el 8 de diciembre de 2026 con la documentación de vlagent (VictoriaLogs 1.55), Vector 0.63 y Fluent Bit 5.2.

**Apagarlos:** `logs: false` en el spec del testigo (no guarda ninguno; la máquina del testigo se reemplaza, las métricas se quedan) o `logs: false` en `platform.telemetry` de un clúster (ese clúster no envía ninguno). Los logs ya guardados se quedan hasta que se cumplen sus días.

**Leerlos por el nombre del clúster.** `logs` (MCP) y `stardust logs <clúster> --app <nombre>` (CLI) leen las líneas de una app o de una base de datos desde los pods mientras las tienen y desde el testigo si no (el clúster caído, sus pods ya no están o son más nuevos que la ventana, o `since` de más de una hora), y dicen de cuál ([docs/apps.md](apps.md#desde-donde-estén-logs)). `telemetry_logs` es la consulta libre, para varias apps o clústeres a la vez. Ambas, y `telemetry_query` y `telemetry_open`, toman el testigo por `specFile`, por su nombre (`witness`) o como el que usa un clúster (`cluster`), del [inventario](inventory.md).

**Disco.** Los logs crecen mucho más rápido que las métricas, y cuánto depende más de las apps que del clúster. Una regla práctica, **una estimación, no una medida**: un clúster pequeño cuyas apps escriben más o menos una línea por petición ocupa unos 100 MiB al día en el volumen (VictoriaLogs comprime las líneas de texto unas diez veces); uno cuyas apps escriben mucho más, 1 GiB al día o más. Con `disk: 20`, los logs tienen 10 GiB: 14 días de unos 7 clústeres pequeños. `witness_plan` da esta estimación para la retención del spec.

## Costo

Con telemetría el testigo usa una máquina más grande y un volumen propio. Precios de lista; el plan muestra el total:

| Proveedor | Máquina | Volumen | Total con 20 GiB (y la dirección fija) |
|---|---|---|---|
| DigitalOcean | `s-1vcpu-2gb`, 12 USD (en vez de 6) | 0,10 USD por GiB | 14 USD |
| Vultr | `vc2-1c-2gb`, 10 USD (en vez de 5) | NVMe 0,10 USD por GiB; HDD 0,025 USD por GiB (desde 40 GiB) | 15 USD con NVMe (`ewr`); con HDD y 40 GiB, 14 USD |
| Google Cloud | `e2-medium` (1 vCPU, 4 GB), 24,46 USD en us-central1 (sin telemetría, `e2-small`, 12,23 USD) | 0,10 USD por GiB, más 1 USD del disco de arranque de 10 GiB | 31,11 USD; más caro en europe-west1, europe-west3 y southamerica-east1 |

En cada clúster, los agentes piden en total unos 100 m de CPU y 300 MiB de memoria, más 10 m y 32 MiB por cada nodo y por cada base MySQL o Redis, y 10 m y 64 MiB el vigilante de exporters. Para los logs, Vector pide en cada nodo 20 m de CPU y 64 MiB de memoria (límite 256 MiB), y puede usar hasta 512 MiB del disco del nodo mientras el testigo no responde.

Los logs no cambian el precio del testigo: usan la misma máquina y el mismo volumen. Dimensione el volumen para ellos (ver [Logs](#logs)).

`estimate` (y el diseño) muestra una nota con el costo del testigo cuando el spec tiene `platform.telemetry`, porque no es parte del clúster: se paga una vez para todos los clústeres que le envían.

## Qué se instala

**En el testigo**

| Pieza | Para qué |
|---|---|
| VictoriaMetrics 1.157 (un solo binario) | Guarda las métricas en el volumen. Escucha solo en la máquina (`127.0.0.1:8428`). |
| VictoriaLogs 1.55 (un solo binario) | Guarda los logs en el volumen, en como mucho la mitad. Escucha solo en la máquina (`127.0.0.1:9428`). |
| Grafana 13.3 (paquete oficial) | Muestra el panel `stardust`. Escucha solo en la máquina (`127.0.0.1:3000`). |
| La fuente de datos de VictoriaLogs para Grafana 0.35 (plugin oficial, firmado) | Deja a Grafana leer los logs: la fila `Logs` del panel. |
| Un volumen del proveedor (DigitalOcean, Vultr o Google Cloud) | Guarda los datos de los dos. Si la máquina se reemplaza, el volumen se conserva. Puede crecer pero no encogerse; el plan avisa si se va a borrar, y aplicarlo se niega salvo con `--delete-metrics` (`deleteMetrics` en `witness_apply`). |

Todos se descargan comprobando su suma (VictoriaMetrics y VictoriaLogs la publican; la del plugin se tomó de su versión). El único puerto abierto sigue siendo el 443: el servidor del testigo deja pasar las métricas, los logs y las consultas según la llave.

**En el clúster** (espacio de nombres `stardust-telemetry`)

| Pieza | Qué mide |
|---|---|
| `vmagent` | Recoge cada 30 s y envía al testigo. Si el testigo no responde, guarda hasta 520 MiB en el disco del nodo y los envía después. |
| `node-exporter` (uno por nodo) | CPU, memoria, disco y red de cada nodo. |
| `kube-state-metrics` | Pods que reinician o no arrancan, réplicas de cada despliegue. No lee los secretos. |
| Las métricas de los kubelets | CPU y memoria de cada contenedor, uso de cada volumen. |
| PostgreSQL | Sus propias métricas (CloudNativePG las publica). |
| Un exporter por base MySQL y por Redis | Conexiones, consultas, memoria, llaves. Leen la contraseña del secreto de su base. |
| `stardust-exporters` (el vigilante) | Cada 30 s mira las bases MySQL y Redis del clúster: crea el exporter de una base nueva y borra el de una que ya no está, sin esperar a que se aplique la plataforma. Corre con la imagen del agente y solo puede listar los `statefulsets` y crear o borrar `deployments` del espacio de nombres `databases`; no lee sus secretos. Un exporter que ya existe no lo toca: lo actualiza `platform_apply`. |
| Las apps que lo pidan | Con `metrics` en su entrada de `apps`, o con las anotaciones `prometheus.io/scrape: "true"` y `prometheus.io/port` en sus pods; ese puerto tiene que estar entre los `ports` del contenedor. |
| Los puertos llamados `metrics` | Cualquier contenedor de cualquier espacio de nombres con un puerto llamado `metrics` se lee sin anotaciones (trabajo `metrics-ports`), en `/metrics`. Los pods con `prometheus.io/scrape: "false"` quedan fuera. |
| `vector` (uno por nodo, también el de control) | Los logs de cada pod menos el suyo, leídos de `/var/log/pods`, sin los secretos, enviados al testigo con la llave de escribir. Corre como root (el kubelet escribe los logs como root) sin capacidades y con el sistema de archivos de solo lectura; solo escribe `/var/lib/stardust-vector` en el nodo. Quitar la telemetría deja esa carpeta en los nodos. |

Cada métrica lleva la etiqueta `cluster` con el nombre del clúster, así que varios clústeres comparten el testigo y el panel deja elegir cuál ver.

Todas las imágenes están fijadas por su huella (`@sha256:`).

## Llaves

Las dos salen de `STARDUST_BACKUP_PASSWORD`, como la del monitor, y no se parecen entre sí:

- **La de escribir** la tiene cada clúster: solo puede enviar métricas y logs, no leerlos.
- **La de leer** queda en la computadora del usuario: consulta las métricas y los logs y abre Grafana. Nunca llega al navegador.

Las rutas de administración de VictoriaMetrics (borrar series, etc.) no pasan por el servidor del testigo con ninguna llave. De VictoriaLogs solo pasan dos cosas: escribir líneas JSON (`/insert/jsonline`, llave de escribir) y sus consultas (`/select/logsql/…`, llave de leer).

## Cómo verlas

**Desde Claude Code**: `telemetry_query` hace una consulta PromQL y devuelve una línea por serie; `telemetry_logs` hace una consulta LogsQL y devuelve las líneas más nuevas (100 por omisión, como mucho 1000) de las últimas 24 horas (o `since`: `30m`, `6h`, `7d`), de la más vieja a la más nueva, como `hora clúster namespace/pod [contenedor] mensaje`, sin secretos y con cada mensaje cortado a 2000 caracteres; `telemetry_open` da una dirección `http://127.0.0.1:…` para abrir Grafana en el navegador. Esa dirección solo sirve en esta computadora y durante 2 horas.

**Desde la terminal**:

```sh
bun run cli -- witness vigia.yaml --query 'sum by (cluster, instance) (rate(node_cpu_seconds_total{mode!="idle"}[5m]))'
bun run cli -- witness vigia.yaml --logs 'app:=web i(error)' --since 1h --limit 50
bun run cli -- witness vigia.yaml --open
```

En Grafana, la fila `Logs` del panel `stardust` muestra las líneas y las líneas de error por minuto de cada app de los clústeres elegidos, debajo de sus métricas; el cuadro `Logs` de arriba filtra las líneas con LogsQL (`*` es todo).

Consultas útiles:

| Pregunta | PromQL |
|---|---|
| CPU de cada nodo | `sum by (cluster, instance) (rate(node_cpu_seconds_total{mode!="idle"}[5m]))` |
| Memoria libre de cada nodo | `node_memory_MemAvailable_bytes` |
| Pods que reiniciaron en la última hora | `increase(kube_pod_container_status_restarts_total[1h]) > 0` |
| Volúmenes por encima del 80 % | `kubelet_volume_stats_used_bytes / kubelet_volume_stats_capacity_bytes > 0.8` |
| ¿Responden las bases? | `pg_up`, `mysql_up`, `redis_up` |

Consultas útiles de logs ([LogsQL](https://docs.victoriametrics.com/victorialogs/logsql/): una palabra coincide con palabras enteras y distingue mayúsculas, `i(palabra)` en cualquier caso; campos con `campo:=valor`, `campo:~"regex"`):

| Pregunta | LogsQL (`since`) |
|---|---|
| Errores de una app en la última hora | `app:=web (i(error) OR i(fatal) OR i(panic))` (`1h`) |
| Las últimas líneas de un pod antes de morir | `pod:="web-5d9f8c7b4-x2k1p"` (`limit` 50) |
| Todo lo que dijo un clúster mientras caía | `cluster:=shop` (`6h`) |
| Los errores de las bases de datos | `namespace:=databases i(error)` |
| Una petición por su id | `"9f1c2e"` |
## Avisos

El testigo revisa las métricas cada minuto y avisa por sus canales (ntfy o correo, los mismos del [monitor](witness.md)) cuando algo se mete en problemas, y otra vez con «(resuelto)» cuando lleva 2 minutos sin pasar. Un aviso agrupa por clúster y por regla, y llega solo después de que la regla se cumple varios minutos seguidos, para que un pico no despierte a nadie.

| Regla | Avisa cuando | Espera |
|---|---|---|
| El clúster dejó de enviar métricas | Lleva más de 3 minutos sin enviar nada: sus nodos o vmagent cayeron. Ningún otro aviso puede llegar de ese clúster mientras tanto. | 1 min |
| Disco de un nodo | Pasa del `diskPercent` (85 %). | 2 min |
| Volumen | Un volumen de una app o una base pasa del `diskPercent`. Un volumen sin pod que lo monte no se mide. | 2 min |
| Memoria de un nodo | Pasa del `memoryPercent` (90 %). | 2 min |
| Nodo que no está listo | Kubernetes lo da por caído. | 2 min |
| Base de datos que no responde | `mysql_up`, `redis_up` o `cnpg_collector_up` en 0, o su exporter no responde. | 2 min |
| Contenedor que reinicia | `restarts` (3) reinicios o más en 15 minutos. Se resuelve cuando pasan 15 minutos sin reiniciar. | 2 min |
| Réplicas que faltan | Un despliegue tiene menos réplicas disponibles que las que pide. | 10 min, más que un despliegue normal |
| Líneas de error de una app (apagado si no se pide) | Una app escribe más de `perMinute` (100) líneas por minuto con la palabra error, fatal o panic, en cualquier caso. | `minutes` (5) |

Vienen activados con todo testigo que tenga `telemetry`. Se ajustan o se apagan en su spec, y se aplica el testigo:

```yaml
witness:
  name: vigia
  provider: digitalocean
  region: sfo3
  telemetry:
    alerts: { diskPercent: 80, memoryPercent: 90, restarts: 5 }   # o { enabled: false }
```

El aviso de líneas de error viene apagado: cuántos errores son normales depende de la app. Se enciende con `alerts: { logErrors: {} }` (o `{ perMinute: 50, minutes: 3 }`), y necesita los logs.

vmagent y `kube-state-metrics` pueden correr en el nodo de control y dejan un nodo caído a los 30 s, así que un clúster cuyo único nodo de trabajo se cae sigue informando y el aviso dice qué nodo es.

## Si algo falla

| Síntoma | Qué hacer |
|---|---|
| «keeps no telemetry» | El spec del testigo no tiene `telemetry`. Agregarlo y aplicar el testigo antes que el clúster. |
| «has keys made from another STARDUST_BACKUP_PASSWORD» | La contraseña de esta computadora no es la del testigo. |
| «No data» | El clúster aún no aplicó `platform.telemetry`, o `vmagent` no llega al testigo: `kubectl -n stardust-telemetry logs deploy/vmagent`. |
| Una base nueva sin métricas | El vigilante tarda hasta 30 s más lo que tarda el exporter en arrancar. Si no llega: `kubectl -n stardust-telemetry logs deploy/stardust-exporters`. Con `ImagePullBackOff`, la imagen del agente de esta versión de stardust no está publicada; `platform_apply` igual crea los exporters de las bases que existen. |
| El panel de una app vacío | La app no responde en ese puerto y esa ruta, o su contenedor no declara el puerto: `kubectl -n stardust-apps port-forward deploy/<app> 9100` y abrir `/metrics`. |
| `platform_apply` dice «node-exporter does not run on every node yet» | Un nodo está caído o aún se está uniendo: no es un error, sus métricas llegan cuando vuelve. |
| Llega «el clúster dejó de enviar métricas» | Sus nodos de trabajo cayeron o vmagent no llega al testigo: `kubectl get nodes` y `kubectl -n stardust-telemetry logs deploy/vmagent`. Un clúster con la telemetría de antes del 8 de diciembre de 2026 no mueve vmagent al nodo de control: aplicar su plataforma. |
| Grafana responde 502 | Grafana no arrancó en el testigo (en la primera creación tarda unos minutos en instalarse). |
| `telemetry_logs` dice "No logs" | Nada coincide en ese tiempo: amplíe `since` o la consulta. Justo después de `platform_apply` las primeras líneas tardan unos segundos. Si dura: `kubectl -n stardust-telemetry logs ds/vector`. |
| `telemetry_logs` dice que el testigo "refused the key" | El testigo se aplicó antes de guardar logs: `witness_plan` y `witness_apply` (la máquina se reemplaza, las métricas se quedan). O la contraseña de esta computadora no es la del testigo. |
| "keeps no logs" | El spec del testigo tiene `logs: false`. |
| Un secreto aparece en una línea | La app lo imprimió de una forma que el filtro no conoce. Queda en el testigo hasta que se cumplen los días de la línea: dígaselo al usuario, y corrija la app para que no lo escriba. |
| Aviso «el volumen de las métricas está al N %», o `telemetry_query` empieza con «Warning: the witness's volume of metrics is N% full» | Al llenarse, VictoriaMetrics deja de guardar (solo lectura) y el panel no muestra nada nuevo. Cada clúster guarda lo que no pudo enviar, hasta 520 MiB, y lo manda después. Subir `disk` en el spec del testigo (o bajar `retention`) y aplicarlo: el volumen crece en su lugar, la máquina se reemplaza (unos 3 minutos sin vigilar los clústeres) y su sistema de archivos crece al arrancar. No llega un aviso de vuelta: `telemetry_query` deja de advertir. Un testigo creado antes del 8 de diciembre de 2026 no avisa: aplicar su spec de nuevo. |

## Probado

En DigitalOcean, el 7 de diciembre de 2026, con la CLI: testigo `vigia` en sfo3 (`telemetry: { disk: 10, retention: 7 }`) y clúster `tel-do` en nyc3 (1 nodo de control y 1 nodo pequeños; MySQL `tienda`, PostgreSQL `pedidos` de 1 instancia y Redis `cola`).

| Paso | Resultado |
|---|---|
| Crear el testigo | Respondió 3 min 12 s después de `--plan-id`, con VictoriaMetrics y Grafana instalados en el volumen. |
| Crear el clúster con `platform.telemetry` | 13 min en total; la telemetría se instaló al final, con exporters para `cola` y `tienda`. |
| Métricas | A los pocos minutos, 8 107 series: los 6 trabajos (`node`, `kubelet`, `cadvisor`, `kube-state-metrics`, `databases`, `apps`) arriba y ninguno caído. `mysql_up`, `redis_up` y `cnpg_collector_up` en 1. |
| `--open` | Grafana abrió sin contraseña en `127.0.0.1`. El panel `stardust` mostró datos en todas sus filas (nodos, pods, volúmenes, PostgreSQL, MySQL, Redis). Sin la cookie de la dirección, 403. |
| Llaves | La de escribir, la del monitor y la de leer al escribir: 403. La de leer, 200. La ruta de borrar series: 403 con cualquier llave. Los puertos 8428 y 3000 no responden desde fuera. |
| Reemplazar la máquina del testigo (cambiar `retention`) | El plan reemplazó la máquina y no tocó el volumen. Tardó 3 min 56 s. La muestra más antigua seguía ahí, y durante el corte hubo 2 muestras por minuto: vmagent guardó en su disco lo que no pudo enviar (32 envíos fallidos, 0 descartados) y lo mandó al volver. |
| Quitar `telemetry` del spec del clúster | `platform` borró el espacio de nombres, los exporters y los permisos; las bases siguieron igual. |
| Borrar | Clúster (12 recursos y 3 discos) y testigo (7 recursos, con el volumen) borrados; nada quedó en la cuenta. |

Lo que encontró la prueba, ya corregido:

- Las consultas justo después de instalar dicen «No data» durante uno o dos minutos: VictoriaMetrics tarda en mostrar las series nuevas.
- Los pods con varios puertos (cert-manager) daban objetivos duplicados en el trabajo `apps`: ahora solo se lee el puerto que nombra la anotación.
- vmagent no acepta menos de unos 512 MiB de cola en disco y subía solo el valor por encima del límite del `emptyDir`: ahora son 520 MiB, con 640 Mi de límite.
- Tras crear un testigo con telemetría, el siguiente paso que se mostraba solo hablaba del monitor: ahora dice también cómo enviarle las métricas.

### Medición automática

En DigitalOcean, el 8 de diciembre de 2026, con la CLI y el agente 0.1.15: testigo `vigia2` en sfo3 y clúster `tel-auto` en nyc3 (1 nodo de control y 1 nodo pequeños, con `storage` y `telemetry`). Dos apps con la imagen de Pushgateway, que publica métricas en el 9091: `gw` con `metrics: {}` y `quiet` con `metrics: { enabled: false }`.

| Paso | Resultado |
|---|---|
| Crear el testigo y el clúster | Testigo en 3 min 15 s; clúster en 4 min 42 s, con la telemetría y el vigilante `stardust-exporters` en marcha. |
| El campo `metrics` de las apps | `gw` se leyó en el trabajo `apps`; `quiet`, con el mismo puerto, no se leyó en ningún trabajo. |
| Un pod con un puerto llamado `metrics` y sin anotaciones (`kubectl apply` en `default`) | Se leyó en el trabajo `metrics-ports`. También se leyeron solos CoreDNS y el aprobador de certificados del kubelet, que tienen un puerto `metrics`. |
| Una Redis creada sin `platform_apply` (como la crea la plataforma, pero desde un script) | El vigilante creó su exporter 8 s después; `redis_up` llegó al testigo en 1. |
| Borrar a mano el `statefulset` de esa Redis | El vigilante borró el exporter 1 s después. El disco de la Redis se quedó, como con toda base borrada: `destroy` lo listó y lo borró con `--delete-volumes`. |
| Quitar `telemetry` del spec y `platform --yes` | Se borró el espacio de nombres, el vigilante, su `Role` en `databases` y los `ClusterRole`; no quedó nada de la telemetría. |
| Borrar | Clúster (12 recursos y 1 disco) y testigo (7 recursos); nada quedó en la cuenta. |

Lo que encontró la prueba, ya corregido: esta página decía `-n apps` para revisar una app; el espacio de nombres de las apps es `stardust-apps`.

### Avisos y tres clústeres en un testigo

En DigitalOcean, el 8 de diciembre de 2026, todo por el MCP: testigo `vigia` en sfo3 y tres clústeres en nyc3 de 1 nodo de control y 1 nodo, `tel-do` (con una Redis de 1 GiB), `mcpapps-do` y `mcpdb-do` (con un PostgreSQL). Los avisos llegaron por ntfy.

| Paso | Resultado |
|---|---|
| Crear los tres clústeres a la vez | En 4 min 37 s, 7 min 23 s y 9 min 22 s. |
| Un contenedor que termina al arrancar (`tel-do`) | «contenedor que reinició 3 veces o más» a los 3 min. «réplicas que faltan desde hace 10 minutos» llegó también a los 3 min: la consulta tomaba el mínimo de 10 minutos de historia, que un despliegue nuevo no tiene. Corregido: cada regla espera sus propios minutos. |
| Llenar el volumen de la Redis al 98 % | «volumen por encima del 85 %» a los 4 min. Al apagar la Redis se resolvió solo, porque un volumen sin montar no se mide. |
| Apagar la Redis | «base de datos que no responde: cola» a los 2 min; volvió al encenderla. |
| Apagar el único nodo de trabajo de `mcpapps-do` | No llegó nada: vmagent y `kube-state-metrics` solo podían correr en ese nodo y el clúster dejó de enviar. Corregido: nueva regla «el clúster dejó de enviar métricas» (llegó al aplicar el testigo de nuevo) y vmagent y `kube-state-metrics` pasan al nodo de control; tras aplicar la plataforma, «(resuelto)» y «nodo que no está listo: mcpapps-do-web-1». Al encender el nodo, «(resuelto)». |
| `platform_apply` con ese nodo apagado | Fallaba a los 5 min esperando a `node-exporter` en el nodo caído. Corregido: terminó en 2 min diciendo que falta en un nodo. |
| Carga del testigo de 2 GB con tres clústeres | Unas 17 300 series (de 3 500 a 8 000 por clúster) y 580 muestras por segundo; memoria al 48 %, carga casi 0. Con dos clústeres estaba al 41 %. |
| Borrar | Los tres clústeres (con sus discos) y el testigo, por el MCP. |

No se provocaron el disco de un nodo ni la memoria de un nodo: son la misma consulta que el volumen, con otra métrica.

**Un clúster en Google Cloud**, el mismo día y por el MCP: testigo en sfo3 y clúster `gnl` en us-central1 (1 nodo de control y 1 nodo), con una cuenta de servicio con solo los tres roles de `requirements`. El clúster se creó en 2 min 54 s y sus métricas llegaron al testigo de DigitalOcean por el 443: los cinco trabajos arriba y 4 100 series. Un contenedor que termina al arrancar dio «contenedor que reinició 3 veces o más» a los 3 min y «réplicas que faltan» a los 10 min, como debe; al borrarlo, «(resuelto)». `destroy` y `witness_remove` no dejaron máquinas, direcciones ni discos.

### Cuántos clústeres caben en un testigo de 2 GB

El 8 de diciembre de 2026, un testigo recién creado por el MCP (`s-1vcpu-2gb`) recibió las métricas de clústeres simulados: un script enviaba cada 30 s, con la llave de escribir y como vmagent (remote write con zstd), 6 000 series por clúster, el tamaño de un clúster pequeño real (los de las pruebas tenían de 3 500 a 8 000). Cinco minutos por etapa:

| Clústeres | Series | Memoria del testigo | Carga | Contar todas las series | Una consulta de panel (1 h) | Envíos fallidos |
|---|---|---|---|---|---|---|
| 0 | 0 | 40 % | 0,7 al arrancar | 0,1 s | 0,1 s | — |
| 3 | 18 000 | 41-43 % | 0,1-0,3 | 0,2-0,3 s | 0,08 s | 0 de 30 |
| 6 | 36 000 | 42-43 % | 0,0-0,2 | 0,4-0,6 s | 0,09 s | 0 de 60 |
| 10 | 60 000 | 43-45 % | 0,0-0,1 | 0,4-0,8 s | 0,09 s | 0 de 100 |
| 15 | 90 000 | 46-49 % | 0,0-0,1 | 0,8-1,4 s | 0,1 s | 0 de 150 |
| 20 | 120 000 | 51-55 % | 0,0-0,2 | 0,8-1,7 s | 0,1 s | 0 de 200 |

La memoria y la CPU no son el límite: con 20 clústeres quedó casi la mitad libre. El límite es el disco: en 25 minutos se escribieron 42 MiB para 3,2 millones de muestras, unos 13 bytes por muestra, porque los datos recién llegados aún no se compactan y los simulados se comprimen peor que los reales. VictoriaMetrics suele quedar en torno a 1 byte por muestra una vez compactado; un clúster de 6 000 series manda unos 520 millones de muestras en 30 días, así que se estima entre 0,5 y 1 GiB por clúster y mes: `disk: 20` con `retention: 30` daría para unos 15 a 20 clústeres pequeños. No se midió durante días; para eso está el aviso del volumen al 90 %.

### Dos clústeres y el volumen lleno

En DigitalOcean, el 8 de diciembre de 2026, **todo por el MCP** (un cliente que lanza `src/mcp.ts` y llama una herramienta por vez, con los tokens guardados cifrados): testigo `vigia` en sfo3 (`disk: 10`) y dos clústeres en nyc3 de 1 nodo de control y 1 nodo, `tel-do` con una Redis y `mcpapps-do` con una app de Pushgateway.

| Paso | Resultado |
|---|---|
| `check`, `witness_plan` / `witness_apply`, `plan` / `apply` de los dos a la vez | Testigo en 2 min 47 s; clústeres en 6 min 10 s y 4 min 59 s. |
| Dos clústeres en el mismo testigo | `telemetry_query` dio cada trabajo por separado con su etiqueta `cluster`; `redis_up` solo en `tel-do`. |
| `metrics: {}` en la app y `apps_plan` / `apps_apply` | La réplica se reemplazó una vez y la app se leyó en el trabajo `apps` 75 s después. El plan no decía nada de las métricas: ahora dice «its metrics read at :9091/metrics». |
| Llenar el volumen (con el testigo apagado, una máquina auxiliar lo montó y lo llenó dejando 4 MiB) | VictoriaMetrics arrancó en solo lectura («the storage is in read-only mode») y respondió 503 a los clústeres. Las consultas y Grafana siguieron funcionando con los datos viejos, pero el panel quedó vacío a los 5 minutos, sin decir por qué, y nadie avisó. vmagent guardó lo pendiente en su disco sin descartar nada. |
| Vaciarlo de nuevo | En 2 minutos vmagent envió todo lo guardado: 30 muestras de 30 posibles en los últimos 15 minutos. |
| Con el arreglo (testigo aplicado de nuevo) y el volumen lleno otra vez | Llegó por ntfy «[stardust] el volumen de las métricas está al 100 %», y `telemetry_query` empezó su respuesta con la advertencia. |
| Subir `disk` a 15 y `witness_plan` / `witness_apply` | El plan agrandó el volumen y reemplazó la máquina, sin borrar nada; 3 min 39 s. VictoriaMetrics volvió a guardar y no faltó ninguna muestra: 60 de 60 en 30 minutos. |
| `destroy_plan` / `destroy` y `witness_remove` | Se borró todo; nada quedó en la cuenta. |

Lo que encontró la prueba, ya corregido:

- Con el volumen lleno nadie avisaba. Ahora el testigo avisa por sus canales (ntfy o correo) al pasar del 90 %, y otra vez al bajar del 85 % en la misma máquina; `telemetry_query` lo dice al principio de su respuesta.
- Subir `disk` agrandaba el volumen pero no su sistema de archivos, que se quedaba del tamaño de antes. Ahora un cambio de `disk` reemplaza la máquina y su arranque agranda el sistema de archivos (`resize2fs`).
- `apps_plan` no decía que se leerían las métricas de la app.

### Por el MCP, con un token limitado

El mismo día, como lo hace el agente: un cliente MCP lanzó el servidor (`bun src/mcp.ts`) y llamó a una herramienta por vez. Los tokens estaban guardados cifrados (`credentials-set`), no en el entorno. El del testigo tenía **solo** los permisos que pide `requirements`, `block_storage` incluido.

| Paso | Resultado |
|---|---|
| `requirements` y `check` del testigo | Pidió los permisos de `block_storage`; el token resultó válido. |
| `witness_plan` / `witness_apply` | 13 USD al mes; creado en 2 min 47 s, volumen incluido: el token limitado bastó. |
| `plan` / `apply` del clúster | El `apply` se cortó a los 3 min (se cerró la sesión) justo cuando movía el estado al clúster. El siguiente `plan` no pudo arrancar: OpenTofu pedía confirmar la migración del estado. Ya corregido: `plan` termina esa migración y sigue. Con eso, `plan` no tuvo cambios de máquinas y el nuevo `apply` instaló la plataforma y la telemetría en 7 min. |
| `telemetry_query` | Los 6 trabajos arriba; `mysql_up`, `redis_up` y `cnpg_collector_up` en 1; CPU por nodo. Una consulta mal escrita devolvió el error de VictoriaMetrics. |
| `telemetry_open` | Dio la dirección; el panel `stardust` respondió con sus 22 paneles; sin la cookie, 403. |
| `destroy_plan` / `destroy` | Listó los 3 discos y su costo; con `volumes: delete` borró 12 recursos y los 3 discos. |
| `witness_remove_plan` / `witness_remove` | Borró los 7 recursos con el token limitado; nada quedó en la cuenta. |

Lo que encontró, ya corregido:

- Un `apply` cortado mientras movía el estado al clúster dejaba el clúster sin poder planificarse. Ahora `plan` (y `rollout`) terminan ese movimiento.
- El `plan` del MCP no decía qué instalaría la plataforma ni comprobaba sus credenciales antes de crear las máquinas, como sí hace la CLI. Ahora lo hace.
- `witness_remove_plan` no decía que se borra el volumen con todas las métricas. Ahora lo dice.

### En Vultr y en Google Cloud

El 8 de diciembre de 2026, con la CLI: testigo `wt-vultr` en Vultr `ewr` (`telemetry: { disk: 20, retention: 7 }`, disco NVMe) y testigo `wt-gcp` en Google Cloud `us-central1` (`disk: 10`, proyecto `stardust-pruebas`), y el clúster `wt-do` en DigitalOcean nyc1 (1 nodo de control y 1 nodo pequeños, Redis `colas`), que mandó sus métricas primero a uno y después al otro.

| Paso | Google Cloud | Vultr |
|---|---|---|
| Crear el testigo | 8 recursos; respondió con el script de arranque (sin cloud-init) y el disco montado | 7 recursos; la máquina se creó pero su servidor no respondía (abajo). Arreglado, respondió |
| Métricas del clúster | Nodos, pods, kubelet, kube-state-metrics y el exporter de Redis | Las mismas, al cambiar `telemetry.witness` con `platform --yes` |
| Grafana (`--open`) | El panel `stardust` con las series de `wt-do` | — |
| Aviso de prueba (`--test`) | Llegó por ntfy | Llegó por ntfy |
| Crecer el disco (reemplaza la máquina) | 10 → 15 GiB en 3 min 51 s; 34 muestras antes y 152 después: no se perdió nada | 25 → 30 GiB en 3 min 53 s; 30 muestras antes y 148 después |
| Borrar | Todo, a la vez que el clúster | Falló una vez al soltar la IP (abajo); a la segunda, nada quedó |

Lo que encontró:

- **La imagen de Debian de Vultr trae UFW activo**, con solo SSH abierto: el servidor del testigo no respondía a nadie, aunque el firewall de Vultr dejaba pasar el 443. Se vio en la consola de la máquina (`[UFW BLOCK] … DPT=443`). Arreglado: el arranque abre en UFW los puertos del testigo cuando está activo. Afectaba a todo testigo en Vultr, con o sin telemetría.
- **Vultr cambia los datos de arranque sin reiniciar desde cero**, y cloud-init no vuelve a correr: un cambio del testigo no se habría aplicado nunca. Arreglado: un cambio de ellos reemplaza la máquina, como en los otros proveedores.
- **Al borrar el testigo de Vultr, la IP reservada no se suelta enseguida** después de borrar la máquina ("The server must be closed to detach this IP"): `--remove --yes` falla una vez y a la segunda termina. Desde ese mismo día stardust espera 15 s y vuelve a correr el borrado por su cuenta, hasta unos 2 minutos, cuando aparece ese error (`tofuDestroy` en `src/engine.ts`, el mismo para el clúster, el testigo y la cache); solo con pruebas automáticas, sin repetirlo en Vultr.
- **Una variable de awk llamada `system`** (una función de awk) hacía fallar la búsqueda del disco en Vultr; lo encontró una prueba automática antes de la nube.

### Los logs en DigitalOcean

El 9 de diciembre de 2026, con la CLI y el MCP: testigo `lg-witness` en sfo3 (`telemetry: { disk: 10, retention: 7, logs: { retention: 3 }, alerts: { logErrors: { perMinute: 20, minutes: 2 } } }`) y clúster `lg-do` en nyc1 (1 nodo de control y 1 nodo pequeños). Un pod de busybox con la etiqueta `stardust.dev/app: noisy` escribía, una vez por segundo, una línea normal, una línea de error con una contraseña, un token, una URL de base de datos con su contraseña y una cabecera `Authorization: Bearer` (todos falsos), y un marcador numerado.

| Paso | Resultado |
|---|---|
| Crear el testigo | Respondió después de `--plan-id`, con VictoriaLogs y su plugin de Grafana instalados en el volumen; sus datos de arranque, con los archivos grandes comprimidos, unos 28 KiB. |
| Crear el clúster | `apply` instaló la telemetría con Vector en los dos nodos en 50 s. |
| Etiquetas | Cada línea con `cluster`, `namespace`, `pod`, `container`, `app` (`noisy`), `node` y `stream`. |
| Quitar secretos | `password=[REDACTED] token=[REDACTED] mysql://root:[REDACTED]@db:3306/shop Authorization: Bearer [REDACTED]`; buscar en el testigo los cuatro secretos falsos no encontró nada. |
| Reiniciar Vector | Las líneas del pod llegaron otra vez 18 s después; en cinco reinicios, 370 marcadores en 370 segundos: ninguno perdido, ninguno repetido. |
| Un pod que vivió 8 segundos | Su línea estaba, sin el secreto. |
| Borrar el pod | `telemetry_logs` (por el MCP) dio sus 4 últimas líneas, hasta el segundo en que se borró; `| stats by (pod) count()` dio sus líneas de error y las del pod nuevo. |
| Aviso de líneas de error | "lg-do: app con más de 20 líneas de error por minuto" llegó por ntfy a los 2 minutos (53 líneas), y "(resuelto)" cuando las líneas pararon. |
| Grafana | La fila `Logs` debajo de las métricas: las líneas del clúster elegido, sin secretos, y las líneas de error por minuto de `noisy`. |
| Lo que gasta Vector | De 1 a 6 m de CPU y de 31 a 40 MiB de memoria por nodo. |
| Destruir el clúster | `destroy` borró sus 12 recursos; después `telemetry_logs` seguía dando sus 2852 líneas, la última del segundo en que se borró el despliegue de prueba. |

Lo que encontró la prueba, ya corregido:

- **Vector 0.63 no reemplazaba `${STARDUST_INGEST_KEY}`** en su configuración: mandaba ese texto como llave, el testigo respondía 403 y Vector descartaba las líneas sin reintentar (un 4xx no se reintenta). Ahora Vector lee la llave del archivo de su secreto (`SECRET[telemetry.ingest]`, su backend `directory`), como vmagent.
- **Vector buscaba archivos de log nuevos cada 60 s**: después de reiniciarse empezaba hasta un minuto tarde, y un pod que viviera menos podía perderse. Ahora cada 5 s.
- `telemetry_logs` mostraba `? ? ?/?` en las filas de un `stats`: ahora muestra sus campos.

## Sin probar todavía

- **Los logs durante días, con apps reales**: cuánto del volumen ocupan de verdad (los 100 MiB al día por clúster pequeño son una estimación), y VictoriaLogs borrando sus días más viejos al llegar a la mitad del volumen.
- **Los logs en testigos de Vultr y Google Cloud**, y con clústeres en Vultr y Google Cloud (Talos escribe los logs en `/var/log/pods` en todos los proveedores, pero solo se vio en DigitalOcean).
- **El aviso de líneas de error** con los errores de una app real (una traza de Laravel): solo se probó con un pod de prueba.

- **El testigo con telemetría en Vultr**, en las regiones de disco HDD (`storage_opt`, 40 GiB como mínimo), y con el usuario que crea `vultr_setup` (la prueba usó la llave del usuario `stardust-pruebas`).
- **El testigo en Google Cloud sin telemetría**, y con `dns`. Y que basten exactamente los tres roles de `requirements`: la cuenta de la prueba tenía además `compute.publicIpAdmin`.
- El disco del testigo durante semanas, con datos reales: cuánto ocupa de verdad cada clúster una vez compactado.
- Los avisos por correo: solo se probó ntfy.
- Las reglas de disco y memoria de un nodo con un nodo de verdad lleno.
