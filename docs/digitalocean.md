# Primer despliegue en DigitalOcean

Esta guía levanta el clúster de [`examples/digitalocean-small.yaml`](../examples/digitalocean-small.yaml): 1 nodo de plano de control y 2 de trabajo, sin balanceador. Cuesta unos 72 USD al mes, que DigitalOcean cobra por hora (unos 0,10 USD por hora), así que una prueba de una tarde sale en céntimos si lo borra al terminar.

Se hace desde su computadora: stardust necesita llegar a los nodos por los puertos 50000 (Talos) y 6443 (Kubernetes).

> **Probada completa en una cuenta real el 2 de diciembre de 2026.** Los resultados y lo que falta por probar están al final. Si algo falla, guarde la salida completa del comando.

## 1. Preparar

Instale:

- Node.js 20 o superior
- [OpenTofu](https://opentofu.org/docs/intro/install/) 1.8 o superior
- [kubectl](https://kubernetes.io/docs/tasks/tools/)

En DigitalOcean:

1. Cree un **proyecto o equipo solo para pruebas**, para que sea fácil ver y borrar lo que stardust cree.
2. Cree un token de API (API → Tokens → Generate New Token) con *Full Access*, o con permisos a medida que incluyan todo sobre `droplet`, `image`, `firewall`, `tag` y `load_balancer`, y lectura de `ssh_key`, `regions` y `sizes`. Con menos permisos, `apply` falla con un error 403.
3. Tenga una llave SSH cargada en la cuenta (Settings → Security → SSH Keys). Talos no usa SSH, pero DigitalOcean la exige para crear máquinas desde una imagen propia. Copie su huella (*fingerprint*).

```bash
git clone https://github.com/argenisleon/stardust && cd stardust
git checkout ccr-363c524a-4lltyw
npm install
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
- En `providers.digitalocean.sshKeys`, ponga la huella de su llave SSH.

```bash
npm run cli -- validate stardust.yaml
npm run cli -- diagram  stardust.yaml
npm run cli -- cost     stardust.yaml
```

## 3. Desplegar

```bash
npm run cli -- plan stardust.yaml
```

Revise la lista de recursos y copie el `planId`. Después:

```bash
npm run cli -- apply stardust.yaml --plan-id <planId>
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
npm run cli -- scale   stardust.yaml --pool web --count 3 --write
npm run cli -- rollout stardust.yaml                                   # revise los pasos y copie el id
npm run cli -- rollout stardust.yaml --run --rollout-id <id>
```

**Vertical** (de `small` a `medium`):

```bash
npm run cli -- scale   stardust.yaml --pool web --size medium --write
npm run cli -- rollout stardust.yaml
npm run cli -- rollout stardust.yaml --run --rollout-id <id>
```

En otra terminal, mientras corre, `kubectl get nodes -w` muestra los nodos entrando y saliendo. Al terminar, `hello` no debe haber dejado de tener al menos un pod listo.

## 6. Borrar todo

```bash
npm run cli -- destroy stardust.yaml --yes
```

Después revise en el panel de DigitalOcean que no queden máquinas (*droplets*), imágenes propias (Images → Custom Images), firewalls ni etiquetas `stardust-demo-do`.

## Si algo falla a medias

Las máquinas ya creadas se siguen cobrando. `destroy` borra lo que el estado conozca; lo que quede, bórrelo en el panel.

## Lo que ya está comprobado en una cuenta real

Con Talos 1.14.7, Kubernetes 1.37.0 y la región `nyc3`:

| Paso | Resultado | Tiempo |
|---|---|---|
| Imagen de Talos | DigitalOcean la importa desde la fábrica de imágenes | 1–2,5 min |
| Despliegue | 14 recursos, 3 nodos en `Ready` | 1 min 50 s, más el arranque |
| Red | `kubectl top nodes`, tráfico entre pods de distintos nodos, servicio y DNS | – |
| Horizontal (2 → 3) | `hello` siempre con 2 pods listos | 1 min 5 s |
| Vertical (`small` → `medium`) | DigitalOcean redimensiona sin recrear; `hello` nunca bajó de 1 pod listo | 5 min 37 s |
| `destroy` | 16 de 16 recursos | 28 s |

La prueba se hizo con `adminCidrs: ["0.0.0.0/0"]` porque la red de salida alternaba entre dos IP.

### Alta disponibilidad

Con [`examples/digitalocean-ha.yaml`](../examples/digitalocean-ha.yaml) (3 nodos de control, 2 de trabajo y 2 balanceadores), una app nginx con 3 réplicas detrás del balanceador y peticiones HTTP seguidas, de una en una:

| Paso | Peticiones a la app | Comprobaciones de la API | Tiempo |
|---|---|---|---|
| Despliegue | – | – | 5 min 52 s |
| Horizontal (2 → 3) | 337 de 337 bien | 70 de 70 bien | 1 min 12 s |
| Vertical (`small` → `medium`) | 16 de 929 fallidas | 290 de 290 bien | 5 min 22 s |
| Plano de control (`small` → `medium`) | 1735 de 1735 bien | 19 de 362 fallidas | 6 min 41 s |
| `destroy` | – | – | 30 s (22 de 22) |

- Los fallos coinciden con el reinicio o el borrado de un nodo que el balanceador aún tenía como destino. Cada uno agotó 5 s de espera: unos 80 s en total en el vertical.
- Tras cada reinicio de un nodo de control, etcd tardó unos 22 s más que `Ready` en responder. `rollout` espera a etcd antes de tocar el siguiente.
- El balanceador de la API solo admite `adminCidrs` y los nodos: desde otra IP no respondió.
- El estado pasó al clúster al terminar `apply`.

Durante un `rollout` del plano de control, su equipo debe llegar al puerto 6443 de cada nodo de control, no solo al balanceador.

## Lo que falta por probar

- **Reinicios sin perder peticiones.** Sacar cada nodo del balanceador antes de reiniciarlo.
- **Autoescalado** de nodos.
- **Carga concurrente.** Las peticiones fueron de una en una.

## Qué reportar

- Si cada paso funcionó y cuánto tardó.
- La salida completa de cualquier error.
- En el paso 5: si algún pod de `hello` quedó fuera de servicio.
