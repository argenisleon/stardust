# stardust

Kubernetes propio en Hetzner, Vultr y DigitalOcean (un clúster por proveedor) desde una especificación en YAML, con un servidor MCP para diseñarlo, verlo como diagrama, estimar su costo y escalarlo.

Stardust solo usa primitivas de la nube: máquinas virtuales, firewalls y balanceadores. Kubernetes lo instala y lo controla usted, con [Talos Linux](https://www.talos.dev/). No usa Kubernetes gestionado ni bases de datos gestionadas.

Proveedores en esta versión: **Hetzner Cloud, Vultr y DigitalOcean**.

> **Estado: primera versión.** La configuración generada pasa `tofu validate` contra los proveedores reales, pero todavía no se ha desplegado en ninguna nube. Vea [Qué está verificado](#qué-está-verificado).

## Cómo funciona

```
stardust.yaml ──▶ validar ──▶ diagrama + costo ──▶ plan ──▶ aprobación ──▶ apply
   (spec)                      (Mermaid)          (OpenTofu)               (OpenTofu)
```

1. Usted describe el clúster en un YAML con tamaños neutrales (`small`, `medium`, `large`).
2. Stardust lo traduce a los tipos de máquina de cada proveedor y genera la configuración de OpenTofu.
3. Escalar es cambiar el YAML: `count` para escalado horizontal, `size` para vertical.
4. Nada cambia en la nube hasta `apply` o `rollout --run`, que solo aceptan un plan ya revisado.
5. Un clúster en marcha se cambia con `rollout`, que lo mantiene en línea.

**Un clúster por proveedor.** Cada clúster vive en un solo proveedor y región. Para estar en varios proveedores se crea un clúster en cada uno (un archivo de especificación por clúster) y el tráfico se reparte entre ellos con DNS o un balanceador delante. Así cada clúster es más simple, no hay latencia entre nubes dentro de un clúster y el diseño es compatible con Cluster API si stardust lo adopta más adelante.

## Escalado de pods

Kubernetes escala las aplicaciones. Stardust instala metrics-server en todos los clústeres, así que el escalado horizontal de pods (HPA, número de réplicas según CPU o memoria) funciona desde el primer despliegue; usted solo define los `HorizontalPodAutoscaler` de sus aplicaciones. El escalado vertical automático de pods (VPA) necesita componentes aparte que stardust todavía no instala; mientras tanto, los recursos de un pod se cambian a mano. Stardust escala los nodos.

## Escalar nodos sin salir de línea

`rollout` lleva un clúster en marcha a una especificación nueva sin apagarlo:

- **Más nodos:** se crean y se espera a que estén listos antes de contarlos.
- **Nodos más grandes o más pequeños:** se añade un nodo temporal del tamaño nuevo, y luego cada nodo se vacía, se redimensiona, se espera a que vuelva y se reincorpora, uno a la vez. Al final se retira el temporal. La capacidad del grupo nunca baja.
- **Menos nodos:** cada nodo se vacía antes de borrarse.

Stardust se niega a ejecutar, sin tocar nada, cuando no puede garantizar que todo siga en línea:

- Alguna carga de trabajo tiene una sola réplica (su único pod se reinicia al vaciar el nodo). Se necesita al menos 2 réplicas, o aceptar la interrupción con `--allow-disruption`.
- El plano de control tiene un solo nodo y se quiere redimensionar: la API de Kubernetes queda fuera mientras reinicia, aunque las aplicaciones siguen funcionando. Use 3 nodos, o acepte la pausa con `--allow-control-plane-outage`.
- El clúster se mueve de proveedor o región, cambia el número de nodos del plano de control, o cambia la versión de Talos o Kubernetes.

Durante la ejecución se detiene si OpenTofu fuera a destruir una máquina que el paso no espera, o si un nodo no vuelve tras redimensionarse; los nodos restantes no se tocan.

## Especificación

```yaml
name: demo
provider: hetzner                # hetzner | vultr | digitalocean
region: nbg1
adminCidrs: ["203.0.113.7/32"]   # su IP pública: quién puede administrar el clúster
controlPlane:
  size: small                    # small | medium | large
  count: 1                       # 1, 3 o 5
pools:
  - name: web
    size: small
    count: 2
    loadBalancer:                # opcional
      ports:
        - { listen: 443, target: 30443 }
```

Hay tres ejemplos en [`examples/`](examples): un clúster pequeño en Hetzner y dos de alta disponibilidad, uno en Vultr y otro en DigitalOcean.

| Tamaño | Hetzner | Vultr | DigitalOcean |
|---|---|---|---|
| `small` (2 vCPU / 4 GB) | `cx23` | `vc2-2c-4gb` | `s-2vcpu-4gb` |
| `medium` (4 vCPU / 8 GB) | `cx33` | `vc2-4c-8gb` | `s-4vcpu-8gb` |
| `large` (8 vCPU / 16 GB) | `cx43` | `vc2-6c-16gb` (6 vCPU) | `s-8vcpu-16gb` |

Los precios del catálogo ([`src/catalog.ts`](src/catalog.ts)) son precios de lista de diciembre de 2026 y solo sirven para estimar.

## Uso

```bash
npm install

npm run cli -- validate examples/hetzner-small.yaml
npm run cli -- diagram  examples/vultr-ha.yaml          # Mermaid
npm run cli -- cost     examples/vultr-ha.yaml
npm run cli -- scale    examples/hetzner-small.yaml --pool web --count 4          # horizontal
npm run cli -- scale    examples/hetzner-small.yaml --pool web --size medium      # vertical
npm run cli -- compile  examples/hetzner-small.yaml     # configuración de OpenTofu

# Primer despliegue (necesita OpenTofu y tokens)
npm run cli -- plan  stardust.yaml
npm run cli -- apply stardust.yaml --plan-id <id>

# Cambios sobre un clúster en marcha, sin salir de línea (necesita además kubectl)
npm run cli -- rollout stardust.yaml                          # muestra los pasos y un identificador
npm run cli -- rollout stardust.yaml --run --rollout-id <id>

# Borrar el clúster entero (sin vuelta atrás)
npm run cli -- destroy stardust.yaml --yes
```

`scale` imprime la especificación nueva; con `--write` la guarda en el archivo.

## Servidor MCP

```bash
npm run mcp
```

| Herramienta | Qué hace | ¿Cambia algo en la nube? |
|---|---|---|
| `catalog` | Proveedores, tamaños, regiones y precios | No |
| `validate` | Errores y riesgos de una especificación | No |
| `diagram` | Diagrama Mermaid del clúster | No |
| `estimate` | Costo mensual estimado | No |
| `scale` | Especificación nueva, costo antes y después, diagrama con los nodos afectados | No |
| `plan` | Plan real de OpenTofu para el primer despliegue, con un identificador | No |
| `apply` | Aplica el plan con ese identificador | **Sí** |
| `rollout_plan` | Pasos para cambiar un clúster en marcha sin salir de línea, o por qué no se puede | No |
| `rollout_run` | Ejecuta esos pasos, nodo por nodo | **Sí** |

El repositorio es también un plugin de Claude Code: incluye el servidor MCP y el skill [`stardust-design`](skills/stardust-design/SKILL.md), que guía el flujo de diseño (requisitos, especificación, diagrama, costo, plan y aprobación).

## Antes del primer despliegue

La guía [`docs/primer-despliegue.md`](docs/primer-despliegue.md) lleva paso a paso un despliegue de prueba en Hetzner, un escalado sin salir de línea y el borrado.


- **OpenTofu** instalado (o la variable `STARDUST_TOFU` con la ruta al binario).
- **kubectl** instalado para `rollout` (o la variable `STARDUST_KUBECTL`).
- **Tokens** en el entorno: `HCLOUD_TOKEN`, `VULTR_API_KEY`, `DIGITALOCEAN_TOKEN`, según los proveedores que use.
- **Hetzner:** una imagen de Talos subida como snapshot con la etiqueta `os=talos`. Hetzner no permite importar imágenes desde una URL; se puede subir con `hcloud-upload-image`.
- **DigitalOcean:** una llave SSH en la cuenta, indicada en `providers.digitalocean.sshKeys`. DigitalOcean la exige aunque Talos no usa SSH.
- En Vultr y DigitalOcean, stardust registra la imagen de Talos desde la fábrica de imágenes de Talos.

## Dónde vive el estado

OpenTofu necesita recordar qué máquinas creó. Stardust guarda ese estado **dentro del propio clúster**, como un secreto de Kubernetes con bloqueo, sin usar ningún servicio de almacenamiento de la nube:

- En el primer despliegue el clúster aún no existe, así que el estado empieza en disco y se mueve al clúster en cuanto `apply` termina.
- Después de cada cambio queda una copia en `.stardust/<nombre>/state-backup.json`. Si el clúster se pierde, `restore-state` recupera el estado desde esa copia.
- `destroy` trae el estado de vuelta al disco antes de borrar el clúster.

La carpeta `.stardust/<nombre>/` contiene secretos del clúster (la copia del estado y el `kubeconfig`) y no debe subirse al repositorio. Guárdela en un lugar seguro: con ella se puede administrar y recuperar el clúster.

## Qué está verificado

**Verificado**

- La configuración generada pasa `tofu validate` con los proveedores reales de Hetzner, Vultr, DigitalOcean y Talos, para cada proveedor y para cada ejemplo (`npm test`).
- Validación, costos, escalado y diagrama tienen pruebas; los diagramas se dibujan sin errores en Mermaid 11.
- El servidor MCP responde a un cliente MCP real.
- Mover el estado al clúster, traerlo de vuelta al disco y restaurarlo desde la copia, contra una API de Kubernetes real (sin nodos) y con un recurso de prueba en lugar de máquinas.
- El orden de los pasos de `rollout`, que la capacidad no baja durante un cambio de tamaño y que se detiene ante réplicas únicas, destrucciones inesperadas o nodos que no vuelven, están probados con OpenTofu y kubectl simulados.

**Sin verificar**

- Nunca se ha ejecutado `plan`, `apply` ni `rollout` contra una nube real. En particular, falta confirmar que cada proveedor cambia el tamaño de una máquina sin recrearla; si la recreara, `rollout` se detiene antes de aplicar.
- `rollout` no vigila las aplicaciones durante el cambio: confía en las réplicas y en los presupuestos de interrupción de Kubernetes. Un balanceador puede tardar unos segundos en dejar de enviar tráfico a un nodo que reinicia. El arranque de Talos y las reglas de firewall para balanceadores no se han probado en vivo.
- En DigitalOcean, registrar la imagen directamente desde la URL de la fábrica de Talos no está documentado.
- En Hetzner, la página de precios mostraba la línea `cx` como "no disponible" en diciembre de 2026; puede faltar disponibilidad.

## Pendiente

- Cambiar en línea el número de nodos del plano de control (1 → 3) y las versiones de Talos y Kubernetes.
- Reanudar un `rollout` interrumpido desde el paso donde quedó; hoy se vuelve a ejecutar desde el principio (los pasos ya hechos no cambian nada).
- Progreso en vivo de `rollout_run` por MCP; un despliegue largo puede superar el tiempo de espera del cliente, y entonces conviene la línea de comandos.
- Escalado vertical automático de pods (instalar VPA).
- Escalado automático de nodos según la carga (Cluster Autoscaler en Hetzner).
- Discos de bloque y DNS.
- Red privada del proveedor entre los nodos de un clúster. Hoy se comunican por IP pública, cifrado con WireGuard (KubeSpan de Talos).
- Operaciones de mantenimiento: actualizaciones de Talos y Kubernetes, respaldos de etcd.
- Visor interactivo del diagrama, además de Mermaid.
- Más proveedores (AWS, Google Cloud).

## Desarrollo

```bash
npm test          # las pruebas de OpenTofu se omiten si no está instalado
npm run typecheck
npm run build
```
