# Google Cloud

Stardust usa Google Cloud como máquinas planas: instancias de Compute Engine, reglas de firewall, direcciones IP y un balanceador. No usa GKE ni grupos de instancias gestionados.

> **Probado en real el 2026-12-07** (ver [Probado](#probado)): despliegue con 3 nodos de plano de control detrás del balanceador, balanceador de un grupo, autoescalado de ida y vuelta, apps con HTTPS, cambio de tamaño con `rollout`, volúmenes, PostgreSQL y `destroy` con discos.

## En qué se diferencia de Hetzner, Vultr y DigitalOcean

- **Red privada.** En Google la IP pública no está en la máquina, sino traducida por la nube. Por eso los nodos se hablan por la red privada de Google, sin WireGuard, y la IP pública queda para administrar el clúster.
- **IP reservadas.** Cada nodo tiene una dirección reservada, para que no cambie cuando un cambio de tamaño apaga y enciende la máquina.
- **Balanceador en el puerto 443.** El balanceador de Google que funciona con Talos (proxy TCP) no acepta el puerto 6443, así que la API de Kubernetes de un clúster con 3 nodos de plano de control se publica en el 443.
- **Acceso a la API.** Con 3 nodos de plano de control, una política de Cloud Armor delante del balanceador solo deja llegar a la API a `adminCidrs` y a los nodos. Cuesta 5 USD al mes más 1 USD por regla (una por cada 10 direcciones, más la que rechaza el resto); `cost` y `plan` lo incluyen. Google cobra además 0,75 USD por millón de peticiones, que no se incluye. El autoscaler añade y quita de la política la dirección de cada nodo. [Probado](#acceso-a-la-api-solo-desde-admincidrs-y-los-nodos).
- **Costo.** Además de la máquina se cobran aparte, por nodo, la IP pública y el disco. `cost` los incluye.

| Tamaño | Tipo | USD/mes aprox. (us-central1) |
|---|---|---|
| `small` (2 vCPU / 4 GB) | `e2-custom-2-4096` | 42,40 |
| `medium` (4 vCPU / 8 GB) | `e2-custom-4-8192` | 84,80 |
| `large` (8 vCPU / 16 GB) | `e2-custom-8-16384` | 169,60 |

Por nodo se suman unos 3,65 USD de IP pública y 5 USD de disco (50 GB). Cada balanceador cuesta unos 18 USD. En `southamerica-east1` (São Paulo) las máquinas cuestan alrededor de un 59 % más.

## 1. Credenciales

**Lo más fácil:** `stardust gcp-setup cluster.yaml` (o `gcp_setup_plan` y `gcp_setup_apply` desde el agente) hace este paso y el siguiente con su sesión de `gcloud`: crea el proyecto si falta, enlaza la facturación, activa las APIs, sube la imagen y crea las cuentas de servicio con sus claves ([tokens.md](tokens.md#que-stardust-prepare-el-proyecto-de-google)). A mano:

Cree una cuenta de servicio con los roles de [`tokens.md`](tokens.md#google-cloud) en el proyecto (o *Compute Admin*, más amplio, para una prueba) y descargue su clave en JSON. Con escalado automático, otra cuenta de servicio para el autoscaler. El proyecto necesita la facturación activada y las APIs de Compute Engine y de Cloud Resource Manager (`gcloud services enable compute.googleapis.com cloudresourcemanager.googleapis.com`); `check` usa la segunda para comprobar los permisos.

```bash
export GOOGLE_PROJECT=mi-proyecto
export GOOGLE_CREDENTIALS="$(cat clave.json)"
```

Si usa escalado automático de nodos, stardust guarda estas dos variables en el clúster (un secreto en `kube-system`) para que el agente pueda crear máquinas.

## 2. Subir la imagen de Talos (una sola vez)

No hay imagen pública de Talos en Google Cloud, y Google solo importa imágenes desde su propio almacenamiento. Hay que subirla una vez; el bucket se puede borrar al terminar.

```bash
curl -LO https://factory.talos.dev/image/376567988ad370138ad8b2698212367b8edcb69b5fd68c80be1f2ec7d603b4ba/v1.14.7/gcp-amd64.raw.tar.gz

gcloud storage buckets create gs://$GOOGLE_PROJECT-talos --location=us-central1
gcloud storage cp gcp-amd64.raw.tar.gz gs://$GOOGLE_PROJECT-talos/

gcloud compute images create talos-v1-14-7 \
  --source-uri=gs://$GOOGLE_PROJECT-talos/gcp-amd64.raw.tar.gz \
  --guest-os-features=VIRTIO_SCSI_MULTIQUEUE

gcloud storage rm -r gs://$GOOGLE_PROJECT-talos      # ya no hace falta
```

Stardust busca la imagen `talos-<versión con guiones>` (por ejemplo `talos-v1-14-7`). Para usar otro nombre, indíquelo en la especificación:

```yaml
providers:
  gcp:
    image: mi-imagen-talos
    zone: us-central1-b      # por defecto, la primera zona de la región: <región>-a, o -b en us-east1 y europe-west1
```

## 3. Desplegar

```bash
cp examples/gcp-ha.yaml stardust.yaml      # ponga su IP en adminCidrs
bun run cli -- validate stardust.yaml
bun run cli -- cost     stardust.yaml
bun run cli -- plan     stardust.yaml
bun run cli -- apply    stardust.yaml --plan-id <planId>
```

El resto (comprobar, escalar con `rollout`, borrar con `destroy`) es igual que en [la guía de Hetzner](primer-despliegue.md), desde el paso 5.

## Probado

**2026-12-07**, proyecto nuevo `stardust-pruebas`, us-central1, spec como `examples/gcp-ha.yaml` (3 nodos de control `small`, grupo `web` de 2 a 4 con balanceador en el 443), con las dos cuentas de servicio limitadas a los roles de `requirements`:

- **Preparación:** subir la imagen de Talos (237 MB) e importarla tardó unos 3 minutos. `check` dio las dos cuentas por buenas.
- **`apply`:** 35 recursos en 5 min 32 s; los 5 nodos en `Ready` al terminar. La API respondió `/readyz` a través del balanceador en el 443, con todos los pods en marcha.
- **Disco de instalación:** `/dev/sda`, como se suponía. La red `default` del proyecto funcionó tal cual.
- **Balanceador del grupo:** una app en el NodePort 30443 respondió en la IP del balanceador, puerto 443, al segundo intento (unos 15 s); los 2 nodos `HEALTHY`.
- **Autoescalado hacia arriba:** con un pod pendiente, el autoscaler pidió un tercer nodo. **Falló dos veces por permisos**, que no tenía su cuenta: crear la dirección reservada del nodo (`compute.addresses.create`) y actualizar las reglas de firewall, que listan la IP de cada nodo (`compute.firewalls.update`). `check` no lo vio porque daba esos recursos por solo lectura para el autoscaler. Arreglado en `requirements` y `check` (`roles/compute.publicIpAdmin` y `roles/compute.securityAdmin`). Con ellos, `gt1-web-3` quedó en `Ready` a los 2 min y el pod pendiente arrancó.
- **Autoescalado hacia abajo:** sin carga, el autoscaler quitó `gt1-web-3` a los 10 minutos; la máquina, su dirección y su nodo de Kubernetes se borraron unos 8 minutos después. El primer intento falló porque Google espera 300 s (`connectionDraining` del backend) antes de sacar la máquina del grupo y OpenTofu se rindió a los 6 minutos; el siguiente intento terminó (arreglado después: ver abajo). El balanceador siguió respondiendo durante todo el proceso.
- **`destroy`:** 35 de 35 recursos en 2 min 43 s; no quedó ninguna máquina, dirección, disco, firewall ni pieza de balanceador. Queda la imagen de Talos del proyecto (unos centavos al mes), para la próxima prueba.

Lo que encontró, además de los permisos:

- Si el autoscaler no puede crear un nodo, Cluster Autoscaler deshace el aumento a los 15 minutos y lo intenta de nuevo pasados 5. Mientras tanto registraba `Nodegroup is nil for node "stardust://..."`: el agente no reconocía por su id de proveedor un nodo que aún no existía. No impidió nada; arreglado en el agente 0.1.16.
- El agente llega a la API de Talos de los nodos nuevos: el autoscaler funcionó sin cambios.

### Apps, cambio de tamaño, volúmenes y PostgreSQL

**2026-12-07**, clúster `gt2` en us-central1: 1 nodo de control y 2 nodos `web` `small` detrás de un balanceador en los puertos 80 y 443.

- **`apply`:** 28 recursos en 3 min 52 s.
- **App con HTTPS:** `apps` instaló el controlador de entrada, cert-manager y la app `hello` (3 réplicas) en 53 s. A los 2 min 12 s respondía en `https://hello.<ip>.sslip.io` con un certificado de Let's Encrypt, y `http` redirigía a `https`.
- **Cambio de tamaño con `rollout`** (`web` de `small` a `medium`, un nodo a la vez, con un nodo temporal) mientras 10 clientes pedían la app sin pausa: **29 de 317 768 peticiones fallaron** (conexiones cortadas al vaciar cada nodo y esperas de más de 10 s al cambiar uno de tamaño). Tardó 21 min 25 s. Las máquinas quedaron en `e2-custom-4-8192`.
  - El primer intento **no arrancó**: `rollout` se negaba porque el desplegador de las apps tiene una sola réplica. Arreglado: es parte de stardust y una pausa en él solo retrasa la próxima versión.
  - El segundo **falló al sacar el primer nodo del balanceador**: Google espera 300 s por puerto antes de soltar una máquina (aquí 2 puertos) y OpenTofu se rinde a los 6 minutos. Arreglado: el balanceador espera 30 s (`connection_draining_timeout_sec`), lo mismo que `rollout` ya espera después; el agente lo usa desde la versión 0.1.16. Con eso, cada salida del balanceador tardó menos de un minuto.
- **Volúmenes** (`platform`, con su propia cuenta de servicio): el controlador de discos de Google (`pd.csi.storage.gke.io` v1.29.1) arrancó en Talos sin cambios. Un disco nuevo estuvo listo en 17 s; pasó a otro nodo con sus datos en 55 s; se amplió de 10 a 12 GiB montado (el sistema de archivos creció en 66 s).
- **PostgreSQL** (`blog`, 2 instancias de 10 GiB y copias en Cloudflare R2): `platform` tardó 4 min 9 s, con la primera copia completa. Con 500 filas, al borrar el pod principal la réplica aceptó escrituras a los 10 s, y el viejo principal volvió como réplica en su disco con las 501 filas. `postgres-backups` listó la copia.
- **`destroy`:** sin `--delete-volumes` se negó y listó los 3 discos (32 GiB, unos 3,20 USD al mes); con él, borró 28 recursos y los 3 discos en 2 min 55 s. No quedó nada.

El suplente completo, con `failover` y el DNS de un testigo, se probó el 8 de diciembre ([standby.md](standby.md#en-google-cloud-con-el-dns-de-un-testigo)). Sin probar en Google: otras regiones (salvo us-east1) y precios fuera de Estados Unidos.

### Autoscaler con el agente 0.1.16

**2026-12-07**, clúster `gt3` en us-central1: 1 nodo de control y un grupo `web` de 1 a 2 nodos detrás de un balanceador, con las cuentas de servicio de `requirements`, y 10 clientes pidiendo una app sin pausa.

- **Hacia arriba:** con un pod pendiente, el agente pidió un nodo a las 02:08:31 y `gt3-web-2` estaba en `Ready` y en el balanceador a los 95 s, al primer intento. Cluster Autoscaler ya no registró `Nodegroup is nil`.
- **Hacia abajo:** sin carga, el autoscaler decidió quitarlo a los 10 minutos; salió del balanceador a los 2 min 17 s y la máquina y su nodo de Kubernetes se borraron a los 3 min 21 s, al primer intento (antes, 8 minutos y un fallo).
- **Peticiones:** 0 fallos de 134 997 mientras el grupo crecía y se encogía.
- Un balanceador recién creado tardó unos 6 minutos en empezar a responder: Google lo propaga despacio. No es un fallo de stardust, pero una app nueva puede no responder en esos minutos.
- `destroy`: 20 recursos en 2 min 2 s; no quedó nada.

### Restaurar bases, MySQL, Redis y el vigía de nodos apagados

**2026-12-07**, clúster `gt4` en us-central1 (1 nodo de control y 2 `web` `small`) con PostgreSQL, MySQL y Redis en la plataforma, copias en Cloudflare R2 y el agente 0.1.17.

- **`apply` con la plataforma:** clúster, discos y las tres bases en 7 min 26 s.
- **PostgreSQL:** 300 filas; `postgres-backup` en 32 s y `postgres-restore` en otra base (`blog2`) en 2 min 13 s, con la misma suma de comprobación.
- **MySQL:** 250 filas; `mysql-backup` en 22 s y `mysql-restore` en `tienda2` en 38 s, con la misma suma.
- **Redis** (Valkey): una clave guardada en su disco.
- **Apagar un nodo** (`gcloud compute instances stop` del que tenía MySQL y Redis): Google apaga en orden, así que Talos vació el nodo y los discos se soltaron solos. MySQL y Redis volvieron en el otro nodo a los 1 min 40 s, con sus datos.
- **El vigía de nodos apagados** preguntó a Google con la clave de los discos: Google dio la máquina por `TERMINATED` y el vigía marcó el nodo a los 49 s de dejar de responder. Al encenderla, el nodo volvió en 28 s y el vigía le quitó la marca. Aquí no hizo falta, porque los discos ya se habían soltado; sirve cuando una máquina se cae sin apagarse en orden, algo que Google no permite provocar.
- **`destroy --delete-volumes`:** 16 recursos y 6 discos en 2 min 20 s; no quedó nada.

### Un nodo que se cae sin vaciarse, y una réplica entre clústeres

**2026-12-07**, con el agente 0.1.17 y luego 0.1.18.

**Caída sin vaciar** (clúster `gt5`: 1 nodo de control, 2 `web`, MySQL con 200 filas). `talosctl shutdown --force` apaga sin vaciar el nodo; aun así Talos detiene los pods antes de apagarse.

- **Sin el vigía, la primera vez, MySQL no volvió en 30 minutos.** El controlador de discos de Google corría en el nodo caído. Kubernetes nunca recrea el pod de un StatefulSet cuyo nodo no responde, así que no quedó nadie que moviera discos: el disco de MySQL siguió conectado a la máquina apagada. A los 6 minutos Kubernetes dejó de esperar, pero sin controlador no se pudo conectar en el otro nodo.
- **Al encender el vigía** marcó el nodo en 2 s (la máquina ya estaba `TERMINATED`). El controlador se recreó en otro nodo y MySQL volvió con sus 200 filas a los 56 s.
- **Arreglado:** en Google el controlador de discos corre ahora en el plano de control, que no se apaga con el autoscaler. Con eso, otra caída igual del nodo de MySQL: volvió en el otro nodo a los **34 s**, con sus 200 filas. No hizo falta el vigía: con el controlador vivo, el disco se soltó mientras Talos se apagaba.
- Lo que no se pudo provocar en Google es un corte de luz: ni `stop` ni `shutdown --force` dejan los discos sin soltar si el controlador sigue vivo. Para ese caso queda el vigía, probado al marcar y desmarcar.

**Réplica de PostgreSQL entre clústeres** (`gt6` en us-central1, `gt7` en us-east1, copias en Cloudflare R2):

- `gt7` en **us-east1, que no tiene zona `a`**: stardust usaba `<región>-a` por defecto y no habría podido desplegarse ahí ni en europe-west1. Arreglado: la primera zona que la región sí tiene (`-b` en esas dos); el agente lo usa desde la versión 0.1.18. Con eso, `gt7` se desplegó en 2 min 41 s.
- `postgres` en `gt7` en 65 s y `postgres-replica` desde las copias de `gt6` en 2 min 6 s. Con 400 filas en `gt6`, 100 más llegaron a `gt7` a los 34 s.
- Tras destruir `gt6` y sus discos (1 min 39 s), `postgres-promote` en `gt7` tardó 66 s; la base tenía las 500 filas y aceptó escrituras.
- `destroy` de los dos, con sus discos: no quedó nada.

### Autoscaler con un rol a medida en vez de `securityAdmin`

**2026-12-08**, con el agente 0.1.18. Antes el autoscaler tenía `roles/compute.securityAdmin` solo para cambiar las direcciones de las reglas de firewall, pero ese rol también deja crear y borrar cualquier firewall del proyecto.

- **Medido con una regla de prueba** y la clave del autoscaler: con un rol a medida que solo tenía `compute.firewalls.update`, Google se negó a cambiar la regla: pide también `compute.networks.updatePolicy` sobre la red. Con los dos, la cambió, y se negó a crear otra regla y a borrar esa (403 en `compute.firewalls.create` y `compute.firewalls.delete`). Google tardó unos 2 minutos en aplicar cada cambio de roles.
- **Autoescalado real** (`gt3`: 1 nodo de control, pool `web` de 1 a 2 detrás de un balanceador), con el rol a medida (`stardustFirewallRules`) en lugar de `securityAdmin`: con 3 pods que no cabían, `gt3-web-2` quedó en `Ready` a los **87 s**, al primer intento, y las reglas pasaron a tener su dirección. Sin carga, se quitó a los 13 min 14 s (10 de ellos, la espera de Cluster Autoscaler): la máquina, su dirección y su nodo de Kubernetes se borraron y las reglas volvieron a 2 direcciones. Ningún 403 en el registro del autoscaler.
- `check` ya no pide al autoscaler crear ni borrar firewalls, solo actualizarlos.
- `destroy` borró los 20 recursos; no quedó nada.

### `gcp_setup`: preparar el proyecto sin pasos a mano

**2026-12-08**, por el MCP como lo haría un agente, con la sesión de `gcloud` de la persona.

- **Proyecto nuevo:** el plan para un proyecto que no existía (`gsb-c6848c`) se detuvo en la facturación: la cuenta de `gcloud` de las pruebas no puede usar ninguna cuenta de facturación (no tiene *Billing Account User*, aunque ve `stardust-pruebas` con facturación). El mensaje lo explica y dice qué hacer. Crear el proyecto y enlazar la facturación queda sin probar (ver `TODO.md`).
- **`stardust-pruebas` con lo hecho a mano borrado** (las 3 cuentas de servicio, el rol a medida y la imagen de Talos), para el clúster `gsb` con volúmenes y autoescalado. El plan dijo: recuperar el rol (borrado hace minutos; Google no deja crear otro con el mismo id durante 7 días), crear las 3 cuentas con sus roles y claves, y subir la imagen. `gcp_setup_apply` lo hizo en **4 min 19 s**, al primer intento; casi todo fue la imagen. No quedó ningún bucket temporal.
- `check` aceptó las 3 claves nuevas, con todos los permisos, y un segundo plan dijo que no quedaba nada por hacer.
- `gcloud` no estaba en el `PATH`: stardust lo encontró en la carpeta del instalador.
- Al primer intento, Google respondió 429 a la lista de cuentas de facturación: la sesión de `gcloud` comparte una cuota con todos los usuarios de `gcloud`. Ahora se reintenta.
- Con las cuentas ya creadas, `gcp-setup` por el CLI para el principal `gsa` solo hizo una clave nueva para cada una. Una vez falló con `ECONNRESET` al leer la facturación, antes de crear nada; ahora las lecturas se reintentan.
- Las claves se usaron en el suplente completo en Google ([standby.md](standby.md#en-google-cloud-con-el-dns-de-un-testigo)), sin fallos de permisos.

### Despliegue sin balanceador, con `publicIpAdmin` en vez de `loadBalancerAdmin`

**2026-12-08.** La cuenta de despliegue pedía `roles/compute.loadBalancerAdmin` aunque el clúster no tuviera balanceador, solo por la dirección reservada de cada nodo. Ahora pide `roles/compute.publicIpAdmin`, y `loadBalancerAdmin` solo con balanceador.

- Se quitó `loadBalancerAdmin` a `stardust-deploy`. `gcp_setup` para el clúster `gnl` (1 nodo de control y 1 `web`, sin balanceador) dijo que solo le faltaba `publicIpAdmin`, se lo dio e hizo una clave nueva.
- `check` falló justo después con "Google does not accept this key": una clave nueva tarda unos segundos en valer. Arreglado: `gcp_setup` espera hasta que Google acepta cada clave.
- `apply`: 13 recursos en 1 min 55 s, sin ningún error de permisos; los 2 nodos en `Ready` 1 minuto después. `destroy`: 13 recursos en 56 s. No quedó nada.

### Desplegar sin esperar al balanceador de la API

**2026-12-08.** Un clúster con 3 nodos de control (`gha`: 3 de control y 2 `web`, con balanceador de la API y del grupo) tardaba en `apply` **5 min 49 s**. Medido con un vigilante que anotaba cada hito:

| Hito | Segundos desde el inicio |
|---|---|
| OpenTofu termina | 219 |
| La API responde directamente en un nodo de control | 221 |
| Los 5 nodos en `Ready` | 330 |
| La API responde por el balanceador global de Google | 346 |

Los nodos no necesitan el balanceador (se hablan por la red privada), pero `apply` usaba la dirección del balanceador y lo esperó 2 minutos. Ahora, mientras no responde, `apply` habla con un nodo de control directamente (en el puerto 6443, abierto a `adminCidrs`; el certificado de la API nombra su dirección) y deja una marca. Al terminar, si el balanceador ya responde, lo vuelve a poner en el kubeconfig; si no, lo dice, y el siguiente `plan` o `apply` lo pone.

- Con el cambio, el mismo `apply`: **3 min 22 s**, terminando en cuanto termina OpenTofu. Avisó que el kubeconfig apuntaba a un nodo; un `plan` posterior, con el balanceador ya respondiendo, lo volvió a poner y quitó la marca.
- El primer intento perdió 80 s: cada prueba del balanceador pasaba por los reintentos de `kubectl`. Ahora es un solo intento.
- `destroy` funcionó con el kubeconfig apuntando al nodo. No quedó nada.
- En un clúster con plataforma o apps, lo de dentro dura más que la espera del balanceador, así que al terminar ya responde.

### Acceso a la API solo desde `adminCidrs` y los nodos

**2026-12-08**, con el agente 0.1.24, en el proyecto `stardust-pruebas` (clúster `gha`: 3 nodos de control y un grupo `web` de 2 a 3 con autoescalado, dos balanceadores).

- **Despliegue:** `apply` creó los 36 recursos, con la política `gha-api` unida al balanceador de la API, en 4 min 38 s. La política quedó con una regla que permite las 7 direcciones (las 2 de `adminCidrs` y las 5 de los nodos) y otra que rechaza el resto.
- **Desde una dirección de `adminCidrs`:** la API respondió por el balanceador (HTTP 401 sin credenciales) unos 2 minutos después de terminar `apply`, lo que tarda el balanceador de Google en empezar a responder.
- **Desde fuera:** desde 5 lugares (Brasil, Indonesia, Rusia y dos de Estados Unidos, con check-host.net) la conexión se cortó sin respuesta.
- **Desde los nodos:** un pod llegó a la API por el balanceador (HTTP 401): los nodos salen con su dirección pública, que es la que lista la política.
- **Autoescalado:** con un pod que no cabía, `gha-web-3` quedó en `Ready` en unos 100 s y la política pasó a 8 direcciones. Al quitar la carga, borró un nodo (`gha-web-1`) a los 13 min 20 s y la política volvió a 7 direcciones; la API siguió respondiendo y el registro del autoscaler no tuvo ningún rechazo.
- **Permisos, medidos con `check`:** a la cuenta de despliegue le bastan los roles que ya tenía (`securityAdmin` y `loadBalancerAdmin` cubren crear, cambiar, borrar y unir la política). Al autoscaler le basta `compute.securityPolicies.update` en su rol a medida; no necesita unir la política al balanceador.
- **`gcp_setup` en un proyecto que ya tenía el rol:** le añadió el permiso que faltaba. Con una cuenta de `gcloud` que no es dueña del proyecto, Google respondió 403 y no cambió nada.

Sin probar: más de 10 direcciones (dos reglas de permitir), cambiar `adminCidrs` con el clúster en marcha, y un clúster creado con un agente anterior al 0.1.24 (su autoscaler no conoce la política: hay que actualizarlo con `rollout` antes de que escale).

## Lo más incierto

- **Red por defecto.** Se usa la red `default` del proyecto. Si su organización la eliminó, el despliegue falla.
- **Puertos del balanceador.** Los de un balanceador de grupo deben estar entre los que admite el proxy TCP de Google (80 y 443 funcionan; 443 probado).
- **Precios de tipos a medida fuera de Estados Unidos.** El recargo regional se tomó de los tipos predefinidos.
