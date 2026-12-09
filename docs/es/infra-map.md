# El mapa de un despliegue

`diagram` dibuja las máquinas de un clúster. Un despliegue suele ser más que eso: los dos clústeres de un par en dos nubes, un testigo en una tercera que guarda sus métricas y responde su DNS, una cache que guarda la imagen de Talos y una base de datos fuera de stardust a la que llegan las apps. `infra_map` (desde la CLI, `stardust map`) lo dibuja todo y cómo se conecta, a partir de los specs, como un diagrama Mermaid que el agente muestra tal cual, y devuelve el mismo grafo como JSON para otras herramientas.

Solo lee. Sin `live`, lee archivos de spec y nada más: ninguna nube, ningún clúster, ningún archivo de secretos y nada de Infisical.

## Qué lee

Dale un spec, o varios que no estén enlazados entre sí. Sigue lo que cada spec señala, desde la carpeta de ese spec:

- `pair.with`: el otro clúster de un par.
- `standby.of`: el clúster principal de un suplente.
- `platform.telemetry.witness`, `monitor.witness` y los testigos de `traffic`: los specs de los testigos.
- `cache`: el spec de la cache.

Un archivo que falta o no es válido se dibuja como un nodo rojo, y el mapa dice por qué en `Warnings`, así que el resto se dibuja igual.

Nombrar clústeres (`cluster: "<nombre>"`) en vez de archivos, y un mapa de todo lo que hay en un inventario, todavía no existen: cuando stardust lleve un registro de sus clústeres, se convertirán en archivos de spec antes del resto del mapa, que queda igual.

## Qué dibuja

