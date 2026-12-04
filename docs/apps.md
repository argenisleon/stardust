# Apps en `stardust.yaml`

La app se declara en el mismo archivo que el clúster. GitHub Actions construye la imagen en cada `push` y el clúster despliega la nueva en un minuto, sin Canine y sin base de datos propia.

> **Sin probar en un clúster.** Solo pasan las pruebas locales y la consulta al registro de GitHub. Vea [Lo que falta por probar](#lo-que-falta-por-probar).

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
| `port` | Puerto donde escucha la app; también lo recibe como `PORT` | Obligatorio |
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

Guarde ese archivo en el repositorio de la app como `.github/workflows/deploy.yml`. El repositorio necesita un `Dockerfile` en la raíz. En cada `push` a `main` (o a la rama de `--branch`) sube dos etiquetas: la que sigue el clúster y una con el commit, que nunca se mueve.

## Token para imágenes privadas

GitHub crea las imágenes como privadas. Para leerlas hace falta un token clásico con el permiso `read:packages` y ningún otro; póngale vencimiento. En `.env`:

```bash
STARDUST_REGISTRY_USER=su-usuario
STARDUST_REGISTRY_TOKEN=
```

El token se guarda en el clúster, en el namespace `stardust-apps`, y solo hay que darlo la primera vez o para cambiarlo. Si la imagen es pública, no hace falta.

## Desplegar

Con el clúster ya creado (`plan` y `apply`) y la primera imagen subida:

```bash
npm run cli -- apps stardust.yaml                                  # muestra lo que haría
npm run cli -- apps stardust.yaml --email usted@dominio.com --yes
```

- Comprueba que todas las imágenes existen antes de cambiar nada.
- Si alguna app tiene `domain`, instala Traefik y cert-manager. El correo es opcional y se envía a Let's Encrypt; páselo cada vez, porque sin él se quita.
- Instala el desplegador y crea las apps en `stardust-apps`.
- **Borra las apps que ya no están en el archivo.** El primer comando las nombra antes.

Apunte el dominio a la IP del balanceador. Repita el comando después de cambiar `apps` en el archivo; `apply` y `rollout` no tocan las apps.

## Contraseñas

Créelas a mano en un secreto llamado `<app>-env`; la app las recibe como variables de entorno:

```bash
kubectl -n stardust-apps create secret generic tienda-env --from-literal=DATABASE_URL=...
kubectl -n stardust-apps rollout restart deployment/tienda   # para que las lea
```

## Escalar

| Qué | Cómo |
|---|---|
| Más o menos réplicas | `replicas`, o `autoscale` para que lo haga solo |
| Réplicas más grandes | `cpu` y `memory` |
| Más nodos cuando no caben | `autoscale` en el grupo de nodos |
| Nodos más grandes | `size` del grupo, con `rollout` |

Los dos primeros se aplican con `apps --yes`.

## Volver a una versión anterior

Ponga en `image` la etiqueta del commit (`ghcr.io/su-usuario/tienda:<commit>`) y ejecute `apps --yes`. La app se queda ahí hasta que vuelva a poner la etiqueta que se mueve. Cambiar la imagen con `kubectl` no sirve: el desplegador la devuelve a la de la etiqueta en un minuto.

## Qué crea por cada app

- **Deployment:** sustituye las réplicas de una en una sin bajar de las que había, las reparte entre nodos y cada una sigue atendiendo 10 s después de recibir la orden de apagarse.
- **Service**, e **Ingress** con certificado si hay `domain`.
- **HorizontalPodAutoscaler** si hay `autoscale`.
- **PodDisruptionBudget** con 2 réplicas o más, para que vaciar un nodo no las quite todas a la vez.

El desplegador es un pod con la imagen del agente de stardust. Solo puede leer y cambiar los despliegues de `stardust-apps`; no puede leer secretos ni tocar las máquinas.

## Límites

- **Sin panel web:** los logs se ven con `kubectl -n stardust-apps logs deployment/tienda`.
- **Sin discos ni bases de datos.** Son apps sin estado; los datos van aparte ([PostgreSQL](postgresql.md)).
- **Con 1 réplica**, cambiar su nodo corta la app; `validate` lo avisa.
- **Un puerto y un contenedor por app.** No hay tareas programadas ni procesos de fondo sin puerto.
- **La imagen de las apps es para `linux/amd64`**, que es lo que construye el archivo generado.

## Lo que falta por probar

Todo lo que ocurre dentro de un clúster:

- **La imagen del agente 0.1.4** no está publicada. Hay que construirla y subirla antes: sin ella, las apps arrancan pero las imágenes nuevas no se despliegan, y `apps` lo avisa.
- **`push` hasta desplegado**, con imagen privada, y cuánto tarda.
- **Dominio y certificado.**
- **El HPA** con carga real.
- **Vaciar un nodo y desplegar una versión con tráfico**, contando peticiones fallidas.
- **Quitar una app del archivo** y pasar de `replicas` a `autoscale` y al revés.
- **Canine y apps en el mismo clúster.** Comparten Traefik y cert-manager.
