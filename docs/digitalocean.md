# Primer despliegue en DigitalOcean

Esta guía levanta el clúster de [`examples/digitalocean-small.yaml`](../examples/digitalocean-small.yaml): 1 nodo de plano de control y 2 de trabajo, sin balanceador. Cuesta unos 72 USD al mes, que DigitalOcean cobra por hora (unos 0,10 USD por hora), así que una prueba de una tarde sale en céntimos si lo borra al terminar.

Se hace desde su computadora: stardust necesita llegar a los nodos por los puertos 50000 (Talos) y 6443 (Kubernetes).

> **Probada completa en una cuenta real el 2 de diciembre de 2026.** Los resultados y lo que falta por probar están al final. Si algo falla, guarde la salida completa del comando.

## 1. Preparar

Instale:

- Bun 1.4.6 canary o superior (`bun upgrade --canary`)
- [OpenTofu](https://opentofu.org/docs/intro/install/) 1.8 o superior
- [kubectl](https://kubernetes.io/docs/tasks/tools/)

En DigitalOcean:

1. Cree un **proyecto o equipo solo para pruebas**, para que sea fácil ver y borrar lo que stardust cree.
2. Cree un token de API (API → Tokens → Generate New Token) con *Custom Scopes* y los permisos de [`tokens.md`](tokens.md#digitalocean); `bun run cli -- requirements` da la lista exacta para su spec. Con menos permisos, `apply` falla con un error 403.
3. No hace falta subir una llave SSH: DigitalOcean la pide para crear máquinas desde una imagen propia, aunque Talos no usa SSH, y sin `providers.digitalocean.sshKeys` el clúster crea una propia que nadie usa (el token necesita entonces `ssh_key: create, read, delete`). Si prefiere usar una de su cuenta, ponga su huella en `sshKeys`.

```bash
git clone https://github.com/argenisleon/stardust && cd stardust
git checkout ccr-363c524a-4lltyw
bun install
export DIGITALOCEAN_TOKEN=...   # el token de pruebas
```

## 2. Escribir la especificación

```bash
cp examples/digitalocean-small.yaml stardust.yaml
curl -s https://ifconfig.me    # su IP pública
```

En `stardust.yaml`:

- En `adminCidrs`, ponga su IP pública, por ejemplo `["198.51.100.23/32"]`. Solo esa IP podrá administrar el clúster.
  Compruebe antes que su IP no cambia: ejecute el `curl` de arriba varias veces. Si su red sale por varias IP, parte de las conexiones se rechazarán. Evite `0.0.0.0/0`: la API de Talos no pide autenticación hasta que cada nodo recibe su configuración.
- `providers.digitalocean.sshKeys` es opcional: quítelo para que el clúster cree su propia llave, o ponga la huella de una de su cuenta.

```bash
bun run cli -- validate stardust.yaml
bun run cli -- diagram  stardust.yaml
bun run cli -- cost     stardust.yaml
```

## 3. Desplegar

```bash
bun run cli -- plan stardust.yaml
```

Revise la lista de recursos y copie el `planId`. Después:

```bash
bun run cli -- apply stardust.yaml --plan-id <planId>
```

No hay que subir la imagen de Talos a mano: stardust la registra en su cuenta desde la fábrica de imágenes de Talos. Ese paso tardó entre 1 y 2,5 minutos en las pruebas; el despliegue completo, unos 3.

## 4. Comprobar

```bash
export KUBECONFIG=$PWD/.stardust/demo-do/kubeconfig
kubectl get nodes -o wide      # 3 nodos en Ready
kubectl top nodes              # metrics-server responde (puede tardar 1–2 minutos)
```

## 5. Escalar sin salir de línea

Despliegue una aplicación de prueba con 2 réplicas:

```bash
kubectl create deployment hello --image=nginx --replicas=2
kubectl get pods -o wide
```

**Horizontal** (de 2 a 3 nodos):

```bash
bun run cli -- scale   stardust.yaml --pool web --count 3 --write
bun run cli -- rollout stardust.yaml                                   # revise los pasos y copie el id
bun run cli -- rollout stardust.yaml --run --rollout-id <id>
```

**Vertical** (de `small` a `medium`):

```bash
bun run cli -- scale   stardust.yaml --pool web --size medium --write
bun run cli -- rollout stardust.yaml
bun run cli -- rollout stardust.yaml --run --rollout-id <id>
```

En otra terminal, mientras corre, `kubectl get nodes -w` muestra los nodos entrando y saliendo. Al terminar, `hello` no debe haber dejado de tener al menos un pod listo.

## 6. Borrar todo

```bash
bun run cli -- destroy stardust.yaml --yes
```

Después revise en el panel de DigitalOcean que no queden máquinas (*droplets*), imágenes propias (Images → Custom Images), firewalls ni etiquetas `stardust-demo-do`.

Desde Claude Code, el skill `stardust-deploy` lo hace con las herramientas MCP `destroy_plan` (muestra qué se borra, discos incluidos, y da un identificador) y `destroy` (borra solo con ese identificador y con su respuesta sobre los discos). Probado el 2026-12-06 con un clúster con balanceador: `destroy_plan` listó lo que se iba a borrar y `destroy` borró los 13 recursos sin dejar nada en la cuenta.

## Si algo falla a medias

Las máquinas ya creadas se siguen cobrando. `destroy` borra lo que el estado conozca; lo que quede, bórrelo en el panel.

Si las máquinas desaparecen fuera de stardust (borradas en el panel, una región perdida), el estado que guardaba el clúster ya no se puede leer: `plan`, `apply` y `destroy` fallan. `restore-state` (o, desde Claude Code, `restore_state_plan` y `restore_state`) lo recupera de la copia en disco que deja cada `apply` y `rollout`, y después `destroy` borra lo que quedó. Probado el 2026-12-06 por el MCP: con las dos máquinas de `mcpstate-do` borradas desde la API de DigitalOcean, `restore_state_plan` dijo la edad de la copia y que el clúster no respondía; tras `restore_state`, `destroy` con `volumes: keep` borró los firewalls, la imagen y la etiqueta que quedaban. La prueba encontró que `destroy` se colgaba buscando el controlador de volúmenes en un clúster que ya no existe (`kubectl get csidriver` consulta antes la API sin límite de tiempo); ahora usa una petición directa con límite.

Con un grupo con `autoscale`, el autoscaler del clúster escribe el estado cada vez que agrega o quita un nodo, y OpenTofu rechaza un plan hecho antes ("Saved plan is stale"). `apply` entonces pausa el autoscaler y planifica de nuevo: si salen los mismos cambios que se revisaron, los aplica; si no, pide un plan nuevo. Probado el 2026-12-06: un plan sin cambios hecho antes de que el autoscaler agregara `web-2` se aplicó con "planned again with the same changes", y `web-2` siguió en el clúster.

## Lo que ya está comprobado en una cuenta real

Con Talos 1.14.7, Kubernetes 1.37.0 y la región `nyc3`:

| Paso | Resultado | Tiempo |
|---|---|---|
| Imagen de Talos | DigitalOcean la importa desde la fábrica de imágenes | 1–2,5 min |
| Despliegue | 14 recursos, 3 nodos en `Ready` | 1 min 50 s, más el arranque |
| Red | `kubectl top nodes`, tráfico entre pods de distintos nodos, servicio y DNS | – |
| Horizontal (2 → 3) | `hello` siempre con 2 pods listos | 1 min 5 s |
| Vertical (`small` → `medium`) | DigitalOcean redimensiona sin recrear; `hello` nunca bajó de 1 pod listo. Se hizo antes de que stardust conservara el disco (`resize_disk = false`): el disco creció y esos nodos ya no podrían volver a `small` | 5 min 37 s |
| `destroy` | 16 de 16 recursos | 28 s |

La prueba se hizo con `adminCidrs: ["0.0.0.0/0"]` porque la red de salida alternaba entre dos IP.

### Cambio de tamaño de ida y vuelta

El 4 de diciembre de 2026, con [`examples/digitalocean-small.yaml`](../examples/digitalocean-small.yaml) (1 nodo de control y 2 de trabajo, `nyc3`):

| Paso | Resultado | Tiempo |
|---|---|---|
| Añadir `resize_disk = false` a un clúster creado sin él | Solo cambios en sitio; ningún nodo se recrea ni se reinicia (mismo `bootID`) | < 1 min |
| `rollout` del grupo `web`, `small` → `medium` | `s-4vcpu-8gb`, Kubernetes ve 4 CPU y 8 GB; el disco se queda en 80 GB | 4 min 14 s |
| `rollout` del grupo `web`, `medium` → `small` | DigitalOcean lo acepta; `s-2vcpu-4gb`, 2 CPU y 4 GB | 4 min 14 s |
| `destroy` | 14 de 14 recursos | 28 s |

`plan` avisa de que redimensiona máquinas aunque el único cambio sea `resize_disk`; se puede ignorar en ese caso.

### Alta disponibilidad

Con [`examples/digitalocean-ha.yaml`](../examples/digitalocean-ha.yaml) (3 nodos de control, 2 de trabajo y 2 balanceadores), una app nginx con 3 réplicas detrás del balanceador y 20 clientes a la vez, cada petición en una conexión nueva:

| Paso | Peticiones a la app | Comprobaciones de la API | Tiempo |
|---|---|---|---|
| Despliegue | – | – | 4 min 58 s |
| Horizontal (2 → 3) | 13 545, sin fallos | 128, sin fallos | 1 min 4 s |
| Vertical (`small` → `medium`) | 81 065, sin fallos | 770, sin fallos | 12 min 43 s |
| Plano de control (`small` → `medium`) | 67 337, sin fallos | 638, sin fallos | 10 min 21 s |
| `destroy` | – | – | 28 s (22 de 22) |

- `rollout` saca cada nodo del balanceador antes de reiniciarlo o borrarlo. Una prueba anterior sin ese paso, con peticiones de una en una, perdió 16 de 929 en el vertical y 19 de 362 comprobaciones de la API en el plano de control.
- Las esperas del balanceador hacen que el vertical tarde más del doble que sin ellas (5 min 22 s).
- Tras cada reinicio de un nodo de control, etcd tardó entre 12 y 22 s más que `Ready` en responder. `rollout` espera a etcd antes de tocar el siguiente.
- El balanceador de la API solo admite `adminCidrs` y los nodos: desde otra IP no respondió.
- El estado pasó al clúster al terminar `apply`.

Durante un `rollout` del plano de control, su equipo debe llegar al puerto 6443 de cada nodo de control, no solo al balanceador. Si su red sale por varias IP, ejecute stardust desde una máquina con IP propia.

**Una red con dos salidas a internet** (dos proveedores, o un router que reparte entre ellas) cambia de IP pública de una conexión a otra. Con una sola de ellas en `adminCidrs`, parte de las conexiones a la API se cortan por tiempo (`dial tcp …:6443: … did not properly respond`), y OpenTofu puede fallar a mitad de un `apply` al leer el estado. Ponga todas en `adminCidrs`; compruebe cuáles son pidiendo varias veces `curl https://api.ipify.org`. Encontrado el 2026-12-06: la red salía por dos IP, y con las dos en la lista las 8 de 8 conexiones respondieron.

Si un `rollout` se corta, un nodo puede quedar vaciado y fuera del balanceador; revise los nodos con `kubectl get nodes` antes de repetirlo.

### Autoescalado

Con [`examples/digitalocean-autoscale.yaml`](../examples/digitalocean-autoscale.yaml) (1 nodo de control y un grupo de 2 a 4 nodos tras un balanceador), la imagen `stardust-agent:0.1.0` y 20 clientes a la vez:

| Paso | Resultado | Tiempo |
|---|---|---|
| Despliegue | 15 recursos | 4 min 8 s |
| Subida (2 → 4) | Al crear pods que no cabían | 62 s hasta los 4 nodos en `Ready` |
| Bajada (4 → 2) | Al quitar esos pods | 12 min 26 s, unos 10 de espera de Cluster Autoscaler |
| Peticiones a la app | 93 533 en unos 16 min, sin fallos | – |
| `destroy` | 15 de 15 | 29 s |

- El primer intento no arrancó: la sonda del agente llamaba a la IP del pod y el agente solo escucha en `127.0.0.1`. Se corrigió y se reinstaló en el mismo clúster.
- Los dos nodos retirados no tenían pods de la app, aunque el balanceador les mandaba tráfico.
- En esta prueba el agente se paró a mano antes de `destroy`. Ahora `destroy` lo para solo y espera a que termine; eso aún no se ha probado en real.

## Lo que falta por probar

- **Autoescalado:** reducir nodos que ejecutan pods de la app, y un `apply` del agente que falle a medias.
- **Conexiones largas.** Las que duren más de 30 s podrían cortarse al sacar un nodo del balanceador.

## Qué reportar

- Si cada paso funcionó y cuánto tardó.
- La salida completa de cualquier error.
- En el paso 5: si algún pod de `hello` quedó fuera de servicio.
