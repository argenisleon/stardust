# Tokens y sus permisos

Qué credenciales pide stardust, qué permisos marcar en cada una y cuáles se comprobaron en una prueba real.

La lista exacta para **su** spec la da `requirements` (MCP, o `bun run cli -- requirements stardust.yaml`): solo pide lo que ese spec crea. Esta página es la referencia completa; si difiere de `requirements`, manda `requirements` (sale de `src/requirements.ts`) y esta página está desactualizada. Un test (`test/requirements.test.ts`) comprueba que cada permiso de DigitalOcean, Vultr, Cloudflare y del testigo que el código pide aparece aquí.

Después de crearlos, `check` prueba cada token contra su proveedor, solo leyendo: si es válido, si le falta algún permiso de lectura y si tiene permisos de más.

## Dónde vive cada token

| Token | Se queda | Para qué |
|---|---|---|
| De despliegue (`DIGITALOCEAN_TOKEN`, `HCLOUD_TOKEN`, `VULTR_API_KEY`, `GOOGLE_CREDENTIALS`) | Solo en su máquina | Crear, cambiar y borrar la infraestructura (`plan`, `apply`, `destroy`, `rollout`) |
| `STARDUST_AUTOSCALER_TOKEN` | En el clúster | Que el autoscaler cree y borre máquinas de los grupos con `autoscale` |
| `STARDUST_CSI_TOKEN` | En el clúster | Que el clúster cree, conecte y borre discos (`platform.storage`) |
| `STARDUST_BACKUP_*` | En el clúster | Copias de seguridad de las bases de datos |
| `STARDUST_REGISTRY_TOKEN` | En el clúster | Bajar las imágenes privadas de las apps |
| `STARDUST_SECRETS_PASSWORD` | Solo en su máquina | Abrir los archivos cifrados (variables de las apps y credenciales guardadas) |
| `STARDUST_CLOUDFLARE_TOKEN` | Solo en su máquina | El monitor en Cloudflare y el balanceador delante de un clúster en espera |
| Token del testigo (`DIGITALOCEAN_TOKEN`, `HCLOUD_TOKEN` o `VULTR_API_KEY` del spec del testigo) | Solo en su máquina | Crear la máquina del testigo, su dirección fija y su firewall |

Los tokens del clúster deben ser **distintos** del de despliegue: si alguien compromete el clúster solo obtiene esos, que no pueden borrar la cuenta. `check` y `apply` rechazan un token del clúster igual al de despliegue.

## Las contraseñas en Infisical

