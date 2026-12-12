# Volúmenes

> Las **fases 1 y 2** están [probadas en DigitalOcean](#lo-que-está-comprobado) (3 de diciembre de 2026). El resto es una propuesta. Lo marcado con *(por comprobar)* es una suposición.

```bash
bun run cli -- storage stardust.yaml --yes                    # necesita STARDUST_CSI_TOKEN
bun run cli -- destroy stardust.yaml --yes --keep-volumes     # o --delete-volumes
```

## Qué se quiere

Que una app o una base de datos guarde datos que sobrevivan a un reinicio, a un despliegue y a la pérdida de su nodo.

## Propuesta

Usar los **discos del proveedor** con su controlador oficial (CSI): DigitalOcean y, desde el 7 de diciembre de 2026, Vultr.

| Opción | Si se pierde el nodo | Por qué sí o por qué no |
|---|---|---|
| **Disco del proveedor** | El disco se conecta a otro nodo | Elegida. Un controlador por proveedor |
| Disco local del nodo | Se pierden los datos | Simple, pero no cumple lo que se quiere |
| Longhorn | Hay réplicas en otros nodos | Necesita extensiones en la imagen de Talos y [recomienda un disco dedicado por nodo](https://docs.siderolabs.com/kubernetes-guides/csi/longhorn) |

Límites de los discos: cada uno se usa **desde un solo nodo a la vez** y en una sola región. Una app con disco no puede tener 2 réplicas sobre él, así que se corta mientras cambia de nodo. Las bases de datos que no admitan cortes necesitan réplicas propias (CloudNativePG).

Los clústeres con nodos en varios proveedores quedan fuera: un disco de DigitalOcean no se conecta a un nodo de Hetzner.

## Vultr

[`vultr-csi`](https://github.com/vultr/vultr-csi) v0.19.1, con la imagen fijada por digest y los mismos contenedores auxiliares que en DigitalOcean. Lo que cambia:

- **Tipo de disco según la región** (medido contra la API el 7 de diciembre de 2026). NVMe solo existe en algunas regiones (`ewr` y `ams` de las del catálogo): desde 1 GB, a 0,10 USD por GB al mes. En las demás (`mia`, `mex`, `sao`, `scl`, `fra`) solo hay HDD, **de 40 GB como mínimo**; `validate` rechaza una base o un Redis más pequeño ahí. El precio del HDD (0,025 USD por GB) es de lista, no medido.
- **Vultr no tiene etiquetas en los discos.** El controlador nombra cada disco como su volumen, así que stardust le hace usar el prefijo `stardust-<clúster>-pvc`, y `destroy` encuentra los discos del clúster por ese nombre.
- **La llave** (`STARDUST_CSI_TOKEN`) es la de otro usuario de Vultr, con `block storage`, `instances` y `VFS: list, read` (el controlador lista los sistemas de archivos antes de crear un disco). El controlador llama a Vultr desde los nodos, así que *Access Control* debe permitir sus direcciones. Al instalar los discos, `apply` las lista; hay que añadirlas a mano, y otra vez cuando se añadan o reemplacen nodos. Hasta entonces las reclamaciones quedan en `Pending`.
- **El controlador pregunta al servicio de metadatos** de Vultr en qué región corre, así que usa la red del nodo.
- **El [vigía de nodos apagados](#vigía-de-nodos-apagados)** pregunta a Vultr desde el agente 0.1.12, con la llave de los discos (que ya puede leer las instancias), y corre solo en el plano de control, que es desde donde Vultr acepta esa llave.

**Probado el 7 de diciembre de 2026** en `ewr` ([vultr.md](vultr.md#probado)): un disco se creó, se conectó y se escribió en 15 s; pasó a otro nodo con sus datos; se amplió en caliente de 1 a 2 GiB en 68 s; un Redis de la plataforma cambió de nodo con su disco en 19 s; y `destroy` encontró los 3 discos por su nombre y los borró. Falta lo de las fases 2 y 4 (`rollout`, un nodo apagado, bases de datos con copias) y las regiones con HDD.

## Google Cloud

[`gcp-compute-persistent-disk-csi-driver`](https://github.com/kubernetes-sigs/gcp-compute-persistent-disk-csi-driver) v1.29.1 (la última que publica imagen en `registry.k8s.io`), fijada por digest y con los mismos contenedores auxiliares. Lo que cambia:

- **Discos *pd-balanced*, de 10 GiB como mínimo**, a 0,10 USD por GiB al mes en us-central1; `validate` rechaza una base o un Redis más pequeño.
- **La llave** (`STARDUST_CSI_TOKEN`) es la clave JSON de otra cuenta de servicio, con `roles/compute.storageAdmin` y `roles/compute.instanceAdmin.v1` (sin el segundo no puede conectar un disco a una máquina). El controlador la lee como archivo, no como variable. Llega a todos los discos del proyecto: un proyecto por clúster lo aísla.
- **Etiqueta en cada disco:** el controlador pone `stardust-volumes=<clúster>` en los discos que crea, y `destroy` los busca por ella en todas las zonas.
- **El controlador y el plugin de cada nodo preguntan al servidor de metadatos** el proyecto, la zona y la máquina, así que usan la red del nodo.
- **El controlador corre en el plano de control.** En un nodo de trabajo que se cae, Kubernetes no lo recrea, y sin él ningún disco se mueve: MySQL estuvo 30 minutos detenido en una prueba hasta que el vigía marcó el nodo. Desde el 8 de diciembre de 2026 también en DigitalOcean ([sexta prueba](#sexta-prueba-el-controlador-de-discos-en-el-plano-de-control-2026-12-08)).
- **El [vigía de nodos apagados](#vigía-de-nodos-apagados)** pregunta a Google desde el agente 0.1.17, con la clave de los discos (por eso también necesita `compute.instances.list`, que está en `instanceAdmin.v1`). Probado: marcó un nodo apagado a los 49 s y le quitó la marca al encenderlo.

**Probado el 7 de diciembre de 2026** en us-central1 ([google-cloud.md](google-cloud.md#apps-cambio-de-tamaño-volúmenes-y-postgresql)): un disco se creó y se conectó en 17 s; pasó a otro nodo con sus datos en 55 s; se amplió montado de 10 a 12 GiB en 66 s; un PostgreSQL de 2 instancias corrió sobre ellos y sobrevivió a perder su principal; `destroy` encontró los 3 discos por su etiqueta y los borró.

## AWS

[`aws-ebs-csi-driver`](https://github.com/kubernetes-sigs/aws-ebs-csi-driver) v1.69.0, fijado por digest, con los mismos contenedores auxiliares que en los otros proveedores. **Todavía no probado en una cuenta real** ([aws.md](aws.md#probado)). Lo que cambia:

- **Discos *gp3*, desde 1 GiB**, a 0,08 USD por GiB al mes en us-east-1, con los 3.000 IOPS y 125 MB/s que gp3 incluye.
- **La llave** (`STARDUST_CSI_TOKEN`) es la llave de acceso de otro usuario de IAM, dada como `<access key id>:<secret access key>`; stardust se la da al driver como las dos variables que leen las herramientas de AWS. Sus acciones están en [tokens.md](tokens.md#aws), tomadas de la política de ejemplo del driver sin las instantáneas. Alcanza todos los discos de la cuenta.
- **Etiqueta en cada disco:** el driver pone `stardust-volumes=<clúster>` en los discos que crea (`--extra-tags`), y `destroy` los busca por ella en la región del clúster.
- **El plugin de cada nodo le pregunta a los metadatos de la máquina (IMDS)** su instancia y su zona, así que usa la red del nodo. El controlador toma la región del spec.
- **El driver corre en el plano de control**, como en los otros proveedores.
- **Todavía sin [vigilante de nodos apagados](#vigilante-de-nodos-apagados).** Su código le pregunta a AWS (llamadas firmadas, con la llave de los discos), pero corre desde la imagen del agente, y la publicada no conoce AWS. Hasta que se publique una imagen nueva, una base de datos en una máquina que se apaga espera unos 6 minutos por su disco.

## DigitalOcean

[`csi-digitalocean`](https://github.com/digitalocean/csi-digitalocean) v4.22.0. Su tabla pide v4.19 o más para Kubernetes 1.37.

Hay que adaptar sus manifiestos, así que stardust los incluiría con las imágenes fijadas por digest:

- Su DaemonSet es privilegiado: va en un namespace propio que lo permite, `stardust-storage`.
- Sin instantáneas en la primera versión.
- Borra una regla de `/etc/udev/rules.d` del nodo que solo traen las imágenes de DigitalOcean. En Talos esa carpeta no se puede modificar, así que se quita esa parte. El controlador funciona sin ella.
- Su clase de almacenamiento por defecto **borra el disco** al borrar la reclamación. Se usaría como predeterminada la que lo conserva.

### Costo

[0,10 USD por GiB al mes](https://docs.digitalocean.com/products/volumes/details/pricing/), **esté conectado o no**; las instantáneas, 0,06. `cost` no puede preverlo, porque los discos los crean las apps.

## Lo que hay que resolver

### 1. El token dentro del clúster

El controlador necesita un token de DigitalOcean en un secreto. Cualquiera que lea secretos de `kube-system` podría usarlo.

- Token **aparte** del de stardust, en `STARDUST_CSI_TOKEN`, limitado a volúmenes. Bastó con `block_storage` (create, read, delete), `block_storage_action` (create, read), `block_storage_snapshot` (create, read, delete), `tag` (create, read) y lectura de `droplet`, `actions` y `account`. Son los permisos que se pidieron al crearlo; no se comprobó si sobra alguno.
- Solo lo recibe el controlador: en los nodos, el programa funciona sin token.
- No se guarda en la especificación ni en el estado.
- Aun así, ese token alcanza los volúmenes de **toda la cuenta**. Para aislarlo de verdad hace falta un equipo de DigitalOcean aparte.

### 2. `destroy`

Los discos no están en OpenTofu. Si `destroy` no los mira, quedan cobrando; si los borra sin preguntar, se pierden datos.

1. Antes de borrar, lista los discos del clúster, reconocidos por una etiqueta. El controlador solo la pone si se lo pide (`do-tag`); sería distinta de la del clúster, porque DigitalOcean puede quitar una etiqueta recién recreada.
2. Si hay alguno, **se detiene** y muestra nombre, tamaño y costo.
3. `--keep-volumes` los conserva; `--delete-volumes` los borra. No hay valor por defecto.
4. Si no puede consultar los discos (por ejemplo, 403), también se detiene.
5. Cuando ya no queda ningún disco, borra también la etiqueta (`stardust-<nombre>-volumes`) con el token de despliegue, porque el de volúmenes no puede borrar etiquetas. Si eso falla, `destroy` sigue: una etiqueta vacía no cuesta nada. Con los discos conservados, la etiqueta se queda para poder encontrarlos. Probado el 2026-12-06: `destroy --delete-volumes` de `rj-a` y `rj-b` borró 2 discos cada uno y sus etiquetas `stardust-rj-a-volumes` y `stardust-rj-b-volumes`; antes quedaban 19 etiquetas vacías de pruebas anteriores.

Con los discos conservados, el clúster se puede recrear, pero **reconectarlos es manual** en la primera versión.

### 3. `rollout` y autoescalado

- Al vaciar un nodo, el pod espera a que el disco se desconecte y se conecte en otro. Medido: de 13 a 20 s sin la app.
- Antes de **borrar** una máquina, `rollout` y el agente esperan a que no tenga discos conectados ([probado](#segunda-prueba-rollout-autoescalado-y-nodo-caído)). `rollout` se detiene si en 5 minutos no se sueltan, sin tocar la máquina. El agente sigue tras 5 minutos, porque un nodo muerto nunca los suelta; la imagen 0.1.0 no espera y la 0.1.1 sí.
- `rollout` ya se niega a vaciar nodos con apps de 1 réplica sin permiso explícito. Toda app con un disco cae en ese caso.
- Si se apaga un nodo antes de que sus pods suelten el disco, Kubernetes espera 6 minutos para forzarlo. Desde el agente 0.1.8, el [vigía de nodos](#vigía-de-nodos-apagados) lo suelta en cuanto DigitalOcean dice que la máquina está apagada: unos 80 s en total ([probado](#quinta-prueba-vigía-de-nodos-apagados-2026-12-07)).
- La imagen publicada del agente tendría que actualizarse antes.

### 4. Canine (retirado)

Canine se retiró el 4 de diciembre de 2026, en favor de las [apps de `stardust.yaml`](apps.md). Con él se quitaron las reglas de admisión que adaptaban sus volúmenes a los discos; `storage --yes` ya no las instala. Las pruebas con Canine de más abajo quedan como registro.

Las apps de `stardust.yaml` no tienen discos: los datos van en [PostgreSQL](postgresql.md).

### 5. Copias de los datos

Un disco no es una copia. Las instantáneas están en la misma cuenta y pueden pillar una base de datos a medio escribir.

- **Bases de datos:** CloudNativePG con copias continuas a Spaces, en una fase posterior.
- **Archivos:** sin decidir.

## En la especificación

```yaml
storage:
  enabled: true
```

El agente 0.1.0 rechaza claves desconocidas. Por eso la primera versión sería un comando aparte (`storage --yes`) y no cambiaría la especificación.

## Fases

| Fase | Qué | Prueba |
|---|---|---|
| 1 | Controlador en DigitalOcean con un comando, y `destroy` que se detiene si hay discos | Escribir, mover el pod de nodo y leer |
| 2 | `rollout` y agente esperan a los discos; imagen nueva | Vaciar y borrar un nodo con un disco |
| 3 | Canine (retirado) | Un *add-on* de PostgreSQL y un servicio con volumen |
| 4 | [CloudNativePG y copias](postgresql.md) | Perder el clúster y recuperar |
| 5 | Hetzner, Vultr, Google Cloud y AWS (Vultr y Google Cloud hechos y probados; AWS escrito, sin probar) | Lo mismo en cada uno |

## Decisiones tomadas

1. Para pruebas, un token limitado a volúmenes; para producción, además, un equipo de DigitalOcean aparte.
2. El disco se conserva al borrar su reclamación, aunque siga cobrando.
3. En la fase 3 se usaron reglas de admisión en lugar de esperar a Canine; se quitaron con Canine.

## Lo que está comprobado

Clúster `canine-do`: 1 control plane, 2 nodos `web`, Talos 1.14.7, Kubernetes 1.37.0 y una app de 1 réplica que escribe cada segundo, con un archivo de 100 MiB cuyo SHA-256 se comparó tras cada paso.

| Prueba | Resultado |
|---|---|
| `storage --yes` | Listo en 13 s |
| Mover el pod a otro nodo, 3 veces | Datos idénticos; cortes de 15, 15 y 13 s |
| Vaciar el nodo, con el controlador en él | Datos idénticos; corte de 20 s |
| Ampliar de 1 a 2 GiB en marcha | Correcto; datos idénticos. Tardó menos de 85 s |
| Borrar una reclamación `stardust-delete` | Disco borrado |
| Borrar una reclamación `stardust` | Disco conservado |
| `destroy` sin opciones | Se negó; no borró nada |
| `destroy` con las dos opciones | Se negó |
| `destroy` sin poder listar los discos (403) | Se negó; no borró nada |
| `destroy --keep-volumes`, con un disco en uso | Máquinas borradas, 2 discos conservados |
| `destroy` repetido sin opciones | Se negó: seguían los discos |
| `destroy --delete-volumes` después | 2 discos borrados; 0 en la cuenta |

### Segunda prueba: `rollout`, autoescalado y nodo caído

El mismo día, con autoescalado de 2 a 4 nodos (solo llegó a 3, porque la carga cabía), la imagen `stardust-agent:0.1.1` y 3 apps, cada una con un disco. El SHA-256 de los datos fue idéntico tras cada paso.

| Prueba | Resultado |
|---|---|
| Firewalls al crear el clúster | DigitalOcean no aplicaba `base`; `apply` lo volvió a poner y terminó bien |
| El autoescalado quita un nodo con disco, 1.er intento | **Falló**: corte de 751 s, y el nodo no se quitó |
| Lo mismo, con el arreglo | Corte de 9 s; la máquina se borró después de soltar el disco |
| `rollout` sin permiso para apps de 1 réplica | Se negó y no cambió nada |
| `rollout` de 2 nodos, `small` → `medium`, con un nodo temporal | 10 min 30 s, más 15 de espera por el fallo de abajo; cortes de 17 a 18 s |
| Apagar por la API el nodo con el disco | Recuperada sola en otro nodo en 369 s |
| `destroy` sin opciones | Se negó |
| `destroy --delete-volumes`, con 3 discos conectados | 15 recursos y 3 discos borrados en 44 s |

El apagado no fue del todo brusco: Talos alcanzó a cerrar los pods. Un corte de luz real puede tardar más.

### Tercera prueba: Canine

El mismo día: 2 nodos `web` `medium`, Canine restaurado desde su copia, una app con 2 réplicas y un volumen de 1 GiB, y PostgreSQL (Bitnami 18.12.31) como *add-on*.

| Prueba | Resultado |
|---|---|
| Firewalls al crear el clúster | DigitalOcean falló por tercera vez seguida; corregido solo |
| Primer despliegue con volumen | Disco creado, 2 réplicas en el mismo nodo, escritura correcta; corte de 71 s |
| Segundo despliegue | Datos idénticos; corte de 62 s |
| Add-on de PostgreSQL | Disco de 1 GiB con la clase `stardust` |
| Vaciar el nodo de ambas | Datos idénticos (archivo y 50 000 filas). PostgreSQL se movió solo; **la app estuvo 309 s sin responder** en el primer vaciado |
| `destroy --delete-volumes` | 15 recursos y 2 discos borrados |

### Cuarta prueba: vaciar nodos con Canine

El mismo día, imagen del agente 0.1.3. Una app `web` con 2 réplicas, un servicio `worker` y una tarea programada, todos con el mismo volumen de 1 GiB.

| Prueba | Resultado |
|---|---|
| Parar el agente mientras arranca | 10 de 10, entre 0,9 y 9,7 s (en 6, antes de escuchar) |
| Varios servicios con un volumen | Todos en el mismo nodo; `web` y `worker` usan el disco |
| Tarea programada | Fallaba al escribir; con el arreglo, 2 de 2 ejecuciones correctas |
| Vaciar el nodo, dos veces, sin ayuda | La app volvió sola: 75 y 78 s desde la orden de vaciar (30 de parada, unos 12-15 de disco y arranque, y 30 de la espera de Canine). Archivo idéntico y `worker` siguió escribiendo |

### Quinta prueba: vigía de nodos apagados (2026-12-07)

Clúster `lq2-do` (1 nodo de control y 2 `web`, `small`, en `nyc3`) con el agente 0.1.8, MySQL, Redis y la app de [`examples/apps/laravel-queue`](../../examples/apps/laravel-queue). Es la misma prueba de [mysql.md](mysql.md#perder-el-nodo-de-la-base-2026-12-07), que sin el vigía tardó 6 min 48 s. Se apagó por la API el nodo de MySQL, con Redis y las apps en el otro.

| Qué | Sin el vigía | Con el vigía |
|---|---|---|
| El vigía marca el nodo | — | 42 s después del apagado |
| MySQL de vuelta en el otro nodo | 6 min 48 s | unos 80 s |
| Trabajos perdidos | 0 de 753 | 0 de 171 |
| Trabajo más retrasado | 11 min 16 s | 80 s |
| La marca se quita al encender el nodo | — | 8 s después de que respondiera |

De los 80 s, 42 son la espera del vigía (40 s sin respuesta antes de preguntar); el resto, conectar el disco, bajar la imagen de MySQL en el otro nodo (16 s) y arrancar. El vigía arrancó primero en un nodo de trabajo y no en el de control: la preferencia es una puntuación, no una regla. Al borrar su pod volvió al de control.

### Sexta prueba: el controlador de discos en el plano de control (2026-12-08)

En Google Cloud, sin el vigía, MySQL estuvo 30 minutos detenido porque el controlador de discos estaba en el nodo caído: Kubernetes no recrea un pod de un StatefulSet cuyo nodo no responde, y sin controlador ningún disco cambia de máquina. Desde el 8 de diciembre de 2026 el controlador corre en el plano de control también en DigitalOcean.

Clúster `mcpdb-do` (1 nodo de control y 2 `web`, `small`, en `nyc3`), con MySQL `tienda` y 200 filas. Se apagó de golpe por la API el nodo de MySQL (`web-2`).

| Qué | Resultado |
|---|---|
| Despliegue con volúmenes y MySQL | 5 min 37 s; el controlador quedó en `mcpdb-do-cp-1` |
| El controlador tras el apagado | Siguió en el plano de control |
| El vigía marca el nodo | 48 s después del apagado |
| MySQL de vuelta en el otro nodo | 83 s, con sus 200 filas |

Como en la quinta prueba, el disco se conectó en cuanto el vigía marcó el nodo. Lo que cambia es que ya no hace falta que el nodo caído no sea el del controlador.

## Vigía de nodos apagados

Desde el agente 0.1.8, con `platform.storage`, corre `stardust-node-guard` en el espacio `stardust-storage`, con el token de los discos (que ya podía leer droplets). Cada 15 s mira los nodos de trabajo que llevan 40 s sin responder y pregunta a DigitalOcean por su máquina:

- **Apagada o borrada:** pone en el nodo la marca `node.kubernetes.io/out-of-service`, y Kubernetes borra sus pods y suelta sus discos en ese momento.
- **Encendida, o cualquier duda:** no hace nada. Una máquina colgada puede seguir escribiendo en su disco; Kubernetes lo suelta a los 6 minutos, como antes. Lo escribe una vez en su registro (`kubectl logs -n stardust-storage deploy/stardust-node-guard`).
- Cuando el nodo vuelve a responder, quita la marca (solo la suya).

Solo puede leer y cambiar las marcas de los nodos. Un clúster creado antes lo recibe con `platform --yes` (o `platform_plan` y `platform_apply`).

En **Vultr** hace lo mismo desde el agente 0.1.12, preguntando por la instancia con la etiqueta del nodo: solo `stopped` cuenta como apagada. Probado el 7 de diciembre de 2026 en `ewr`, con MySQL en un nodo de trabajo:

| Paso | Resultado |
|---|---|
| Apagar el servidor del nodo de MySQL (`halt`) | Nodo marcado a los 94 s; MySQL listo en el otro nodo a los 123 s, con sus 6 filas |
| Encender el servidor | No volvió: seguía con la ISO de Talos conectada y arrancó el instalador ([vultr.md](vultr.md#cómo-arranca-un-nodo)) |
| Desconectar la ISO a mano | Nodo en `Ready` y sin la marca a los 23 s |

En Vultr tarda más en marcar que en DigitalOcean (94 s frente a 42 s): la instancia tarda en figurar como `stopped` después del `halt`.

## Problemas encontrados

- **El balanceador cortaba conexiones HTTPS (sin explicar, y no se ha repetido).** En otra prueba, con Traefik y una app pero sin Canine, no hubo cortes: 5 250 de 5 250 conexiones en tandas, durante 1 hora, con dos vaciados, un reinicio de Traefik y un certificado inexistente. Durante cada vaciado sí hubo fallos sueltos (502, 404 y conexiones cortadas): en el primero, unos 5 s, y en el segundo, unos 6 s. **Los del segundo no fueron de Traefik**, que tenía sus dos copias en el otro nodo: la app de prueba tenía las suyas en el nodo vaciado, sin presupuesto de interrupción, y se apagaba al instante. En el primero coincidieron Traefik y la app, y no se puede separar cuánto fue de cada uno. En la primera: Empezó unos 35 s después de que la app volviera del primer vaciado y creció de un 11 % a entre un 20 y un 35 %. "Connection reset" antes del cifrado, desde dos clientes, con cualquiera de los nodos como único destino, con otro puerto de entrada (8443) y tras reiniciar Traefik. Por HTTP, 750 de 750 correctas. Desde dentro del clúster, al puerto 30443 de ambos nodos, 800 de 800 sin cortes (528 respondieron 503 porque coincidió con un despliegue). Los firewalls estaban aplicados. El destino cerraba o el balanceador fallaba; no se capturó el tráfico. El balanceador solo comprueba la salud del puerto 30080.
- **Las tareas programadas de Canine no podían escribir en el disco** si la imagen no usa root: Canine da el grupo 1001 a los servicios y no a las tareas. Arreglado con una regla y probado en el clúster. Una tarea ya existente no lo recibe al volver a desplegar sin cambios: hay que cambiarla o crearla de nuevo.
- **Canine separa los comandos por espacios** y no respeta las comillas: `sh -c '...'` no funciona.

- **Al vaciar un nodo, la app con disco tarda en volver**: los pods nuevos se quedaron sin programar ("didn't match pod affinity rules"). En el primer vaciado la app estuvo 309 s sin responder y no volvió hasta reactivar el nodo; no se comprobó si habría vuelto sola. En el segundo, recrear los pods pendientes los programó enseguida (89 s de corte en total). Causa (código del planificador 1.37): buscan a los viejos, que aún se están cerrando, y cuando un pod desaparece solo se reintentan los que lo *rechazaban*. Arreglado: las reglas añaden un rechazo sobre una etiqueta de nodo que no existe, que no impide nada y hace que se reintente. Con un planificador 1.37 real y nodos simulados, los pods se programaron en 0,7 s (3 de 3); sin el arreglo seguían pendientes a los 2 minutos. Probado después en un clúster: la app vuelve sola. Las apps desplegadas con las reglas anteriores conservan su afinidad y no reciben el arreglo al volver a desplegar.
- **El presupuesto de interrupción anterior al disco seguía ahí** y podía bloquear el vaciado. Arreglado: se quita solo en un máximo de 5 minutos. Probado en el clúster.

- **Cluster Autoscaler desalojaba el controlador de discos** del nodo que iba a quitar, y su marca impedía que volviera. Nadie desmontaba el disco. Arreglado y probado: tolera cualquier marca y no se desaloja.
- **Pausar el autoescalado tardó 15 minutos** porque el agente estaba arrancando y aún no escuchaba la orden de parar. La 0.1.2 lo arregla solo en parte: en la prueba paró en 4 y 3 s, y al tercer intento se bloqueó. La 0.1.3, que es la predeterminada, usa `tini` como primer proceso; paró 10 de 10 veces.

- **El firewall `base` no se aplicó a los nodos** al crear el clúster, aunque DigitalOcean mostraba su etiqueta. `apply` terminó bien con un aviso (no pudo mover el estado), y la API quedó inaccesible. Se recuperó quitando y poniendo la etiqueta a mano. `peers` sí se aplicaba y bloqueaba el resto. La comprobación de stardust solo miraba las etiquetas y no lo detectaba. Ahora `apply` y `rollout` comprueban los firewalls de cada droplet y vuelven a poner la etiqueta si falta alguno. En la segunda prueba el fallo se repitió y `apply` lo corrigió solo.
- `destroy` deja la etiqueta vacía `stardust-<clúster>-volumes`. No cuesta nada.

## Lo que falta por probar

- Perder un nodo sin que se apague ordenadamente (fallo de la máquina o de la red). El vigía no actúa si la máquina sigue encendida.
- Que el vigía marque un nodo borrado desde el panel (lo trata como apagado; probado solo en los tests).
- Que el agente borre un nodo muerto cuyo disco no se suelta.
- Reconectar un disco conservado a un clúster nuevo.
- Por qué el balanceador cortaba conexiones HTTPS.
- El límite de discos por nodo.
