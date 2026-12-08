# Vultr

> **Probado el 7 de diciembre de 2026** en `ewr` (Nueva Jersey): primer despliegue, discos, un Redis y `destroy`. Lo que falta está en "Probado", al final.

Un clúster en Vultr se describe como cualquier otro, con `provider: vultr`:

```yaml
name: shop
provider: vultr
region: ewr
adminCidrs: ["203.0.113.7/32"]
controlPlane: { size: small, count: 1 }
pools:
  - { name: web, size: small, count: 2 }
platform:
  storage: true        # discos de Vultr; ver volumenes.md
```

## La llave de API

En Vultr una llave tiene los permisos de su usuario, y solo funciona desde las direcciones que ese usuario permita.

1. Cree un usuario solo para stardust (*Account → Users*), con la API habilitada y **solo** los permisos que lista `requirements`: instancias, ISOs y firewall, más balanceadores si el spec tiene uno.
2. En *Access Control* de ese usuario, permita su dirección pública con `/32`. No active "Allow all IPv4".
3. Guarde la llave con `credentials` (o en Infisical), como `VULTR_API_KEY`.

**Si su conexión sale por varias direcciones** (dos proveedores de internet, o un router que reparte la carga), permita todas. Vultr rechaza cada conexión que llegue por una que no esté en la lista, con `Unauthorized IP address: …`, y `plan` y `apply` fallan a ratos. `check` dice qué dirección fue rechazada.

**Una llave limitada no puede leer la cuenta.** `check` la da por válida si puede leer las instancias, y avisa de que no puede listar qué más permite.

## Cómo arranca un nodo

Vultr no tiene imágenes de Talos, así que stardust sube la ISO de Talos a la cuenta (una por clúster) y cada servidor arranca de ella. Talos se instala entonces en el disco, con el instalador de la misma versión.

- La ISO se descarga de la fábrica de imágenes de Talos. La fábrica responde con una redirección a una dirección firmada que **dura una hora**, y Vultr no sigue redirecciones: `plan` resuelve esa dirección y la deja en el plan. **Aplique el plan antes de una hora**; `plan` lo avisa cuando la ISO está por crearse. Pasada la hora, `apply` se niega a ese plan sin cambiar nada (`expired at ...`): vuelva a planificar.
- Una vez creada, la ISO no cambia aunque cada `plan` resuelva una dirección distinta. Una versión nueva de Talos la reemplaza.
- Cuando un nodo ya se unió al clúster, `apply` le desconecta la ISO para que un reinicio o un cambio de tamaño arranque desde el disco y no desde el instalador. Lo hace **de un servidor a la vez**: Vultr reinicia cada uno al desconectarla, y `apply` espera a que su nodo vuelva antes de pasar al siguiente. Si uno no vuelve, se detiene ahí, deja los demás con su ISO y dice cuál mirar en el panel de Vultr.
- Un nodo que se unió hace más de 10 minutos, dejó de responder y sigue con la ISO conectada está detenido en el instalador: `apply` le quita la ISO y vuelve desde su disco.

## Límites