`STARDUST_SECRETS_PASSWORD` y `STARDUST_BACKUP_PASSWORD` no se guardan en ningún lado: o están en el entorno, o se escriben en la página de `credentials` en cada sesión. Para no escribirlas, pueden vivir en [Infisical](https://infisical.com) (su nube, el plan gratuito alcanza). stardust las pide al CLI de Infisical al arrancar, y nada más: los tokens siguen cifrados en `~/.stardust`.

1. En Infisical, un proyecto (por ejemplo `stardust`) con las contraseñas en el entorno **Production**, con estos nombres exactos: `STARDUST_SECRETS_PASSWORD` y, si usa copias de seguridad, `STARDUST_BACKUP_PASSWORD`.
2. El CLI: `scoop bucket add org https://github.com/Infisical/scoop-infisical.git` y `scoop install infisical` en Windows, `brew install infisical/get-cli/infisical` en macOS. Luego `infisical login`, que abre el navegador; la sesión queda en el llavero del sistema.
3. En la carpeta de sus specs (o una superior): `infisical init`, que escribe `.infisical.yaml` con el id del proyecto. No contiene secretos y puede ir en el repositorio.

Al arrancar, el MCP y el CLI buscan `.infisical.yaml` en la carpeta o sus superiores y, si falta alguna de las dos contraseñas en el entorno, la piden con `infisical secrets get`. Otro entorno de Infisical: `STARDUST_INFISICAL_ENV=dev`. Lo que ya está en el entorno gana. Si el CLI no está, la sesión venció o Infisical no las tiene, stardust lo dice en su registro y pide la contraseña en la página, como siempre.

Para que otra persona despliegue, se le da acceso al proyecto de Infisical en vez de pasarle la contraseña, y se le quita cuando deje de hacerlo.

## DigitalOcean

Todos se crean en <https://cloud.digitalocean.com/account/api/tokens> con **Custom Scopes**, nunca *Full Access*.

### `DIGITALOCEAN_TOKEN` (despliegue)

| Scope | Cuándo |
|---|---|
| `droplet: create, read, update, delete` | Siempre |
| `firewall: create, read, update, delete` | Siempre |
| `tag: create, read, delete` | Siempre |
| `image: create, read, delete` | Siempre (la imagen de Talos) |
| `load_balancer: create, read, update, delete` | Si el spec tiene balanceador (3 nodos de control, o un grupo detrás de uno) |
| `ssh_key: read` | Si el spec tiene `providers.digitalocean.sshKeys` |
| `actions: read`, `regions: read`, `sizes: read`, `vpc: read` | Siempre |

No necesita `account: read`.

### `STARDUST_AUTOSCALER_TOKEN` (en el clúster)

El OpenTofu del agente lee todos los recursos del clúster, crea y borra máquinas, y actualiza el balanceador del grupo y el firewall entre los nodos. Este último lista los nodos por dirección, así que cada máquina nueva lo cambia.

| Scope | Cuándo |
|---|---|
| `droplet: create, read, update, delete` | Siempre |
| `tag: create, read` | Siempre: un droplet con tags necesita `tag: create` aunque el tag ya exista |
| `firewall: read, update` | Siempre |
| `image: read` | Siempre |
| `load_balancer: read, update` | Si el grupo está detrás de un balanceador |
| `ssh_key: read` | Si el spec tiene `sshKeys` |
| `actions: read`, `regions: read`, `sizes: read`, `vpc: read` | Siempre |

No puede crear ni borrar firewalls, balanceadores, tags ni imágenes.

### `STARDUST_CSI_TOKEN` (en el clúster)

| Scope |
|---|
| `block_storage: create, read, delete` |
| `block_storage_action: create, read` |
| `block_storage_snapshot: create, read, delete` |
| `tag: create, read` |
| `droplet: read`, `actions: read`, `account: read` |

Alcanza los volúmenes de **toda la cuenta**. Para aislarlo de verdad, un equipo de DigitalOcean solo para el clúster.

### Lo que hace el panel por su cuenta

- Al marcar `droplet: create`, DigitalOcean agrega solo `vpc: read` y `snapshot: read`, y marca `droplet: read`. Con `droplet: read` el token también puede leer `image`, `regions` y `sizes` aunque no se marquen; `check` no lo cuenta como permiso de más.
- Al marcar `update` o `create` de un recurso, el panel marca su `read` y no deja quitarlo.
- Los scopes no se pueden editar después de generar el token: si falta uno, hay que crear otro.

## Hetzner

`HCLOUD_TOKEN` y `STARDUST_AUTOSCALER_TOKEN`: **Read & Write**. Hetzner no tiene permisos más finos: un token alcanza todo su proyecto. Cree un proyecto solo para el clúster y los tokens dentro (Security → API tokens). El del autoscaler va aparte para poder revocarlo sin tocar el de despliegue. Se crean en <https://console.hetzner.com/projects>.

## Vultr

Una llave de API tiene los permisos de su usuario. Cree un usuario para stardust con solo estos permisos, active su llave y, en *Access Control*, permita solo su dirección (y la de los nodos si hay autoscaling). Se crean en <https://my.vultr.com/settings/#settingsapi>.

| Token | Permisos |
|---|---|
| `VULTR_API_KEY` | `instances`, `ISOs`, `firewall groups`, y `load balancers` si el spec tiene balanceador |
| `STARDUST_AUTOSCALER_TOKEN` | La llave de **otro** usuario con `instances`, y `load balancers` si el grupo está detrás de uno; en *Access Control*, solo las direcciones de los nodos |

## Google Cloud

Cuentas de servicio en <https://console.cloud.google.com/iam-admin/serviceaccounts>, con una clave JSON cada una.

| Token | Roles en el proyecto |
|---|---|
| `GOOGLE_CREDENTIALS` | `roles/compute.instanceAdmin.v1`, `roles/compute.securityAdmin`, y `roles/compute.loadBalancerAdmin` si el spec tiene balanceador |
| `STARDUST_AUTOSCALER_TOKEN` | Otra cuenta de servicio con `roles/compute.instanceAdmin.v1` y `roles/compute.viewer` |

`GOOGLE_PROJECT` es el id del proyecto, no un secreto. `check` comprueba los permisos exactos con `testIamPermissions`, incluidos los de crear.

## Fuera de los proveedores

| Credencial | Permisos |
|---|---|
| `STARDUST_BACKUP_ACCESS_KEY` + `STARDUST_BACKUP_SECRET_KEY` | Lectura y escritura **solo en el bucket** de las copias (DigitalOcean Spaces, Cloudflare R2 y Amazon S3 permiten limitar una llave a un bucket). También piden `STARDUST_BACKUP_ENDPOINT`, `STARDUST_BACKUP_BUCKET`, `STARDUST_BACKUP_PASSWORD` (16 caracteres o más; guárdela también fuera del clúster) y, solo para Amazon S3 fuera de `us-east-1`, `STARDUST_BACKUP_REGION`. |
| `STARDUST_REGISTRY_TOKEN` (+ `STARDUST_REGISTRY_USER`) | Token clásico de GitHub con solo `read:packages`. Opcional si todas las imágenes son públicas; sin apps no se lee. |
| `STARDUST_SECRETS_PASSWORD` | No es un token: la contraseña de los archivos cifrados, 16 caracteres o más. |

## Cloudflare

`STARDUST_CLOUDFLARE_TOKEN` se crea en <https://dash.cloudflare.com/profile/api-tokens>. Un solo token con los permisos de lo que el spec pone en Cloudflare; además, `STARDUST_CLOUDFLARE_ACCOUNT` (el id de la cuenta, no es secreto).

| Permiso | Cuándo |
|---|---|
| `Account: Workers Scripts: Edit`, `Account: D1: Edit`, `Account: Email Routing Addresses: Read` | `monitor: cloudflare` (ver `monitor.md`); pide también `STARDUST_MONITOR_FROM` y `STARDUST_MONITOR_TO` |
| `Account: Load Balancing: Monitors and Pools: Edit`, `Zone: Load Balancers: Edit`, `Zone: Zone: Read` | `standby.traffic: cloudflare`. Load Balancing es un complemento de pago de la zona y hay que activarlo antes. |

## Testigo

El testigo tiene su propio spec y su propio token, aparte del de los clústeres.

| Proveedor | Permisos |
|---|---|
| DigitalOcean | `droplet: create, read, update, delete`, `reserved_ip: create, read, update, delete`, `firewall: create, read, update, delete`, `actions: read`, `regions: read`, `sizes: read`, `image: read`, `vpc: read`. El token de los clústeres no tiene `reserved_ip`. |
| Hetzner | `Read & Write`, en un proyecto solo para el testigo |
| Vultr | `instances`, `reserved IPs`, `firewall groups` |

Además pide `STARDUST_BACKUP_PASSWORD` (la misma de los clústeres: con ella reportan al testigo) y los canales de las alertas: `STARDUST_SMTP_URL` (credenciales SMTP que solo puedan enviar desde `STARDUST_MONITOR_FROM`), `STARDUST_MONITOR_FROM` y `STARDUST_MONITOR_TO`, y/o `STARDUST_NTFY_URL`.

## Qué se probó de verdad

| Token | Estado |
|---|---|
| DigitalOcean, despliegue | **Probado** el 2026-12-06 (clúster `tokens-do`: 1 nodo de control, grupo `web` de 1 a 2, `sshKeys`, volúmenes): `apply` y `destroy` funcionaron con exactamente la lista de arriba sin `load_balancer`. Con balanceador, también el 2026-12-06 (clúster `lbtok-do`: grupo `web` de 1 a 2 detrás de un balanceador): `apply` y `destroy` funcionaron con la lista completa, incluido `load_balancer: create, read, update, delete`. |
| DigitalOcean, autoscaler | **Probado** el 2026-12-06: con la lista de arriba sin `load_balancer`, creó `tokens-do-web-2` cuando hubo un pod pendiente y la borró (también en DigitalOcean) al quitar la carga. La primera versión, sin `tag: create` ni `firewall: update`, no pudo crecer: `You are missing the required permission tag:create`, y el plan del agente cambiaba el firewall `peers`. Con balanceador (clúster `lbtok-do`), la lista completa con `load_balancer: read, update`: creó `lbtok-do-web-2` en 93 s y la agregó al balanceador; al quitar la carga la sacó del balanceador y la borró. |
| DigitalOcean, volúmenes | **Probado** (ver `volumenes.md`, y de nuevo el 2026-12-06): un disco se creó, se conectó y guardó datos. No se comprobó si sobra algún scope. |
| Testigo en DigitalOcean | Creado con un token que tenía esos permisos y más; no se probó con un token limitado a la lista. |
| Cloudflare, balanceador | Sin probar. |
| Hetzner, Vultr, Google Cloud | Sin probar con tokens limitados. Las pruebas de esos proveedores usaron tokens con todos los permisos. |
| Registro, monitor de Cloudflare | Probados con tokens que tenían solo esos permisos (ver `apps.md`, `monitor.md`). |
| Backups | Probados con una llave de Cloudflare R2 (ver `postgresql.md`); no se comprobó aquí que la llave estuviera limitada a un bucket. |
