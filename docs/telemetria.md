# Telemetría

> **Sin probar en una nube todavía.** Lo que hay está cubierto por pruebas automáticas (`test/telemetry.test.ts`, `test/witness-server.test.ts`): los manifiestos, la compilación del testigo, las rutas y las llaves del servidor, la consulta y la página local de Grafana. Falta comprobar en DigitalOcean que el testigo instala VictoriaMetrics y Grafana, que las métricas llegan y que el panel las muestra.

Las métricas de los clústeres (CPU, memoria, disco y red de cada nodo; CPU, memoria y reinicios de cada pod; uso de los volúmenes; PostgreSQL, MySQL y Redis) se guardan en el [testigo](witness.md), fuera de los clústeres, y se ven en Grafana. Un clúster caído no se lleva consigo las métricas que explican por qué cayó.

Todo es software abierto: [VictoriaMetrics](https://victoriametrics.com) guarda las métricas, [Grafana](https://grafana.com) las muestra y, en cada clúster, `vmagent` las recoge y las envía.

## Cómo se activa

En el spec del testigo (solo en DigitalOcean por ahora):

```yaml
witness:
  name: vigia
  provider: digitalocean
  region: sfo3
  telemetry:
    disk: 20       # GiB del volumen de las métricas (de 10 a 1000)
    retention: 30  # días que se guardan (de 7 a 3650)
```

`witness_plan` y `witness_apply` (o `stardust witness vigia.yaml`). Luego, en el spec de cada clúster:

```yaml
platform:
  telemetry: { witness: vigia.yaml }
```

y `platform_plan` / `platform_apply` (o `plan` y `apply`, que instalan la plataforma). La ruta va desde la carpeta del spec del clúster, como la de `monitor`.

Para dejar de enviar métricas, se quita `telemetry` del spec del clúster y se aplica de nuevo: se borra lo que se instaló en el clúster y las métricas ya enviadas siguen en el testigo.

## Costo

Con telemetría el testigo usa una máquina de 2 GB (`s-1vcpu-2gb`, 12 USD al mes en vez de 6) y un volumen propio (0,10 USD por GiB al mes: 2 USD con 20 GiB). El plan muestra el total.

En cada clúster, los agentes piden en total unos 100 m de CPU y 300 MiB de memoria, más 10 m y 32 MiB por cada nodo y por cada base MySQL o Redis.

## Qué se instala

**En el testigo**

| Pieza | Para qué |
|---|---|
| VictoriaMetrics 1.157 (un solo binario) | Guarda las métricas en el volumen. Escucha solo en la máquina (`127.0.0.1:8428`). |
| Grafana 13.3 (paquete oficial) | Muestra el panel `stardust`. Escucha solo en la máquina (`127.0.0.1:3000`). |
| Un volumen de DigitalOcean | Guarda los datos de los dos. Si la máquina se reemplaza, el volumen se conserva. Puede crecer pero no encogerse; el plan avisa si se va a borrar. |

Los dos se descargan comprobando su suma publicada. El único puerto abierto sigue siendo el 443: el servidor del testigo deja pasar las métricas y las consultas según la llave.

**En el clúster** (espacio de nombres `stardust-telemetry`)

| Pieza | Qué mide |
|---|---|
| `vmagent` | Recoge cada 30 s y envía al testigo. Si el testigo no responde, guarda hasta 400 MB en su disco y los envía después. |
| `node-exporter` (uno por nodo) | CPU, memoria, disco y red de cada nodo. |
| `kube-state-metrics` | Pods que reinician o no arrancan, réplicas de cada despliegue. No lee los secretos. |
| Las métricas de los kubelets | CPU y memoria de cada contenedor, uso de cada volumen. |
| PostgreSQL | Sus propias métricas (CloudNativePG las publica). |
| Un exporter por base MySQL y por Redis | Conexiones, consultas, memoria, llaves. Leen la contraseña del secreto de su base. |
| Las apps que lo pidan | Con las anotaciones `prometheus.io/scrape: "true"` y `prometheus.io/port` en sus pods. |

Cada métrica lleva la etiqueta `cluster` con el nombre del clúster, así que varios clústeres comparten el testigo y el panel deja elegir cuál ver.

Todas las imágenes están fijadas por su huella (`@sha256:`).

## Llaves

Las dos salen de `STARDUST_BACKUP_PASSWORD`, como la del monitor, y no se parecen entre sí:

- **La de escribir** la tiene cada clúster: solo puede enviar métricas, no leerlas.
- **La de leer** queda en la computadora del usuario: consulta las métricas y abre Grafana. Nunca llega al navegador.

Las rutas de administración de VictoriaMetrics (borrar series, etc.) no pasan por el servidor del testigo con ninguna llave.

## Cómo verlas

**Desde Claude Code**: `telemetry_query` hace una consulta PromQL y devuelve una línea por serie; `telemetry_open` da una dirección `http://127.0.0.1:…` para abrir Grafana en el navegador. Esa dirección solo sirve en esta computadora y durante 2 horas.

**Desde la terminal**:

```sh
bun run cli -- witness vigia.yaml --query 'sum by (cluster, instance) (rate(node_cpu_seconds_total{mode!="idle"}[5m]))'
bun run cli -- witness vigia.yaml --open
```

Consultas útiles:

| Pregunta | PromQL |
|---|---|
| CPU de cada nodo | `sum by (cluster, instance) (rate(node_cpu_seconds_total{mode!="idle"}[5m]))` |
| Memoria libre de cada nodo | `node_memory_MemAvailable_bytes` |
| Pods que reiniciaron en la última hora | `increase(kube_pod_container_status_restarts_total[1h]) > 0` |
| Volúmenes por encima del 80 % | `kubelet_volume_stats_used_bytes / kubelet_volume_stats_capacity_bytes > 0.8` |
| ¿Responden las bases? | `pg_up`, `mysql_up`, `redis_up` |

## Si algo falla

| Síntoma | Qué hacer |
|---|---|
| «keeps no telemetry» | El spec del testigo no tiene `telemetry`. Agregarlo y aplicar el testigo antes que el clúster. |
| «has keys made from another STARDUST_BACKUP_PASSWORD» | La contraseña de esta computadora no es la del testigo. |
| «No data» | El clúster aún no aplicó `platform.telemetry`, o `vmagent` no llega al testigo: `kubectl -n stardust-telemetry logs deploy/vmagent`. |
| Grafana responde 502 | Grafana no arrancó en el testigo (en la primera creación tarda unos minutos en instalarse). |

## Sin probar todavía

- Todo en una nube real: creación del testigo con el volumen, la instalación en el arranque, la llegada de las métricas y el panel.
- Que `node-exporter` funcione en Talos con el espacio de nombres en `privileged`.
- Que el token del testigo baste con los permisos de `block_storage` que pide `requirements` (vea [tokens.md](tokens.md)).
- Reemplazar la máquina del testigo sin perder las métricas del volumen.
