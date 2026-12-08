# Acceso remoto: el gateway y los tokens del equipo

> **Probado en DigitalOcean el 8 de diciembre de 2026**: en otra máquina detrás de Caddy con HTTPS, con el acceso tomado de Infisical, y con `apps_apply` y `platform_apply` hechos por una persona distinta de la que hizo el plan. Ver "Probado" al final.

Hasta ahora, quien opera un clúster tiene el acceso de administrador: el `kubeconfig` y los tokens de la nube, en su ordenador o en Infisical (`STARDUST_ACCESS_<NOMBRE>`, [ci.md](ci.md)). Es todo o nada.

El **gateway** es el servidor MCP de stardust por HTTP para el resto del equipo. Corre en una máquina que tiene las credenciales, en una copia del repositorio de los specs. Cada persona se conecta desde Claude Code con un **token propio** que tiene un **rol por clúster**. Ve solo las herramientas que su rol permite y nunca ve los tokens de la nube.

```mermaid
flowchart LR
  A[Dev en Claude Code<br/>token sdt_ · shop-test: deployer] -- HTTPS --> G
  B[Operador<br/>token sdt_ · *: operator] -- HTTPS --> G
  subgraph Máquina del gateway
    G[stardust gateway<br/>roles · registro · plan/apply] --> R[(copia del repositorio<br/>rama main)]
  end
  G --> K[Clústeres]
  O[Dueño, MCP local] -. apply · destroy · failover · credenciales .-> K
```

## Roles

| Rol | Herramientas |
|---|---|
| `viewer` | `gateway_info`, `catalog`, `validate`, `diagram`, `estimate`, `scale` (solo calcula), `environment_diff`, `app_secrets` (nombres, nunca valores), `apps_plan`, `platform_plan`, `database_backups`, `database_restore_plan`, `monitor_plan`, `telemetry_query` |
| `deployer` | lo de `viewer`, más `apps_apply` y `database_backup` |
| `operator` | lo de `deployer`, más `platform_apply`, `database_restore` y `monitor_apply` |

Nunca pasan por el gateway, y se hacen solo desde el ordenador del dueño:

- crear, cambiar o borrar máquinas: `plan`, `apply`, `rollout_*`, `destroy*`;
- `failover*` y `restore_state*`;
- las credenciales, los `*_setup_*` y el testigo;
- lo que escribe archivos del repositorio: `app_secrets_edit`, `environment_new` y los workflows.

La tabla completa está en `TOOL_ACCESS` (`src/access.ts`). Un test falla si una herramienta nueva no está en ella.

Los roles van **por clúster** (o testigo), por su nombre: `{ shop-test: deployer, shop-prod: viewer }`. Con `*` el rol vale para todos, y el nombre concreto gana sobre `*`. Las herramientas que reciben el spec como texto (`validate`, `estimate`…) piden cualquier rol.

## El repositorio manda

- **El gateway sigue una rama** (`--branch main`). Antes de cada llamada la trae (`git fetch`) y deja la copia igual a ella. Despliega lo que está en esa rama y **nunca escribe en el repositorio**: un cambio del spec o de una variable secreta va en un pull request, como con [ci.md](ci.md).
- **Las rutas son del repositorio**: `specFile: prod/stardust.yaml`. Se rechaza cualquier ruta que salga del repositorio o entre en `.git`. `gateway_info` lista los specs que hay y el rol de la persona en cada uno.
- **Los permisos también viven en el repositorio**, en `stardust-access.yaml`. Se cambian con un pull request y git guarda quién dio qué a quién. El archivo guarda el SHA-256 de cada token, nunca el token. Como el token es aleatorio de 256 bits, el hash no permite recuperarlo, así que el archivo se puede commitear.
- **Revocar** es quitar a la persona del archivo y hacer push. El gateway lee los permisos de la rama remota en cada petición, como mucho cada 15 segundos, aunque haya una llamada larga en curso.
- Quien puede hacer merge en esa rama puede darse acceso a sí mismo: **proteja la rama** (pull requests con revisión).

## Plan y apply

Un `*_apply` a través del gateway solo acepta el id de un `*_plan` hecho **a través del mismo gateway** para esa herramienta. Además vale lo de siempre: se rechaza si el spec o sus secretos cambiaron desde el plan, y el id caduca a los 15 minutos. Un `viewer` puede hacer el plan y un `deployer` aplicarlo. El registro guarda quién hizo el plan (`plannedBy`) y quién lo aplicó.

## Registro

Cada llamada, aceptada o rechazada, deja una línea JSON en la salida estándar del gateway, con estos campos:

- `who` y `token` (la parte pública del token);
- `tool`, `targets` (clústeres) y `args` (un spec dado como texto aparece solo con su tamaño);
- `plannedBy`, `commit`, `ok` y `error`.

Las llamadas van **de una en una**, porque cada una carga en el proceso las credenciales de su clúster.

## Cómo se instala

