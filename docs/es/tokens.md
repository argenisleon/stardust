# Tokens y sus permisos

Qué credenciales pide stardust, qué permisos marcar en cada una y cuáles se comprobaron en una prueba real.

La lista exacta para **su** spec la da `requirements` (MCP, o `bun run cli -- requirements stardust.yaml`): solo pide lo que ese spec crea. Esta página es la referencia completa; si difiere de `requirements`, manda `requirements` (sale de `src/requirements.ts`) y esta página está desactualizada. Un test (`test/requirements.test.ts`) comprueba que cada permiso de DigitalOcean, Vultr, Cloudflare y del testigo que el código pide aparece aquí.

Después de crearlos, `check` prueba cada token contra su proveedor, solo leyendo: si es válido, si le falta algún permiso de lectura y si tiene permisos de más. Con los mismos tokens, y sin pedir ningún permiso nuevo, busca también la clave SSH de DigitalOcean (`ssh_key: read`, que el spec con `sshKeys` ya pide), el snapshot de Talos en Hetzner y la imagen de Talos en Google Cloud. En Google Cloud, leer imágenes (`compute.images.get`) no está en la lista de permisos: si la cuenta no lo tiene, esa búsqueda se omite sin fallar.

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
| Token del testigo (`DIGITALOCEAN_TOKEN`, `HCLOUD_TOKEN`, `VULTR_API_KEY` o `GOOGLE_CREDENTIALS` del spec del testigo) | Solo en su máquina | Crear la máquina del testigo, su dirección fija, su firewall y, con telemetría, el volumen de las métricas |

Los tokens del clúster deben ser **distintos** del de despliegue: si alguien compromete el clúster solo obtiene esos, que no pueden borrar la cuenta. `check` y `apply` rechazan un token del clúster igual al de despliegue.

## Credenciales en Infisical