- **Cada nube** es un subgrafo y, dentro, **cada clúster**: su nombre, región y papel (`main of`, `standby of`, `cold standby of`, o `pair with` cuando los specs no dicen cuál es el principal), sus máquinas por pool (cantidad, tamaño, rango de autoescalado) y el balanceador de cada pool con sus puertos.
- **Apps** (con `detail: full`): réplicas o su rango de autoescalado, la etiqueta de la imagen, los dominios (el primero y cuántos más) y `stops on the standby` o `stopped while standby` para las apps sin puerto, que un suplente no ejecuta.
- **Plataforma** (con `detail: full`): cada MySQL, PostgreSQL (instancias y tamaño) y Redis, las copias que un suplente guarda de las bases de datos de su principal (con el motor y el tamaño de las del principal), y los volúmenes. Sale una arista de cada app a la base de datos y al Redis que nombra.
- **Entre apps** (con `detail: full`): una arista de una app a otra app del mismo clúster a la que apunta su `env` en claro (vea [Cómo se encuentran las llamadas entre apps](#cómo-se-encuentran-las-llamadas-entre-apps)).
- **Fuera de stardust**: bases de datos y brokers a los que apunta el `env` en claro de las apps, y lo que la llamada nombra en `external`.
- **Entre clústeres**: los visitantes, por Cloudflare o por el DNS de los testigos, hacia los balanceadores de ambos clústeres, con los dominios; la copia de las bases de datos de un par o suplente (punteada; en ambos sentidos cuando no se sabe cuál es el principal); métricas y logs hacia el testigo (punteado); los reportes de `monitor`; la imagen de Talos (y las imágenes de las apps, con registry) desde la cache (punteado).
- **Testigos y caches** son nodos propios, en su nube: región y lo que guardan (métricas, logs, la zona DNS; las versiones de Talos y el registry).

Los colores son los de `diagram`: máquinas y bases de datos en azul, apps en verde, balanceadores y tráfico en ámbar; lo que stardust no ejecuta en gris, una app detenida punteada y un spec que no se pudo leer en rojo.

## Vista general y completa

`detail: overview` dibuja los clústeres, los testigos, las caches y las aristas entre ellos, y deja fuera las apps y la plataforma: una arista de una app hacia algo fuera de su clúster sale entonces del clúster. Es la que se muestra después de diseñar un par o más de un clúster. `detail: full`, la predeterminada, agrega lo que hay dentro de cada clúster.

## En vivo

Con `live: true` también lee los clústeres desplegados desde esta carpeta (`.stardust/<nombre>/kubeconfig`), con las mismas lecturas que `status` y `plan`, nunca un cambio:

- cuántos nodos están `Ready`;
- las réplicas listas de cada app;
- cuál clúster de un par es el principal, leído como lo lee `plan`: la arista de la copia va entonces del principal al suplente, y las apps sin puerto del suplente se dibujan detenidas.

Un clúster que no se desplegó desde aquí se dibuja a partir de su spec y dice `not deployed from here`. Uno que no responde dice `does not answer`, y el mapa dice por qué en `Warnings` (sin la dirección en `adminCidrs`, sin `kubectl`...). Solo un clúster que responde dice su papel: de dos clústeres sin desplegar, el papel queda desconocido. Los testigos y las caches no se leen en vivo.

Úselo antes de un failover: muestra cuál clúster es el principal ahora mismo y si el otro está listo para tomar el relevo.

## Lo que está fuera de stardust

Lo que las apps usan y stardust no ejecuta se dibuja solo cuando se puede saber sin leer secretos:

- del `env` en claro del spec (vea abajo);
- de la llamada: `external` es una lista de `{ name, note?, apps? }`, como `{ name: "AWS RDS", note: "MySQL · us-east-1", apps: ["web", "worker"] }`. Las apps nombradas reciben una arista hacia él en cada clúster que las tenga; sin `apps`, cada clúster. Desde la CLI, `--external "AWS RDS=web,worker"`, una vez por cosa.

Una base de datos cuyo host está en un archivo de secretos o en Infisical no se ve: el agente le pregunta al usuario y la pasa en `external`. No hace falta ningún campo del spec para eso.

## Cómo se encuentran las llamadas entre apps

Solo se lee el `env` en claro de cada app en el spec, y solo casos simples:

- **Otra app del mismo clúster**: un valor que es una URL o `host:puerto` cuyo host es el nombre de esa app, con o sin `.stardust-apps`, `.svc` o `.svc.cluster.local` (`http://orders`, `orders:3000`, `http://orders.stardust-apps.svc.cluster.local/api`), o el nombre solo bajo una variable que termina en `HOST`, `SERVICE` o `ADDR`. La arista lleva el nombre de la variable.
- **Una base de datos o broker fuera de stardust**: una URL cuyo esquema lo dice (`mysql://`, `postgres://`, `redis://`, `mongodb://`, `amqp://`...), o un nombre de host con un punto bajo una variable como `DB_HOST`, `DATABASE_URL`, `REDIS_HOST`, `MONGO_URI` o `ANALYTICS_DB_HOST`. Solo se guarda el host: el usuario y la contraseña de una URL nunca llegan al mapa.

Un host en una variable que no parece ninguna de estas (una API en `https://api.example.com`) no se dibuja: páselo en `external` si importa.

## Un ejemplo

Un par en DigitalOcean y Google Cloud, con Cloudflare delante, un testigo en Vultr que guarda las métricas y los logs de ambos, una cache de la imagen de Talos en DigitalOcean, y el MySQL de las apps en AWS RDS, nombrado en `external` (`detail: overview`):

```mermaid
flowchart TB
  n_visitors(["Visitors"])
  subgraph n_cloud_digitalocean["DigitalOcean"]
    subgraph n_cluster_shop_do["shop-do · nyc1 · pair with shop-gcp"]
      n_cluster_shop_do_machines["control plane: 1× small<br/>web: 2× medium (2–4)"]:::cp
      n_cluster_shop_do_lb_web{{"LB web<br/>:80→30080, 443→30443"}}:::lb
    end
    n_cache_images[["Cache images<br/>nyc1<br/>Talos v1.14.7"]]:::ext
  end
  subgraph n_cloud_gcp["Google Cloud"]
    subgraph n_cluster_shop_gcp["shop-gcp · us-east4 · pair with shop-do"]
      n_cluster_shop_gcp_machines["control plane: 1× small<br/>web: 2× small (2–6)"]:::cp
      n_cluster_shop_gcp_lb_web{{"LB web<br/>:80→30080, 443→30443"}}:::lb
    end
  end
  subgraph n_cloud_vultr["Vultr"]
    n_witness_watch[["Witness watch<br/>ewr<br/>metrics · logs"]]:::ext
  end
  subgraph n_cloud_cloudflare["Cloudflare"]
    n_traffic_shop_do_shop_gcp(["Cloudflare load balancer<br/>example.com +3"]):::lb
  end
  subgraph n_cloud_outside["Outside stardust"]
    n_external_AWS_RDS[("AWS RDS<br/>MySQL · us-east-1")]:::ext
  end
  n_visitors -->|"example.com +3"| n_traffic_shop_do_shop_gcp
  n_traffic_shop_do_shop_gcp --> n_cluster_shop_do_lb_web
  n_traffic_shop_do_shop_gcp --> n_cluster_shop_gcp_lb_web
  n_cluster_shop_do_machines <-.->|"pair · apps only"| n_cluster_shop_gcp_machines
  n_cluster_shop_do_machines -.->|"metrics · logs"| n_witness_watch
  n_cache_images -.->|"Talos image"| n_cluster_shop_do_machines
  n_cluster_shop_gcp_machines -.->|"metrics · logs"| n_witness_watch
  n_cluster_shop_do_machines --> n_external_AWS_RDS
  n_cluster_shop_gcp_machines --> n_external_AWS_RDS
  classDef cp fill:#dbeafe,stroke:#1d4ed8,color:#0f172a
  classDef lb fill:#fef3c7,stroke:#b45309,color:#0f172a
  classDef ext fill:#f1f5f9,stroke:#475569,color:#0f172a
```

## Desde la CLI

```bash
stardust map shop-do.yaml                                   # Mermaid, con las apps
stardust map shop-do.yaml --detail overview
stardust map shop-do.yaml --live                            # con lo que dicen los clústeres desplegados desde aquí
stardust map shop-do.yaml --json                            # el grafo
stardust map shop-do.yaml --external "AWS RDS=web,worker"
```

El JSON tiene `nodes` (un `id`, un `kind` como `cluster`, `app`, `database`, `witness` o `external`, las `lines` que muestra el diagrama, el subgrafo `parent` y `attributes`: los dominios completos, la imagen, los tamaños...), `edges` (`from`, `to`, un `kind` como `traffic`, `uses`, `calls`, `replication`, `telemetry`, `monitor` o `image`, un `label`, y `dashed` o `both`) y `warnings`.

El gateway no ofrece la herramienta: sigue rutas de los specs hacia otros specs, que pueden ser de clústeres sobre los que quien llama no tiene rol.

## Probado

El 9 de diciembre de 2026, con specs reales: un par en DigitalOcean y Google Cloud con `traffic: cloudflare`, un testigo en Vultr con telemetría y una cache en DigitalOcean, leídos desde un spec del par, en vista general y completa; y `live: true` contra un clúster en marcha en DigitalOcean (nyc1): 3/3 nodos `Ready` y cada app con sus réplicas listas, leído en pocos segundos. Sin `STARDUST_KUBECTL` ni `kubectl` en el path, el clúster se dibujó como `does not answer` y la advertencia dijo por qué. Los demás casos (un suplente, un suplente en frío, un par con bases de datos y DNS de testigos, el papel de un par leído en vivo, un spec que falta) los cubren pruebas automáticas.

Sin probar todavía: `live` en un par cuyos dos clústeres responden (el papel leído de ambos y la arista de la copia desde el principal), y el diagrama de un despliegue grande en GitHub.
