# Apps en `stardust.yaml`

La app se declara en el mismo archivo que el clúster. GitHub Actions construye la imagen en cada `push` y el clúster despliega la nueva en un minuto. Sustituye a Canine, retirado el 4 de diciembre de 2026.

> **Probado en DigitalOcean el 4 de diciembre de 2026** con la app de [`examples/apps/hello`](../examples/apps/hello). Vea [Prueba en DigitalOcean](#prueba-en-digitalocean).

```mermaid
flowchart LR
  A[git push] --> B[GitHub Actions<br/>construye la imagen]
  B --> C[GHCR]
  C -. consulta cada minuto .-> D[desplegador<br/>en el clúster]
  D --> E[cambia la imagen<br/>pod por pod]
```

## Declarar la app

```yaml
apps:
  - name: tienda
    image: ghcr.io/su-usuario/tienda   # en minúsculas; sin etiqueta sigue "latest"
    port: 3000
    domain: tienda.com                 # opcional
    healthcheck: /health               # opcional
    cpu: 250m                          # escalado vertical
    memory: 256Mi
    autoscale: { min: 2, max: 8 }      # escalado horizontal; o replicas: 2
    env:
      NODE_ENV: production
```

| Campo | Qué hace | Si falta |
|---|---|---|
| `image` | Imagen de GHCR. Con etiqueta, el clúster la sigue; con `@sha256:…` se queda en esa imagen | Obligatorio |
| `port` | Puerto donde escucha la app; también lo recibe como `PORT` | Es un [proceso de fondo](#procesos-de-fondo): sin tráfico, `domain` ni `healthcheck` |
| `command` | Sustituye el `CMD` de la imagen, como en Docker Compose; el `ENTRYPOINT` se sigue ejecutando | El `CMD` de la imagen |
| `stopSeconds` | Segundos para terminar su trabajo después de recibir la orden de apagarse (SIGTERM) | 30 |
| `domain` | Publica la app en `https://<domain>` con certificado de Let's Encrypt | Solo se alcanza desde dentro del clúster |
| `healthcheck` | Ruta que responde 200 cuando la réplica puede atender | Cuenta como lista en cuanto abre el puerto |
| `cpu`, `memory` | Lo que pide cada réplica. La memoria es también su límite | `100m` y `256Mi` |
| `replicas` | Número fijo de réplicas | 2 |
| `autoscale` | Entre `min` y `max` réplicas, para mantener el uso de CPU cerca de `cpuPercent` (70) | Réplicas fijas |
| `env` | Variables de entorno. **No ponga contraseñas**: quedan en el archivo | Ninguna |

Use `replicas` o `autoscale`, no los dos. Solo se admiten imágenes de `ghcr.io`.

El grupo que recibe tráfico necesita un balanceador de 80 a 30080 y de 443 a 30443, como en [`examples/digitalocean-apps.yaml`](../examples/digitalocean-apps.yaml).

## Construir la imagen

```bash
npm run cli -- apps-workflow stardust.yaml --name tienda > deploy.yml
```

Guarde ese archivo en el repositorio de la app como `.github/workflows/deploy.yml`. El repositorio necesita un `Dockerfile` en la raíz, o el que indique `--dockerfile <archivo>` (ruta desde la raíz del repositorio). En cada `push` a `main` (o a la rama de `--branch`) sube dos etiquetas: la que sigue el clúster y una con el commit, que nunca se mueve.

Si la app vive en una carpeta de un repositorio más grande, añada `--context <carpeta>`: la imagen se construye con el `Dockerfile` de esa carpeta y solo cuando algo cambia dentro de ella. Así se construye la app de ejemplo de este repositorio ([`.github/workflows/hello-app.yml`](../.github/workflows/hello-app.yml)).

## Procesos de fondo

Una app sin `port` no recibe tráfico: sirve para colas y tareas programadas. Varias apps pueden usar la misma imagen con otro `command`, y el desplegador las cambia todas cuando llega una imagen nueva:

```yaml
apps:
  - name: web
    image: ghcr.io/su-usuario/tienda:produccion
    port: 80
    domain: tienda.com
    autoscale: { min: 2, max: 6 }
  - name: cola
    image: ghcr.io/su-usuario/tienda:produccion
    command: [php, artisan, "queue:work", "--timeout=420"]
    stopSeconds: 430          # termina el trabajo en curso antes de apagarse
    replicas: 2
  - name: tareas
    image: ghcr.io/su-usuario/tienda:produccion
    command: [php, artisan, "schedule:work"]
    replicas: 1
```

- **Con `replicas: 1` y sin `port`**, la réplica vieja se apaga antes de que arranque la nueva, así que nunca corren dos a la vez. Es lo que necesita un programador de tareas; durante el cambio no hay ninguno.
- **Con más réplicas** se cambian de una en una, como las demás apps.
- Cada app tiene su propio secreto `<app>-env`.

## Token para imágenes privadas

GitHub crea las imágenes como privadas. Para leerlas hace falta un token clásico con el permiso `read:packages` y ningún otro; póngale vencimiento. En `.env`:

```bash
STARDUST_REGISTRY_USER=su-usuario
STARDUST_REGISTRY_TOKEN=
```

El token se guarda en el clúster, en el namespace `stardust-apps`, y solo hay que darlo la primera vez o para cambiarlo. Si la imagen es pública, no hace falta.

## Desplegar

`plan` y `apply` crean o cambian las máquinas y después despliegan las apps, con la primera imagen ya subida:

```bash
npm run cli -- plan stardust.yaml
npm run cli -- apply stardust.yaml --plan-id <id> --email usted@dominio.com
```

Para cambiar solo las apps, sin un plan de las máquinas:

```bash
npm run cli -- apps stardust.yaml                                  # muestra lo que haría
npm run cli -- apps stardust.yaml --email usted@dominio.com --yes
```

- Comprueba que todas las imágenes existen antes de cambiar las apps.
- Si alguna app tiene `domain`, instala Traefik y cert-manager. El correo es opcional y se envía a Let's Encrypt; páselo cada vez, porque sin él se quita.
- Instala el desplegador y crea las apps en `stardust-apps`.
- **Borra las apps que ya no están en el archivo**, también al quitar la sección `apps` entera. `apps` sin `--yes` las nombra antes; `apply` no avisa.
- Si `apply` cambia las máquinas pero las apps fallan (por ejemplo, una imagen que aún no existe), lo dice y termina con error; corríjalo y ejecute `apps --yes`.
- `rollout` no toca las apps.

Apunte el dominio a la IP del balanceador.

Si la red pierde conexiones con la API del clúster, `kubectl` y las órdenes de OpenTofu que no cambian máquinas lo intentan hasta 5 veces en unos 40 s.

## Contraseñas

Van en el secreto `<app>-env`, que la app recibe como variables de entorno. Para crearlo desde un archivo `.env`, también para varias apps a la vez:

```bash
npm run cli -- apps-env stardust.yaml --name tienda --env-file produccion.env --yes
```

Sustituye las variables que tenía y reinicia la app. Con `--database <nombre>` añade la conexión a una base del clúster; para una externa, ponga sus credenciales en el archivo. Vea [mysql.md](mysql.md#dar-la-base-a-las-apps).

## Escalar

| Qué | Cómo |
|---|---|
| Más o menos réplicas | `replicas`, o `autoscale` para que lo haga solo |
| Réplicas más grandes | `cpu` y `memory` |
| Más nodos cuando no caben | `autoscale` en el grupo de nodos |
| Nodos más grandes | `size` del grupo, con `rollout` |

Los dos primeros se aplican con `apps --yes` o con `apply`.

## Volver a una versión anterior

Ponga en `image` la etiqueta del commit (`ghcr.io/su-usuario/tienda:<commit>`) y ejecute `apps --yes`. La app se queda ahí hasta que vuelva a poner la etiqueta que se mueve. Cambiar la imagen con `kubectl` no sirve: el desplegador la devuelve a la de la etiqueta en un minuto.

## Qué crea por cada app

- **Deployment:** sustituye las réplicas de una en una sin bajar de las que había y las reparte entre nodos. Con `port`, cada una sigue atendiendo 10 s después de recibir la orden de apagarse, y luego tiene `stopSeconds` para terminar.
- **Service**, e **Ingress** con certificado si hay `domain`.
- **HorizontalPodAutoscaler** si hay `autoscale`.
- **PodDisruptionBudget** con 2 réplicas o más, para que vaciar un nodo no las quite todas a la vez.

El desplegador es un pod con la imagen del agente de stardust. Solo puede leer y cambiar los despliegues de `stardust-apps`; no puede leer secretos ni tocar las máquinas.

## Límites

- **Sin panel web:** los logs se ven con `kubectl -n stardust-apps logs deployment/tienda`.
- **Sin discos ni bases de datos.** Son apps sin estado; los datos van aparte ([PostgreSQL](postgresql.md), [MySQL](mysql.md) o un servicio externo).
- **Con 1 réplica**, cambiar su nodo corta la app; `validate` lo avisa.
- **Un puerto y un contenedor por app.** Las tareas programadas van en un [proceso de fondo](#procesos-de-fondo) que las lanza, no como CronJob.
- **La imagen de las apps es para `linux/amd64`**, que es lo que construye el archivo generado.

## Prueba en DigitalOcean

Clúster de 1 nodo de control y 2 a 4 nodos `medium` en `nyc3`, con la imagen del agente `0.1.4-rc.1`. Tráfico de 8 a 10 clientes HTTPS sin pausa, con conexiones reutilizadas.

| Qué | Resultado |
|---|---|
| `apps --yes` la primera vez | 39 s; certificado de Let's Encrypt 66 s después, con un dominio de `sslip.io` |
| `git push` hasta servir la versión nueva | 42 s: 21 s de GitHub Actions, 17 s hasta la consulta del desplegador y 4 s de cambio. 0 fallos |
| HPA con carga de CPU | De 2 a 8 réplicas en unos 75 s, repartidas 4 y 4. 0 fallos |
| `cpu` de 250m a 1500m con 8 réplicas | El grupo creció de 2 a 4 nodos por sí solo. 0 fallos |
| Vaciar un nodo con tráfico | 147 s, réplica a réplica. 11 de unas 82 000 peticiones fallaron, todas al apagarse la réplica de Traefik de ese nodo |
| Volver a la versión 1 con la etiqueta del commit | 82 s |
| Pasar de `autoscale` a `replicas: 3`, y quitar la app | Borra el HPA y luego la app; el desplegador queda |

- **Los 11 fallos del vaciado** son conexiones reutilizadas que Traefik cierra al apagarse justo cuando llega una petición. La prueba de Traefik anterior, con una conexión nueva por petición, dio 0. Los navegadores reintentan estos casos; un cliente que reutilice conexiones y no reintente los verá.
- **Si una carga bloquea el proceso de la app**, el healthcheck no responde, las réplicas dejan de estar listas y Traefik devuelve 404. Pasó con una carga mayor que la que la app de ejemplo, de un solo hilo, puede atender.
- **El HPA no mide nada en los primeros segundos de réplicas nuevas**, así que justo después de un cambio de versión tarda algo más en subir.

Sin probar: otros proveedores, renovación del certificado, y una imagen privada: la de la prueba quedó pública porque el repositorio lo es.
