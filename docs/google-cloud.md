# Google Cloud

Stardust usa Google Cloud como máquinas planas: instancias de Compute Engine, reglas de firewall, direcciones IP y un balanceador. No usa GKE ni grupos de instancias gestionados.

> **Sin probar en real.** La configuración generada pasa `tofu validate` contra el proveedor de Google, pero nunca se ha desplegado. Los puntos más inciertos están al final.

## En qué se diferencia de Hetzner, Vultr y DigitalOcean

- **Red privada.** En Google la IP pública no está en la máquina, sino traducida por la nube. Por eso los nodos se hablan por la red privada de Google, sin WireGuard, y la IP pública queda para administrar el clúster.
- **IP reservadas.** Cada nodo tiene una dirección reservada, para que no cambie cuando un cambio de tamaño apaga y enciende la máquina.
- **Balanceador en el puerto 443.** El balanceador de Google que funciona con Talos (proxy TCP) no acepta el puerto 6443, así que la API de Kubernetes de un clúster con 3 nodos de plano de control se publica en el 443.
- **Acceso a la API.** Con 3 nodos de plano de control, el balanceador publica la API en internet sin aplicar `adminCidrs`; solo la protegen sus credenciales. `validate` lo avisa.
- **Costo.** Además de la máquina se cobran aparte, por nodo, la IP pública y el disco. `cost` los incluye.

| Tamaño | Tipo | USD/mes aprox. (us-central1) |
|---|---|---|
| `small` (2 vCPU / 4 GB) | `e2-custom-2-4096` | 42,40 |
| `medium` (4 vCPU / 8 GB) | `e2-custom-4-8192` | 84,80 |
| `large` (8 vCPU / 16 GB) | `e2-custom-8-16384` | 169,60 |

Por nodo se suman unos 3,65 USD de IP pública y 5 USD de disco (50 GB). Cada balanceador cuesta unos 18 USD. En `southamerica-east1` (São Paulo) las máquinas cuestan alrededor de un 59 % más.

## 1. Credenciales

Cree una cuenta de servicio con los roles de [`tokens.md`](tokens.md#google-cloud) en el proyecto (o *Compute Admin*, más amplio, para una prueba) y descargue su clave en JSON.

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
    zone: us-central1-b      # por defecto, <región>-a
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

## Lo más incierto

- **Disco de instalación.** Se asume `/dev/sda`; no está confirmado en la documentación de Talos para Google Cloud.
- **Red por defecto.** Se usa la red `default` del proyecto. Si su organización la eliminó, el despliegue falla.
- **Balanceador.** Sigue el diseño de la guía de Talos (proxy TCP sobre un grupo de instancias no gestionado), pero no se ha probado. Los puertos de un balanceador de grupo deben estar entre los que admite el proxy TCP de Google (80 y 443 funcionan).
- **Agente de escalado automático.** Desde un pod llega a la API de Talos de los nodos por su IP pública; no se ha comprobado en Google.
- **Precios de tipos a medida fuera de Estados Unidos.** El recargo regional se tomó de los tipos predefinidos.
