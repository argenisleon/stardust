# Primer despliegue en Hetzner

Esta guía levanta el clúster de [`examples/hetzner-small.yaml`](../../examples/hetzner-small.yaml) (1 plano de control y 2 nodos, unos 25 EUR al mes, que Hetzner cobra por hora), lo escala sin salir de línea y lo borra. Se hace desde su computadora: stardust necesita llegar a los nodos por los puertos 50000 (Talos) y 6443 (Kubernetes).

Es la primera prueba real de stardust. Si algo falla, guarde la salida completa del comando.

## 1. Preparar

Instale:

- Bun 1.4.6 canary o superior (`bun upgrade --canary`)
- [OpenTofu](https://opentofu.org/docs/intro/install/) 1.8 o superior
- [kubectl](https://kubernetes.io/docs/tasks/tools/)
- [hcloud-upload-image](https://github.com/apricote/hcloud-upload-image) (v1.5.0 o superior)

En Hetzner Cloud, cree un **proyecto vacío solo para pruebas** y, dentro de él, un token de API con permiso de lectura y escritura (Security → API tokens).

```bash
git clone https://github.com/argenisleon/stardust && cd stardust
bun install
export HCLOUD_TOKEN=...   # el token del proyecto de pruebas
```

## 2. Subir la imagen de Talos

Hetzner no importa imágenes desde una URL, así que la imagen de Talos se sube una vez como snapshot con la etiqueta `os=talos`. La herramienta crea un servidor temporal, escribe la imagen y lo borra (tarda unos minutos):

```bash
hcloud-upload-image upload \
  --image-url "https://factory.talos.dev/image/376567988ad370138ad8b2698212367b8edcb69b5fd68c80be1f2ec7d603b4ba/v1.14.7/hcloud-amd64.raw.xz" \
  --architecture x86 \
  --compression xz \
  --labels os=talos
```

La versión de la URL (`v1.14.7`) debe coincidir con la de stardust (`CATALOG.talosVersion` en `src/catalog.ts`, o `talosVersion` en la especificación).

## 3. Escribir la especificación

```bash
cp examples/hetzner-small.yaml stardust.yaml
curl -s https://ifconfig.me    # su IP pública
```

En `stardust.yaml`, ponga esa IP en `adminCidrs` (por ejemplo `["198.51.100.23/32"]`). Solo esa IP podrá administrar el clúster.

```bash
bun run cli -- validate stardust.yaml
bun run cli -- diagram  stardust.yaml
bun run cli -- cost     stardust.yaml
```

## 4. Desplegar

```bash
bun run cli -- plan stardust.yaml
```

Revise la lista de recursos y copie el `planId`. Después:

```bash
bun run cli -- apply stardust.yaml --plan-id <planId>
```

Tarda entre 5 y 10 minutos: crea los servidores, aplica la configuración de Talos, inicia el clúster e instala metrics-server.

## 5. Comprobar

```bash
cd .stardust/demo
tofu output -raw kubeconfig > kubeconfig && chmod 600 kubeconfig
export KUBECONFIG=$PWD/kubeconfig
kubectl get nodes -o wide      # 3 nodos en Ready
kubectl top nodes              # metrics-server responde (puede tardar 1–2 minutos)
cd ../..
```

## 6. Escalar sin salir de línea

Despliegue una aplicación de prueba con 2 réplicas y déjela respondiendo:

```bash
kubectl create deployment hello --image=nginx --replicas=2
kubectl expose deployment hello --port=80 --type=NodePort
kubectl get pods -o wide
```

Escale el grupo `web` de `small` a `medium`:

```bash
bun run cli -- scale   stardust.yaml --pool web --size medium --write
bun run cli -- rollout stardust.yaml                                   # revise los pasos y copie el id
bun run cli -- rollout stardust.yaml --run --rollout-id <id>
```

En otra terminal, mientras corre:

```bash
kubectl get nodes -w
```

Al terminar, los dos nodos de `web` deben ser `cx33` y `hello` no debe haber dejado de tener al menos un pod listo.

## 7. Borrar todo

```bash
bun run cli -- destroy stardust.yaml --yes
```

Borre también el snapshot de Talos en la consola de Hetzner si no lo va a reutilizar (cuesta céntimos al mes) y revise que el proyecto quedó vacío.

## Qué reportar

- Si cada paso funcionó y cuánto tardó.
- La salida completa de cualquier error.
- En el paso 6: si algún pod de `hello` quedó fuera, y si Hetzner redimensionó los servidores o los recreó (stardust se detiene si los fuera a recrear).
