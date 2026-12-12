# Qué está desplegado: el inventario

Cada clúster guarda su estado en `.stardust/<name>` de la carpeta desde la que se desplegó, y un testigo o una cache en `.stardust/witness-<name>` y `.stardust/cache-<name>`. Con varios clústeres, pruebas y entornos, eso son varias carpetas, y nada más dice dónde están todos, cuáles existen todavía o cuánto cuestan. El inventario lo dice.

## La lista

Cada `apply` (también `activate`), `witness_apply` y `cache_apply` escribe una línea en `inventory.json` del directorio de stardust, donde se guardan las credenciales (`~/.stardust`, o `$STARDUST_HOME`): el nombre, el tipo (clúster, testigo o cache), el proveedor y la región, el archivo de la spec, la carpeta de su estado, cuándo cambió por última vez, la estimación de su costo mensual y, para un clúster, el testigo al que manda sus métricas y logs. `destroy`, `witness_remove` y `cache_remove` la quitan. No guarda ningún secreto.

Un clúster se escribe en cuanto existen sus máquinas, aunque luego falle un paso dentro de él. Una spec dada a `plan` como texto (no como archivo) deja vacío el archivo de la spec; se usa en su lugar la última spec aplicada, en su carpeta de estado.

## Clústeres creados antes de que existiera

La lista empieza vacía. `inventory` agrega lo que encuentra en el `.stardust` de la carpeta en la que corre, y de las carpetas que se le dan (`folders` en el MCP, `stardust list <carpeta> ...` en la CLI):

- Un clúster mientras su carpeta tenga `applied.yaml` (destroy lo borra). Su archivo de spec es el que `plan` anotó, o el archivo YAML con su nombre en la carpeta de la spec o hasta dos niveles bajo la carpeta dada.
- Un testigo o una cache mientras su estado en disco tenga recursos. Su spec se busca igual; sin ella, su proveedor y región no se conocen.

Una vez agregado, se queda hasta que se destruye o se quita. No hace falta agregar nada a mano a la lista: basta con dar la carpeta una vez.

## `inventory` y `stardust list`

```bash
stardust list                                  # lo que desplegó este computador
stardust list ~/work/shop ~/work/tests         # primero agrega lo desplegado desde esas carpetas
stardust list --offline                        # sin preguntar a los proveedores
```

Para cada entrada, solo leyendo:

- **Si responde:** la API de Kubernetes de un clúster (`/readyz`, 5 segundos, con el `kubeconfig` de su carpeta), el HTTPS de un testigo (`/health`). A una cache no se le pregunta.
- **Si el proveedor todavía lo tiene:** cuántos de sus recursos se encontraron, o `GONE` cuando se leyó el proveedor y no tiene nada suyo (destruido desde otro lado, o borrado en la consola). `not checked` cuando este computador no tiene un token de esa cuenta.
- **Cuánto cuesta al mes:** un clúster según la última spec aplicada (así cuenta un rollout), un testigo y una cache según su spec. Y un total.

Luego **lo que sobra**: todo lo que los proveedores tienen que creó stardust y que ninguna entrada reclama, agrupado por clúster, testigo o cache, con lo que cuesta cada uno. Es el caso de una prueba destruida a medias, o de una carpeta de estado que se borró. Para cada uno dice qué hacer: si su carpeta de estado está en este computador, `inventory` con esa carpeta lo agrega y `destroy_plan` (o `witness_remove_plan`, `cache_remove_plan`) con su spec lo borra; si no, dónde borrarlo en la consola del proveedor. **Nunca borra nada.**

Tarda de unos segundos a un minuto. El agente lo llama cuando el usuario pregunta qué tiene corriendo o cuánto cuesta, y antes de terminar una prueba, para comprobar que nada sigue cobrando.

## Cómo se encuentra lo que sobra

Con cada token de proveedor que tiene este computador: los del entorno, y los de cada archivo cifrado de credenciales del directorio de stardust (abiertos con `STARDUST_SECRETS_PASSWORD`; sin ella solo se usan los del entorno, y lo dice), esté o no su clúster en la lista. Cada token se usa una vez, y un recurso visto con dos tokens de una cuenta cuenta una vez. Solo peticiones `GET`.

| Proveedor | Qué se lee | Cómo se sabe que es de stardust |
|---|---|---|
| DigitalOcean | Droplets, balanceadores, volúmenes, imágenes propias | La etiqueta `stardust-<cluster>` de los nodos; `stardust-<cluster>-volumes` de los discos; los nombres `stardust-witness-<name>`, `stardust-telemetry-<name>`, `stardust-cache-<name>`, `<cluster>-talos-<version>` y `stardust-talos-<version>`; un balanceador por sus droplets, o llamado `<cluster>-api` |
| Vultr | Instancias, balanceadores, block storage | La etiqueta `stardust-<cluster>`; las etiquetas `stardust-witness-<name>` y `stardust-<cluster>-pvc-<id>`; un balanceador por sus instancias, o etiquetado `<cluster>-api` |
| Hetzner | Servidores, balanceadores | Las etiquetas `stardust-cluster` y `stardust-witness` |
| Google Cloud | Instancias, discos (con la llave y el proyecto de `GOOGLE_CREDENTIALS` y `GOOGLE_PROJECT`) | Las etiquetas `stardust-cluster`, `stardust-witness` y `stardust-volumes` |
| AWS | Instancias, Elastic IPs, balanceadores y discos, en cada región del catálogo (con la llave de `AWS_ACCESS_KEY_ID` y `AWS_SECRET_ACCESS_KEY`) | Las etiquetas `stardust-cluster` y `stardust-volumes` |

