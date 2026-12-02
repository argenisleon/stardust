# Primer despliegue en DigitalOcean

Esta guía levanta el clúster de [`examples/digitalocean-small.yaml`](../examples/digitalocean-small.yaml): 1 nodo de plano de control y 2 de trabajo, sin balanceador. Cuesta unos 72 USD al mes, que DigitalOcean cobra por hora (unos 0,10 USD por hora), así que una prueba de una tarde sale en céntimos si lo borra al terminar.

Se hace desde su computadora: stardust necesita llegar a los nodos por los puertos 50000 (Talos) y 6443 (Kubernetes).

> **Es la primera prueba real de stardust.** La configuración pasa la validación de OpenTofu, pero nunca se ha desplegado. Si algo falla, guarde la salida completa del comando. Lo más incierto está al final.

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

No hay que subir la imagen de Talos a mano: stardust la registra en su cuenta desde la fábrica de imágenes de Talos. Ese paso puede tardar varios minutos; el despliegue completo, entre 10 y 20.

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

- **`plan`.** Calcula los 14 recursos del ejemplo contra la API de DigitalOcean.
- **Registro de la imagen de Talos.** DigitalOcean la importa directamente desde la fábrica de imágenes de Talos; tardó 2 minutos y 19 segundos y quedó disponible en `nyc3`.

## Lo más incierto

- **Arranque de Talos.** Los nodos deben arrancar en modo de mantenimiento y aceptar la configuración por el puerto 50000.
- **Malla WireGuard.** Los nodos se comunican por IP pública cifrada (KubeSpan); es la primera vez que se prueba.
- **Cambio de tamaño.** Falta confirmar que DigitalOcean redimensiona la máquina sin recrearla. Si la fuera a recrear, `rollout` se detiene antes de aplicar.

## Qué reportar

- Si cada paso funcionó y cuánto tardó.
- La salida completa de cualquier error.
- En el paso 5: si algún pod de `hello` quedó fuera de servicio.
