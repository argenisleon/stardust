# stardust

Kubernetes propio en Hetzner, Vultr, DigitalOcean y Google Cloud (un clúster por proveedor) desde una especificación en YAML, con un servidor MCP para diseñarlo, verlo como diagrama, estimar su costo y escalarlo.

Stardust solo usa primitivas de la nube: máquinas virtuales, firewalls y balanceadores. Kubernetes lo instala y lo controla usted, con [Talos Linux](https://www.talos.dev/). No usa Kubernetes gestionado ni bases de datos gestionadas.

Proveedores en esta versión: **Hetzner Cloud, Vultr, DigitalOcean y Google Cloud**. Google Cloud se usa como máquinas planas y tiene su propia guía: [`docs/google-cloud.md`](docs/google-cloud.md).

> **Estado: primera versión.** La configuración generada pasa `tofu validate` contra los proveedores reales, pero todavía no se ha desplegado en ninguna nube. Vea [Qué está verificado](#qué-está-verificado).

## Cómo funciona

```
stardust.yaml ──▶ validar ──▶ diagrama + costo ──▶ plan ──▶ aprobación ──▶ apply
   (spec)                      (Mermaid)          (OpenTofu)               (OpenTofu)
```

1. Usted describe el clúster en un YAML con tamaños neutrales (`small`, `medium`, `large`).
2. Stardust lo traduce a los tipos de máquina de cada proveedor y genera la configuración de OpenTofu.
3. Escalar es cambiar el YAML: `count` para escalado horizontal, `size` para vertical.
4. Nada cambia en la nube hasta `apply` o `rollout --run`, que solo aceptan un plan ya revisado.
5. Un clúster en marcha se cambia con `rollout`, que lo mantiene en línea. `apply` se niega a un plan que cambia de golpe máquinas que ya corren, salvo con `--allow-offline` ([qué más se niega a hacer](docs/flujo-usuario.md#lo-que-apply-se-niega-a-hacer)).

**Un clúster por proveedor.** Cada clúster vive en un solo proveedor y región. Para estar en varios proveedores se crea un clúster en cada uno (un archivo de especificación por clúster) y el tráfico se reparte entre ellos con DNS o un balanceador delante. Así cada clúster es más simple, no hay latencia entre nubes dentro de un clúster y el diseño es compatible con Cluster API si stardust lo adopta más adelante.

## Escalado de pods

Kubernetes escala las aplicaciones. Stardust instala metrics-server en todos los clústeres, así que el escalado horizontal de pods (HPA, número de réplicas según CPU o memoria) funciona desde el primer despliegue; usted solo define los `HorizontalPodAutoscaler` de sus aplicaciones. El escalado vertical automático de pods (VPA) necesita componentes aparte que stardust todavía no instala; mientras tanto, los recursos de un pod se cambian a mano. Stardust escala los nodos.

## Escalado automático de nodos

Un grupo puede dejar que el clúster agregue y quite nodos por su cuenta, entre un mínimo y un máximo:

```yaml
pools:
  - name: web
    size: small
    count: 2                      # tamaño en el primer despliegue
    autoscale: { min: 2, max: 10 }
```

Cuando hay pods que no caben (por ejemplo, porque HPA subió las réplicas), se crea un nodo más; cuando un nodo lleva un rato casi vacío, se vacía y se borra. El máximo es su tope de gasto: `cost` muestra cuánto cuesta el clúster en el mínimo y en el máximo.

Funciona igual en todos los proveedores y **sin servicios gestionados de la nube**: no usa grupos de autoescalado ni Kubernetes gestionado. Dentro del clúster corren dos programas:

- **Cluster Autoscaler** (el proyecto oficial de Kubernetes) decide cuándo hace falta un nodo más o sobra uno.
- **El agente de stardust** crea o borra esa máquina con el mismo motor que usa `apply` (OpenTofu y Talos), mediante el proveedor gRPC externo de Cluster Autoscaler.

Stardust los instala al terminar `apply` o `rollout` si algún grupo tiene `autoscale`. Para eso guarda en el clúster, como un secreto en `kube-system`, un token propio: `STARDUST_AUTOSCALER_TOKEN`, nunca el de despliegue. Quien pueda leer secretos ahí puede crear y borrar máquinas, pero no borrar firewalls, balanceadores ni nada más de la cuenta. `requirements` dice qué permisos darle. Un clúster que ya tenía autoscaling se queda con el token de despliegue guardado hasta el siguiente `apply` o `rollout` con `STARDUST_AUTOSCALER_TOKEN` configurado.

Detalles a tener en cuenta:

- Un grupo automático conserva siempre al menos un nodo (`min` ≥ 1).
- El número de nodos de un grupo automático no se cambia a mano; se cambian `min` y `max`. El tamaño de las máquinas sí se cambia con `rollout`, que pausa el escalado automático mientras trabaja.
- Una máquina nueva tarda uno o dos minutos en estar lista. Para picos bruscos, deje margen con `min`.
- La imagen del agente se publica desde este repositorio (vea [Imagen del agente](#imagen-del-agente)).

## Escalar nodos sin salir de línea

`rollout` lleva un clúster en marcha a una especificación nueva sin apagarlo:

- **Más nodos:** se crean y se espera a que estén listos antes de contarlos.
- **Nodos más grandes o más pequeños:** se añade un nodo temporal del tamaño nuevo, y luego cada nodo se vacía, se redimensiona, se espera a que vuelva y se reincorpora, uno a la vez. Al final se retira el temporal. La capacidad del grupo nunca baja.
- **Menos nodos:** cada nodo se vacía antes de borrarse.

Stardust se niega a ejecutar, sin tocar nada, cuando no puede garantizar que todo siga en línea:

- Alguna carga de trabajo tiene una sola réplica (su único pod se reinicia al vaciar el nodo). Se necesita al menos 2 réplicas, o aceptar la interrupción con `--allow-disruption`.
- El plano de control tiene un solo nodo y se quiere redimensionar: la API de Kubernetes queda fuera mientras reinicia, aunque las aplicaciones siguen funcionando. Use 3 nodos, o acepte la pausa con `--allow-control-plane-outage`.
- El clúster se mueve de proveedor o región, cambia el número de nodos del plano de control, o cambia la versión de Talos o Kubernetes.

Durante la ejecución se detiene si OpenTofu fuera a destruir una máquina que el paso no espera, o si un nodo no vuelve tras redimensionarse; los nodos restantes no se tocan.

### Cambiar el tamaño de las máquinas

Ningún proveedor cambia la CPU o la RAM de una máquina encendida, así que cada nodo se reinicia al cambiar de tamaño. Por eso `rollout` lo hace de uno en uno. Volver a un tamaño más pequeño depende del proveedor:

| Proveedor | Qué cambia | ¿Se puede volver a un tamaño más pequeño? |
|---|---|---|
| Hetzner | Solo CPU y RAM; el disco se queda como estaba | Sí, hasta el tamaño con el que se creó el nodo |
| DigitalOcean | Solo CPU y RAM; el disco se queda como estaba | Sí, hasta el tamaño con el que se creó el nodo |
| Vultr | CPU, RAM y disco | No: solo permite subir. `scale` y `rollout` lo rechazan antes de empezar |
| Google Cloud | CPU y RAM; el disco es aparte (50 GB) | Sí, a cualquier tamaño |

En Hetzner y DigitalOcean el disco no crece al subir de tamaño, porque un disco agrandado no se puede encoger y ya no se podría volver atrás. Así, un nodo creado como `small` y subido a `medium` conserva su disco de `small`. Los datos de las aplicaciones van en discos del proveedor ([volúmenes](docs/volumenes.md)), no en el de la máquina. Un nodo creado como `medium` no puede bajar a `small`, porque su disco no cabría. Tampoco los nodos que se subieron de tamaño antes de este cambio, porque su disco ya creció. Si el proveedor rechaza un nodo, `rollout` se detiene con ese nodo vaciado.

Para bajar de tamaño en Vultr, o por debajo del tamaño de creación, cree un grupo nuevo del tamaño menor, mueva las cargas y retire el grupo viejo.

## Especificación

```yaml
name: demo
provider: hetzner                # hetzner | vultr | digitalocean | gcp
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

Vultr tiene su guía, con lo probado y sus límites: [`docs/vultr.md`](docs/vultr.md).

Los ejemplos están en [`examples/`](examples): clústeres pequeños en Hetzner y DigitalOcean, y de alta disponibilidad en Vultr, DigitalOcean y Google Cloud.

La sección opcional `inbound` abre más puertos en todos los nodos, cada uno solo a las direcciones que se indiquen: `inbound: [{ port: 30432, note: "Réplica en B", from: ["198.51.100.4/32"] }]`. La usa la [réplica síncrona](docs/postgresql.md#réplica-síncrona-en-otro-clúster) de PostgreSQL entre clústeres. Un [clúster suplente](docs/standby.md) (`standby` en su spec) mantiene esas copias solo, toma el lugar del principal con `failover` y puede tener Cloudflare delante de los dos. Con [`pair`](docs/standby.md#pareja-los-dos-specs-iguales-sin-editar-nada-tras-un-failover) en los dos specs, ninguno dice quién es el principal: stardust lo lee de los clústeres y un `failover` no obliga a editar archivos. El [monitor](docs/monitor.md) avisa por correo si una de esas réplicas se desconecta o si un clúster deja de responder; vive en Cloudflare o en un [testigo](docs/witness.md) en un tercer proveedor.

La sección opcional `apps` declara las aplicaciones que corren en el clúster, con su dominio, recursos y réplicas; el clúster despliega cada imagen nueva que GitHub Actions sube. `apply` las despliega después de las máquinas. Vea [docs/apps.md](docs/apps.md) ([probado en DigitalOcean](docs/apps.md#prueba-en-digitalocean)).

Para tener **prueba y producción**, cada ambiente es un clúster con su spec en su carpeta. `env-new` crea uno a partir de otro y `env-diff` dice en qué difieren; `credentials: { infisical: staging }` dice de qué ambiente de Infisical toma sus tokens cada uno. Vea [docs/ambientes.md](docs/ambientes.md).

| Tamaño | Hetzner | Vultr | DigitalOcean | Google Cloud |
|---|---|---|---|---|
| `small` (2 vCPU / 4 GB) | `cx23` | `vc2-2c-4gb` | `s-2vcpu-4gb` | `e2-custom-2-4096` |
| `medium` (4 vCPU / 8 GB) | `cx33` | `vc2-4c-8gb` | `s-4vcpu-8gb` | `e2-custom-4-8192` |
| `large` (8 vCPU / 16 GB) | `cx43` | `vc2-6c-16gb` (6 vCPU) | `s-8vcpu-16gb` | `e2-custom-8-16384` |

Los precios del catálogo ([`src/catalog.ts`](src/catalog.ts)) son precios de lista de diciembre de 2026 y solo sirven para estimar.

## Uso

```bash
bun install

bun run cli -- validate examples/hetzner-small.yaml
bun run cli -- diagram  examples/vultr-ha.yaml          # Mermaid
bun run cli -- cost     examples/vultr-ha.yaml
bun run cli -- requirements examples/vultr-ha.yaml     # tokens que necesita y con qué permisos
bun run cli -- credentials stardust.yaml       # abre una página local para pegarlos; se guardan cifrados en ~/.stardust
bun run cli -- credentials-set stardust.yaml --env-file tokens.env   # lo mismo desde un archivo
# stardust no lee archivos .env por su cuenta: los tokens vienen del entorno o de credentials-set.
bun run cli -- scale    examples/hetzner-small.yaml --pool web --count 4          # horizontal
bun run cli -- scale    examples/hetzner-small.yaml --pool web --size medium      # vertical
bun run cli -- compile  examples/hetzner-small.yaml     # configuración de OpenTofu

# Primer despliegue (necesita OpenTofu y tokens)
bun run cli -- plan  stardust.yaml
bun run cli -- apply stardust.yaml --plan-id <id>

# Cambios sobre un clúster en marcha, sin salir de línea (necesita además kubectl)
bun run cli -- rollout stardust.yaml                          # muestra los pasos y un identificador
bun run cli -- rollout stardust.yaml --run --rollout-id <id>

# Borrar el clúster entero (sin vuelta atrás)
bun run cli -- destroy stardust.yaml --yes
```

`scale` imprime la especificación nueva; con `--write` la guarda en el archivo.

## Servidor MCP

```bash
bun run mcp
```

| Herramienta | Qué hace | ¿Cambia algo en la nube? |
|---|---|---|
| `catalog` | Proveedores, tamaños, regiones y precios | No |
| `validate` | Errores y riesgos de una especificación | No |
| `diagram` | Diagrama Mermaid del clúster | No |
| `estimate` | Costo mensual estimado | No |
| `scale` | Especificación nueva, costo antes y después, diagrama con los nodos afectados | No |
| `requirements` | Tokens que necesita la especificación, con solo sus permisos y dónde crearlos | No |
| `credentials` | Página local donde se pegan los tokens; se guardan cifrados en su computadora. Con `showLink`, devuelve el enlace para mostrarlo en vez de pedir al cliente que abra la página (para un cliente que la rechaza solo, como `claude -p`) | No |
| `check` | Prueba, solo leyendo, todo lo que el despliegue necesita: cada token contra su proveedor, que exista la imagen de cada app, una clave de `sshKeys` (DigitalOcean) o la imagen de Talos (Hetzner, Google Cloud), que el proveedor ofrezca hoy en la región cada tamaño de máquina del spec (también el del testigo), y que OpenTofu y kubectl estén instalados | No |
| `cloudflare_setup_plan` / `cloudflare_setup_apply` | Con un token de Cloudflare que crea tokens, crea el de Cloudflare y el bucket de R2 con su llave para las copias, en dos pasos ([docs/tokens.md](docs/tokens.md#que-stardust-cree-los-de-cloudflare)) | **Sí** |
| `spaces_setup_plan` / `spaces_setup_apply` | Con un token de DigitalOcean de Spaces, crea el bucket de las copias en Spaces y una llave limitada a él, en dos pasos ([docs/tokens.md](docs/tokens.md#que-stardust-cree-la-llave-de-spaces)) | **Sí** |
| `gcp_setup_plan` / `gcp_setup_apply` | Con la sesión de `gcloud` de la persona, prepara el proyecto de Google Cloud: lo crea si falta, enlaza la facturación, activa las APIs, sube la imagen de Talos, crea el rol a medida del autoscaler y las cuentas de servicio con solo sus roles y sus claves, en dos pasos ([docs/tokens.md](docs/tokens.md#que-stardust-prepare-el-proyecto-de-google)) | **Sí** |
| `vultr_setup_plan` / `vultr_setup_apply` | Con una llave de Vultr que administra usuarios, crea los usuarios de despliegue, autoescalado y discos con solo sus permisos, sus llaves, mantiene su *Access Control* (las direcciones de los nodos tras cada `apply`) y añade a su política lo que el spec pida después, en dos pasos. Con el spec de un testigo en Vultr, crea su usuario y su llave ([docs/tokens.md](docs/tokens.md#que-stardust-cree-los-usuarios-de-vultr)) | **Sí** |
| `app_secrets` | Nombres de las variables secretas de cada app (nunca los valores), del archivo cifrado o de Infisical, y las que faltan según un `.env.example` o según otro ambiente (`like`) | No |
| `environment_new` | Escribe el spec de otro ambiente (producción a partir de prueba) en su propia carpeta, con sus propios dominios (uno o varios por app), y dice lo que queda por decidir ([docs/ambientes.md](docs/ambientes.md)) | No |
| `environment_diff` | En qué difieren dos ambientes: el spec, los nombres de sus variables secretas y lo que comparten por error | No |
| `apps_workflow` | El flujo de GitHub Actions que construye la imagen de una app y la sube a ghcr.io, y dónde guardarlo | No |
| `deploy_workflow` | El flujo de GitHub Actions que planifica cada PR del spec (plan y costo en un comentario) y aplica el plan revisado; guarda el acceso al clúster en Infisical ([docs/ci.md](docs/ci.md)) | Sí: escribe en Infisical |
| `app_secrets_edit` | Página local para agregar, cambiar o borrar esas variables, o importar un `.env`; con `like`, un campo por cada variable que tiene otro ambiente; se guardan cifradas en el repositorio. Acepta `showLink` como `credentials` | No |
| `plan` | Plan real de OpenTofu para el primer despliegue, con un identificador, y la lista numerada de los pasos que `apply` hace dentro del clúster después de las máquinas. Recibe el spec como texto o su archivo (`specFile`); con secretos de apps, un suplente o una pareja, el archivo. Con `pair`, dice si el clúster quedaría de principal o de suplente. Antes prueba lo mismo que `check` (credenciales, imágenes de las apps, la imagen de Talos, los tamaños de máquina en la región, OpenTofu y kubectl), y no planifica si algo haría fallar `apply` (`skipCheck` lo salta); trae los avisos del spec y termina con el costo mensual | No |
| `apply` | Aplica el plan con ese identificador y luego hace, uno tras otro, los pasos de dentro del clúster (plataforma, suplente, apps, tráfico). Dice cuánto tardó cada paso y, si uno falla, cuál fue y cuáles no se hicieron. Se niega, sin cambiar nada, a un plan que cambia de golpe máquinas que ya corren (salvo con `allowOffline`), a borrar las bases de un clúster que perdió una conmutación (salvo con `replaceDatabases`) y a un plan vencido (un día; una hora si crea la imagen de Talos en Vultr) | **Sí** |
| `apps_plan` | En un clúster en marcha, qué cambiaría desplegar de nuevo las apps (imágenes, variables de `env` con su valor antes y después, nombres de las secretas, apps nuevas o borradas), con un identificador | No |
| `apps_apply` | Despliega las apps con ese identificador, una réplica a la vez, sin tocar máquinas | **Sí** |
| `platform_plan` | Qué de la sección `platform` (volúmenes, bases de datos, Redis, telemetría) falta instalar o cambió, como la lista numerada de pasos que `platform_apply` ejecuta en orden, y las instancias de un PostgreSQL que cambiaron en el spec, con un identificador | No |
| `database_backups` | Copias de las bases PostgreSQL o MySQL que se pueden recuperar | No |
| `database_backup` | Guarda una copia completa de una base ahora | No (no cambia datos) |
| `database_restore_plan` | Qué crearía restaurar una copia en una base **nueva**, y su costo, con un identificador | No |
| `database_restore` | Crea esa base nueva con los datos de la copia; nunca escribe sobre otra | **Sí** |
| `platform_apply` | Instala lo que falta, y da a un PostgreSQL existente las instancias del spec, con ese identificador; nunca borra una base de datos ni un Redis | **Sí** |
| `rollout_plan` | Pasos para cambiar un clúster en marcha sin salir de línea, o por qué no se puede | No |
| `rollout_run` | Ejecuta esos pasos, nodo por nodo | **Sí** |
| `failover_plan` | Qué haría convertir el clúster en espera en el principal, con un identificador. Con `pair`, se niega si ya es el principal | No |
| `failover` | Lo hace con ese identificador: promueve las copias (si hay bases en la pareja), arranca las apps, manda las visitas; no se deshace. Con `pair` no cambia ningún spec | **Sí** |
| `monitor_plan` / `monitor_apply` | Vigilar desde fuera que las réplicas sigan al día (o dejar de vigilar), en dos pasos | **Sí** |
| `cache_plan` / `cache_apply` | Crear o cambiar la cache: la imagen de Talos guardada en la cuenta del proveedor, de la que arrancan los clústeres que la nombran (`cache: <archivo>`) sin subir una cada uno y, con `registry`, una máquina que guarda copia de las imágenes de contenedores que bajan los nodos. Con plan y costo; solo DigitalOcean por ahora | **Sí** |
| `cache_fill` | Con una cache con registro y un clúster en marcha: hace que el registro baje y guarde todas las imágenes que tienen los nodos de ese clúster, para que redesplegarlo no dependa de los registros de origen | No |
| `cache_remove_plan` / `cache_remove` | Borrar la cache, en dos pasos; dice qué clústeres desplegados desde ahí la usan | **Sí** |
| `witness_plan` / `witness_apply` | Crear o cambiar el testigo en un tercer proveedor (Hetzner, Vultr, DigitalOcean o Google Cloud; con telemetría, todos menos Hetzner), con plan y costo. `witness_apply` se niega a un plan que borra el volumen de las métricas, salvo con `deleteMetrics` | **Sí** |
| `witness_test` | El testigo manda una alerta de prueba | No |
| `telemetry_query` | Consulta PromQL sobre las métricas que guarda un testigo con `telemetry` (el testigo además avisa si un nodo, volumen, base o pod tiene problemas) ([docs/telemetria.md](docs/telemetria.md)); avisa si el volumen del testigo está casi lleno | No |
| `telemetry_open` | Sirve el Grafana del testigo en esta computadora y da la dirección para abrirlo, sin contraseña | No |
| `witness_remove_plan` / `witness_remove` | Borrar el testigo, en dos pasos | **Sí** |
| `restore_state_plan` / `restore_state` | Recuperar el estado desde la copia en disco cuando el clúster no responde, en dos pasos | **Sí** |
| `status` | Cómo está el clúster ahora: nodos (y si el vigía marcó una máquina apagada), apps y bases con sus réplicas listas, y los pods que no están bien, con el motivo. Termina con qué hacer cuando reconoce el caso: piezas con el agente de un stardust anterior, volúmenes sin vigía o una falla conocida de un proveedor | No |
| `power_on_plan` / `power_on` | Qué máquinas del clúster están apagadas en el proveedor, y encenderlas con ese identificador | **Sí** (`power_on`) |
| `backups_remove_plan` / `backups_remove` | Tras `destroy`: qué hay en el bucket de Spaces de los backups, y borrarlo con su llave, en dos pasos | **Sí** (`backups_remove`) |
| `destroy_plan` | Qué borraría destruir el clúster, discos incluidos, y qué cambia antes en los balanceadores de Cloudflare si los tiene delante, con un identificador válido 15 minutos | No |
| `destroy` | Borra el clúster con ese identificador; con discos, hay que decir si se quedan o se borran. Con `traffic: cloudflare`, antes lo saca de los balanceadores de Cloudflare | **Sí** |
| `access_list` | Quién tiene un token del gateway, con su rol en cada clúster y hasta cuándo ([docs/acceso-remoto.md](docs/acceso-remoto.md)) | No |
| `access_grant` | Da a una persona un token del gateway con un rol por clúster (`viewer`, `deployer`, `operator`): guarda su hash en `stardust-access.yaml` y muestra el token una vez en una página local | No (escribe ese archivo) |
| `access_revoke` | Quita el token de una persona de `stardust-access.yaml`; deja de valer cuando el gateway lee la rama | No (escribe ese archivo) |
| `access_second_person` | Activa (o quita) en un clúster que quien aplica un plan por el gateway no pueda ser quien lo hizo | No (escribe ese archivo) |

**Gateway para el equipo.** `stardust gateway <copia del repositorio> --branch main` sirve estas mismas herramientas por HTTP a quien tenga un token, solo las que su rol permite, más `gateway_info` (quién es, sus roles y los specs del repositorio). Guarda los ids de plan en disco, limita los intentos con tokens que no valen y puede exigir que aplique una persona distinta de la que hizo el plan (`access_second_person`). Las rutas son del repositorio, despliega lo que está en la rama y nunca escribe en ella; crear o borrar máquinas, `failover`, las credenciales y el testigo quedan solo en el ordenador del dueño. Ver [docs/acceso-remoto.md](docs/acceso-remoto.md).

El repositorio es también un plugin de Claude Code: incluye el servidor MCP y dos skills. [`stardust-design`](skills/stardust-design/SKILL.md) guía el diseño (requisitos, especificación, diagrama y costo), sin credenciales. [`stardust-deploy`](skills/stardust-deploy/SKILL.md) guía el despliegue: pide los tokens con solo los permisos que el spec necesita, en una página local y nunca en el chat, los comprueba, planifica, muestra el costo y aplica solo con la aprobación del usuario (ver [docs/flujo-usuario.md](docs/flujo-usuario.md); los permisos de cada token, en [docs/tokens.md](docs/tokens.md)).

## Antes del primer despliegue

Hay guías paso a paso para un primer despliegue de prueba, con escalado sin salir de línea y borrado: [`docs/digitalocean.md`](docs/digitalocean.md) y [`docs/primer-despliegue.md`](docs/primer-despliegue.md) (Hetzner).

Qué está probado en nubes reales, y qué no todavía: [`docs/pruebas.md`](docs/pruebas.md).


- **OpenTofu** instalado (o la variable `STARDUST_TOFU` con la ruta al binario).
- **kubectl** instalado para `rollout` (o la variable `STARDUST_KUBECTL`).
- **Credenciales** en el entorno: `HCLOUD_TOKEN`, `VULTR_API_KEY`, `DIGITALOCEAN_TOKEN`, o `GOOGLE_CREDENTIALS` y `GOOGLE_PROJECT`, según el proveedor.
- **Hetzner:** una imagen de Talos subida como snapshot con la etiqueta `os=talos`. Hetzner no permite importar imágenes desde una URL; se puede subir con `hcloud-upload-image`.
- **Google Cloud:** la imagen de Talos subida una vez al proyecto; vea [`docs/google-cloud.md`](docs/google-cloud.md).
- **Contraseñas** (`STARDUST_SECRETS_PASSWORD`, `STARDUST_BACKUP_PASSWORD`): se escriben en la página de `credentials`, o stardust las toma de Infisical, con los tokens, si la carpeta está enlazada con `infisical init`; vea [`docs/tokens.md`](docs/tokens.md#credenciales-en-infisical).
- **DigitalOcean:** nada más que el token. DigitalOcean pide una llave SSH en las imágenes propias aunque Talos no usa SSH: sin `providers.digitalocean.sshKeys`, el clúster crea una propia que nadie usa y `destroy` la borra.
- En Vultr y DigitalOcean, stardust registra la imagen de Talos desde la fábrica de imágenes de Talos.

## Dónde vive el estado

OpenTofu necesita recordar qué máquinas creó. Stardust guarda ese estado **dentro del propio clúster**, como un secreto de Kubernetes con bloqueo, sin usar ningún servicio de almacenamiento de la nube:

- En el primer despliegue el clúster aún no existe, así que el estado empieza en disco y se mueve al clúster en cuanto `apply` termina.
- Después de cada cambio queda una copia en `.stardust/<nombre>/state-backup.json`. Si el clúster se pierde, `restore-state` recupera el estado desde esa copia.
- `destroy` trae el estado de vuelta al disco antes de borrar el clúster.

La carpeta `.stardust/<nombre>/` contiene secretos del clúster (la copia del estado y el `kubeconfig`) y no debe subirse al repositorio. Guárdela en un lugar seguro: con ella se puede administrar y recuperar el clúster.

## Qué está verificado

**Verificado**

- La configuración generada pasa `tofu validate` con los proveedores reales de Hetzner, Vultr, DigitalOcean, Google Cloud y Talos, para cada proveedor y para cada ejemplo (`bun run test`).
- Validación, costos, escalado y diagrama tienen pruebas; los diagramas se dibujan sin errores en Mermaid 11.
- El servidor MCP responde a un cliente MCP real.
- En una cuenta real de DigitalOcean: `plan` calcula los recursos del ejemplo pequeño, y la imagen de Talos se registra directamente desde la fábrica de imágenes (2 minutos y 19 segundos). Las máquinas todavía no se han creado.
- Mover el estado al clúster, traerlo de vuelta al disco y restaurarlo desde la copia, contra una API de Kubernetes real (sin nodos) y con un recurso de prueba en lugar de máquinas.
- El escalado automático, con el binario oficial de Cluster Autoscaler (versiones 1.34 y 1.37) contra una API de Kubernetes real y los permisos que instala stardust: sube un grupo de 2 a 4 nodos cuando hay pods en espera y lo baja a 2 cuando se van, conservando los nodos con carga. Las máquinas son simuladas (objetos de Kubernetes sin servidor detrás).
- El orden de los pasos de `rollout`, que la capacidad no baja durante un cambio de tamaño y que se detiene ante réplicas únicas, destrucciones inesperadas o nodos que no vuelven, están probados con OpenTofu y kubectl simulados.

**Sin verificar**

- El agente nunca ha corrido dentro de un clúster real, y su imagen de contenedor no se ha construido (no había Docker donde se desarrolló). Falta comprobar que desde un pod llega a la API de Talos de los nodos nuevos y que crea máquinas de verdad.
- Nunca se ha ejecutado `plan`, `apply` ni `rollout` contra una nube real. En particular, falta confirmar que cada proveedor cambia el tamaño de una máquina sin recrearla; si la recreara, `rollout` se detiene antes de aplicar.
- En Hetzner nunca se ha probado un cambio de tamaño, ni que `keep_disk` permita volver a un tamaño más pequeño. En DigitalOcean sí está probado (vea [docs/digitalocean.md](docs/digitalocean.md#cambio-de-tamaño-de-ida-y-vuelta)).
- `rollout` no vigila las aplicaciones durante el cambio: confía en las réplicas y en los presupuestos de interrupción de Kubernetes. Un balanceador puede tardar unos segundos en dejar de enviar tráfico a un nodo que reinicia. El arranque de Talos y las reglas de firewall para balanceadores no se han probado en vivo.
- En Hetzner, la página de precios mostraba la línea `cx` como "no disponible" en diciembre de 2026; puede faltar disponibilidad.

## Pendiente

- Cambiar en línea el número de nodos del plano de control (1 → 3) y las versiones de Talos y Kubernetes.
- Reanudar un `rollout` interrumpido desde el paso donde quedó; hoy se vuelve a ejecutar desde el principio (los pasos ya hechos no cambian nada).
- Progreso en vivo de `rollout_run` por MCP; un despliegue largo puede superar el tiempo de espera del cliente, y entonces conviene la línea de comandos.
- Escalado vertical automático de pods (instalar VPA).
- AWS como proveedor, siempre con máquinas planas.
- Grupos automáticos que bajen a cero nodos.
- Discos de bloque y DNS.
- Red privada del proveedor entre los nodos de un clúster. En Hetzner, Vultr y DigitalOcean se comunican por IP pública, cifrado con WireGuard (KubeSpan de Talos); en Google Cloud ya usan la red privada.
- Operaciones de mantenimiento: actualizaciones de Talos y Kubernetes, respaldos de etcd.
- Visor interactivo del diagrama, además de Mermaid.
- Más proveedores (AWS, Google Cloud).

## Imagen del agente

El escalado automático usa la imagen `ghcr.io/argenisleon/stardust-agent`, que se construye con el [`Dockerfile`](Dockerfile) de este repositorio. El flujo [`agent-image`](.github/workflows/agent-image.yml) la publica en el registro de contenedores de GitHub al subir una etiqueta de versión (`git tag v0.1.0 && git push origin v0.1.0`). Después hay que hacer público el paquete en GitHub para que los clústeres puedan descargarlo.

Para usar otra imagen, defina `STARDUST_AGENT_IMAGE` al ejecutar `apply` o `rollout`. `STARDUST_CA_IMAGE` cambia la de Cluster Autoscaler, cuya versión debe seguir a la de Kubernetes.

## Desarrollo

```bash
bun run test          # las pruebas que necesitan herramientas externas se omiten si faltan
bun run typecheck
bun run build
```

Pruebas que usan herramientas reales, activadas con variables de entorno:

| Variable | Qué activa |
|---|---|
| `STARDUST_TOFU` | Ruta a OpenTofu, si no está en el `PATH`: validación de la configuración generada |
| `STARDUST_TEST_KUBECONFIG` | Una API de Kubernetes desechable (por ejemplo `kube-apiserver` de envtest): estado dentro del clúster |
| `STARDUST_TEST_CA` | Ruta al binario `cluster-autoscaler`, junto con la anterior: escalado automático de extremo a extremo |