No necesita ningún permiso nuevo: cada tipo se lee con los permisos que los tokens ya tienen para crearlo (`droplet:read`, `load_balancer:read`, `block_storage:read`, `image:read` en DigitalOcean). Un token que no puede leer un tipo (el token de DigitalOcean de un testigo no puede listar balanceadores) es una nota, salvo que otro token del mismo proveedor lo haya leído.

Lo que no ve: direcciones reservadas sin asignar a una máquina (no llevan etiqueta), snapshots, el bucket de Spaces o R2 de las copias ([`backups_remove_plan`](digitalocean.md) dice qué hay en él), registros DNS, las reglas de reenvío de Google, y recursos de una cuenta cuyo token no está en este computador. Los precios son de lista: los droplets de DigitalOcean como los da su API, el resto según el catálogo.

## Por nombre

Las herramientas de lectura toman un clúster por su nombre en vez de la ruta de su spec, desde la lista: `status`, `logs`, `app_logs`, `drift` y `database_backups` (`cluster: "shop"`), y `telemetry_query`, `telemetry_logs` y `telemetry_open` (`witness: "vigia"`, o `cluster: "shop"` para el testigo al que ese clúster manda su telemetría). La carpeta de su estado es la de la lista, así que funcionan desde cualquier carpeta. `specFile` sigue funcionando.

- Un nombre desconocido lista los que este computador conoce, y dice que `inventory` con una carpeta agrega uno desplegado antes de que existiera la lista.
- Dos clústeres con el mismo nombre, desplegados desde carpetas distintas (una prueba y producción con el mismo nombre), son ambiguos: los lista a ambos, y `specFile` elige uno.
- En la CLI, `stardust status shop`, `stardust logs shop --app web` y `stardust drift shop`.
- A través del [gateway](remote-access.md) un nombre se rechaza: allí las specs son rutas del repositorio, y la lista propia del gateway se saltaría los roles. `inventory` tampoco se ofrece por él: lee todos los tokens del computador de su dueño.

## Probado

El 9 de diciembre de 2026, solo leyendo, desde este computador:

| Qué | Resultado |
|---|---|
| `stardust list <carpeta de goliiive>`, con la lista vacía | Encontró `goliiive-prueba` (DigitalOcean `nyc1`) en la carpeta, con su spec; su API respondió, el proveedor tenía 6 de sus recursos, unos 132.10 USD al mes |
| Cuentas | El token de DigitalOcean del entorno y de 7 archivos de credenciales (5 tokens distintos) y 3 llaves de Google Cloud del proyecto `stardust-pruebas`; nada sobrante en ninguna. 4.6 s en total |
| `stardust status goliiive-prueba` y `stardust logs goliiive-prueba --app cache`, desde otra carpeta | El estado y las líneas del Redis, con la carpeta de estado de la lista; la respuesta dice que leyó en vivo y que ningún testigo guarda los logs de ese clúster |
| Un nombre desconocido | Listó `goliiive-prueba` con su región y su spec |

Con un clúster de prueba (`tel-do`, DigitalOcean `nyc3`) y su testigo (`vigia`, `tor1`), el mismo día:

| Qué | Resultado |
|---|---|
| `apply` y el apply del testigo | Ambos en la lista con su spec, carpeta de estado y costo (48.20 y 13.00 USD al mes); `list` los vio responder, con 5 y 2 recursos en DigitalOcean, total 193.30 USD al mes, en 5 s |
| Sus dos líneas quitadas a mano de la lista, con las máquinas corriendo | `list` mostró ambos como sobrantes: los 2 droplets, la imagen propia y los 2 discos de `tel-do` (48.21 USD) y el droplet y el volumen de `vigia` (13.00 USD), con qué hacer |
| `list ~/stardust-tools/inv-test` | Volvió a agregar ambos desde su carpeta de estado, nada sobrante |
| `destroy` y la eliminación del testigo | Cada uno quitó su línea; `list` no encontró nada sobrante, y la API de DigitalOcean no tenía ninguna dirección reservada |
| Por el MCP: `inventory`, `status` y `logs` con `cluster: "goliiive-prueba"`, `drift` con un nombre desconocido | Las mismas respuestas que la CLI; el nombre desconocido listó el conocido |

No probado: recursos sobrantes en Vultr, Hetzner, Google Cloud y AWS (AWS solo con tests unitarios) (Google Cloud se leyó, sin nada de stardust), un balanceador que quedó sin sus droplets, dos clústeres con el mismo nombre, y el rechazo de un nombre a través de un gateway real (solo pruebas automáticas).