Los tokens y las contraseñas de stardust pueden vivir en [Infisical](https://infisical.com) (su nube; el plan gratuito alcanza para empezar) en vez de en `~/.stardust` o en el entorno. Es lo que conviene a un equipo: cada persona entra con su cuenta, se le da acceso solo a lo que necesita, se le quita cuando se va, y Infisical registra quién leyó o cambió qué.

1. En Infisical, **un proyecto solo para stardust** (por ejemplo `<empresa>-infra`), con los nombres exactos que lista `requirements` (`DIGITALOCEAN_TOKEN`, `STARDUST_CSI_TOKEN`, `STARDUST_BACKUP_*`, `STARDUST_REGISTRY_*`, `STARDUST_SECRETS_PASSWORD`…) en el entorno que corresponda (`prod` por defecto). Que sea aparte del de las variables de la app: quien desarrolla la app no necesita el token que puede borrar los servidores.
2. El CLI: `scoop bucket add org https://github.com/Infisical/scoop-infisical.git` y `scoop install infisical` en Windows, `brew install infisical/get-cli/infisical` en macOS. Luego `infisical login`, que abre el navegador; la sesión queda en el llavero del sistema.
3. En la carpeta de sus specs (o una superior): `infisical init`, que escribe `.infisical.yaml` con el id del proyecto. No contiene secretos y puede ir en el repositorio.

Antes de usar un spec, el MCP y el CLI buscan `.infisical.yaml` en la carpeta o sus superiores y toman con `infisical export` todo lo del proyecto que no esté ya en el entorno (por eso el proyecto debe tener solo lo de stardust). Lo que ya está en el entorno gana. El ambiente de Infisical lo dice el spec, con `credentials: { infisical: staging }`: así prueba y producción tienen cada uno sus tokens en el mismo proyecto, y stardust nunca usa los de uno en el otro ([ambientes.md](environments.md)). Sin eso vale `STARDUST_INFISICAL_ENV`, y si no, `prod`. Si el CLI no está, la sesión venció o falta algo, stardust lo dice en su registro y lo pide en la página de `credentials`, como siempre.

**Navegador con varias cuentas:** `infisical login` abre el perfil por defecto del navegador. Si la cuenta de la empresa está en otro perfil, abra en ese perfil `https://app.infisical.com/login?callback_port=<puerto>` (el puerto en que escucha el CLI) y acepte el aviso de Chrome "acceder a otras apps y servicios de este dispositivo": es el que deja a la página pasar la sesión al CLI. Revise con `infisical login status` que quedó la organización correcta.

**Probado el 7 de diciembre de 2026** con Infisical Cloud y DigitalOcean: el MCP arrancó sin ningún token en su entorno, tomó los 9 del proyecto enlazado (`DIGITALOCEAN_TOKEN`, `STARDUST_CSI_TOKEN`, `STARDUST_BACKUP_*`, `STARDUST_REGISTRY_*`), y con ellos pasaron `requirements` y `check`, y `plan`, `apply` (10 min) y `destroy` del clúster `gol-inf`. El primer `infisical login` abrió otro perfil de Chrome y entró con otra cuenta: de ahí el aviso de arriba.

Las variables de las apps también pueden venir de Infisical: vea `infisical` en [apps.md](apps.md#variables-en-infisical).

**Una contraseña para todo, solo sin Infisical.** `STARDUST_SECRETS_PASSWORD` cifra los tokens en `~/.stardust` y también los archivos de variables de las apps (`secrets:`) en el repositorio: quien la tenga para cambiar una variable de la app puede leer los tokens si le llega una copia de `~/.stardust`. Con un equipo, las variables de las apps van en su proyecto de Infisical (`infisical:` en la app) y los tokens en otro, solo de stardust: cada persona recibe acceso al que necesita y no se comparte ninguna contraseña. Decidido el 8 de diciembre de 2026, en vez de separar la contraseña en dos.

## DigitalOcean

Todos se crean en <https://cloud.digitalocean.com/account/api/tokens> con **Custom Scopes**, nunca *Full Access*.

### `DIGITALOCEAN_TOKEN` (despliegue)

| Scope | Cuándo |
|---|---|
| `droplet: create, read, update, delete` | Siempre |
| `firewall: create, read, update, delete` | Siempre |
| `tag: create, read, delete` | Siempre |
| `image: create, read, delete` | Sin `cache` en el spec (sube la imagen de Talos del clúster) |
| `image: read` | Con `cache` en el spec: la imagen la guarda la cache y el clúster solo la lee |
| `load_balancer: create, read, update, delete` | Si el spec tiene balanceador (3 nodos de control, o un grupo detrás de uno) |
| `ssh_key: create, read, delete` | Sin `providers.digitalocean.sshKeys`: el clúster crea una llave SSH propia, que nadie usa (DigitalOcean pide una en las imágenes propias, aunque Talos no tenga SSH), y `destroy` la borra |
| `ssh_key: read` | Si el spec tiene `providers.digitalocean.sshKeys` (llaves de la cuenta) |
| `actions: read`, `regions: read`, `sizes: read`, `vpc: read` | Siempre |

No necesita `account: read`.

**La llave SSH propia, probada el 8 de diciembre de 2026** con un token limitado a los scopes de arriba (sin `sshKeys` en el spec, con autoscaler): `apply` creó la llave `stardust-sshown` y los 14 recursos en 4 min 38 s, sin ningún 403; con carga, el autoscaler (agente 0.1.23, con `ssh_key: read`) creó un tercer nodo en `Ready` a los 84 s; `destroy` borró los 16 recursos y la llave. Con eso basta `ssh_key: create, read, delete`: no hace falta `update`.

### `STARDUST_AUTOSCALER_TOKEN` (en el clúster)

El OpenTofu del agente lee todos los recursos del clúster, crea y borra máquinas, y actualiza el balanceador del grupo y el firewall entre los nodos. Este último lista los nodos por dirección, así que cada máquina nueva lo cambia.

| Scope | Cuándo |
|---|---|
| `droplet: create, read, update, delete` | Siempre |
| `tag: create, read` | Siempre: un droplet con tags necesita `tag: create` aunque el tag ya exista |
| `firewall: read, update` | Siempre |
| `image: read` | Siempre |
| `load_balancer: read, update` | Si el grupo está detrás de un balanceador |
| `ssh_key: read` | Siempre: lee la llave que nombran los droplets, la de la cuenta o la propia del clúster |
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

`droplet: read` también lo usa el [vigía de nodos](volumes.md#vigía-de-nodos-apagados) para saber si la máquina de un nodo que no responde está apagada.

Alcanza los volúmenes de **toda la cuenta**. Para aislarlo de verdad, un equipo de DigitalOcean solo para el clúster.

### `DIGITALOCEAN_TOKEN` de una cache

El spec de una cache ([cache.md](cache.md)) guarda su token aparte del de los clústeres (`requirements`, `credentials` y `check` aceptan su spec). Sube, cambia de región y borra las imágenes de Talos de la cuenta.

| Scope | Cuándo |
|---|---|
| `image: create, read, update, delete` | Siempre |
| `actions: read`, `regions: read` | Siempre |
| `droplet: create, read, update, delete` | Con `registry`: la máquina del registro |
| `reserved_ip: create, read, update, delete` | Con `registry`: su dirección fija |
| `firewall: create, read, update, delete` | Con `registry` |
| `block_storage: create, read, update, delete`, `block_storage_action: create, read` | Con `registry`: el volumen de las imágenes |
| `sizes: read`, `vpc: read` | Con `registry` |

**Medido el 8 de diciembre de 2026** con un token de solo estos permisos: creó la cache con su registro, le amplió el disco, añadió una región a la imagen y la borró entera. El de despliegue con `image: read` también: DigitalOcean le rechazó crear una imagen (403) y con él se desplegó y se destruyó un clúster con balanceador que arranca de la cache. Sin medir: si sobra alguno (no se quitaron uno a uno), y qué permisos agrega el panel por su cuenta al marcar estos.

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
| `STARDUST_AUTOSCALER_TOKEN` | La llave de **otro** usuario con `instances`, `ISOs: list, read`, `firewall groups: list, read, update`, y `load balancers` si el grupo está detrás de uno; en *Access Control*, solo las direcciones de los nodos. El OpenTofu del autoscaler lee la ISO de Talos y el firewall, y cada nodo que agrega o quita cambia las reglas del firewall: Vultr lo cuenta como `update` del grupo, sin `create` ni `delete` (medido el 2026-12-07). |
| `STARDUST_CSI_TOKEN` (volúmenes) | La llave de **otro** usuario con `block storage`, `instances` y `VFS: list, read`; en *Access Control*, las direcciones de los nodos, que cambian cuando se reemplazan |

El controlador de discos lista los sistemas de archivos de Vultr (VFS) antes de crear un disco, aunque nunca crea ninguno: sin `VFS: list, read` las reclamaciones quedan en `Pending` con un 403. `check` lo comprueba.

**Una llave limitada no puede leer la cuenta.** Vultr responde 403 a `/v2/account` con un usuario que solo tiene estos permisos (visto el 7 de diciembre de 2026). `check` la da por válida si puede leer lo que le toca (`instances`, o `blocks` la de volúmenes), y avisa de que no puede listar qué más permite.

**Si su conexión sale por varias direcciones**, Vultr rechaza las llamadas que lleguen por una que no esté en *Access Control* (`Unauthorized IP address: …`). `check` dice cuál es; añada todas.

### Que stardust cree los usuarios de Vultr

En vez de crear a mano los usuarios de Vultr, sus permisos y sus llaves, se le puede dar a stardust **una llave** que los crea: `STARDUST_VULTR_SETUP_KEY`. Es la llave de un usuario de servicio (*Manage Organization → Users → Service User*) con una política que permite solo:

| Acciones | Para qué |
|---|---|
| `account.user: Create, List, Read, Update, Delete` | Crear los usuarios, sus llaves y su *Access Control* |
| `iam.policy: Create, List, Read, Update, Delete` | Crear la política de cada usuario y asignársela |

Luego `vultr_setup_plan` (CLI: `vultr-setup stardust.yaml`) dice qué haría, y `vultr_setup_apply` (`--yes`) lo hace. Por cada llave de Vultr del spec que no esté puesta, crea un usuario de servicio con una política de solo los permisos de la tabla de arriba, traducidos a las acciones de IAM de Vultr (`instances` → `compute.instance.*`, `VFS: list, read` → `storage.vfs.List` y `storage.vfs.Read`…), y su llave:

| Usuario | Llave | *Access Control* |
|---|---|---|
| `stardust-<clúster>` | `VULTR_API_KEY` | Las direcciones de `adminCidrs`; solo agrega, no quita las que usted haya puesto |
| `stardust-<clúster>-autoscaler` | `STARDUST_AUTOSCALER_TOKEN` | Las direcciones de los nodos del plano de control |
| `stardust-<clúster>-disks` | `STARDUST_CSI_TOKEN` | Las direcciones de los nodos del plano de control, y las de `adminCidrs`: `destroy` lista y borra los discos desde su computadora |

**Solo el plano de control.** En Vultr, el autoscaler y el controlador de discos, las únicas partes del clúster que llaman a su API, corren en los nodos del plano de control; el plugin de cada nodo solo monta los discos, sin llave. Así los nodos que el autoscaler agrega o quita nunca necesitan estar en *Access Control*. Esas direcciones solo se conocen con el clúster en marcha: si la llave de instalación está a mano (guardada con las credenciales del clúster o en Infisical), `apply` las permite solo, cuando los nodos se registran y antes de instalar los discos, y `rollout`, que puede reemplazar un nodo del plano de control, permite la nueva al terminar. Solo cambian *Access Control*, nunca crean usuarios ni llaves, y si fallan avisan sin detenerse; entonces `vultr_setup_plan` lo hace.

**Vultr limita cuántos usuarios se crean en un periodo.** Si responde `Rate limit hit`, `vultr_setup` espera 20 s y lo intenta de nuevo, hasta 5 veces. El 7 de diciembre de 2026, tras crear unos 15 usuarios en un día, siguió rechazando durante más de 15 minutos, y otra prueba el mismo día, más de 8 horas (de 01:19 a 08:42 UTC del día siguiente), aunque la cuenta ya solo tenía 3 usuarios: no limita cuántos usuarios tiene la cuenta, sino cuántos se crean, contando los borrados, en un periodo que Vultr no documenta (su documentación solo habla del límite general de 30 peticiones por segundo por dirección, con HTTP 429; este responde HTTP 400). No hay más que esperar, o usar los usuarios de un clúster que ya no existe.

**La política sigue al spec.** Si el spec pide después algo que la política de un usuario no permite (un balanceador añadido, por ejemplo), `vultr_setup_plan` dice "its policy gains load balancers" y `vultr_setup_apply` lo añade. Solo añade: lo que usted le haya dado a mano se queda. `apply` nunca cambia una política por su cuenta. Probado ese día en un usuario real: el `apply` siguiente pudo crear su balanceador.

**Un usuario de servicio nuevo no permite ninguna dirección.** Por eso el de discos permite también `adminCidrs`: `destroy` lista y borra los discos desde su computadora.

Las llaves se guardan como las de Cloudflare: cifradas, o en el proyecto de Infisical enlazado. Una llave ya puesta cuyo usuario no creó stardust no se toca.

La llave de instalación también necesita *Access Control*: permita en su usuario la dirección de esta computadora, todas si su conexión sale por varias.

**El testigo en Vultr.** `vultr_setup` también toma el spec de un testigo (`vultr-setup testigo.yaml`): crea un solo usuario, `stardust-witness-<nombre>`, con los permisos del testigo (`instances`, `reserved IPs`, `firewall groups`, y `block storage` si guarda telemetría) y su `VULTR_API_KEY`, guardada con las credenciales del testigo. Como un usuario nuevo no permite ninguna dirección, el spec del testigo necesita `adminCidrs`, las direcciones desde las que esta computadora llama a Vultr; sin ellas, `vultr_setup` no hace nada y lo dice. La llave de instalación se guarda con las del testigo (`credentials testigo.yaml`), aparte de las del clúster.

#### Probado el 7 de diciembre de 2026

Con la llave de un usuario de servicio cuya política tenía solo esas acciones, y un spec de prueba en Vultr con autoscaler y discos:

| Qué | Resultado |
|---|---|
| `vultr-setup --yes` | Creó los 3 usuarios de servicio, sus 3 políticas (asignadas a cada uno) y sus llaves en 7,6 s. Vultr aceptó la versión `2026-03-20` de las políticas y devolvió la llave al crear el usuario (su llave "Default"): no hizo falta crear otra. |
| *Access Control* | El de despliegue quedó con las 2 direcciones de `adminCidrs`. Los otros dos, sin ninguna: un usuario de servicio nuevo no permite ninguna dirección. |
| `check` antes de los nodos | La de despliegue leyó las instancias; las del autoscaler y los discos, `Unauthorized IP address`. |
| Nodos simulados (las 2 direcciones de esta computadora) | Los permitió en los dos usuarios; `check` dio bien las 3 llaves, la de discos leyendo discos y VFS. Repetirlo: nada que cambiar. |
| Un nodo reemplazado (queda 1 dirección) | Quitó la otra de los dos usuarios; el de despliegue conservó las suyas. |
| Un clúster real con esos usuarios (despliegue y discos), como suplente con MySQL ([standby.md](standby.md#con-mysql-y-los-avisos-del-testigo)) | `apply`, un disco, `failover` y `destroy` funcionaron con las políticas tal como se crean. Encontró dos fallos, ya arreglados: `apply` daba los nodos por permitidos sin haber leído ninguno, y `destroy` no podía listar los discos desde la computadora. |

La llave de instalación funcionó solo después de permitir en su usuario **las dos** direcciones por las que sale esta conexión: con una, la mitad de las llamadas daban `Unauthorized IP address`. Al terminar se borraron los 3 usuarios y las 3 políticas.

#### En un clúster real, el mismo día

Clúster `vreal` en `ewr` (1 nodo de control y un grupo `web` de 2 a 3 con autoescalado y discos), solo con la llave de instalación y la contraseña: todas las llaves de Vultr las creó `vultr-setup`.

| Qué | Resultado |
|---|---|
| `plan` y `apply` con la llave de despliegue creada por stardust | Creó los 27 recursos. Su política (instancias, ISOs y firewall) bastó: no hicieron falta `compute.iso.ListPublic` ni `metrics.instance.*`. |
| El paso nuevo de `apply` | Permitió las 3 direcciones de los nodos en los usuarios del autoscaler y de los discos, antes de instalar los discos. |
| Un disco de 1 GiB con la llave de discos | Creado, conectado y escrito en 12 s. |
| Autoscaler creciendo de 2 a 3 nodos | Con solo `instances` falló: su OpenTofu lee la ISO y el firewall. Se midió agregando permisos de a uno: necesita `compute.iso.List`/`Read` y `network.firewall.List`/`Read`/`Update`. Las reglas del nodo nuevo se crean con `Update` del grupo: sin `network.firewall.Create` ni `Delete`, creció en 2 min (de la carga a los pods corriendo) y se encogió (borró la máquina y sus 3 reglas). |
| `vultr-setup` tras el crecimiento | Detectó el nodo nuevo y lo permitió en los dos usuarios. |
| `destroy` | La primera vez se negó sin borrar nada: lista los discos con la llave de discos desde esta computadora, y su usuario solo permitía los nodos. Ahora el usuario de discos permite también `adminCidrs` (el mismo arreglo llegó a la vez desde otra prueba); con eso borró los 32 recursos y la cuenta quedó sin servidores, ISOs, firewalls ni discos. Se borraron también los 3 usuarios y sus políticas. |

Encontró además dos problemas de stardust, ya arreglados: la imagen del agente 0.1.9 rechazaba un spec de Vultr con discos (el autoscaler no arrancaba; ahora 0.1.10), y un `apply` cortado por Vultr (un tamaño agotado un momento) dejaba un grupo con autoescalado por debajo de su mínimo, sin que el siguiente `plan` creara lo que faltaba.

Después, con el controlador de discos en el plano de control (clúster `vcp`, el mismo día): `apply` permitió solo la dirección del nodo del plano de control en los dos usuarios; el autoscaler, creado con los permisos de `requirements`, creció a 3 nodos en 2 min 18 s sin un error; y un disco para un pod fijado al nodo nuevo, cuya dirección Vultr no permitía, se creó y montó en 17 s. Vultr volvió a quedarse un momento sin el tamaño `vc2-2c-4gb` en `ewr` (el primer `apply` creó 1 de 3 servidores): el siguiente `plan` creó los 2 que faltaban.

#### Con Infisical, balanceador y `rollout` (clúster `vlb`, el mismo día)

Spec con `credentials: { infisical: staging }` en una carpeta enlazada a un proyecto de Infisical vacío, y un grupo `web` de 2 a 3 con autoescalado detrás de un balanceador:

| Qué | Resultado |
|---|---|
| `vultr-setup --yes` | Guardó las 3 llaves en Infisical (`staging`), sin archivo local. `check`, `plan`, `apply`, `rollout` y `destroy` las tomaron de ahí al arrancar. |
| `check` antes del `apply` | La llave del autoscaler, permitida solo desde el plano de control, salía `failed`; ahora sale `ok` diciendo que no se puede probar desde esta computadora, como la de discos. |
| Un `apply` cortado a medias (la sesión se cerró) | El siguiente `plan`/`apply` terminó lo que faltaba: permitió el plano de control e instaló los discos. |
| Autoescalado detrás del balanceador | Con `load balancers` en su política, creó el nodo y lo agregó al balanceador sin un error. |
| `rollout` del nodo del plano de control, `small` → `medium` | Vultr lo cambió de tamaño y el nodo **no volvió**: arrancó desde la ISO de Talos, que seguía conectada, y Talos se detuvo ("Please reboot from the disk"); reiniciarlo hizo lo mismo. Visto en la consola de Vultr. Arreglado: `apply` y el agente desconectan la ISO cuando Talos ya está instalado (Vultr reinicia el servidor desde el disco, cerca de un minuto) y OpenTofu ignora el cambio. |
| `apply` con el arreglo | Desconectó la ISO de los 2 nodos que aún la tenían; volvieron `Ready` y el `plan` no recreó ningún servidor. |
| `rollout` `medium` → `large` con el arreglo | Completo en 2 min 23 s: el nodo volvió solo desde su disco, y al final `rollout` comprobó *Access Control* (la dirección no cambia: Vultr la conserva al cambiar de tamaño). |

| Agente 0.1.11 con un nodo que creó el autoscaler | Desconectó la ISO **antes** de que Talos terminara de instalarse: Vultr lo reinició y el disco quedó vacío ("Custom OS selected. Please mount an ISO" en la consola). El nodo nunca se registró, y el autoscaler no lo reemplazó porque el grupo estaba en su máximo contándolo. Arreglado (agente 0.1.13): la ISO se desconecta solo cuando el nodo está `Ready`, que significa que Talos ya corre desde el disco; `apply` espera hasta 5 minutos y dice cuáles dejó, el agente espera en segundo plano hasta 15. Las versiones 0.1.11 y 0.1.12 tienen el error. |
| `apply` con un nodo nuevo, con el arreglo | Creó `vlb-web-4`, esperó a que se uniera, desconectó su ISO y volvió `Ready` desde su disco. |
| Agente 0.1.13 con un nodo que creó el autoscaler | Creó `vlb-web-5`, esperó a que se uniera y desconectó su ISO 2 min 23 s después de crearlo; volvió `Ready` desde su disco y los 3 pods de carga corrieron. |

Después, sin nube: el nodo con el disco vacío no se reemplazaba porque Cluster Autoscaler pide borrar un nodo que nunca se registró por su *provider id*, y el agente solo lo buscaba por nombre; ahora acepta los dos (agente 0.1.14, cubierto por los tests, sin probar en real). Y un `rollout` repetido tras uno cortado ya no espera el reinicio de una máquina que ya tenía el tamaño.

Al terminar: `destroy` borró los 34 recursos, se borraron los 3 usuarios con sus políticas y las 3 llaves de Infisical, y la cuenta de Vultr quedó sin servidores, ISOs, firewalls, discos ni balanceadores de la prueba.

## Google Cloud

Cuentas de servicio en <https://console.cloud.google.com/iam-admin/serviceaccounts>, con una clave JSON cada una.

| Token | Roles en el proyecto |
|---|---|
| `GOOGLE_CREDENTIALS` | `roles/compute.instanceAdmin.v1`, `roles/compute.securityAdmin` y `roles/compute.publicIpAdmin` (la dirección reservada de cada nodo). Si el spec tiene balanceador, `roles/compute.loadBalancerAdmin` en vez de `publicIpAdmin`: ya lo incluye (así se probó `gt1` el 2026-12-07) |
| `STARDUST_CSI_TOKEN` | Otra cuenta de servicio con `roles/compute.storageAdmin` (crea, amplía y borra discos) y `roles/compute.instanceAdmin.v1` (los conecta a las máquinas; sin él, `check` dice que faltan `compute.instances.attachDisk` y `detachDisk`) |
| `STARDUST_AUTOSCALER_TOKEN` | Otra cuenta de servicio con `roles/compute.instanceAdmin.v1`, `roles/compute.publicIpAdmin` (crea la dirección reservada de cada nodo), `roles/compute.viewer` y el rol a medida `projects/GOOGLE_PROJECT/roles/stardustFirewallRules` (las reglas de firewall y, con 3 nodos de control, la política de acceso de la API listan la dirección de cada nodo) |

**El rol a medida** `stardustFirewallRules` tiene solo `compute.firewalls.update`, `compute.networks.updatePolicy` (Google pide el segundo para cambiar una regla) y `compute.securityPolicies.update` (la política de acceso de la API; los tres medidos el 8 de diciembre de 2026). Deja al autoscaler cambiar las direcciones de las reglas y de la política, pero no crear ni borrar firewalls ni políticas, como sí permitía `roles/compute.securityAdmin`, que usaba antes. Se crea una vez por proyecto:

```sh
gcloud iam roles create stardustFirewallRules --project PROYECTO --title "stardust firewall rules"   --permissions compute.firewalls.update,compute.networks.updatePolicy,compute.securityPolicies.update --stage GA
```

`GOOGLE_PROJECT` es el id del proyecto, no un secreto. `check` comprueba los permisos exactos con `testIamPermissions`, incluidos los de crear.

### Que stardust prepare el proyecto de Google

En vez de la consola, `gcp-setup` (`gcp_setup_plan` y `gcp_setup_apply` en el MCP) lo hace con la sesión de `gcloud` de la persona (`gcloud auth login`); stardust pide a `gcloud` un token de acceso y no lo guarda. Busca `gcloud` en el `PATH` y en las carpetas donde lo deja el instalador, o en `STARDUST_GCLOUD`.

1. **El proyecto:** `GOOGLE_PROJECT`, o el que se le indique (`--project`), o uno nuevo con el nombre del clúster y un final al azar (los ids son únicos en todo Google). Si no existe, lo crea.
2. **La facturación:** si el proyecto no tiene, enlaza la única cuenta de facturación que la persona pueda usar, o la que indique (`--billing-account`) si tiene varias. Para enlazarla hace falta el rol *Billing Account User* en esa cuenta: ver proyectos con facturación no basta.
3. **Las APIs** de Compute Engine, Cloud Resource Manager, IAM y Cloud Storage, y la red `default` si no existe.
4. **La imagen de Talos:** la baja de Image Factory (unos 240 MB), la sube a un bucket temporal, la importa y borra el bucket.
5. **El rol a medida** `stardustFirewallRules` del autoscaler. Si se borró hace menos de 7 días, lo recupera: Google no deja usar ese id otra vez. Si ya existe y le falta un permiso (un rol creado antes del 8 de diciembre de 2026 no tiene `compute.securityPolicies.update`), se lo añade.
6. **Una cuenta de servicio por clave que falte**, con solo los roles de `requirements`: `stardust-deploy` (`GOOGLE_CREDENTIALS`), `stardust-volumes` (`STARDUST_CSI_TOKEN`) y `stardust-autoscaler` (`STARDUST_AUTOSCALER_TOKEN`). Si ya existen (otro clúster del mismo proyecto), las usa y les hace una clave nueva. Guarda `GOOGLE_PROJECT` y las claves cifradas (o en Infisical), sin mostrarlas.

Lo que ya está hecho no se repite: si se corta a medias, basta con volver a planear. Si la organización prohíbe las claves de cuentas de servicio (`iam.disableServiceAccountKeyCreation`, activa por defecto en las organizaciones creadas desde 2024), lo dice: hay que desactivarla para ese proyecto.

## AWS

Usuarios de IAM en <https://console.aws.amazon.com/iam/home#/users>, cada uno con una política de solo estas acciones y una llave de acceso. Nunca la llave del usuario root: `check` la rechaza. Hay una política lista en [aws.md](aws.md#1-credenciales). Escritas a partir del proveedor de AWS y la referencia de IAM; **todavía no medidas en una prueba real**.

| Token | Acciones (`Resource: "*"`) |
|---|---|
| `AWS_ACCESS_KEY_ID` y `AWS_SECRET_ACCESS_KEY` (despliegue) | La red: `ec2:CreateVpc, ec2:DeleteVpc, ec2:ModifyVpcAttribute`, `ec2:CreateInternetGateway, ec2:DeleteInternetGateway, ec2:AttachInternetGateway, ec2:DetachInternetGateway`, `ec2:CreateSubnet, ec2:DeleteSubnet, ec2:ModifySubnetAttribute`, `ec2:CreateRouteTable, ec2:DeleteRouteTable`, `ec2:CreateRoute, ec2:DeleteRoute, ec2:ReplaceRoute`, `ec2:AssociateRouteTable, ec2:DisassociateRouteTable`. Los grupos de seguridad: `ec2:CreateSecurityGroup, ec2:DeleteSecurityGroup`, `ec2:AuthorizeSecurityGroupIngress, ec2:RevokeSecurityGroupIngress, ec2:ModifySecurityGroupRules, ec2:UpdateSecurityGroupRuleDescriptionsIngress`, `ec2:AuthorizeSecurityGroupEgress, ec2:RevokeSecurityGroupEgress, ec2:UpdateSecurityGroupRuleDescriptionsEgress`. Las direcciones y máquinas: `ec2:AllocateAddress, ec2:ReleaseAddress`, `ec2:AssociateAddress, ec2:DisassociateAddress`, `ec2:RunInstances, ec2:TerminateInstances, ec2:StopInstances, ec2:StartInstances, ec2:ModifyInstanceAttribute`. Lecturas y etiquetas: `ec2:Describe*`, `ec2:CreateTags`, `ec2:DeleteTags` |
| La misma llave, con un balanceador | Además `elasticloadbalancing:CreateLoadBalancer, elasticloadbalancing:DeleteLoadBalancer, elasticloadbalancing:ModifyLoadBalancerAttributes, elasticloadbalancing:SetSecurityGroups`, `elasticloadbalancing:CreateTargetGroup, elasticloadbalancing:DeleteTargetGroup, elasticloadbalancing:ModifyTargetGroup, elasticloadbalancing:ModifyTargetGroupAttributes`, `elasticloadbalancing:CreateListener, elasticloadbalancing:DeleteListener, elasticloadbalancing:ModifyListener`, `elasticloadbalancing:RegisterTargets, elasticloadbalancing:DeregisterTargets`, `elasticloadbalancing:Describe*`, `elasticloadbalancing:AddTags`, `elasticloadbalancing:RemoveTags`, e `iam:CreateServiceLinkedRole (only for elasticloadbalancing.amazonaws.com)`: el primer balanceador de una cuenta crea el rol que AWS usa para ellos |
| `STARDUST_AUTOSCALER_TOKEN` | La llave de otro usuario de IAM, dada como `<access key id>:<secret access key>`: `ec2:RunInstances, ec2:TerminateInstances, ec2:StopInstances, ec2:StartInstances, ec2:ModifyInstanceAttribute`, `ec2:AllocateAddress, ec2:ReleaseAddress`, `ec2:AssociateAddress, ec2:DisassociateAddress` (la Elastic IP de cada nodo), `ec2:AuthorizeSecurityGroupIngress, ec2:RevokeSecurityGroupIngress, ec2:ModifySecurityGroupRules, ec2:UpdateSecurityGroupRuleDescriptionsIngress` (las reglas listan la dirección de cada nodo), `ec2:Describe*`, `ec2:CreateTags`, `ec2:DeleteTags`, y con un balanceador `elasticloadbalancing:RegisterTargets, elasticloadbalancing:DeregisterTargets` y `elasticloadbalancing:Describe*`. No puede crear ni borrar la red, los grupos de seguridad ni los balanceadores |
| `STARDUST_CSI_TOKEN` (volúmenes) | La llave de otro usuario de IAM, dada como `<access key id>:<secret access key>`: `ec2:CreateVolume, ec2:DeleteVolume, ec2:AttachVolume, ec2:DetachVolume, ec2:ModifyVolume`, `ec2:CreateTags (only on volumes, when they are created)` y `ec2:Describe*`. Tomadas de la política de ejemplo del driver sin sus instantáneas. El vigilante de nodos también la usa, para leer si una máquina está apagada |

`check` le pregunta a AWS de quién es cada llave (`GetCallerIdentity`, que no necesita permiso) y prueba `AllocateAddress`, `DescribeInstances`, para la llave de los discos `CreateVolume` y, para la llave de despliegue, `CreateVpc` con `DryRun`: AWS responde si la llave puede hacer la llamada, sin hacerla. Una llave del autoscaler o de los discos que puede crear una red es un aviso. AWS no puede listar todas las acciones de una política desde fuera, así que el resto aparece en `apply`, como `UnauthorizedOperation` con el nombre de la acción.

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

### Que stardust cree los de Cloudflare

En vez de crear a mano el token de Cloudflare y la llave de R2 de las copias, se puede dar a stardust **un solo token** que crea los demás: `STARDUST_CLOUDFLARE_SETUP_TOKEN`. Se crea en Manage Account → Account API Tokens → Create Token → Custom, con solo:

| Permiso | Para qué |
|---|---|
| `Account: Account API Tokens: Edit` | Crear los tokens del clúster |
| `Account: Workers R2 Storage: Edit` | Crear el bucket de las copias |

Luego `cloudflare_setup_plan` (CLI: `cloudflare-setup stardust.yaml`) dice qué crearía, y `cloudflare_setup_apply` (`--yes`) lo crea. Solo crea lo que falta:

- `STARDUST_CLOUDFLARE_TOKEN` (token `stardust-<clúster>`), con los permisos de la tabla de arriba, si el spec tiene `monitor: cloudflare` o `standby.traffic: cloudflare`.
- Para las copias, si el spec tiene bases de datos: el bucket (`STARDUST_BACKUP_BUCKET`, o `stardust-backups`) si no existe, y un token `stardust-<clúster>-backups` que solo lee y escribe en ese bucket. Su id es `STARDUST_BACKUP_ACCESS_KEY` y el SHA-256 de su valor, `STARDUST_BACKUP_SECRET_KEY`: así da Cloudflare las llaves de R2. Antes de terminar comprueba que la llave lee el bucket.
- `STARDUST_BACKUP_PASSWORD`, aleatoria, si no está.
- `STARDUST_CLOUDFLARE_ACCOUNT`, si el token de instalación solo ve una cuenta.

Los guarda cifrados con el resto de las credenciales del clúster o, si la carpeta del spec está enlazada a Infisical, en ese proyecto. Nunca borra un token: si ya hay uno con el mismo nombre, lo dice y crea otro. Si las copias van a otro almacenamiento (`STARDUST_BACKUP_ENDPOINT` que no es R2 de esa cuenta), no crea su llave.

Con todo creado, borre el token de instalación o guárdelo para otro clúster: puede crear tokens con cualquier permiso de la cuenta.

#### Probado el 7 de diciembre de 2026

Con un token de instalación que tenía solo esos dos permisos, en una cuenta de Cloudflare con R2:

| Qué | Resultado |
|---|---|
| CLI, spec con `monitor: cloudflare` y PostgreSQL | Creó el bucket, el token del monitor y el de las copias, y la contraseña, en 9,7 s. Antes de terminar, la llave leyó el bucket. |
| El token del monitor | Activo; leyó Workers, D1 y Email Routing, y R2 le respondió 403: tiene solo lo pedido. |
| La llave de las copias | Leyó su bucket; otro bucket de la misma cuenta le respondió `AccessDenied`. |
| CLI, spec suplente con `traffic: cloudflare` | Creó el token del balanceador; leyó las zonas y los monitores. No se usó con un balanceador real: Load Balancing es de pago y no está activado. |
| MCP: `cloudflare_setup_plan` y `cloudflare_setup_apply`, con el bucket ya existente | Lo usó tal cual; un id inventado fue rechazado; `check` dio bien el token y la llave. |
| Repetir el plan con todo creado | "Nothing": no crea otro. |

Lo que encontró: `check` daba por inválido un token **de cuenta** (como los que crea esto), porque solo lo verificaba en `/user/tokens/verify`. Ahora prueba también en la cuenta. Al terminar se borraron los 5 tokens y el bucket de la prueba.

Sin probar: guardar en Infisical en vez del archivo cifrado (los tests lo cubren con un CLI falso), y que la llave escriba (`check` solo lee; el permiso es el de lectura y escritura de R2).

### Que stardust cree la llave de Spaces

Si las copias van a DigitalOcean Spaces en vez de R2, stardust crea el bucket y su llave con **un token de DigitalOcean** de instalación: `STARDUST_DO_SPACES_SETUP_TOKEN`. Se crea en <https://cloud.digitalocean.com/account/api/tokens> con "Custom Scopes" y solo:

| Permiso | Para qué |
|---|---|
| `spaces: read, update` | El servicio de Spaces de la cuenta |
| `spaces_key: create, read, update, delete, create credentials` | Crear la llave del bucket (y la temporaria que crea el bucket), y borrar la temporaria. `create credentials` es lo que devuelve el secreto de una llave nueva |

Luego `spaces_setup_plan` (CLI: `spaces-setup stardust.yaml`) dice qué crearía, y `spaces_setup_apply` (`--yes`) lo crea, solo si el spec tiene bases de datos y `STARDUST_BACKUP_ACCESS_KEY` no está puesta:

- El bucket, en la región de `STARDUST_BACKUP_ENDPOINT` si es de Spaces; si no está puesto, en la del clúster si Spaces la tiene (`nyc3`, `sfo2`, `sfo3`, `ams3`, `sgp1`, `fra1`, `syd1`, `blr1`, `lon1`, `tor1`, `atl1`), y si no, en `nyc3`. Si `STARDUST_BACKUP_ENDPOINT` apunta a otro almacenamiento, no hace nada.
- Su nombre es `STARDUST_BACKUP_BUCKET` o, si no está, `<clúster>-backups-<6 letras al azar>`: los nombres de Spaces son de todas las cuentas a la vez. El nombre elegido se guarda en `.stardust/<clúster>/spaces-bucket`, así repetir el plan usa el mismo. Un bucket que ya es de la cuenta se usa tal cual; uno de otra cuenta da error.
- La API de DigitalOcean no crea buckets, y no deja crear una llave limitada a un bucket que todavía no existe (responde `invalid grant`). Por eso crea una llave **temporaria con acceso total**, crea el bucket con ella por S3, y la borra siempre, también si algo falla.
- La llave `stardust-<clúster>-backups`, con lectura y escritura solo en ese bucket. Antes de terminar comprueba que lee el bucket.
- `STARDUST_BACKUP_PASSWORD`, aleatoria, si no está.

Los guarda como `cloudflare_setup`: cifrados, o en Infisical si la carpeta está enlazada. Spaces cuesta 5 USD al mes por cuenta (250 GiB y 1 TiB de tráfico incluidos); si la cuenta ya tiene buckets, no cambia. Con todo creado, borre el token de instalación: crea llaves con acceso a todos los buckets de la cuenta.

#### Probado el 7 de diciembre de 2026 (Spaces)

Con un token de instalación con solo esos dos permisos, en la cuenta de DigitalOcean de las pruebas, que ya tenía otros buckets:

| Qué | Resultado |
|---|---|
| A mano, antes de escribir el código | Una llave limitada a un bucket que no existe: `403 invalid grant`. La llave temporaria creó el bucket por S3 (firmando con `us-east-1`) y la limitada se creó después. Las llaves nuevas tardan unos 5 s en funcionar. |
| CLI, spec en `fra1` con PostgreSQL | Creó el bucket `sptest-backups-…` en `fra1`, la llave y la contraseña en 12,8 s; borró la temporaria. |
| La llave creada | Leyó su bucket, escribió y borró un archivo en él; el bucket `canine` de la misma cuenta le respondió `AccessDenied`. `check` la dio por buena. |
| Repetir el plan | "Nothing": la llave ya está puesta. |
| MCP: `spaces_setup_plan` y `spaces_setup_apply`, spec en `nyc1` (sin Spaces) | Eligió `nyc3`; un id inventado fue rechazado; con el id del plan creó todo en unos 10 s. |

Al terminar se borraron los 2 buckets y las 2 llaves; en la cuenta no quedó ninguna llave ni bucket de la prueba.

**En un clúster real, el mismo día.** Clúster `sppg` en `nyc3` (1 nodo de control `small`, 2 nodos `web` `medium`, PostgreSQL `tienda` de 2 instancias y 2 GiB), con las variables de las copias **solo** de `spaces-setup` (las del `.env` de pruebas quitadas):

| Qué | Resultado |
|---|---|
| `spaces-setup --yes` | Bucket `sppg-backups-…` en `nyc3`, llave y contraseña |
| `apply`, luego `platform --yes` | Clúster en 8 min 25 s; PostgreSQL con su primera copia completa en el bucket, en 3 min 38 s |
| 2 000 filas, `postgres-backup` | Copia guardada con la llave limitada al bucket |
| `postgres-restore --name copia --from tienda` | 1 min 42 s; las 2 000 filas con la misma suma de comprobación, y acepta escrituras |
| El bucket después | 20 archivos de las dos bases, bajo `postgres/sppg/` |
| `destroy --delete-volumes` | 14 recursos y 4 discos en 38 s; nada quedó en DigitalOcean. Se vació y borró el bucket y su llave |

Así, la llave de lectura y escritura de un solo bucket le basta al plugin de copias de PostgreSQL: no necesita listar los buckets de la cuenta. El primer `apply` no instaló la plataforma por un error del `kubectl` de la prueba (le faltaba una variable al programa que reintenta), no de stardust.

Sin probar: las copias de MySQL en un bucket creado así; guardar en Infisical; y si sobra alguno de los permisos (no se midió quitándolos uno a uno, y no se anotó qué scopes agregó el panel por su cuenta).

## Testigo

El testigo tiene su propio spec y su propio token, aparte del de los clústeres.

| Proveedor | Permisos |
|---|---|
| DigitalOcean | `droplet: create, read, update, delete`, `reserved_ip: create, read, update, delete`, `firewall: create, read, update, delete`, `actions: read`, `regions: read`, `sizes: read`, `image: read`, `vpc: read`. El token de los clústeres no tiene `reserved_ip`. Con `telemetry`, además `block_storage: create, read, update, delete` y `block_storage_action: create, read`, para el volumen de las métricas. |
| Hetzner | `Read & Write`, en un proyecto solo para el testigo. Hetzner no admite telemetría en el testigo (ver [telemetria.md](telemetry.md)). |
| Vultr | `instances`, `reserved IPs`, `firewall groups`. Con `telemetry`, además `block storage`, para el volumen de las métricas (sin medir en una prueba real todavía). |
| Google Cloud | Una cuenta de servicio con `roles/compute.instanceAdmin.v1` (la máquina y sus discos, el de las métricas incluido), `roles/compute.networkAdmin` (la red propia del testigo, su subred y su dirección fija) y `roles/compute.securityAdmin` (las reglas de firewall, que `networkAdmin` no puede crear); su llave JSON va en `GOOGLE_CREDENTIALS` y el id del proyecto en `GOOGLE_PROJECT`. Esos roles alcanzan todas las redes y máquinas del proyecto: cree un proyecto solo para el testigo. `gcp_setup` todavía no toma el spec de un testigo, así que la cuenta se crea a mano (como en [google-cloud.md](google-cloud.md), con estos roles). Sin medir en una prueba real todavía. |

Además pide `STARDUST_BACKUP_PASSWORD` (la misma de los clústeres: con ella reportan al testigo) y los canales de las alertas: `STARDUST_SMTP_URL` (credenciales SMTP que solo puedan enviar desde `STARDUST_MONITOR_FROM`), `STARDUST_MONITOR_FROM` y `STARDUST_MONITOR_TO`, y/o `STARDUST_NTFY_URL`.

## Qué se probó de verdad

| Token | Estado |
|---|---|
| DigitalOcean, despliegue | **Probado** el 2026-12-06 (clúster `tokens-do`: 1 nodo de control, grupo `web` de 1 a 2, `sshKeys`, volúmenes): `apply` y `destroy` funcionaron con exactamente la lista de arriba sin `load_balancer`. Con balanceador, también el 2026-12-06 (clúster `lbtok-do`: grupo `web` de 1 a 2 detrás de un balanceador): `apply` y `destroy` funcionaron con la lista completa, incluido `load_balancer: create, read, update, delete`. |
| DigitalOcean, autoscaler | **Probado** el 2026-12-06: con la lista de arriba sin `load_balancer`, creó `tokens-do-web-2` cuando hubo un pod pendiente y la borró (también en DigitalOcean) al quitar la carga. La primera versión, sin `tag: create` ni `firewall: update`, no pudo crecer: `You are missing the required permission tag:create`, y el plan del agente cambiaba el firewall `peers`. Con balanceador (clúster `lbtok-do`), la lista completa con `load_balancer: read, update`: creó `lbtok-do-web-2` en 93 s y la agregó al balanceador; al quitar la carga la sacó del balanceador y la borró. |
| DigitalOcean, volúmenes | **Probado** (ver `volumes.md`, y de nuevo el 2026-12-06): un disco se creó, se conectó y guardó datos. No se comprobó si sobra algún scope. |
| Testigo en DigitalOcean | Creado con un token que tenía esos permisos y más; no se probó con un token limitado a la lista. Con telemetría, **probado** el 2026-12-07 con un token limitado exactamente a esta lista, `block_storage` incluido: creó y borró el testigo con su volumen (ver [telemetria.md](telemetry.md#por-el-mcp-con-un-token-limitado)). |
| Testigo en Vultr con telemetría | Sin probar: `block storage` se agregó al usuario del testigo sin crear todavía un testigo con volumen. |
| Testigo en Google Cloud | Sin probar, con o sin telemetría: los tres roles salen de la documentación de Google, no de una prueba con una cuenta limitada a ellos. |
| Cloudflare, balanceador | Creado por `cloudflare_setup` el 2026-12-07 y verificado leyendo; sin usar en un balanceador real. |
| Vultr, despliegue | **Probado con exactamente la lista** el 2026-12-07, con el usuario que crea `vultr_setup` (sin balanceador): `apply` y `destroy`. Antes, ([vultr.md](vultr.md#probado)) con la llave de un usuario limitado a instancias, ISOs, firewall, discos, balanceadores y direcciones reservadas: `apply` y `destroy` funcionaron. Es más que la lista de arriba (el spec no usaba balanceador ni direcciones reservadas); no se probó con exactamente la lista. Ese usuario no puede leer la cuenta, las llaves SSH ni las VPC, y no hizo falta. |
| Vultr, volúmenes | **Probado** el 2026-12-07: crear, conectar, mover, ampliar y borrar discos funcionó con otra llave del mismo usuario del despliegue, una vez añadido `VFS: list, read` a su política. El mismo día, con el usuario aparte que crea `vultr_setup`, limitado a exactamente `block storage`, `instances` y VFS: crear, conectar y borrar un disco funcionó. |
| Vultr, autoscaler | Creada por `vultr_setup` el 2026-12-07 con solo `instances`, y leyó las instancias; sin probar en un clúster que crezca. |
| Google Cloud, despliegue | **Probado con exactamente la lista** el 2026-12-07 (clúster `gt1`, con balanceadores): `apply` y `destroy`. |
| Google Cloud, volúmenes | **Probado** el 2026-12-07 (clúster `gt2`): con exactamente esos dos roles, crear, conectar, mover, ampliar y borrar discos, y PostgreSQL sobre ellos. |
| Google Cloud, autoscaler | **Probado** el 2026-12-07 (clúster `gt1`): creó y borró un nodo. Con solo `instanceAdmin.v1` y `viewer` no pudo crecer: le faltaban `compute.addresses.create` y `compute.firewalls.update`. |
| Hetzner | Sin probar con tokens limitados. |
| Registro, monitor de Cloudflare | Probados con tokens que tenían solo esos permisos (ver `apps.md`, `monitor.md`). |
| Backups | Probados con una llave de Cloudflare R2 (ver `postgresql.md`). La que crea `cloudflare_setup` está limitada a su bucket: probado el 2026-12-07, otro bucket le respondió `AccessDenied`. La de Spaces que crea `spaces_setup`, igual: leyó y escribió en su bucket, y otro le respondió `AccessDenied` (2026-12-07). |
