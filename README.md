# stardust

Kubernetes propio en varias nubes desde una sola especificación, con un servidor MCP para diseñarlo, verlo como diagrama, estimar su costo y escalarlo.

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
4. Nada cambia en la nube hasta `apply`, que solo acepta un plan ya revisado.

Los nodos se comunican por una malla WireGuard (KubeSpan de Talos), así que el mismo diseño sirve dentro de un proveedor o entre varios.

## Especificación

```yaml
name: demo
adminCidrs: ["203.0.113.7/32"]   # su IP pública: quién puede administrar el clúster
controlPlane:
  provider: hetzner              # hetzner | vultr | digitalocean
  region: nbg1
  size: small                    # small | medium | large
  count: 1                       # 1, 3 o 5
pools:
  - name: web
    provider: hetzner
    region: nbg1
    size: small
    count: 2
    loadBalancer:                # opcional
      ports:
        - { listen: 443, target: 30443 }
```

Hay dos ejemplos en [`examples/`](examples): un clúster pequeño en Hetzner y uno de alta disponibilidad repartido entre los tres proveedores.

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
npm run cli -- diagram  examples/multicloud-ha.yaml     # Mermaid
npm run cli -- cost     examples/multicloud-ha.yaml
npm run cli -- scale    examples/hetzner-small.yaml --pool web --count 4          # horizontal
npm run cli -- scale    examples/hetzner-small.yaml --pool web --size medium      # vertical
npm run cli -- compile  examples/hetzner-small.yaml     # configuración de OpenTofu

npm run cli -- plan  stardust.yaml                      # necesita OpenTofu y tokens
npm run cli -- apply stardust.yaml --plan-id <id>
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
| `plan` | Plan real de OpenTofu, con un identificador | No |
| `apply` | Aplica el plan con ese identificador | **Sí** |

El repositorio es también un plugin de Claude Code: incluye el servidor MCP y el skill [`stardust-design`](skills/stardust-design/SKILL.md), que guía el flujo de diseño (requisitos, especificación, diagrama, costo, plan y aprobación).

## Antes del primer despliegue

- **OpenTofu** instalado (o la variable `STARDUST_TOFU` con la ruta al binario).
- **Tokens** en el entorno: `HCLOUD_TOKEN`, `VULTR_API_KEY`, `DIGITALOCEAN_TOKEN`, según los proveedores que use.
- **Hetzner:** una imagen de Talos subida como snapshot con la etiqueta `os=talos`. Hetzner no permite importar imágenes desde una URL; se puede subir con `hcloud-upload-image`.
- **DigitalOcean:** una llave SSH en la cuenta, indicada en `providers.digitalocean.sshKeys`. DigitalOcean la exige aunque Talos no usa SSH.
- En Vultr y DigitalOcean, stardust registra la imagen de Talos desde la fábrica de imágenes de Talos.

El estado de OpenTofu se guarda en `.stardust/<nombre>/`, que contiene secretos del clúster y no debe subirse al repositorio.

## Qué está verificado

**Verificado**

- La configuración generada pasa `tofu validate` con los proveedores reales de Hetzner, Vultr, DigitalOcean y Talos, para cada proveedor por separado y para los tres juntos (`npm test`).
- Validación, costos, escalado y diagrama tienen pruebas; los diagramas se dibujan sin errores en Mermaid 11.
- El servidor MCP responde a un cliente MCP real.

**Sin verificar**

- Nunca se ha ejecutado `plan` ni `apply` contra una nube real. El arranque de Talos, la malla entre proveedores y las reglas de firewall para balanceadores no se han probado en vivo.
- En DigitalOcean, registrar la imagen directamente desde la URL de la fábrica de Talos no está documentado.
- En Hetzner, la página de precios mostraba la línea `cx` como "no disponible" en diciembre de 2026; puede faltar disponibilidad.

## Pendiente

- Escalado vertical gradual (vaciar, redimensionar y reincorporar un nodo a la vez). Hoy un cambio de tamaño reinicia todos los nodos del grupo a la vez.
- Vaciado automático de nodos antes de reducir un grupo.
- Discos de bloque y DNS.
- Operaciones de mantenimiento: actualizaciones de Talos y Kubernetes, respaldos de etcd.
- Visor interactivo del diagrama, además de Mermaid.
- Más proveedores (AWS, Google Cloud).

## Desarrollo

```bash
npm test          # las pruebas de OpenTofu se omiten si no está instalado
npm run typecheck
npm run build
```