1. **Una máquina con las credenciales**, igual que un runner del workflow: stardust (Bun), `kubectl` y `tofu`, y acceso a Infisical con una identidad de máquina, o los tokens en `~/.stardust`. Su IP tiene que estar en `adminCidrs` de cada clúster: la API del clúster solo responde a esas direcciones. Basta con una de 2 GB (`s-1vcpu-2gb`).

   Qué tokens necesita depende de lo que ofrezca. `apps_*` y `database_backup` solo necesitan el acceso al clúster. `platform_apply` necesita los tokens de lo que instala, como `STARDUST_CSI_TOKEN` para los volúmenes. Ninguna herramienta del gateway usa el token de despliegue, porque no crea ni borra máquinas. No le dé más tokens de los que necesita.
2. **Una copia del repositorio de los specs** en esa máquina, con una deploy key de solo lectura. El acceso a cada clúster sale de Infisical (`STARDUST_ACCESS_<NOMBRE>`, que guarda `deploy_workflow`) o de la carpeta `.stardust/<nombre>` copiada a mano.
3. **Arrancarlo**:

   ```bash
   stardust gateway /srv/specs --branch main --port 8787
   ```

   Escucha en `127.0.0.1` y se publica **detrás de HTTPS**. Los tokens viajan en cada petición, así que nunca debe ir por HTTP plano. Con un nombre DNS que apunte a la máquina, Caddy obtiene el certificado solo y redirige HTTP a HTTPS:

   ```bash
   caddy reverse-proxy --from stardust.example.com --to 127.0.0.1:8787
   ```

   Para que siga en marcha, como servicio (por ejemplo `systemd-run --unit stardust-gateway --property=EnvironmentFile=/root/gw.env --working-directory=/srv/specs bun --no-env-file /opt/stardust/src/cli.ts gateway /srv/specs --branch main`, con los tokens en `gw.env`, de permisos `600`).
4. **Dar acceso**. Hay dos caminos:
   - Desde el agente, con `access_grant`: escribe el hash en `stardust-access.yaml` y abre una página local que muestra el token **una sola vez**. Si el usuario no abre la página, la concesión se deshace.
   - Desde una terminal: `stardust access stardust-access.yaml grant --name ana --role shop-test=deployer --role shop-prod=viewer --days 90`. Se niega si su salida no es una terminal.

   Después se hace commit y push del archivo.
5. **La persona lo añade a Claude Code**:

   ```bash
   claude mcp add --transport http stardust https://stardust.example.com/mcp --header "Authorization: Bearer sdt_…"
   ```

`access_list` (o `stardust access <archivo> list`) muestra quién tiene acceso, con qué roles y hasta cuándo. `access_revoke` (o `… revoke --name ana`) quita el acceso. Para cambiar los roles de alguien, se revoca su token y se le da uno nuevo.

## Errores

| Qué ve la persona | Qué significa |
|---|---|
| HTTP 401 | El token no existe, se revocó o caducó (los tokens duran 90 días por defecto) |
| `X on 'shop-prod' needs the role deployer` | Su rol no alcanza en ese clúster |
| `was not given by a plan made through this gateway` | El id viene de un plan hecho en otro sitio, o el gateway se reinició: hay que repetir el `_plan` |
| `not deployed from here … the owner gives it one` | La máquina del gateway no tiene el acceso a ese clúster: falta `STARDUST_ACCESS_<NOMBRE>` en Infisical o la carpeta `.stardust/<nombre>` |
| `is not in the repository at this commit` | Esa ruta no existe en la rama que sigue el gateway (por ejemplo, el PR aún no se ha mezclado) |

## Probado

En local, el 8 de diciembre de 2026, sin clúster:

| Paso | Resultado |
|---|---|
| `stardust gateway` sobre un repositorio de prueba | Servido en `127.0.0.1`; `/healthz` responde 200 |
| Petición sin token | 401 |
| Cliente MCP con un token `viewer` de `shop-prod` | Recibe 13 herramientas y `gateway_info`, sin `apps_apply`, `apply` ni `credentials` |
| `estimate` y `apps_plan` | `estimate` respondió. `apps_plan` contestó "not deployed from here", porque no había clúster |
| `apps_apply` llamada por su nombre | "Tool apps_apply not found" |
| `--branch master` sobre un clon; revocar en el origen y hacer commit | El token siguió valiendo durante los 15 s del fetch y luego respondió 401 |
| `stardust access … grant` desde un proceso sin terminal | Se negó a imprimir el token |

Los tests (`test/gateway.test.ts`) cubren además:

- caducidad, revocación y tokens falsos;
- rutas fuera del repositorio;
- roles por clúster y `*`;
- ids de plan que no vienen del gateway;
- el registro de las llamadas rechazadas.

### Con un clúster real

En DigitalOcean (nyc3), el 8 de diciembre de 2026. El clúster `gw-do` tenía 1 nodo de control y 1 `web`, ambos `small` (48 USD al mes), y una app `hello` con `env: { GREETING: v1 }`. El repositorio de los specs era un repositorio git con su rama `main`. El dueño lo usaba desde una copia y el gateway desde otra, con `--branch main`, en el mismo ordenador. Había dos tokens: `ana` con rol `viewer` en `gw-do` y `bob` con rol `deployer`.