- **Tamaños:** Vultr solo permite subir de tamaño, no bajar. `scale` y `rollout` lo rechazan antes de empezar.
- **Discos:** NVMe solo en `ewr` y `ams`; en las demás regiones, HDD de 40 GB como mínimo ([volumenes.md](volumenes.md#vultr)).
- **Vigía de nodos apagados** desde el agente 0.1.12: si un nodo se apaga, sus discos se sueltan en unos 2 minutos en vez de 6 ([volumenes.md](volumenes.md#vigía-de-nodos-apagados)).
- **Desplegar desde GitHub Actions** ([ci.md](ci.md)) solo existe para DigitalOcean.
- `sao` no tiene balanceadores.

## Probado

El 7 de diciembre de 2026, en `ewr`, con una llave limitada a instancias, ISOs, firewall, discos, balanceadores y direcciones reservadas, y Talos v1.14.7 con Kubernetes v1.37.0.

| Paso | Resultado |
|---|---|
| `plan` y `apply` de 1 nodo de control y 2 de trabajo (27 recursos) | 4 min 41 s, con las llamadas a Vultr en serie; los 3 nodos en `Ready` |
| Subir la ISO de Talos (366 MB) | Entre 21 s y 3 min 50 s, según el día; con la ISO lenta, el `apply` completo tardó 7 min 32 s |
| Crear cada servidor | 22 a 23 s |
| Añadir un tercer nodo de trabajo (`count: 3`) | `apply` en 1 min 35 s; el nodo en `Ready` 2 min después de empezar, con la misma ISO y Talos v1.14.7 |
| Segundo `plan` sin cambios en el spec | Ningún cambio: la ISO no se reemplaza |
| Controlador de discos (`vultr-csi` v0.19.1) en Talos | Arrancó en los 3 nodos y se registró; leyó la región del servicio de metadatos |
| Un disco de 1 GiB (NVMe) para un pod | Creado, conectado y escrito en 15 s |
| Mover el pod a otro nodo | El disco lo siguió con sus datos; 47 s contando el cierre del pod |
| Ampliar el disco de 1 a 2 GiB en caliente | 68 s, sin perder los datos |
| Redis de la plataforma (`redis: [{ name: cache }]`) | Creado en 20 s; al cambiar de nodo volvió en 19 s con la clave escrita |
| `destroy` con discos, sin decir qué hacer con ellos | Se negó y listó los 3 discos del clúster por su nombre, con su costo |
| `destroy --delete-volumes` | 27 recursos y 3 discos en 22 s; la cuenta quedó sin servidores, ISOs, firewalls ni discos |
| `destroy` sin discos | 21 recursos en 37 s, y 32 en 43 s con el cuarto nodo |
| `check` con la llave limitada | `ok`: puede leer las instancias |

Lo que encontró la prueba, ya arreglado:

- **La ISO desaparecía a los 30 s** y `apply` se quedaba esperándola sin fin (más de 8 minutos): Vultr no sigue la redirección de la fábrica. Ahora `plan` la resuelve.
- **Los nodos quedaban en Talos v1.14.0** con el catálogo en v1.14.7: al instalar desde la ISO se usaba el instalador por defecto. Ahora se instala el de la versión del spec.
- **`check` daba por inválida una llave limitada**, porque no puede leer la cuenta.
- **El balanceador no respondía.** El firewall permitía la dirección pública del balanceador, y Vultr llega a los nodos desde otra: la regla ahora nombra al balanceador como origen, que es como Vultr lo pide. De paso se ignoran dos respuestas de Vultr que hacían cambiar cada `plan`.
- **Ningún disco se creaba** con una llave que sí podía crear discos: el controlador lista antes los sistemas de archivos (VFS) y Vultr respondía 403. Ahora `requirements` pide `VFS: list, read` y `check` lo comprueba.

La llave del controlador de discos fue otra llave del mismo usuario del despliegue, no la de un usuario aparte como pide `requirements`; las direcciones de los 3 nodos se añadieron a mano en *Access Control* después del `apply`, que las lista.

La primera parte de la prueba se hizo desde una conexión que sale por dos direcciones, con solo una permitida en Vultr: una de cada cuatro conexiones era rechazada. Con las llamadas en paralelo de OpenTofu, casi todo `plan` fallaba; hubo que ejecutarlo en serie (`TF_CLI_ARGS_plan=-parallelism=1`, y lo mismo para `apply` y `destroy`) y repetir los que salían por la dirección rechazada. Con todas las direcciones permitidas no hace falta.

También está probado como **suplente de un clúster de DigitalOcean**, con PostgreSQL en sincronía y `failover` ([standby.md](standby.md#prueba-entre-dos-nubes)).

También probados, en esa prueba del suplente: un **balanceador** delante de un grupo (creado en 1 min 20 s), una **app** con su dominio y certificado, Vultr como **principal** tras un `failover` con una base propia de 2 instancias, y un `plan` sin cambios después de todo ello.

También probados el 7 de diciembre: **MySQL** como copia en sincronía de uno en DigitalOcean, su `failover`, los avisos del testigo y un clúster desplegado con los usuarios de `vultr_setup` ([standby.md](standby.md#con-mysql-y-los-avisos-del-testigo)).

**Autoescalado:** probado el 2026-12-07 de 2 a 3 nodos y de vuelta, con las llaves de `vultr_setup` ([tokens.md](tokens.md#en-un-clúster-real-el-mismo-día)). El autoscaler necesita leer la ISO y el firewall y actualizar el firewall, además de las instancias.

**La ISO de Talos se desconecta** una vez instalado Talos: Vultr arranca el servidor desde la ISO con la que se creó, y si siguiera conectada, cualquier reinicio que pase por el firmware (un cambio de tamaño, un reinicio, el mantenimiento de Vultr) volvería a arrancarla y Talos se detendría sin volver. `apply` y el autoscaler la desconectan (Vultr reinicia cada servidor desde su disco, cerca de un minuto). En un clúster creado antes del 2026-12-07, el siguiente `apply` lo hace. Probado con un `rollout` del plano de control de `medium` a `large` ([tokens.md](tokens.md#con-infisical-balanceador-y-rollout-clúster-vlb-el-mismo-día)).

También el 7 de diciembre, en `ewr`, con los usuarios de `vultr_setup`: **MySQL creado en Vultr** con `platform` (5 filas), una copia con `mysql-backup` en 14 s, y `mysql-restore` a otra base en 50 s con las 5 filas de la copia; y el **vigía de nodos apagados** ([volumenes.md](volumenes.md#vigía-de-nodos-apagados)).

Esa prueba encontró que **un clúster nuevo no arrancaba**: `apply` desconectaba la ISO de Talos nada más instalar, Vultr reiniciaba los servidores de golpe y los binarios de etcd y kubelet quedaban corruptos en el disco (`exec format error`). Ya estaba corregido cuando se repitió: la ISO se desconecta solo de un nodo que ya se unió al clúster. En la repetición `apply` avisó de que ningún nodo se había unido todavía y dejó las ISO conectadas, como dice que hará.

### Alta disponibilidad, discos HDD y `rollout`

El 7 de diciembre de 2026, en `mia` (Miami): 3 nodos de control detrás del balanceador del API, 2 nodos de trabajo `small` y un Redis con un disco de 40 GiB. Con los usuarios de `vultr_setup`.

| Paso | Resultado |
|---|---|
| `vultr_setup` con un usuario que ya existía, sin permiso para balanceadores | El plan dijo "its policy gains load balancers" y lo añadió; el `apply` creó el balanceador |
| `plan` y `apply` | 10 min; los 5 nodos en `Ready`; el kubeconfig apunta al balanceador |
| Redis con disco en una región sin NVMe | Disco de 40 GiB (HDD) creado y conectado en 19 s; escribió y leyó |
| Apagar un nodo de control (`halt`) | El API respondió por el balanceador en 18 de 24 comprobaciones durante 163 s |
| Encender ese nodo | No volvió: arrancó el instalador de la ISO. Con la ISO desconectada a mano, `Ready` a los 8 s |
| `apply` otra vez, para que desconecte las ISO | Desconectó las 4 restantes **a la vez**; el API falló en 5 de 60 comprobaciones y ese `apply` terminó con error al instalar la plataforma. El clúster se recuperó solo |
| `rollout` de `small` a `medium` con el Redis de una réplica | Se negó hasta dar `--allow-disruption`, como debe |
| `rollout --allow-disruption` | 16 min 27 s: nodo temporal, cada nodo vaciado, redimensionado en su sitio y de vuelta, nodo temporal borrado. Redis conservó su dato |
| `destroy --delete-volumes` | 39 recursos y 1 disco; la cuenta quedó sin servidores, discos, ISO, firewalls ni balanceadores |

Lo que encontró, **sin arreglar todavía** (está en `TODO.md`):

- **Un apagado brusco puede dejar una imagen corrupta en el disco del nodo**, y Kubernetes la sigue usando. La misma imagen (`csi-attacher`) funcionaba en tres nodos y daba fallo de segmento (código 139) en el nodo de control apagado con `halt` dos minutos después de descargarla; en otro nodo de control falló igual tras el reinicio de la ISO, sin confirmar la causa. Con los ayudantes del controlador de discos caídos, ningún disco se conecta ni se suelta: el primer `rollout` se detuvo antes de tocar una máquina ("these disks are still attached") y el Redis quedó en `ContainerCreating`. Se resolvió a mano: `kubectl cordon` de los dos nodos y borrar el pod `csi-vultr-controller-0` para que arrancara en el tercero.
- **Un nodo detenido en el instalador no se rescata con `apply`**: la ISO solo se desconecta de un nodo que ya se unió, y ese no se une. Hay que desconectarla en el panel de Vultr (*Settings → Custom ISO → Remove ISO*).
- **Las ISO se desconectan de todos los nodos a la vez**, con un reinicio de cada uno: en un clúster con datos es un corte breve de todo.
- **Vultr limita cuántos usuarios se crean en un periodo** ([tokens.md](tokens.md#que-stardust-cree-los-usuarios-de-vultr)): la prueba reutilizó los usuarios de un clúster ya destruido.
- Después del `rollout`, `plan` propone actualizar la configuración de Talos de los 5 nodos, sin crear ni borrar nada. No era el `rollout`: pasaba en todo clúster con balanceador, ya justo después del primer `apply`. Vultr devuelve los servidores del balanceador ordenados por su id y stardust los daba en el orden de los nodos, así que cada `plan` veía un cambio en el balanceador; y como su dirección queda desconocida durante ese cambio, también en la configuración de Talos de cada nodo. Arreglado el 8 de diciembre de 2026: stardust los da ordenados. Comprobado en `ewr` con 3 nodos de control, 1 de trabajo y el balanceador del API: el `plan` justo tras el `apply` proponía esos 5 cambios; con el arreglo, ninguno, sin aplicar nada. No se repitió el `rollout` con el arreglo.

No se comprobó desde otra dirección que el balanceador del API rechace a quien no está en `adminCidrs`.

### Imágenes tras un apagado brusco: una protección, sin demostrar

containerd descomprime una imagen sin forzar su escritura al disco. Para que un corte de energía poco después de una descarga no deje la imagen con archivos vacíos, todos los nodos (en cualquier nube) llevan ahora en su configuración de Talos la opción de containerd `image_pull_with_sync_fs`, que sincroniza el disco al terminar cada descarga. Y un cambio de configuración que pida reinicio queda en espera hasta el siguiente reinicio del nodo (`staged_if_needing_reboot`), en vez de reiniciar los nodos durante un `apply`.

Probado el 7 de diciembre de 2026 en `ewr`, con un nodo de control y uno de trabajo:

| Paso | Resultado |
|---|---|
| `apply` del cambio en un clúster que ya corría | 15 s, sin reiniciar ningún nodo; la opción quedó en la configuración de containerd del nodo (`cri.toml`) |
| Con la opción: 4 imágenes descargadas y la máquina apagada (`halt`) 35 s después | Las 4 funcionaron al volver |
| Con la opción: 4 imágenes mayores (Python, Node, Go, PostgreSQL) y `halt` 3 s después de la última | Las 4 funcionaron al volver |
| **Sin la opción**, mismo nodo: otras 4 imágenes y `halt` 3 s después | **Las 4 también funcionaron** |

Repetido el mismo día en `mia`, donde apareció una de las corrupciones, con dos clústeres a la vez: uno con la opción y otro sin ella.

| Paso, en los dos clústeres | Con la opción | Sin la opción |
|---|---|---|
| 4 imágenes y `halt` entre 16 y 53 s después | 4 de 4 bien | 4 de 4 bien |
| 4 imágenes mayores y `halt` 2 s después de la última | 4 de 4 bien | 4 de 4 bien |
| 8 imágenes en el nodo de control y su ISO desconectada 9 s después | 7 de 7 bien | 7 de 7 bien |
| El servidor reiniciado (`reboot`) a los 5 s de empezar 4 descargas | 3 de 3 bien | 3 de 3 bien |

En las dos últimas filas una imagen no cuenta, igual en los dos clústeres: un error de comillas en el comando de Python, y una etiqueta de Java que no existe.

Es decir: **en 4 intentos y 2 regiones la corrupción no se reprodujo, ni con la opción ni sin ella, así que no está demostrado que la opción la evite ni cuál es la causa.** Lo visto en los dos incidentes (`exec format error` en etcd y kubelet tras desconectar la ISO recién instalado un clúster; código 139 en `csi-attacher` en dos nodos de control de `mia`) sigue sin explicación. Tampoco se comprobó si la opción estaba activa en las dos primeras rondas de `ewr`: el archivo suelto no se ve desde un pod, y la configuración combinada, donde sí aparece, se miró después. La opción queda como protección razonable y barata.

### La ISO, de un servidor a la vez

Probado el 8 de diciembre de 2026 en `ewr`, con 1 nodo de control y 2 de trabajo, mirando los nodos cada 10 s.

| Paso | Resultado |
|---|---|
| Primer `apply` de un clúster nuevo | 7 min 37 s (antes, 9 min 9 s); desconectó las 3 ISO de una en una y los 3 nodos volvieron `Ready` desde su disco |
| Nodos caídos a la vez durante la desconexión | Uno, salvo una lectura en la que se vio el nodo de control y un nodo de trabajo: con un solo nodo de control, mientras este reinicia nadie actualiza el estado de los demás. No se comprobó que el de trabajo estuviera de verdad caído |
| Un nodo de trabajo devuelto al instalador (ISO conectada de nuevo y reiniciado) | `apply` no lo tocó mientras llevaba menos de 10 minutos en el clúster, y en cuanto los cumplió le quitó la ISO y volvió `Ready`, sin tocar el panel de Vultr |
| `apply` y `plan` después | `apply` sin nada que hacer en 5 s; `plan` sin cambios |
| `destroy` | 27 recursos; la cuenta quedó sin servidores, ISOs, firewalls ni discos |

La prueba encontró dos fallos, ya corregidos: el primer `apply` leía los nodos antes de escribir el archivo de acceso al clúster, así que ninguno contaba como unido y dejaba todas las ISO puestas tras esperar 5 minutos; y el último nodo tardaba unos 4 minutos de más en contar como de vuelta.

No probado: un clúster de 3 nodos de control, y la desconexión que hace el autoscaler (el mismo código, desde el agente 0.1.21) con un nodo nuevo.

**Sin probar todavía:** la copia diaria programada de una base creada en Vultr (se probó la copia pedida a mano), el `rollout` de los nodos de control, que el balanceador del API rechace otras direcciones, y las regiones `sao`, `scl`, `mex`, `fra` y `ams`.
