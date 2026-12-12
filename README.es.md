# stardust

**Hable con su agente de IA. Obtenga un Kubernetes multinube que sobrevive a la caída de un proveedor.**

Infraestructura que sobrevive a la pérdida de una nube entera, para un equipo pequeño, en máquinas baratas, manejada hablando con su agente de IA.

stardust convierte un archivo YAML en su propio clúster de Kubernetes en Hetzner, Vultr, DigitalOcean, Google Cloud o AWS. Puede mantener un segundo clúster en otro proveedor, con sus bases de datos replicadas y sus apps en marcha, y llevar su tráfico allí en cerca de un minuto cuando el primero se cae. Una máquina pequeña en un tercer proveedor vigila a los dos, guarda sus métricas y lo despierta.

Se entrega como un servidor MCP y dos skills, así que usted diseña, despliega y opera todo desde un agente de IA. El mismo motor es una CLI para quien prefiere escribir.

> Las guías detalladas están en [`docs/es/`](docs/es), en español, y en el [sitio de la documentación](https://argenisleon.github.io/stardust/es/). Para agentes sin el servidor MCP, el sitio también tiene [`llms.txt`](https://argenisleon.github.io/stardust/llms.txt) y [`llms-full.txt`](https://argenisleon.github.io/stardust/llms-full.txt) (en inglés). El README en inglés es [README.md](README.md).

## Por qué stardust

Montar la infraestructura de una empresa grande (autoescalado, bases de datos replicadas en otra nube, failover, monitoreo desde fuera, credenciales de mínimo privilegio) suele costarle semanas a un SRE, o lo ata a los servicios gestionados de un solo proveedor. stardust le da esa infraestructura a un equipo pequeño a partir de un archivo de spec:

- **Sobrevive a la pérdida de una nube.** Un clúster suplente en otro proveedor guarda una copia síncrona de sus bases PostgreSQL o MySQL y las mismas apps. `failover` lo promueve en 1 a 3 minutos, sin perder ninguna escritura confirmada en las pruebas. Con `pair`, ningún spec dice cuál clúster es el principal, así que no hay que editar nada tras un failover, y el antiguo principal vuelve como el nuevo suplente. O mantenga el suplente **en frío**: no existe y no cuesta nada hasta que `activate` lo crea desde las copias. ([suplente](docs/es/standby.md), [suplente en frío](docs/es/cold-standby.md))
- **Algo fuera de sus clústeres los vigila.** Un *testigo*, una máquina pequeña en un tercer proveedor (unos 6 USD al mes), recibe un latido de cada clúster, le avisa cuando uno deja de responder o una réplica se desincroniza, sirve el DNS que lleva a los visitantes al clúster que esté vivo, y guarda sus métricas. Un clúster que muere no se lleva consigo las métricas que explican por qué. ([testigo](docs/es/witness.md), [telemetría](docs/es/telemetry.md))
- **Sin servicios gestionados, sin dependencia de un proveedor.** stardust solo usa máquinas virtuales, firewalls y balanceadores de carga. Kubernetes corre sobre [Talos Linux](https://www.talos.dev/), que es suyo. Las bases de datos, Redis, Convex y los volúmenes corren dentro del clúster. El mismo spec sirve en los cinco proveedores, y el estado vive en el propio clúster, no en un bucket de una nube.
- **Escala solo y sin salir de línea.** Los pods escalan con HPA desde el primer despliegue. Los nodos escalan entre un `min` y un `max` con el Cluster Autoscaler oficial, sin ningún grupo de autoescalado del proveedor, y el `max` es su tope de gasto. Las máquinas más grandes o más pequeñas se cambian de un nodo a la vez, sin bajar la capacidad.
- **Seguro por defecto.** Cada token recibe solo los permisos que su trabajo necesita, medidos en pruebas reales y no adivinados. Los tokens se escriben en una página local, nunca en el chat, y se guardan cifrados. Los secretos de las apps van cifrados en el repositorio o se leen de Infisical. Las copias de las bases de datos van cifradas, con recuperación a un punto en el tiempo para PostgreSQL. Talos no tiene SSH ni shell. Las APIs de Kubernetes y de Talos solo responden a las direcciones de `adminCidrs`.
- **Su agente lo maneja, con barandas.** Nada toca la nube sin un plan revisado y su costo mensual. Las acciones destructivas van en dos pasos con un id, los planes caducan, y `apply` se niega a reiniciar máquinas en marcha salvo que usted lo diga. Para un equipo, el gateway da a cada persona un rol por clúster y puede exigir que otra persona aplique el plan.
- **Apps y entornos incluidos.** Declare sus apps en el mismo archivo: GitHub Actions construye la imagen y el clúster la despliega (42 s desde el `git push` en la prueba). Staging y producción son clústeres separados, y `env-diff` le dice en qué se diferencian.
- **Probado en nubes reales, con números.** Más de 100 pruebas en cuentas reales están escritas con sus resultados, y también lo que todavía no se ha probado ([`docs/tests.md`](docs/es/tests.md)).

### Funciona con cualquier agente que hable MCP

El motor es un servidor [MCP](https://modelcontextprotocol.io) estándar, así que cualquier cliente MCP y cualquier modelo puede llamar a sus herramientas. Este repositorio también es un plugin de Claude Code que junta el servidor con dos skills ([`stardust-design`](skills/stardust-design/SKILL.md) y [`stardust-deploy`](skills/stardust-deploy/SKILL.md)). Los skills son Markdown simple y otros agentes pueden seguirlos como instrucciones. stardust solo se ha probado con Claude Code.

## Qué se ha probado

En cuentas reales de nubes ([lista completa](docs/es/tests.md)):

| Qué | Resultado |
|---|---|
| Failover entre dos nubes (DigitalOcean → Vultr), con PostgreSQL | Promovido en 142 s con todas las filas; el suplente rechazó escrituras hasta entonces |
| Failover en Google Cloud, con el DNS del testigo y las máquinas del principal apagadas | El DNS pasó al suplente en 26 s; `failover` en 136 s; 150 de 150 filas |
| Réplica PostgreSQL síncrona en otro clúster | 0 de 330 filas confirmadas perdidas; 23 ms por commit |
| Réplica MySQL semisíncrona en otro clúster | 0 de 218 filas confirmadas perdidas; promovida en 11 s |
| Camino de vuelta (A → B → A), con el antiguo principal como nuevo suplente | Se reincorporó y copió los datos en 2 min 31 s |
| Cambio de tamaño de los nodos con carga (alta disponibilidad) | 0 errores en 81 065 peticiones |
| Autoescalado de nodos de 2 a 4 | Arriba en 62 s; 93 533 peticiones sin errores |
| Apps: `git push` hasta la nueva versión | 42 s |
| Tokens limitados a los permisos que lista `requirements` | El despliegue, el autoscaler, los volúmenes, el balanceador de carga, el testigo y la telemetría funcionaron |

La mayoría de las pruebas corrieron en DigitalOcean; Vultr y Google Cloud tienen las suyas. **Hetzner y AWS todavía no se han desplegado en una cuenta real**: su configuración generada pasa `tofu validate` (AWS también un `tofu plan`), nada más. `traffic: cloudflare` no está probado porque necesita el Load Balancing de pago de Cloudflare; el DNS del testigo hace el mismo trabajo y sí está probado.

## Cómo funciona

```
stardust.yaml ──▶ validate ──▶ diagrama + costo ──▶ plan ──▶ aprobación ──▶ apply
   (spec)                        (Mermaid)         (OpenTofu)               (OpenTofu)
```

1. Usted describe el clúster en YAML con tamaños neutros (`small`, `medium`, `large`).
2. stardust los traduce a los tipos de máquina de cada proveedor y genera la configuración de OpenTofu.
3. Escalar es un cambio en el YAML: `count` para escalar hacia fuera, `size` para escalar hacia arriba.
4. Nada cambia en la nube hasta `apply` o `rollout --run`, que solo aceptan un plan que ya se revisó.
5. Un clúster en marcha cambia con `rollout`, que lo mantiene en línea. `apply` se niega a aplicar un plan que cambia máquinas en marcha todas a la vez, salvo que usted pase `--allow-offline` ([qué más rechaza](docs/es/user-flow.md#lo-que-apply-se-niega-a-hacer)).

**Un clúster por proveedor.** Cada clúster vive en un proveedor y una región. Para estar en varios proveedores usted crea un clúster en cada uno (un archivo de spec por clúster) y les manda el tráfico con DNS o con un balanceador de carga delante. Cada clúster queda más simple, no hay latencia entre nubes dentro de un clúster, y el diseño sigue siendo compatible con Cluster API si stardust lo adopta más adelante.

## Recuperación ante desastres entre nubes

Un clúster B puede ser el **suplente** de un clúster A en otro proveedor:

```yaml
# b.yaml
name: shop-b
provider: vultr
region: ewr
# ... pools con loadBalancer 443 -> 30443, como A
platform:
  storage: true              # discos para las copias
standby:
  of: a.yaml                 # el spec de A
  databases: [shop]          # PostgreSQL o MySQL de la platform de A
  traffic: { witness: [witness.yaml] }   # el DNS del testigo lleva a los visitantes al clúster vivo
apps:                        # las mismas apps que A, mismos dominios
  - { name: web, image: ghcr.io/acme/shop:main, port: 8080, domain: shop.example.com, database: shop }
```

B guarda una copia síncrona de las bases de A y las mismas apps, listas para arrancar. Si A se pierde, `failover` promueve las copias, arranca las apps y manda a los visitantes a B. Después A puede volver como suplente de B. Con `pair` en los dos specs, stardust lee de los clústeres cuál es el principal, así que un failover nunca exige editar un archivo. Vea [`docs/standby.md`](docs/es/standby.md), [`docs/postgresql.md`](docs/es/postgresql.md) y [`docs/mysql.md`](docs/es/mysql.md).

Un suplente también puede ser **en frío**: con `cold: true` en su sección `standby`, B no existe mientras A funciona, así que no cuesta nada más allá del bucket de las copias de A. Cuando A se pierde, `activate` crea B, restaura las bases desde las copias más nuevas de A, arranca las apps y manda los visitantes a B. Tarda de 15 a 30 minutos o más, y pierde lo que cambió después de las copias más nuevas si A no responde: hasta cerca de un minuto en PostgreSQL, y hasta el último volcado en MySQL (con `backups: hourly` en él, una hora). `standby_ready` comprueba que las copias estén ahí y qué tan viejas son. Vea [`docs/cold-standby.md`](docs/es/cold-standby.md#prueba). Probado en DigitalOcean entre dos regiones, con A apagado (12 min, PostgreSQL con todas las filas) y respondiendo (todas las filas en las dos bases); todavía no entre dos nubes.

El [testigo](docs/es/witness.md) vive en un tercer proveedor porque dos clústeres que se vigilan entre sí no distinguen un clúster muerto de un corte de red entre ellos, y si mueren los dos no queda nadie que le avise. El [monitor](docs/es/monitor.md) también puede correr en Cloudflare (Workers y D1) en su lugar.

## Telemetría y avisos

Con `telemetry` en el spec del testigo, cada clúster envía sus métricas al testigo: CPU, memoria, disco y red de cada nodo, CPU, memoria y reinicios de cada pod, uso de los volúmenes, y PostgreSQL, MySQL y Redis. Las apps que exponen un puerto `metrics` también se recogen. Todo es de código abierto: `vmagent` recoge en cada clúster, [VictoriaMetrics](https://victoriametrics.com) guarda en el testigo, y [Grafana](https://grafana.com) lo muestra. El testigo le avisa cuando un nodo, un volumen, una base de datos o un pod tiene problemas.

El testigo guarda también los logs de cada pod, sin los secretos, que se quitan antes de salir del clúster. Desde el agente, `telemetry_query` corre PromQL, `telemetry_logs` corre LogsQL (logs pasados, también de un clúster caído) y `telemetry_open` abre Grafana en su computador. Vea [`docs/telemetry.md`](docs/es/telemetry.md). Por ahora, el testigo con telemetría corre en DigitalOcean.

## Escalado

### Pods

stardust instala metrics-server en cada clúster, así que el Horizontal Pod Autoscaler funciona desde el primer despliegue. Las apps declaradas en el spec aceptan un rango `autoscale`; para cualquier otra cosa usted escribe su propio `HorizontalPodAutoscaler`. El Vertical Pod Autoscaler todavía no está instalado.

### Nodos

Un pool puede agregar y quitar nodos por sí solo, entre un mínimo y un máximo:

```yaml
pools:
  - name: web
    size: small
    count: 2                      # tamaño en el primer despliegue
    autoscale: { min: 2, max: 10 }
```

Cuando los pods no caben (por ejemplo porque HPA subió las réplicas), se agrega un nodo; cuando un nodo lleva un rato casi vacío, se drena y se borra. El máximo es su tope de gasto: `cost` muestra el costo en el mínimo y en el máximo.

Funciona igual en todos los proveedores y **sin servicios gestionados de la nube**. Dos programas corren dentro del clúster:

- **Cluster Autoscaler** (el proyecto oficial de Kubernetes) decide cuándo falta o sobra un nodo.
- **El agente de stardust** crea o borra esa máquina con el mismo motor que usa `apply` (OpenTofu y Talos), a través del proveedor gRPC externo de Cluster Autoscaler.

stardust los instala al final de `apply` o `rollout` si un pool tiene `autoscale`. Para eso guarda en el clúster un token propio, como un secreto en `kube-system`: `STARDUST_AUTOSCALER_TOKEN`, nunca el token del despliegue. Quien pueda leer los secretos allí puede crear y borrar máquinas, pero no borrar firewalls, balanceadores de carga ni nada más de la cuenta. `requirements` dice qué permisos darle.

Cosas que debe tener en cuenta:

- Un pool con autoescalado siempre conserva al menos un nodo (`min` ≥ 1).
- No se cambia a mano el número de nodos de un pool con autoescalado; se cambian `min` y `max`. El tamaño de la máquina sí cambia con `rollout`, que pausa el autoescalado mientras trabaja.
- Una máquina nueva tarda uno o dos minutos en estar lista. Para picos repentinos, deje margen con `min`.

### Sin salir de línea

`rollout` lleva un clúster en marcha a un spec nuevo sin apagarlo:

- **Más nodos:** se crean, y se espera a que estén listos antes de contarlos.
- **Nodos más grandes o más pequeños:** se agrega un nodo temporal del tamaño nuevo, y luego cada nodo se drena, se cambia de tamaño, se espera y se devuelve, de uno en uno. Al final se quita el nodo temporal. La capacidad del pool nunca baja.
- **Menos nodos:** cada nodo se drena antes de borrarse.

stardust se niega a correr, sin tocar nada, cuando no puede mantener todo en línea:

- Una carga de trabajo tiene una sola réplica (su único pod se reinicia cuando el nodo se drena). Necesita al menos 2 réplicas, o acepte la interrupción con `--allow-disruption`.
- El plano de control tiene un solo nodo y usted quiere cambiarle el tamaño: la API de Kubernetes queda caída mientras se reinicia, aunque las apps siguen corriendo. Use 3 nodos, o acepte la pausa con `--allow-control-plane-outage`.
- El clúster cambia de proveedor o de región, cambia el número de nodos del plano de control, o cambia la versión de Talos o de Kubernetes.

Mientras corre, se detiene si OpenTofu fuera a destruir una máquina que el paso no espera, o si un nodo no vuelve tras cambiarle el tamaño; los demás nodos no se tocan.

### Cambiar el tamaño de las máquinas

Ningún proveedor cambia la CPU ni la RAM de una máquina en marcha, así que cada nodo se reinicia cuando cambia su tamaño. Por eso `rollout` lo hace de uno en uno. Volver a un tamaño más pequeño depende del proveedor:

| Proveedor | Qué cambia | ¿Se puede volver a un tamaño más pequeño? |
|---|---|---|
| Hetzner | Solo CPU y RAM; el disco queda como estaba | Sí, hasta el tamaño con que se creó el nodo |
| DigitalOcean | Solo CPU y RAM; el disco queda como estaba | Sí, hasta el tamaño con que se creó el nodo (probado) |
| Vultr | CPU, RAM y disco | No: solo sube. `scale` y `rollout` lo rechazan antes de empezar |
| Google Cloud | CPU y RAM; el disco es aparte (50 GB) | Sí, a cualquier tamaño |
| AWS | CPU y RAM; el disco es aparte (50 GB) | Sí, a cualquier tamaño |

En Hetzner y DigitalOcean el disco no crece cuando sube el tamaño, porque un disco que creció no puede encogerse y no se podría volver atrás. Los datos de las apps van en discos del proveedor ([volúmenes](docs/es/volumes.md)), no en el de la máquina. Para bajar de tamaño en Vultr, o por debajo del tamaño de creación, cree un pool nuevo del tamaño menor, mueva las cargas de trabajo y retire el pool viejo.

## Spec

```yaml
name: demo
provider: hetzner                # hetzner | vultr | digitalocean | gcp | aws
region: nbg1
adminCidrs: ["203.0.113.7/32"]   # su IP pública: quién puede administrar el clúster
controlPlane:
  size: small                    # small | medium | large
  count: 1                       # 1, 3 o 5
pools:
  - name: web
    size: small
    count: 2
    loadBalancer:                # opcional
      ports:
        - { listen: 443, target: 30443 }
```

Los ejemplos están en [`examples/`](examples): clústeres pequeños en Hetzner y DigitalOcean, y de alta disponibilidad en Vultr, DigitalOcean, Google Cloud y AWS. Proveedores con guía propia: [DigitalOcean](docs/es/digitalocean.md), [Vultr](docs/es/vultr.md), [Google Cloud](docs/es/google-cloud.md) y [AWS](docs/es/aws.md) (los dos usados como máquinas simples).

Secciones opcionales:

| Sección | Qué hace | Guía |
|---|---|---|
| `platform` | Volúmenes, PostgreSQL, MySQL, Redis y Convex autoalojado dentro del clúster, con copias cifradas, instalados por el mismo `apply` | [platform.md](docs/es/platform.md) |
| `apps` | Sus apps, con sus dominios (uno o varios), recursos, réplicas y secretos; el clúster despliega cada imagen nueva que GitHub Actions sube | [apps.md](docs/es/apps.md) |
| `standby` / `pair` | Un clúster suplente en otro proveedor, y el failover; con `cold: true`, uno que se crea solo al activarlo | [standby.md](docs/es/standby.md), [cold-standby.md](docs/es/cold-standby.md) |
| `inbound` | Más puertos abiertos en cada nodo, cada uno solo para las direcciones que usted liste (los usan las réplicas entre clústeres) | [postgresql.md](docs/es/postgresql.md#réplica-síncrona-en-otro-clúster) |
| `credentials` | De qué entorno de Infisical toma el clúster sus tokens | [environments.md](docs/es/environments.md) |
| `cache` | Arrancar desde una imagen de Talos guardada en la cuenta, y opcionalmente un registro que guarda en caché las imágenes de contenedor | [cache.md](docs/es/cache.md) |

**Staging y producción:** cada entorno es un clúster con su spec en su propia carpeta. `env-new` crea uno a partir de otro y `env-diff` dice en qué se diferencian. Vea [`docs/environments.md`](docs/es/environments.md).

| Tamaño | Hetzner | Vultr | DigitalOcean | Google Cloud | AWS |
|---|---|---|---|---|---|
| `small` (2 vCPU / 4 GB) | `cx23` | `vc2-2c-4gb` | `s-2vcpu-4gb` | `e2-custom-2-4096` | `c6a.large` |
| `medium` (4 vCPU / 8 GB) | `cx33` | `vc2-4c-8gb` | `s-4vcpu-8gb` | `e2-custom-4-8192` | `c6a.xlarge` |
| `large` (8 vCPU / 16 GB) | `cx43` | `vc2-6c-16gb` (6 vCPU) | `s-8vcpu-16gb` | `e2-custom-8-16384` | `c6a.2xlarge` |

Los precios del catálogo ([`src/catalog.ts`](src/catalog.ts)) son precios de lista de diciembre de 2026 y sirven solo para estimaciones.

## CLI

```bash
bun install

bun run cli -- validate examples/hetzner-small.yaml
bun run cli -- diagram  examples/vultr-ha.yaml          # Mermaid
bun run cli -- map      examples/vultr-ha.yaml          # todo el despliegue: cada clúster, testigo y caché que señala
bun run cli -- cost     examples/vultr-ha.yaml
bun run cli -- requirements examples/vultr-ha.yaml     # tokens que necesita, y con qué permisos
bun run cli -- credentials stardust.yaml       # abre una página local para pegarlos; se guardan cifrados en ~/.stardust
bun run cli -- credentials-set stardust.yaml --env-file tokens.env   # lo mismo desde un archivo
# stardust nunca lee archivos .env por su cuenta: los tokens vienen del entorno o de credentials-set.
bun run cli -- scale    examples/hetzner-small.yaml --pool web --count 4          # hacia fuera
bun run cli -- scale    examples/hetzner-small.yaml --pool web --size medium      # hacia arriba
bun run cli -- compile  examples/hetzner-small.yaml     # configuración de OpenTofu

# Primer despliegue (necesita OpenTofu y tokens)
bun run cli -- plan  stardust.yaml
bun run cli -- apply stardust.yaml --plan-id <id>

# Cambios en un clúster en marcha, sin salir de línea (necesita también kubectl)
bun run cli -- rollout stardust.yaml                          # muestra los pasos y un id
bun run cli -- rollout stardust.yaml --run --rollout-id <id>

# Borrar todo el clúster (sin vuelta atrás)
bun run cli -- destroy stardust.yaml --yes

# Leer un clúster en marcha por su nombre, desde cualquier carpeta
bun run cli -- status shop
bun run cli -- logs shop --app web --since 6h          # en vivo, o desde el testigo cuando los pods no lo tienen

# Todo lo desplegado desde este computador, lo que cuesta, y lo que sobra en los proveedores
bun run cli -- list
```

`scale` imprime el spec nuevo; con `--write` lo guarda en el archivo.

## Servidor MCP

```bash
bun run mcp
```

| Herramienta | Qué hace | ¿Cambia la nube? |
|---|---|---|
| `catalog` | Proveedores, tamaños, regiones y precios | No |
| `validate` | Errores y riesgos de un spec | No |
| `diagram` | Diagrama Mermaid del clúster | No |
| `infra_map` | Mapa de todo el despliegue a partir de uno o más specs, siguiendo `pair`, `standby`, los testigos y el caché: cada clúster con sus máquinas, balanceadores, apps, bases de datos y Redis; visitantes y tráfico, replicación de bases de datos, telemetría, reportes del monitor, la imagen del caché y lo que las apps usan fuera de stardust (del `env` en claro, o nombrado en `external`). Mermaid y el mismo grafo en JSON; `detail: overview` o `full`; `live: true` agrega nodos `Ready`, réplicas listas y cuál clúster de un par es el principal, solo leyendo ([docs/infra-map.md](docs/es/infra-map.md)). El gateway no lo ofrece | No |
| `estimate` | Costo mensual estimado | No |
| `scale` | Spec nuevo, costo antes y después, diagrama con los nodos afectados | No |
| `requirements` | Tokens que el spec necesita, solo con sus permisos y dónde crearlos | No |
| `credentials` | Página local donde se pegan los tokens; se guardan cifrados en su computador. Con `showLink`, devuelve el enlace para mostrarlo en vez de pedirle al cliente que abra la página (para un cliente que se niega, como `claude -p`) | No |
| `check` | Toma el spec como texto o su archivo (`specFile`, para los archivos de secretos). Prueba, solo lectura, todo lo que el despliegue necesita: cada token contra su proveedor, que exista la imagen de cada app, que el archivo de secretos de cada app exista y abra con `STARDUST_SECRETS_PASSWORD` y que se pueda leer cada proyecto y entorno de Infisical de las apps (cuenta las variables, nunca muestra un valor; un entorno vacío es un aviso), una llave `sshKeys` (DigitalOcean) o la imagen de Talos (Hetzner, Google Cloud), que el proveedor ofrezca hoy en la región cada tamaño de máquina del spec (también el del testigo), y que OpenTofu y kubectl estén instalados | No |
| `cloudflare_setup_plan` / `cloudflare_setup_apply` | Con un token de Cloudflare que crea tokens, crea el token de Cloudflare y el bucket R2 con su llave para las copias, en dos pasos ([docs/tokens.md](docs/es/tokens.md#que-stardust-cree-los-de-cloudflare)) | **Sí** |
| `spaces_setup_plan` / `spaces_setup_apply` | Con un token de DigitalOcean Spaces, crea el bucket de copias en Spaces y una llave limitada a él, en dos pasos ([docs/tokens.md](docs/es/tokens.md#que-stardust-cree-la-llave-de-spaces)) | **Sí** |
| `gcp_setup_plan` / `gcp_setup_apply` | Con la sesión de `gcloud` de la persona, prepara el proyecto de Google Cloud: lo crea si falta, enlaza la facturación, activa las APIs, sube la imagen de Talos, crea el rol personalizado del autoscaler y las cuentas de servicio con solo sus roles y sus llaves, en dos pasos ([docs/tokens.md](docs/es/tokens.md#que-stardust-prepare-el-proyecto-de-google)) | **Sí** |
| `vultr_setup_plan` / `vultr_setup_apply` | Con una llave de Vultr que administra usuarios, crea los usuarios de despliegue, autoescalado y discos con solo sus permisos y sus llaves, mantiene su *Access Control* (las direcciones de los nodos tras cada `apply`) y agrega a su política lo que el spec pida más adelante, en dos pasos. Con un spec de testigo en Vultr, crea su usuario y llave ([docs/tokens.md](docs/es/tokens.md#que-stardust-cree-los-usuarios-de-vultr)) | **Sí** |
| `app_secrets` | Nombres de las variables secretas de cada app (nunca los valores), del archivo cifrado o de Infisical, y las que faltan según un `.env.example` u otro entorno (`like`) | No |
| `environment_new` | Escribe el spec de otro entorno (producción a partir de staging) en su propia carpeta, con sus propios dominios (uno o varios por app), y dice qué queda por decidir ([docs/environments.md](docs/es/environments.md)) | No |
| `environment_diff` | En qué se diferencian dos entornos: el spec, los nombres de sus variables secretas y lo que comparten por error | No |
| `apps_workflow` | El workflow de GitHub Actions que construye la imagen de una app y la sube a ghcr.io, y dónde guardarlo | No |
| `deploy_workflow` | El workflow de GitHub Actions que planifica cada PR al spec (plan y costo en un comentario) y aplica el plan revisado; guarda el acceso al clúster en Infisical ([docs/ci.md](docs/es/ci.md)) | Sí: escribe en Infisical |
| `app_secrets_edit` | Página local para agregar, cambiar o borrar esas variables, o importar un `.env`; con `like`, un campo por cada variable que tiene otro entorno; se guarda cifrado en el repositorio. Acepta `showLink` como `credentials` | No |
| `plan` | Plan real de OpenTofu para el primer despliegue, con un id, y la lista numerada de los pasos que `apply` corre dentro del clúster tras las máquinas. Toma el spec como texto o su archivo (`specFile`); con secretos de apps, un suplente o una pareja, el archivo. Con `pair`, dice si el clúster sería el principal o el suplente. Antes prueba lo mismo que `check` (credenciales, imágenes de las apps, los archivos de secretos de las apps y los proyectos de Infisical, la imagen de Talos, los tamaños de máquina en la región, OpenTofu y kubectl) y no planifica si algo haría fallar a `apply` (`skipCheck` lo omite); trae los avisos del spec y termina con el costo mensual | No |
| `apply` | Aplica el plan con ese id, y luego corre los pasos dentro del clúster uno tras otro (platform, suplente, apps, tráfico). Dice cuánto tardó cada paso y, si uno falla, cuál y cuáles no se hicieron. Rechaza, sin cambiar nada, un plan que cambia máquinas en marcha todas a la vez (salvo `allowOffline`), borrar las bases de datos de un clúster que perdió un failover (salvo `replaceDatabases`), y un plan caducado (un día; una hora si crea la imagen de Talos en Vultr) | **Sí** |
| `apps_plan` | En un clúster en marcha, qué cambiaría desplegar las apps otra vez (imágenes, variables `env` con su valor antes y después, nombres de las secretas, apps nuevas o borradas), con un id | No |
| `apps_apply` | Despliega las apps con ese id, una réplica a la vez, sin tocar las máquinas | **Sí** |
| `platform_plan` | Qué de la sección `platform` (volúmenes, bases de datos, Redis, Convex, telemetría) falta o cambió, como la lista numerada de pasos que `platform_apply` corre en orden, y las instancias de un PostgreSQL que cambió en el spec, con un id | No |
| `platform_apply` | Instala lo que falta, y le da a un PostgreSQL existente las instancias del spec, con ese id; nunca borra una base de datos, un Redis ni un Convex (`email` para el certificado de un Convex publicado) | **Sí** |
| `database_backups` | Copias de las bases PostgreSQL o MySQL que se pueden restaurar | No |
| `database_backup` | Toma ahora una copia completa de una base de datos | No (no cambia datos) |
| `database_restore_plan` | Qué crearía restaurar una copia en una base de datos **nueva**, y su costo, con un id | No |
| `database_restore` | Crea esa base de datos nueva con los datos de la copia; nunca escribe encima de otra | **Sí** |
| `rollout_plan` | Pasos para cambiar un clúster en marcha sin salir de línea, o por qué no se puede | No |
| `rollout_run` | Corre esos pasos, nodo por nodo | **Sí** |
| `standby_ready` | Para un suplente en frío: qué tan vieja es la copia más nueva de cada base del clúster principal, leída del bucket como lo haría una activación. Con `setDns`, también hace que los testigos respondan los dominios con la dirección del clúster principal | No (con `setDns`, cambia el DNS de los testigos) |
| `activate_plan` | Para un suplente en frío: el plan que lo crea, los pasos de la activación, qué tan vieja es cada copia y el costo, con un id. `plan` se niega a planificar un suplente en frío | No |
| `activate` | Lo hace con ese id: crea las máquinas, detiene las apps del clúster principal y guarda una última copia si responde, restaura las bases, arranca cada app, manda aquí a los visitantes; no se puede deshacer | **Sí** |
| `failover_plan` | Qué haría convertir el clúster suplente en el principal, con un id. Con `pair`, se niega si ya es el principal | No |
| `failover` | Lo hace con ese id: promueve las copias (si la pareja tiene bases de datos), arranca las apps, manda a los visitantes; no se puede deshacer. Con `pair` no cambia ningún spec | **Sí** |
| `monitor_plan` / `monitor_apply` | Vigilar desde fuera que las réplicas sigan sincronizadas (o dejar de vigilar), en dos pasos | **Sí** |
| `cache_plan` / `cache_apply` | Crean o cambian la caché: la imagen de Talos guardada en la cuenta del proveedor, desde la que arrancan los clústeres que la nombran (`cache: <file>`) sin subir una cada uno y, con `registry`, una máquina que guarda una copia de las imágenes de contenedor que los nodos descargan. Con plan y costo; por ahora solo DigitalOcean | **Sí** |
| `cache_fill` | Con una caché que tiene registro y un clúster en marcha: hace que el registro descargue y guarde todas las imágenes que tienen los nodos de ese clúster, para que volver a desplegarlo no dependa de los registros de origen | No |
| `cache_remove_plan` / `cache_remove` | Borran la caché, en dos pasos; dice qué clústeres desplegados la usan | **Sí** |
| `witness_plan` / `witness_apply` | Crean o cambian el testigo en un tercer proveedor (Hetzner, Vultr, DigitalOcean o Google Cloud; con telemetría, todos menos Hetzner), con plan y costo. `witness_apply` rechaza un plan que borra el volumen de métricas, salvo `deleteMetrics` | **Sí** |
| `witness_test` | El testigo envía un aviso de prueba | No |
| `telemetry_query` | Consulta PromQL sobre las métricas que guarda un testigo con `telemetry` ([docs/telemetry.md](docs/es/telemetry.md)); avisa si el volumen del testigo está casi lleno. Las herramientas `telemetry_*` toman el testigo por `specFile`, por nombre (`witness`) o como el de un clúster (`cluster`) | No |
| `telemetry_logs` | Consulta LogsQL sobre los logs de los pods que guarda un testigo con `telemetry`: las líneas más nuevas, con hora, clúster, pod y mensaje, sin secretos ([docs/telemetry.md](docs/es/telemetry.md#logs)) | No |
| `telemetry_open` | Sirve el Grafana del testigo en este computador y da la dirección para abrirlo, sin contraseña | No |
| `witness_remove_plan` / `witness_remove` | Borran el testigo, en dos pasos | **Sí** |
| `restore_state_plan` / `restore_state` | Recuperan el estado desde la copia en disco cuando el clúster no responde, en dos pasos | **Sí** |
| `drift` | Por nombre (`cluster`) o `specFile`. Qué cambió en la cuenta del proveedor fuera de stardust desde el último apply o rollout (una regla del firewall, el tamaño de una máquina, un recurso borrado a mano), con los atributos que difieren. No cambia nada | No |
| `inventory` | Todo lo desplegado desde este computador (clústeres, testigos, caches): dónde están su spec y su estado, si responde, si su proveedor todavía lo tiene, cuánto cuesta al mes y un total; y lo que stardust creó en los proveedores que no está en ninguna entrada, que sigue cobrando. Solo lee, nunca borra; `folders` agrega lo desplegado antes de que existiera la lista ([docs/inventory.md](docs/es/inventory.md)). Solo en el computador del dueño | No |
| `status` | Por nombre (`cluster`) o `specFile`. Cómo está el clúster ahora: nodos (y si el vigilante marcó una máquina como apagada), apps y bases de datos con sus réplicas listas, y los pods que no están bien, con la razón. Termina con qué hacer cuando reconoce el caso: partes con un agente de stardust más viejo, volúmenes sin vigilante, o una falla conocida del proveedor | No |
| `app_logs` | Los logs recientes de una app (o de una base de datos, un Redis, un Convex o el desplegador) en vivo desde sus pods, mezclados en orden de tiempo y marcados con su pod, con los secretos ocultos; dice qué pods se reiniciaron y por qué; filtros `since`, `errors`, `grep`, `previous` ([docs/es/apps.md](docs/es/apps.md#logs)). Por nombre (`cluster`) o `specFile`. No cambia nada; rol `deployer` a través del gateway | No |
| `logs` | Los logs de una app, base de datos, Redis, Convex o el desplegador por el nombre del clúster, desde donde estén: en vivo desde los pods cuando el clúster responde y tienen la ventana, desde el VictoriaLogs del testigo cuando el clúster no responde, no corre ningún pod, un pod es más nuevo que la ventana, o `since` pasa de 1 h. Dice qué fuente usó y por qué; `source` fuerza una ([docs/es/apps.md](docs/es/apps.md#logs)). Rol `deployer` a través del gateway | No |
| `power_on_plan` / `power_on` | Qué máquinas del clúster están apagadas en el proveedor, y las enciende con ese id | **Sí** (`power_on`) |
| `backups_remove_plan` / `backups_remove` | Después de `destroy`: qué hay en el bucket de copias de Spaces, y lo borra con su llave, en dos pasos | **Sí** (`backups_remove`) |
| `destroy_plan` | Qué borraría destruir el clúster, discos incluidos, y qué cambia primero en los balanceadores de carga de Cloudflare si los tiene delante, con un id válido por 15 minutos | No |
| `destroy` | Borra el clúster con ese id; con discos, hay que decir si se quedan o se van. Con `traffic: cloudflare`, primero lo saca de los balanceadores de carga de Cloudflare | **Sí** |
| `access_list` | Quién tiene un token del gateway, con su rol en cada clúster y hasta cuándo ([docs/remote-access.md](docs/es/remote-access.md)) | No |
| `access_grant` | Da a una persona un token del gateway con un rol por clúster (`viewer`, `deployer`, `operator`): guarda su hash en `stardust-access.yaml` y muestra el token una vez en una página local | No (escribe ese archivo) |
| `access_revoke` | Quita el token de una persona de `stardust-access.yaml`; deja de funcionar cuando el gateway lee la rama | No (escribe ese archivo) |
| `access_second_person` | Activa (o desactiva) para un clúster que quien aplica un plan por el gateway no pueda ser quien lo hizo | No (escribe ese archivo) |

**Gateway para el equipo.** `stardust gateway <repository checkout> --branch main` sirve estas mismas herramientas por HTTP a quien tenga un token, solo las que su rol permite, más `gateway_info` (quiénes son, sus roles y los specs del repositorio). Guarda los ids de los planes en disco, limita los intentos con tokens inválidos y puede exigir que otra persona aplique el plan (`access_second_person`). Las rutas son las del repositorio, despliega lo que está en la rama y nunca escribe en ella; crear o borrar máquinas, `failover`, las credenciales y el testigo quedan solo en el computador del dueño. Vea [docs/remote-access.md](docs/es/remote-access.md).

Los dos skills manejan estas herramientas. [`stardust-design`](skills/stardust-design/SKILL.md) guía el diseño (requisitos, spec, diagrama y costo), sin credenciales. [`stardust-deploy`](skills/stardust-deploy/SKILL.md) guía el despliegue: pide los tokens con solo los permisos que el spec necesita, en una página local y nunca en el chat, los comprueba, planifica, muestra el costo y aplica solo con la aprobación del usuario (vea [docs/user-flow.md](docs/es/user-flow.md); los permisos de cada token en [docs/tokens.md](docs/es/tokens.md)).

## Antes del primer despliegue

Hay guías paso a paso para un primer despliegue de prueba, con escalado sin salir de línea y borrado: [`docs/digitalocean.md`](docs/es/digitalocean.md) y [`docs/first-deployment.md`](docs/es/first-deployment.md) (Hetzner, todavía sin correr en una cuenta real).

- **OpenTofu** instalado (o `STARDUST_TOFU` con la ruta al binario).
- **kubectl** instalado para `rollout` y los pasos dentro del clúster (o `STARDUST_KUBECTL`).
- **Credenciales:** `HCLOUD_TOKEN`, `VULTR_API_KEY`, `DIGITALOCEAN_TOKEN`, `GOOGLE_CREDENTIALS` y `GOOGLE_PROJECT`, o `AWS_ACCESS_KEY_ID` y `AWS_SECRET_ACCESS_KEY`, según el proveedor. `requirements` las lista con sus permisos, y `credentials` las guarda cifradas.
- **Contraseñas** (`STARDUST_SECRETS_PASSWORD`, `STARDUST_BACKUP_PASSWORD`): se escriben en la página de `credentials`, o se toman de Infisical junto con los tokens si la carpeta está enlazada con `infisical init`; vea [`docs/tokens.md`](docs/es/tokens.md#credenciales-en-infisical).
- **Hetzner:** una imagen de Talos subida como snapshot con la etiqueta `os=talos`. Hetzner no puede importar imágenes desde una URL; se puede subir con `hcloud-upload-image`.
- **Google Cloud:** la imagen de Talos subida una vez al proyecto (`gcp_setup` lo hace); vea [`docs/google-cloud.md`](docs/es/google-cloud.md).
- **AWS:** nada más que la llave: se usa la imagen oficial de Talos de la región; vea [`docs/aws.md`](docs/es/aws.md). El autoescalado allí espera una imagen nueva del agente.
- **DigitalOcean:** nada más que el token. DigitalOcean pide una llave SSH en las imágenes personalizadas aunque Talos no use SSH: sin `providers.digitalocean.sshKeys`, el clúster crea una que nadie usa y `destroy` la borra.
- En Vultr y DigitalOcean, stardust registra la imagen de Talos desde el Talos Image Factory.

## Dónde vive el estado

OpenTofu necesita recordar qué máquinas creó. stardust guarda ese estado **dentro del propio clúster**, como un secreto de Kubernetes con bloqueo, sin ningún servicio de almacenamiento en la nube:

- En el primer despliegue el clúster todavía no existe, así que el estado empieza en disco y pasa al clúster en cuanto `apply` termina.
- Tras cada cambio queda una copia en `.stardust/<name>/state-backup.json`. Si el clúster se pierde, `restore-state` recupera el estado desde esa copia.
- `destroy` trae el estado de vuelta al disco antes de borrar el clúster.

Cada `apply`, `witness_apply` y `cache_apply` escribe además una línea en `~/.stardust/inventory.json` (nombre, proveedor, región, spec, carpeta del estado, costo), y `destroy` la quita: con esa lista `inventory` (`stardust list`) y las herramientas que toman el nombre de un clúster lo encuentran, sea cual sea la carpeta desde la que se desplegó ([docs/inventory.md](docs/es/inventory.md)).

La carpeta `.stardust/<name>/` guarda los secretos del clúster (la copia del estado y el `kubeconfig`) y no debe subirse al repositorio. Guárdela en un lugar seguro: con ella se puede administrar y recuperar el clúster.

## Hoja de ruta

- Cambiar en línea el número de nodos del plano de control (1 → 3), y actualizar Talos y Kubernetes.
- Reanudar un `rollout` interrumpido desde el paso donde se detuvo; hoy corre otra vez desde el principio (los pasos ya hechos no cambian nada).
- Progreso en vivo de `rollout_run` por MCP; un rollout largo puede pasar el tiempo límite del cliente, y entonces es mejor la CLI.
- Vertical Pod Autoscaler.
- AWS: una primera prueba real, y una imagen nueva del agente para su autoescalado y su vigilante de nodos.
- Pools con autoescalado que bajan a cero nodos.
- La red privada del proveedor entre los nodos de un clúster. En Hetzner, Vultr y DigitalOcean hablan por IPs públicas, cifradas con WireGuard (KubeSpan de Talos); en Google Cloud y AWS ya usan la red privada.
- Un visor interactivo de diagramas, además de Mermaid.

El trabajo pendiente y las decisiones están en [`TODO.md`](TODO.md).

## Imagen del agente

El autoescalado y los pasos dentro del clúster usan la imagen `ghcr.io/argenisleon/stardust-agent`, construida con el [`Dockerfile`](Dockerfile) de este repositorio. El workflow [`agent-image`](.github/workflows/agent-image.yml) la publica en el registro de contenedores de GitHub cuando se sube una etiqueta de versión (`git tag v0.1.0 && git push origin v0.1.0`). El paquete debe ser público en GitHub para que los clústeres puedan descargarlo.

Para usar otra imagen, defina `STARDUST_AGENT_IMAGE` al correr `apply` o `rollout`. `STARDUST_CA_IMAGE` cambia la imagen de Cluster Autoscaler, cuya versión debe seguir la de Kubernetes.

## Desarrollo

```bash
bun run test          # las pruebas que necesitan herramientas externas se omiten si faltan
bun run typecheck
bun run lint
bun run build
```

Pruebas que usan herramientas reales, que se activan con variables de entorno:

| Variable | Qué activa |
|---|---|
| `STARDUST_TOFU` | Ruta a OpenTofu, si no está en el `PATH`: validación de la configuración generada |
| `STARDUST_TEST_KUBECONFIG` | Una API de Kubernetes desechable (por ejemplo el `kube-apiserver` de envtest): el estado dentro del clúster |
| `STARDUST_TEST_CA` | Ruta al binario `cluster-autoscaler`, junto con la anterior: autoescalado de punta a punta |
