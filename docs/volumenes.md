# Volúmenes: diseño

> La **fase 1** está escrita y solo tiene tests; no se ha probado en ningún clúster. El resto es una propuesta. Lo marcado con *(por comprobar)* es una suposición.

```bash
npm run cli -- storage stardust.yaml --yes                    # necesita STARDUST_CSI_TOKEN
npm run cli -- destroy stardust.yaml --yes --keep-volumes     # o --delete-volumes
```

## Qué se quiere

Que una app o una base de datos guarde datos que sobrevivan a un reinicio, a un despliegue y a la pérdida de su nodo.

## Propuesta

Usar los **discos del proveedor** con su controlador oficial (CSI), empezando por DigitalOcean.

| Opción | Si se pierde el nodo | Por qué sí o por qué no |
|---|---|---|
| **Disco del proveedor** | El disco se conecta a otro nodo | Elegida. Un controlador por proveedor |
| Disco local del nodo | Se pierden los datos | Simple, pero no cumple lo que se quiere |
| Longhorn | Hay réplicas en otros nodos | Necesita extensiones en la imagen de Talos y [recomienda un disco dedicado por nodo](https://docs.siderolabs.com/kubernetes-guides/csi/longhorn) |

Límites de los discos: cada uno se usa **desde un solo nodo a la vez** y en una sola región. Una app con disco no puede tener 2 réplicas sobre él, así que se corta mientras cambia de nodo. Las bases de datos que no admitan cortes necesitan réplicas propias (CloudNativePG).

Los clústeres con nodos en varios proveedores quedan fuera: un disco de DigitalOcean no se conecta a un nodo de Hetzner.

## DigitalOcean

[`csi-digitalocean`](https://github.com/digitalocean/csi-digitalocean) v4.22.0. Su tabla pide v4.19 o más para Kubernetes 1.37.

Hay que adaptar sus manifiestos, así que stardust los incluiría con las imágenes fijadas por digest:

- Su DaemonSet es privilegiado: va en un namespace propio que lo permite, `stardust-storage`.
- Sin instantáneas en la primera versión.
- Borra una regla de `/etc/udev/rules.d` del nodo que solo traen las imágenes de DigitalOcean. En Talos esa carpeta no se puede modificar, así que se quitaría esa parte *(por comprobar)*.
- Su clase de almacenamiento por defecto **borra el disco** al borrar la reclamación. Se usaría como predeterminada la que lo conserva.

### Costo

[0,10 USD por GiB al mes](https://docs.digitalocean.com/products/volumes/details/pricing/), **esté conectado o no**; las instantáneas, 0,06. `cost` no puede preverlo, porque los discos los crean las apps.

## Lo que hay que resolver

### 1. El token dentro del clúster

El controlador necesita un token de DigitalOcean en un secreto. Cualquiera que lea secretos de `kube-system`, **incluido Canine**, podría usarlo.

- Token **aparte** del de stardust, en `STARDUST_CSI_TOKEN`, limitado a volúmenes, a leer droplets y a lo que pida al conectar discos *(permisos exactos por comprobar)*.
- Solo lo recibe el controlador: en los nodos, el programa funciona sin token.
- No se guarda en la especificación ni en el estado.
- Aun así, ese token alcanza los volúmenes de **toda la cuenta**. Para aislarlo de verdad hace falta un equipo de DigitalOcean aparte.

### 2. `destroy`

Los discos no están en OpenTofu. Si `destroy` no los mira, quedan cobrando; si los borra sin preguntar, se pierden datos.

1. Antes de borrar, lista los discos del clúster, reconocidos por una etiqueta. El controlador solo la pone si se lo pide (`do-tag`); sería distinta de la del clúster, porque DigitalOcean puede quitar una etiqueta recién recreada.
2. Si hay alguno, **se detiene** y muestra nombre, tamaño y costo.
3. `--keep-volumes` los conserva; `--delete-volumes` los borra. No hay valor por defecto.
4. Si no puede consultar los discos (por ejemplo, 403), también se detiene.

Con los discos conservados, el clúster se puede recrear, pero **reconectarlos es manual** en la primera versión.

### 3. `rollout` y autoescalado

- Al vaciar un nodo, el pod espera a que el disco se desconecte y se conecte en otro. Hay que medir cuánto.
- Antes de **borrar** una máquina, `rollout` y el agente deben esperar a que no tenga discos conectados. Hoy no lo comprueban.
- `rollout` ya se niega a vaciar nodos con apps de 1 réplica sin permiso explícito. Toda app con un disco cae en ese caso.
- Si un nodo muere de golpe, Kubernetes tarda minutos en soltar el disco *(por medir)*.
- La imagen publicada del agente tendría que actualizarse antes.

### 4. Canine

**Instalar CSI no basta para los volúmenes de Canine.** Su plantilla crea cada volumen con la clase fija `manual` y una carpeta del nodo (`/data/volumes`), sin opción para cambiarla.

| Caso | Con CSI |
|---|---|
| Bases de datos instaladas como *add-on* (charts de Helm) | Usarían la clase predeterminada *(por comprobar)* |
| Volumen añadido a un servicio | **No funciona** sin otro cambio |

Para el segundo caso, en orden de preferencia:

1. Proponer el cambio a Canine: que la clase sea configurable.
2. Una regla de admisión de Kubernetes que cambie `manual` por la clase predeterminada en los objetos de Canine. Queda suelto el volumen que crea Canine, y hay que comprobar que su siguiente despliegue no falla *(por comprobar)*.

### 5. Copias de los datos

Un disco no es una copia. Las instantáneas están en la misma cuenta y pueden pillar una base de datos a medio escribir.

- **Bases de datos:** CloudNativePG con copias continuas a Spaces, en una fase posterior.
- **Archivos:** sin decidir.

## En la especificación

```yaml
storage:
  enabled: true
```

El agente 0.1.0 rechaza claves desconocidas. Por eso, como con Canine, la primera versión sería un comando aparte (`storage --yes`) y no cambiaría la especificación.

## Fases

| Fase | Qué | Prueba |
|---|---|---|
| 1 | Controlador en DigitalOcean con un comando, y `destroy` que se detiene si hay discos | Escribir, mover el pod de nodo y leer |
| 2 | `rollout` y agente esperan a los discos; imagen nueva | Vaciar y borrar un nodo con un disco |
| 3 | Canine | Un *add-on* de PostgreSQL y un servicio con volumen |
| 4 | CloudNativePG y copias | Perder el clúster y recuperar |
| 5 | Hetzner, Vultr y Google Cloud | Lo mismo en cada uno |

## Decisiones pendientes

1. ¿Se acepta un token con permiso sobre los volúmenes de toda la cuenta, o se usa un equipo aparte?
2. ¿Conservar el disco al borrar su reclamación (propuesto) aunque siga cobrando?
3. ¿La fase 3 con la regla de admisión, o esperar a que Canine lo haga configurable?
