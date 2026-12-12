# Cómo usa stardust una persona: diseñar y desplegar desde el agente

Estado: **en curso**. Hechos: los pasos 1 a 6. Falta la prueba real.

## Qué se quiere

Que alguien sin experiencia en Kubernetes ni en la nube pueda, hablando con su agente (Claude Code):

1. **Diseñar** su clúster y terminar con un `stardust.yaml`.
2. **Desplegarlo**, con el agente pidiéndole los tokens que hagan falta, sin que tenga que saber qué permisos marcar.

Con dos condiciones:

- Los tokens **nunca pasan por el chat**: ni el modelo ni el historial los ven.
- Cada token tiene **solo los permisos que ese spec necesita**. Los que quedan dentro del clúster son aún más limitados, para que robar el clúster no signifique perder la cuenta.

## Flujo

```mermaid
flowchart LR
  A[La persona describe lo que quiere] --> B[Skill stardust-design<br/>MCP: catalog, validate, diagram, estimate,<br/>infra_map con más de un clúster]
  B --> C[stardust.yaml en su repo]
  C --> D[Skill stardust-deploy]
  D --> E[MCP: requirements<br/>qué tokens y permisos pide este spec]
  E --> F[MCP: credentials<br/>página local, fuera del chat]
  F --> G[MCP: check<br/>prueba cada token y sus permisos]
  G --> H[plan → costo → aprobación → apply]
```

### 1. Diseñar (ya existe)

El plugin de Claude Code trae el skill `stardust-design` y el servidor MCP con `catalog`, `validate`, `diagram`, `estimate` y `scale`. No necesita credenciales. Termina con un `stardust.yaml` que la persona guarda en su repo. Cuando el diseño tiene más de un clúster (un par, un suplente, un testigo o una cache), el skill también muestra `infra_map` con `detail: overview`: cada clúster y cómo se conectan ([infra-map.md](infra-map.md)). El skill de despliegue lo vuelve a llamar con `live: true` cuando la persona pregunta cómo se conecta la infraestructura, y antes de un failover.

### 2. Desplegar (nuevo)

Un skill nuevo, `stardust-deploy`, guía al agente por estos pasos. Cada uno es una herramienta MCP:

| Paso | Herramienta | Qué hace | El modelo ve |
|---|---|---|---|
| 1 | `requirements` (hecha) | Lee el spec y lista las credenciales que necesita: para qué es cada una, qué permisos marcar y el enlace para crearla. | La lista, sin valores. |
| 2 | `credentials` (hecha) | Abre una página local donde la persona pega los tokens. Los guarda cifrados. | "Guardados: DIGITALOCEAN_TOKEN, STARDUST_CSI_TOKEN". |
| 3 | `check` (hecha) | Llama a la API de cada proveedor con cada token: si es válido, si le falta algún permiso y si tiene permisos de más. También busca lo que el despliegue necesita además de los tokens: la imagen de cada app, la imagen de Talos del proveedor, y OpenTofu y kubectl. | "DigitalOcean: válido; le falta `load_balancer:create`"; "la imagen ghcr.io/... no existe todavía". |
| 3b | `cache_plan` / `cache_apply` (opcional) | Si el spec nombra una cache (`cache: <archivo>`) que aún no existe: guarda la imagen de Talos en la cuenta, una vez, para que este clúster y los siguientes arranquen de ella ([cache.md](cache.md)). | El plan, el costo (centavos al mes) y el resultado. |
| 4 | `plan` (ya existe) | Lo que se va a crear y lo que cuesta al mes. Recibe la ruta del spec (`specFile`), para que `apply` lea los secretos de las apps desde su carpeta. | El plan de las máquinas, la lista numerada de los pasos que `apply` hará dentro del clúster (discos, cada base, apps) y el costo. |
| 5 | `apply` (ya existe) | Solo con el id del plan que la persona aprobó. Crea las máquinas y luego hace esos pasos, uno tras otro. | El resultado y cuánto tardó cada paso. Si un paso falla: cuál, por qué y cuáles no se hicieron. |

En diseño, todo clúster de producción lleva `platform.telemetry` por omisión (el skill escribe el spec del testigo si falta, por omisión en DigitalOcean, Vultr o Google Cloud, en uno que no use ningún clúster, y muestra su costo; quitar la línea la apaga). Si el spec pide `platform.telemetry`, el testigo que nombra se crea antes (`witness_plan` / `witness_apply`, con `telemetry` en su spec) y `apply` lo lee desde la carpeta del spec. Después, `telemetry_query` responde preguntas sobre la carga y `telemetry_open` da la dirección de Grafana ([telemetria.md](telemetry.md)). Las bases que aparezcan después tienen su exporter sin aplicar de nuevo, y las métricas propias de una app se piden con `metrics` en su entrada de `apps`.

`plan` y `apply` leen las credenciales guardadas. Las variables de entorno siguen funcionando y tienen prioridad, para CI y para quien ya las usa.

## Cómo se piden los tokens sin que pasen por el chat

La especificación de MCP prohíbe pedir datos sensibles con un formulario normal de *elicitation*, porque el cliente los ve. Para eso existe el **modo URL**:

1. `credentials` levanta una página en `http://127.0.0.1:<puerto aleatorio>/<código de un solo uso>`.
2. Si el cliente soporta el modo URL (Claude Code sí), el servidor le pide que la abra. Si no, la herramienta devuelve el enlace y el agente se lo muestra a la persona. Así sirve también para otros agentes.
3. La persona pega los tokens en el navegador. El valor va directo al servidor MCP, que corre en su máquina.
4. El enlace caduca a los 10 minutos o cuando se usa. Solo escucha en `127.0.0.1`.

La página muestra lo mismo que `requirements`: para qué es cada token, qué marcar y el enlace del panel del proveedor.

Los de Cloudflare (el token del monitor o del balanceador, y la llave de R2 de las copias) no hace falta crearlos a mano: con un token de instalación, `cloudflare_setup_plan` y `cloudflare_setup_apply` los crean y los guardan (ver [tokens.md](tokens.md#que-stardust-cree-los-de-cloudflare)). En Vultr, `vultr_setup_plan` y `vultr_setup_apply` crean los usuarios y sus llaves, y después de cada `apply` permiten las direcciones de los nodos ([tokens.md](tokens.md#que-stardust-cree-los-usuarios-de-vultr)). Si las copias van a DigitalOcean Spaces, `spaces_setup_plan` y `spaces_setup_apply` crean el bucket y una llave limitada a él con un token de instalación de DigitalOcean ([tokens.md](tokens.md#que-stardust-cree-la-llave-de-spaces)). En Google Cloud, `gcp_setup_plan` y `gcp_setup_apply` preparan el proyecto con la sesión de `gcloud` de la persona: lo crean si falta, enlazan la facturación, activan las APIs, suben la imagen de Talos y crean las cuentas de servicio con sus roles y sus claves ([tokens.md](tokens.md#que-stardust-prepare-el-proyecto-de-google)). Los tokens de DigitalOcean y de Hetzner sí hay que crearlos a mano: sus APIs no dejan.

## Dónde se guardan

En un archivo cifrado por clúster, **fuera del repo**: `~/.stardust/credentials/<nombre del clúster>.enc`. Así no se suben a git por error.

- Se cifra igual que los secretos de las apps (ya existe en `src/secrets.ts`), con `STARDUST_SECRETS_PASSWORD`.
- Si esa contraseña no está en el entorno, la página la pide la primera vez y el servidor MCP la guarda en memoria mientras corre. Nunca se escribe en disco.
- `credentials` también sirve para cambiar o borrar un token.

### Las variables secretas de las apps

No son tokens del clúster sino de cada app (contraseñas, claves de API). Viven cifradas **dentro del repo**, en el archivo que cada app nombra con `secrets: secrets/<app>.env`, para que quien despliegue el repositorio las tenga. Usan la misma `STARDUST_SECRETS_PASSWORD`.

- `app_secrets` (MCP) lista los nombres que tiene cada app, nunca los valores, y los que faltan según un `.env.example`.
- `app_secrets_edit` abre una página local, como la de `credentials`, para agregarlas, cambiarlas, borrarlas o importar un `.env` que ya exista indicando su ruta: el servidor lo lee en la computadora de la persona y los valores no pasan por el chat.
- En un clúster en marcha, los valores nuevos llegan con `apps_plan` (qué cambia, con un identificador) y `apps_apply` (lo despliega con aprobación): solo se reinician las apps, una réplica a la vez.

### Sin archivos `.env`

Bun carga por su cuenta el `.env` de la carpeta donde se ejecuta. stardust lo desactiva (`--no-env-file` en los scripts, el plugin y los shebangs; `env = false` en `bunfig.toml`): si no, el `.env` de la app de la persona, con tokens en texto plano, se mezclaría con el entorno de stardust y ganaría sobre lo guardado. Para pasar un `.env` existente al archivo cifrado: `bun run cli -- credentials-set stardust.yaml --env-file .env`, y después borrar del `.env` esos tokens.

## Permisos: un token para desplegar, otros para el clúster

Hay dos tipos de token por proveedor:

| | Token de despliegue | Tokens del clúster |
|---|---|---|
| Para qué | `plan`, `apply`, `rollout`, `destroy` | Autoscaler (crear y borrar máquinas), volúmenes (CSI) |
| Dónde vive | Solo en la máquina de la persona | En un secret de `kube-system` |
| Permisos | Lo que el spec necesita para crear su infraestructura | Lo mínimo para su tarea |

Si alguien compromete el clúster (por ejemplo, una app con una vulnerabilidad), solo obtiene los tokens del clúster. No puede borrar la cuenta, ni otros proyectos, ni DNS, ni backups.

**Hecho:** el autoscaler recibe un token propio, `STARDUST_AUTOSCALER_TOKEN`, igual que los volúmenes usan `STARDUST_CSI_TOKEN`, y se rechaza si es igual al de despliegue. No puede ser solo de máquinas: el OpenTofu del agente lee todos los recursos del clúster y actualiza el balanceador del grupo (en DigitalOcean lista sus máquinas por id) y el firewall entre los nodos (los lista por dirección), y un droplet con tags necesita `tag: create`. Pero no puede crear ni borrar firewalls, balanceadores ni imágenes (en Google Cloud, con un rol a medida que solo deja actualizar las reglas). Lista completa en [`tokens.md`](tokens.md). En Google Cloud es otra cuenta de servicio con `compute.instanceAdmin.v1`, `compute.publicIpAdmin`, `compute.viewer` y el rol a medida `stardustFirewallRules`; en Hetzner, otro token del mismo proyecto (no se puede limitar más, pero se revoca aparte).

### Lo que permite cada proveedor

`requirements` calcula la lista para cada spec, y `check` la confirma. Los permisos exactos se miden en una prueba real, como se hizo con `STARDUST_CSI_TOKEN` (ver `volumes.md`). Esta tabla dice qué se puede limitar en cada proveedor, no la lista final:

| Proveedor | Se puede limitar por | Consecuencia |
|---|---|---|
| DigitalOcean | Permiso por tipo de recurso (*custom scopes*) | Despliegue y clúster con permisos distintos. Ya medido para volúmenes. |
| Hetzner | Proyecto, y lectura o lectura/escritura | No hay permisos finos. Recomendar **un proyecto de Hetzner por clúster**: así el token solo alcanza ese clúster. |
| Vultr | Nada: la API key da acceso a toda la cuenta. Solo admite lista de IPs permitidas. | Avisar a la persona. Restringir la key a las IPs de su máquina y de los nodos. Recomendar una subcuenta aparte. |
| Google Cloud | Cuenta de servicio con roles | Una cuenta de servicio para desplegar y otra para el clúster, con roles más limitados. |
| AWS | Usuario de IAM con una política de acciones | Un usuario de IAM para desplegar y otro para el autoscaler, con menos acciones; su llave se da como `<id>:<secret>`. Todavía no medido en una prueba real. |
| Cloudflare (monitor, balanceador) | Permiso y zona | Token solo para la zona y los servicios que use el spec. |
| GHCR (apps privadas) | `read:packages` | Ya es así. |
| Backups (R2, S3) | Bucket | Llave limitada al bucket de backups. |

## Con un equipo

Cuando despliega más de una persona, el agente ofrece `deploy_workflow`: los cambios del spec se proponen con un pull request, GitHub comenta el plan y el costo, y alguien con permiso de escritura aplica el plan revisado. Nadie tiene el token de despliegue en su ordenador; las credenciales y el acceso al clúster viven en Infisical. El primer despliegue sigue siendo desde un ordenador. Ver [ci.md](ci.md).

Para que el equipo opere desde su propio agente sin tener las credenciales, el dueño levanta el **gateway** y da a cada persona un token con un rol por clúster (`access_grant`). Cada persona conecta su Claude Code al gateway y ve solo lo que su rol permite: planes, despliegue de apps, copias, telemetría. En producción, `access_second_person` hace que quien aplica un plan no pueda ser quien lo hizo. Ver [acceso-remoto.md](remote-access.md).

## Con varios ambientes

Prueba y producción son dos specs, cada uno en su carpeta ([ambientes.md](environments.md)). Cuando el usuario pide otro ambiente de un sistema que ya tiene spec, el agente:

1. Pregunta el nombre, el dominio o los dominios de cada app y, si usa Infisical, el ambiente de sus tokens.
2. Llama a `environment_new`, que escribe el spec nuevo y dice lo que queda por decidir.
3. Repasa con el usuario los tamaños y cambia el archivo.
4. Abre `app_secrets_edit` con `like`: la página lista cada variable que el otro ambiente tiene, para escribir su valor en este.
5. Llama a `environment_diff` y muestra en qué difieren antes del primer `plan`.
6. Sigue con el despliegue de siempre: `requirements`, `credentials`, `check`, `plan`, `apply`.

Un **suplente en frío** (`standby: { of: a.yaml, databases: [...], cold: true }`, [cold-standby.md](cold-standby.md)) es un segundo clúster que no existe hasta que hace falta, así que su despliegue no tiene `plan`/`apply` (`plan` lo rechaza). Después de desplegar el clúster principal, el agente guarda las credenciales del suplente (los valores `STARDUST_BACKUP_*` del principal), corre `check` y llama a `standby_ready`: dice qué tan vieja es la copia más nueva de cada base, que es lo que perdería una activación si el principal ya no estuviera. Con `traffic: { witness }`, lo llama una vez con `setDns: true`, antes de delegar la zona a los testigos. Cuando el principal se pierde, o para mudarse a propósito, `activate_plan` muestra las máquinas, los pasos y el costo, y `activate` con ese id crea el clúster, restaura las bases y arranca las apps. Después, el spec del suplente pierde su sección `standby` y recibe las bases en `platform`.

## Lo que `plan` hace por su cuenta

`plan` no depende de que quien lo llama se acuerde de los pasos anteriores:

- **Prueba lo mismo que `check`** antes de planificar: las credenciales y lo que el despliegue necesita además de ellas (abajo). Si una credencial falta, el proveedor la rechaza o le falta un permiso, o si falta una imagen o un programa, o no se pueden leer las variables secretas de las apps, no planifica y dice cuál y por qué (`Not planned: ...`): así falla aquí y no a mitad de `apply`, con máquinas ya creadas. Un aviso (permisos de más) o una comprobación que no se pudo hacer (el proveedor no respondió) no lo detienen; se muestran con el plan. `--skip-check` (`skipCheck` en el MCP) planifica sin probar nada de esto, para cuando la comprobación se equivoca.
- **Busca lo que no son credenciales** (`src/preflight.ts`), solo leyendo: que cada imagen de cada app exista y se pueda bajar (las públicas también; una fijada a un digest no se consulta), que la cuenta de DigitalOcean tenga cada clave que el spec nombre en `sshKeys`, que el proyecto de Hetzner tenga el snapshot de Talos con la etiqueta del spec y el de Google Cloud la imagen de Talos, que el proveedor ofrezca hoy en la región (en Google Cloud, en la zona) cada tamaño de máquina que el spec crea (`src/size-check.ts`), y que OpenTofu y kubectl estén instalados (`kubectl` solo se usa después de crear las máquinas). Si el registro o el proveedor no responden, queda como comprobación que no se pudo hacer. En Google Cloud, si la cuenta no puede leer imágenes, esa búsqueda se omite.
- **Lee las variables secretas de las apps como lo hará `apply`** (`src/app-vars-check.ts`), contándolas y sin mostrar nunca un valor. Línea `secrets files`: cada archivo `secrets:` existe en la carpeta del spec y se abre con `STARDUST_SECRETS_PASSWORD` (archivo que falta, contraseña sin fijar o que no es con la que se hizo el archivo: falló; un archivo sin variables: aviso). Línea `infisical`: cada proyecto, ambiente y carpeta de `infisical:` se puede leer con la sesión de la CLI de infisical o el `INFISICAL_TOKEN` que tiene este ordenador, la misma que usa `apply` (proyecto o ambiente que no se encuentra, sin sesión iniciada, sin acceso, CLI no instalada: falló, con el motivo; un ambiente vacío: aviso, porque la app arrancaría sin ninguna de sus variables; Infisical que no responde en absoluto: aviso, y `plan` sigue). Cada archivo y cada proyecto se lee una sola vez, sea cual sea el número de apps que lo comparten.
- **Trae los avisos del spec** (los de `validate`) en la respuesta del MCP, porque son parte de lo que se aprueba.
- **Trae el costo mensual** del clúster al final, con el mínimo y el máximo si hay autoescalado. El testigo y la cache que el spec nombre tienen su costo en su propio plan.

Los permisos de crear y borrar no se pueden probar sin crear algo, así que `apply` todavía puede encontrar uno que falte.

**Los tamaños de máquina en la región** (línea `machine sizes`, desde el 8 de diciembre de 2026): ese día DigitalOcean ya no ofrecía `s-2vcpu-4gb` en nyc3, `check` no lo vio y `apply` falló con `422 Size is not available in this region` después de crear 5 recursos. Ahora `check` (y `plan`, que prueba lo mismo) pregunta al proveedor por cada tipo de máquina que el spec crea: el del plano de control y el de cada grupo (el autoscaler crece con el mismo tamaño), y el del testigo en el spec de un testigo. DigitalOcean: `GET /v2/sizes` (`regions` y `available` de cada tamaño; el token ya tiene `sizes: read`). Vultr: `GET /v2/regions/<región>/availability` (lo que la región tiene hoy) y `GET /v2/plans` (`locations`, para decir dónde sí); las dos son públicas y no se manda la clave. Hetzner: `GET /v1/server_types` y `GET /v1/datacenters` (`server_types.available` de cada centro de la ubicación). Google Cloud: `machineTypes.get` en la zona (404 si no lo ofrece; `roles/compute.instanceAdmin.v1` incluye `compute.machineTypes.get`), y para sugerir otras zonas, `aggregated/machineTypes` con el tipo de la misma serie (`e2-standard-2` para los `e2-custom-*`, que no aparecen en las listas). La línea falla nombrando el tipo, qué parte del spec lo usa, la región y las regiones (primero las del catálogo) que sí lo ofrecen; `plan` se detiene. Si el proveedor no responde o niega la lectura, es un aviso (`Could not check it`) y `plan` sigue. La cache no se comprueba (su máquina del registro queda para `apply`). Solo tiene pruebas automáticas (`test/size-check.test.ts`); contra las API reales, solo se miró la forma de las respuestas públicas de Vultr.

Probado el 8 de diciembre de 2026 contra las API reales, solo leyendo: en DigitalOcean, un spec con `s-2vcpu-4gb` en nyc3 dio `failed` y nombró las regiones que sí lo ofrecían (nyc1 entre ellas); en Google Cloud, `ok` para un testigo `e2-medium` y para un clúster con `e2-custom-2-4096` en us-central1-a, con una cuenta que solo tiene `compute.instanceAdmin.v1` y los roles de red (no hizo falta otro permiso); en Vultr, `ok` para `vc2-1c-2gb` en ewr. Sin probar: Hetzner.

**Las variables secretas de las apps** (líneas `secrets files` e `infisical`, desde el 8 de diciembre de 2026): ese día `plan` no avisó nada de un spec cuyas apps nombraban archivos `secrets: secrets/cupones-core.env` que no existían, y `apply` habría creado 15 máquinas para fallar en el paso que lee las variables dentro del clúster. Tampoco se miraba nada de las apps con `infisical:`. Ahora las dos se leen antes de planificar. Para decir por qué falló la CLI, stardust conserva las líneas `Response Code` y `Message` de su error (las últimas líneas son solo "Unable to fetch secrets" y un enlace de soporte).

Probado el 8 de diciembre de 2026, solo leyendo, contra el Infisical real con la CLI con sesión iniciada en una organización con dos proyectos: `prod` de uno dio `can be read, 25 variables`; el `dev` vacío de los dos dio el aviso; un ambiente que no existe y un id de proyecto que no existe fallaron cada uno con su motivo (`404 ... Folder with path '/' in environment ... was not found`, `Project with ID ... not found`); con la CLI sin sesión (una carpeta home vacía) y con un `INFISICAL_TOKEN` mal formado, `not logged in`. Un archivo de secretos que no existe falló su línea. Sin probar: un proyecto al que la cuenta no tiene acceso (un 403 distinto de un token malo), un Infisical que no responde (la CLI entonces sirve los últimos valores que trajo, con un aviso, y termina bien), una identidad de máquina, y la negativa de `plan` por estas líneas con un despliegue real ([sin probar todavía](tests.md#sin-probar-todavía)).

La negativa de `plan` solo tiene pruebas automáticas (`test/plan-checks.test.ts`, `test/preflight.test.ts`); con un clúster real está [sin probar](tests.md#sin-probar-todavía).

**Probado el 7 de diciembre de 2026 en DigitalOcean**, lo que no son credenciales, con `check` (spec `preflight-do`, por el CLI y por el MCP, solo lecturas, nada creado): con una clave SSH que la cuenta no tiene y una etiqueta de ghcr.io que no existe, `check` falló esas dos líneas y dio por buena la imagen pública de Docker Hub; con la clave y la etiqueta reales no encontró nada. Sin OpenTofu ni kubectl en el `PATH`, `check` falló sus dos líneas y `plan` se detuvo en menos de 1 s nombrando los dos. El 8 de diciembre, ya unidas estas comprobaciones a la negativa única de `plan`, se repitió por el CLI: `check` dio lo mismo y `plan` con la clave y la etiqueta falsas respondió `Not planned: 2 of what check tries would make apply fail` con esas dos líneas, sin planificar nada. Por el MCP, y con `--skip-check`, esa negativa no se repitió. Sin probar: las búsquedas de Hetzner y Google Cloud (solo con respuestas simuladas) y una imagen privada.

## Errores que dicen qué hacer

Cuando un error de un proveedor o del clúster dice poco por sí solo y stardust ya lo conoce, el mensaje termina con un párrafo que dice qué hacer (`src/hints.ts`). Así el remedio llega con el error, igual desde la CLI que desde el MCP, y el skill no tiene que recordar cada caso: solo indica al agente que lea ese párrafo a la persona y lo siga.

| Error | Lo que dice |
|---|---|
| DigitalOcean no deja crear la llave SSH del clúster (403) | Qué permiso agregar al token, o nombrar una llave de la cuenta |
| A un token le falta un permiso (DigitalOcean lo nombra; Google Cloud también) | Cuál falta, que hay que crear un token nuevo con todos los de `requirements`, y que lo ya creado se reutiliza |
| Vultr rechaza la dirección (`Unauthorized IP address`) | Qué dirección agregar al Access Control del usuario de esa llave, y que repetir no sirve |
| El puerto 6443 o 50000 del clúster no responde | Que la dirección de salida probablemente no está en `adminCidrs` |
| El estado no se puede leer | Ejecutar `restore-state`, y no restaurar si el clúster responde |

Cada caso salió de una prueba real; el siguiente que aparezca se agrega ahí en vez de al skill. Los textos solo tienen pruebas automáticas (`test/hints.test.ts`) con errores copiados o reconstruidos: el de Google Cloud y el del estado no se han visto con este párrafo en una nube real.

## Lo que `status` reconoce

`status` termina con una sección `What to do:` cuando encuentra algo que stardust ya vio en un clúster real (`src/status-advice.ts`). Lo lee del clúster, así que solo lo dice cuando aplica, en vez de que el skill cargue con "clústeres aplicados antes de tal fecha":

| Lo que encuentra | Lo que dice |
|---|---|
| Piezas con la imagen del agente de un stardust anterior (el desplegador de las apps, el autoescalado, el vigía de nodos, el vigilante de los exportadores) | Cuáles y con qué versión, y que `plan` y `apply` con el spec actual las actualizan |
| Lo mismo en Google Cloud, con un agente anterior a 0.1.20 | Que un cambio de máquinas suelta los discos de las bases (`Input/output error`) y cómo recuperarlas |
| Volúmenes instalados sin el vigía de nodos (DigitalOcean, Vultr y Google Cloud) | Que una base espera unos 6 minutos en vez de 80 s cuando su máquina se apaga, y que `platform` lo agrega |
| En Vultr, el controlador de los discos terminando con código 139 | Qué nodo acordonar y qué pod borrar |

Solo tiene pruebas automáticas (`test/status-advice.test.ts`); con un clúster real que tenga alguno de esos casos está [sin probar](tests.md#sin-probar-todavía).

## Lo que cambió fuera de stardust (`drift`)

`drift` (MCP `drift`, CLI `drift <spec>`) dice qué cambió en la cuenta del proveedor desde el último `apply` o `rollout`: una regla de firewall añadida en el panel, una máquina con otro tamaño, un recurso borrado a mano. OpenTofu lee del proveedor cada recurso del clúster y lo compara con el estado (un plan solo de lectura, sin el bloqueo, para no frenar al autoscaler), y no cambia nada. De cada recurso dice si cambió, y qué atributos, o si se borró. Si el cambio fue a propósito, va al spec; si no, `plan` muestra cómo lo devolvería `apply`.

Probado solo con pruebas automáticas, y con OpenTofu sobre un archivo local (la forma de su respuesta para un recurso borrado). Todavía no contra un clúster en una nube real.

## Qué está desplegado, y por nombre

Cada clúster, testigo y cache guarda su estado en `.stardust/` de la carpeta desde la que se desplegó, así que el usuario no tiene que recordar dónde está cada uno: `apply`, `witness_apply` y `cache_apply` lo escriben en una lista en `~/.stardust/inventory.json`, y `destroy` lo quita. `inventory` (`stardust list`) muestra esa lista, comprobada contra los proveedores, con el costo de cada uno y un total, y lo que stardust creó en los proveedores que no está en ninguna entrada y sigue cobrando. El agente lo llama cuando el usuario pregunta qué tiene, y antes de terminar una prueba. Las herramientas de lectura (`status`, `logs`, `app_logs`, `drift`, `database_backups`, `telemetry_*`) toman el nombre del clúster en vez de la ruta de su spec. Vea [inventory.md](inventory.md).

## Lo que `apply` se niega a hacer

Un aviso en el plan se puede pasar por alto: una persona con prisa, o un agente que llama `apply` justo después de `plan`. Por eso lo que pierde algo no depende del aviso: `apply` y `witness_apply` lo comprueban ellos mismos, igual desde la CLI que desde el MCP, y se niegan sin cambiar nada. Cada caso tiene su propia opción, que no sirve para los otros. El mismo id de plan vale para repetir con la opción.

| Caso | Qué hace `apply` | Para seguir |
|---|---|---|
| El plan cambia de tamaño, reemplaza o borra máquinas que ya corren, todas a la vez | Se niega y nombra las máquinas | `rollout` hace el mismo cambio un nodo a la vez. Para aplicarlo tal cual (un clúster que nadie usa aún, o un primer `apply` que se cortó): `--allow-offline` (`allowOffline` en el MCP) |
| Un clúster que perdió un failover vuelve como suplente y borraría sus bases de antes, con sus discos | Se niega antes de tocar las máquinas y nombra las bases | `--replace-databases` (`replaceDatabases`). Lo que ese clúster escribió después del failover se pierde ([standby.md](standby.md#volver-a-estar-protegido-a-como-suplente-de-b)) |
| El plan del testigo borra el volumen de las métricas | `witness --plan-id` se niega | Devolver `telemetry.disk` a su tamaño las conserva. Para borrarlas: `--delete-metrics` (`deleteMetrics`) |
| Un plan vencido: un día después de hacerse, o una hora si crea la imagen de Talos en Vultr ([vultr.md](vultr.md#cómo-arranca-un-nodo)). El campo `expires` del plan dice cuándo | Se niega: el clúster y lo aprobado pueden haber cambiado, y Vultr ya no podría bajar la imagen | Ninguna opción: planificar de nuevo |

Desde Claude Code, el skill indica al agente que no pase ninguna de esas opciones en la primera llamada ni por su cuenta: solo después de decir qué se pierde y de que la persona lo acepte. Lo que sigue dependiendo del agente es ese sí: el motor garantiza que la opción llegó, no quién la decidió.

Si el suplente no puede leer el otro clúster antes de las máquinas (no responde), la misma negativa llega en el paso del suplente, con las máquinas ya cambiadas; entonces hay que planificar de nuevo antes de repetir con la opción.

Solo tienen pruebas automáticas (`test/apply-guards.test.ts`); con un clúster real está [sin probar](tests.md#sin-probar-todavía).

## Lo que no cambia

- Diseñar sigue sin pedir credenciales.
- `plan` antes de `apply`, con el costo, y `apply` solo con el id aprobado.
- Las variables de entorno siguen funcionando, con prioridad sobre lo guardado.

## Prueba con un usuario nuevo (8 de diciembre de 2026)

Un Claude Code nuevo, sin nada de esta conversación ni de la configuración de la persona, solo con el plugin de stardust (los dos skills y el servidor MCP), en una carpeta vacía y con un `STARDUST_HOME` vacío. Un único proceso `claude -p` con la entrada en streaming, para que el servidor MCP y su página local vivan entre mensajes como en un Claude Code abierto. La persona (simulada) escribió en español, sin saber de Kubernetes: "una app web con PostgreSQL en DigitalOcean, lo más barato posible, la imagen pública `traefik/whoami`, no tengo dominio".

| Paso | Lo que hizo el agente | Resultado |
|---|---|---|
| Diseño | Skill `stardust-design`; `catalog`, `validate`, `estimate`, `diagram`; detectó la IP de la persona | Spec válido, diagrama, 60,10 USD al mes y una alternativa sin balanceador de 48,10 USD |
| Llave SSH | La persona no sabía qué era: el agente creó una y explicó dónde subirla; al final se usó una que ya había en la cuenta | Bien, pero es un paso en el panel que stardust podría ahorrar |
| Tokens | `requirements` con los permisos de cada token y dónde crearlo; `credentials`; `check` | La página no se abrió (ver abajo); con el arreglo, el enlace; los tokens pasaron `check` |
| Backups | Ofreció `spaces_setup` con el costo (5 USD al mes) y pidió aprobación | Bucket y llave creados |
| Despliegue | `plan`, explicó qué se crea y el costo total, pidió aprobación, `apply` | Clúster, PostgreSQL y la app; lo de dentro en 4 min 19 s |
| Sin dominio | Propuso `whoami.<ip>.sslip.io` con `apps_plan`/`apps_apply`; el correo de Let's Encrypt no era obligatorio | HTTPS válido a los 15 s |
| Nodo de trabajo apagado de golpe | "La página dejó de abrir": con `kubectl` vio el nodo apagado y la marca del vigía, explicó por qué la app no tenía dónde ir y cómo encenderlo | Al encenderlo, todo volvió solo en unos 3 minutos; el agente lo comprobó |
| Borrado | `destroy_plan` con el disco explícito, confirmación, `destroy` | 13 recursos y el disco; dijo qué quedaba en el panel |

Lo que encontró, de más a menos grave:

- **`credentials` sin salida.** Un cliente sin persona delante (`claude -p`) rechaza solo abrir la página, sin mostrar nada; stardust respondía "no se abrió" y el agente no tenía cómo dar el enlace. Arreglado: el mensaje dice que pida el enlace con `showLink: true`, y el skill lo explica (también para `app_secrets_edit`).
- **No había herramienta de estado.** Para diagnosticar, el agente usó `kubectl` con el kubeconfig del disco; por el gateway del equipo no podría. Hecho: `status` (MCP, CLI y gateway con el rol `viewer`), y el skill de despliegue la llama primero cuando algo deja de funcionar. Probado el mismo día en DigitalOcean (`st-test`, 1 nodo de control y 1 de trabajo, una app de 2 réplicas y un Redis): sano, dijo que todo estaba bien; con el nodo de trabajo apagado, a los 2 min 30 s, lo marcó `NOT READY` y fuera de servicio por el vigía, la app 0 de 2 y el Redis 0 de 1, y por qué esperaba cada pod; encendido, todo de vuelta a los 2 min 30 s. `destroy` borró los 12 recursos y el disco.
- **Encender una máquina** se lo pidió a la persona en el panel, aunque stardust tiene el token que puede hacerlo. Hecho: `power_on_plan`/`power_on` (CLI `power-on`), en DigitalOcean, Vultr, Hetzner y Google Cloud. Probado en DigitalOcean el mismo día, con el token de despliegue limitado: con todo encendido dijo que no había nada apagado; con el nodo de trabajo apagado encontró solo ese, lo encendió, y `status` dijo que todo estaba bien 1 min 34 s después. Vultr, Hetzner y Google Cloud, solo con tests.
- **El bucket de los backups y su llave** los crea `spaces_setup`, pero nada los borra: la persona tiene que ir al panel. Hecho para Spaces: `backups_remove_plan`/`backups_remove` (CLI `backups-remove`), que no lo hace mientras el clúster siga desplegado. Probado contra Spaces el mismo día: un bucket de `spaces_setup` con dos archivos; borró los dos, el bucket (responde 404) y su llave, y olvidó las credenciales. R2, pendiente.
- **`estimate` no incluía el bucket de los backups** (5 USD al mes en Spaces); el agente lo añadió por su cuenta. Hecho: una nota con el precio de Spaces y de R2 cuando hay bases.
- **La llave SSH de DigitalOcean** la tenía que subir la persona. Hecho el 8 de diciembre: sin `sshKeys`, el clúster crea una propia que nadie usa (Talos no usa SSH) y `destroy` la borra; el token pide `ssh_key: create, read, delete`. Probado en real (ver [tokens.md](tokens.md#digitalocean_token-despliegue)).
- **Sin dominio** y el correo de Let's Encrypt: el agente lo resolvió leyendo el código; ahora está en el skill de diseño. Lo mismo el nombre completo de la imagen (`docker.io/...`).

Costo de la prueba: unos 0,15 USD de DigitalOcean y unos 4 USD del agente. No se probó: otro proveedor, una app propia que use la base, ni una persona que se equivoque con los permisos de un token.

### Segunda prueba: WordPress en Vultr (8 de diciembre de 2026)

La misma preparación, con el plugin de la rama principal de ese momento. La persona pidió "un WordPress en Vultr con MySQL, barato pero que no se caiga si una máquina falla, sin dominio todavía".

| Paso | Lo que hizo el agente | Resultado |
|---|---|---|
| Diseño | Dos opciones con costo (1 o 3 nodos de control, 71 y 121 USD al mes) y recomendó la barata explicando qué pasa si falla cada máquina; descubrió por `validate` que MySQL no tiene réplicas y que las apps no tienen disco | Bien; la telemetría por defecto añadía una máquina en DigitalOcean a un blog en Vultr, y la persona no tenía cuenta allí |
| Imágenes de WordPress | Propuso guardarlas en R2 con un plugin, dentro de una imagen propia | Bien, pero WordPress sin disco es un límite de stardust |
| Credenciales | Pidió solo las dos de instalación (`STARDUST_VULTR_SETUP_KEY` y `STARDUST_CLOUDFLARE_SETUP_TOKEN`); vio que el bucket de R2 ya existía y preguntó antes de usarlo | La petición de abrir la página quedó sin respuesta (`Request timed out`); con `showLink` funcionó |
| `vultr_setup` | Vultr respondió `Rate limit hit` al crear los usuarios (la cuenta había creado muchos ese día); el agente no insistió, dijo qué quedó hecho y dio dos caminos | No se desplegó |

Encontró, además:

- **Las variables de la base con otro nombre.** WordPress pide `WORDPRESS_DB_*` y `database:` da `DB_*`; `env` solo tenía valores fijos, así que la contraseña no podía llegar. Se resuelve con `$(DB_PASSWORD)` en `env`, que Kubernetes llena: probado el mismo día en DigitalOcean con `wordpress:6.8-apache` y una MySQL; las cuatro variables llegaron con su valor y la página de instalación respondió 200 (conectó con la base). Ahora está en el skill de diseño y en [apps.md](apps.md).
- **Un cliente que no contesta la petición de abrir la página** dejaba al agente esperando hasta el error. Ahora, a los 3 minutos sin respuesta, `credentials` y `app_secrets_edit` dan el enlace.
- **Una cuenta de token sin `ssh_key: create`** (los creados antes de la llave SSH propia del clúster) hace fallar el `apply` con el 403 de DigitalOcean, sin decir qué permiso falta. Arreglado el mismo día: el error de `apply` dice qué permiso añadir, o que se nombre una llave de la cuenta en `providers.digitalocean.sshKeys`, y el skill de despliegue lo explica.

No se probó: el despliegue en Vultr (por el límite de usuarios), ni WordPress con sus imágenes en R2.

## Pasos para implementarlo

1. **Hecho.** `requirements` (MCP y `bun run cli -- requirements`): a partir del spec, la lista de credenciales con permisos y enlaces, con tests por proveedor y por sección del spec (autoscaling, volúmenes, apps, backups). Los permisos del token de despliegue salen de los recursos que `compile` genera para ese spec; si aparece un recurso sin permiso conocido, falla. Faltan por medir en una prueba real todos salvo los de volúmenes.
2. **Hecho.** Archivo cifrado de credenciales (`src/credentials.ts`) y su lectura en todo comando que llega al proveedor o al clúster (CLI) y en `plan`, `apply` y `rollout` (MCP). Solo guarda y carga los nombres que el spec usa, así que el archivo no puede fijar `PATH` ni otras variables, y nunca guarda la contraseña. Mientras no exista la página del paso 3: `bun run cli -- credentials-set stardust.yaml --env-file tokens.env` y `credentials-unset`.
3. **Hecho.** `credentials` (MCP y `bun run cli -- credentials stardust.yaml`): página local con enlace de un solo uso, que solo responde a peticiones dirigidas a sí misma (`Host` y `Origin`), con elicitation en modo URL si el cliente la soporta y, si no, el enlace para mostrarlo. Probado con un cliente MCP real en los dos casos.
4. **Hecho.** `check` (MCP y `bun run cli -- check stardust.yaml`), solo con lecturas:
   - DigitalOcean: valida el token, prueba la lectura de cada permiso que el spec usa y avisa si lee lo que ningún clúster necesita (dominios, bases de datos, Kubernetes, apps, facturación). El token de volúmenes, que se guarda en el clúster, no debe leer nada más que lo suyo ni ser el de despliegue. Crear y borrar no se puede comprobar sin crear algo.
   - Google Cloud: `testIamPermissions` con los permisos exactos de los recursos del spec, incluidos los de crear.
   - AWS: `GetCallerIdentity` (rechaza la llave del usuario root) y algunas llamadas de EC2 con `DryRun`, que responde si la llave puede hacerlas sin hacerlas.
   - Hetzner y Vultr: si el token es válido; en Vultr, los permisos de su usuario que ningún clúster necesita.
   - Backups: que la llave lea el bucket. Registro: que el token baje una imagen de ghcr.io del spec (a Docker Hub nunca se le envía el token).
   - Con el token real de las pruebas de DigitalOcean resultó que el de despliegue no necesita `account: read`: se quitó de `requirements`.
   - **Además de los tokens** (`src/preflight.ts`, 2026-12-07): las imágenes de las apps, lo que el proveedor quiere preparado y los programas. `plan` lo prueba también; está en [Lo que `plan` hace por su cuenta](#lo-que-plan-hace-por-su-cuenta), con lo probado.
5. **Hecho.** `STARDUST_AUTOSCALER_TOKEN` separado del de despliegue: lo piden `requirements` y la página, lo prueba `check` (como token guardado en el clúster) y `apply` lo guarda en lugar del de despliegue. Sin él, `apply` termina pero avisa que el autoscaling no se instaló.
6. **Hecho.** Skill `stardust-deploy` (`skills/stardust-deploy/SKILL.md`): credenciales (`requirements` → `credentials` → `check`), lo que hay que preparar en cada proveedor, `plan`, costo y `apply` con aprobación explícita, y las rollouts de un clúster en marcha. `stardust-design` se queda con el diseño y remite a él.
7. **Hecho.** Prueba real en DigitalOcean el 2026-12-06 con tres tokens limitados (despliegue, autoscaler y volúmenes): `apply`, un disco, el autoscaler de 1 a 2 nodos y de vuelta, y `destroy`. El autoscaler necesitó además `tag: create` y `firewall: update`. Los permisos de cada token, y cuáles se probaron, están en [`tokens.md`](tokens.md).