| Paso | Resultado |
|---|---|
| `apply` desde la copia del dueño | Clúster y app en marcha en unos 4 min |
| Herramientas que ve cada token | `ana`, 14; `bob`, también `apps_apply` y `database_backup` |
| `apps_plan` de `ana` antes de dar el acceso al gateway | "not deployed from here", con la pista de que falta el acceso de la máquina del gateway |
| Copiar `kubeconfig`, `backend.json` y `applied.yaml` a `.stardust/gw-do` de la copia del gateway | `apps_plan` respondió con su id |
| Push de `GREETING: v2` a `main`, esperar 16 s | El gateway pasó a ese commit (`gateway_info`) |
| `apps_apply` de `bob` con un id inventado | Rechazado: "was not given by a plan made through this gateway" |
| `apps_apply` de `bob` con el id del plan de `ana` | Aplicado; el Deployment tenía `GREETING=v2`. El registro guardó `plannedBy: "ana"` |
| El mismo id otra vez | Rechazado |
| Dos llamadas de `ana` a la vez (`apps_plan` y `platform_plan`) | Ambas respondieron, una tras otra |
| Revocar a `bob` y hacer push | Siguió valiendo hasta el siguiente fetch; a los 16 s, 401. `ana` siguió entrando |
| `destroy --yes` desde la copia del dueño | Nada quedó cobrando |

Lo que encontró: `apps_plan` no dice que cambia una variable de `env`. Con `GREETING` de `v1` a `v2` mostró lo mismo que sin cambios, aunque `apps_apply` sí la aplicó (en `TODO.md`).

### En otra máquina, detrás de Caddy, y con el acceso de Infisical

El 8 de diciembre de 2026, con el mismo clúster `gw-do` vuelto a crear y la app `hello`. Había dos tokens: `ana` con rol `viewer` y `olga` con rol `operator`.

**Acceso desde Infisical.** El dueño ejecutó `deploy-workflow` desde su copia, enlazada a un proyecto de prueba de Infisical, y eso guardó `STARDUST_ACCESS_GW_DO`. Después se levantó un gateway en este ordenador, sobre una copia recién clonada, sin la carpeta `.stardust` y sin esa variable en el entorno. Al primer `apps_plan` escribió `Took the access to cluster 'gw-do' from Infisical` y respondió con su id.

**En otra máquina.** Se usó un droplet `gw-host` de DigitalOcean (`s-1vcpu-2gb`, Ubuntu 24.04) con:

- stardust (Bun 1.4.5), `kubectl`, `tofu` y Caddy 2.11;
- su IP en `adminCidrs` (un `apply` que solo cambió `digitalocean_firewall.base`);
- un nombre DNS de prueba apuntando a él;
- el repositorio de los specs como repositorio git en la propia máquina, al que el dueño hacía push por SSH;
- `STARDUST_CSI_TOKEN` como único token.

El gateway y Caddy corrían como servicios de systemd.

| Paso | Resultado |
|---|---|
| `https://…/healthz` | 200, con el certificado de Let's Encrypt que Caddy obtuvo solo |
| `POST /mcp` sin token | 401 |
| `http://…/mcp` | 308 a HTTPS |
| Herramientas de `olga` (`operator`) | 18 más `gateway_info`; la de `ana` no tiene `platform_apply` |
| Push que añade `platform: { storage: true }`, esperar 16 s | `platform_plan` de `ana` lo vio en el commit nuevo y dio su id |
| `platform_apply` de `ana` | "Tool platform_apply not found" |
| `platform_apply` de `olga` con el id de `ana` | "Volumes: ready." en 15 s; el controlador CSI corriendo y la `StorageClass` `stardust` creada |
| Registro (`journalctl -u stardust-gateway`) | Las tres llamadas, con `plannedBy: "ana"` en la de `olga`; el token de volúmenes no aparece |
| `destroy --yes`, borrar el droplet, el registro DNS y `STARDUST_ACCESS_GW_DO` | Nada quedó cobrando |

Lo que encontró:

- **Contraseña de root caducada.** DigitalOcean crea un droplet sin clave SSH de la cuenta con la contraseña de root caducada. Así SSH no deja entrar sin terminal, aunque la clave se haya puesto con `cloud-config` y `chpasswd: { expire: false }`. Lo resolvió un `runcmd` con `chage -d $(date +%F) root`, porque `runcmd` corre después de que DigitalOcean caduque la contraseña. También sirve un token que pueda registrar claves SSH en la cuenta.
- **Mensajes de Infisical repetidos.** Si el repositorio tiene `.infisical.json` y la máquina del gateway no tiene la CLI de Infisical, cada llamada escribe "Could not read the credentials from Infisical". No afecta a nada: el gateway sigue con las credenciales que tiene.
- **Lo que no queda en el registro.** No registra `gateway_info` ni la lista de herramientas: solo las llamadas a herramientas de stardust.

**Sin probar:**

- una identidad de máquina de Infisical en el servidor del gateway (aquí Infisical se usó con la sesión de una persona, en el ordenador del dueño);
- `database_restore` y `monitor_apply` por el gateway.
