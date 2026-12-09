# Apps en `stardust.yaml`

La app se declara en el mismo archivo que el clúster. GitHub Actions construye la imagen en cada `push` y el clúster despliega la nueva en un minuto. Sustituye a Canine, retirado el 4 de diciembre de 2026.

> **Probado en DigitalOcean el 4 de diciembre de 2026** con la app de [`examples/apps/hello`](../../examples/apps/hello). Vea [Prueba en DigitalOcean](#prueba-en-digitalocean).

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
| `domains` | En lugar de `domain`: una lista de dominios, todos con la app y en un mismo certificado ([varios dominios](#varios-dominios)) | Solo se alcanza desde dentro del clúster |
| `healthcheck` | Ruta que responde 200 cuando la réplica puede atender | Cuenta como lista en cuanto abre el puerto |
| `metrics` | Sus métricas propias, en formato Prometheus, para la [telemetría](telemetry.md): `{}` las lee en su `port` y `/metrics`; `{ port, path }` en otro puerto o ruta (una app sin `port` lo necesita); `{ enabled: false }` no las lee aunque tenga un puerto llamado `metrics` | Solo se leen si algún puerto del contenedor se llama `metrics` |
| `cpu`, `memory` | Lo que pide cada réplica. La memoria es también su límite | `100m` y `256Mi` |
| `replicas` | Número fijo de réplicas | 2 |
| `autoscale` | Entre `min` y `max` réplicas, para mantener el uso de CPU cerca de `cpuPercent` (70) | Réplicas fijas |
| `env` | Variables de entorno. **No ponga contraseñas**: quedan en el archivo. Puede usar las de la base con `$(NOMBRE)`, por ejemplo `WORDPRESS_DB_PASSWORD: "$(DB_PASSWORD)"`: Kubernetes pone el valor, que no queda en el archivo | Ninguna |

Use `replicas` o `autoscale`, no los dos. Se admiten imágenes de `ghcr.io` (públicas o privadas, con el token de [requirements](tokens.md)) e imágenes **públicas** de Docker Hub, escritas completas: `docker.io/library/nginx:1.29`, `docker.io/valkey/valkey:9.2`. El token de ghcr.io nunca se envía a Docker Hub. Los nodos descargan de Docker Hub sin cuenta, con su límite de descargas por dirección; para la imagen propia de una app, mejor ghcr.io.

El grupo que recibe tráfico necesita un balanceador de 80 a 30080 y de 443 a 30443, como en [`examples/digitalocean-apps.yaml`](../../examples/digitalocean-apps.yaml).

### Varios dominios

Una app puede responder en varios dominios, por ejemplo el dominio raíz, `www` y los de sus clientes. En lugar de `domain`, escriba `domains` con la lista:

```yaml
apps:
  - name: tienda
    image: ghcr.io/su-usuario/tienda
    port: 3000
    domains: [tienda.com, www.tienda.com, tienda.cliente-a.com, tienda.cliente-b.com]
```

- Cada dominio va a la app, y **todos van en un solo certificado** de Let's Encrypt (el secreto `<app>-tls`).
- El primero es el principal: el balanceador de tráfico de un `standby` o una pareja comprueba el clúster con él. En lo demás, el orden da igual.
- `domain: x` es lo mismo que `domains: [x]`, y sigue funcionando. No se pueden poner los dos en la misma app.
- Un dominio no puede repetirse en la lista ni estar en dos apps. Cada uno es un nombre de host en minúsculas, sin `https://`.
- Con `standby` o `pair` y `traffic`, **todos** los dominios de todas las apps van al clúster principal y cambian juntos en un `failover`; los dos clústeres deben servir los mismos. Con el DNS de los testigos, además, todos deben estar dentro de su zona: un dominio de un cliente en otra zona solo puede ir con `traffic: cloudflare`, que crea un balanceador por dominio.

**Límites de Let's Encrypt** (dígaselos al usuario antes de cambiar la lista):

| Límite | Valor | Qué significa aquí |
|---|---|---|
| Nombres por certificado | 100 | `domains` admite como máximo 100 |
| Certificados nuevos por dominio registrado | 50 cada 7 días | `tienda.com` y `www.tienda.com` cuentan para `tienda.com` |
| Certificados con exactamente los mismos nombres | 5 cada 7 días | Volver a crear el clúster muchas veces, o quitar y volver a poner la misma lista, lo agota |
| Validaciones fallidas por nombre y cuenta | 5 por hora | Un dominio que no apunta al clúster falla en cada intento de cert-manager |
| Pedidos nuevos por cuenta | 300 cada 3 horas | No se alcanza con unas pocas apps |

Como el certificado es uno, **basta con que un dominio no apunte todavía al balanceador para que falle el certificado de toda la app**: Let's Encrypt valida cada nombre por HTTP y no emite el certificado si uno falla. Si la app ya tenía uno, se sigue sirviendo el anterior, que no incluye los dominios nuevos. Por eso:

- Apunte el DNS de cada dominio nuevo a la IP del balanceador **antes** de añadirlo a la lista.
- Cada cambio de la lista pide un certificado nuevo con todos los nombres: agrupe los cambios en lugar de añadir los dominios de uno en uno muchas veces a la semana.
- Si un cliente deja de apuntar su dominio al clúster, quítelo de la lista: en la siguiente renovación haría fallar el certificado de todos.

**Sin probar en una nube todavía** (solo tests): el certificado con varios nombres, un dominio que no apunta al clúster, añadir y quitar dominios, y los de un suplente ([pruebas](tests.md#sin-probar-todavía)).

## Construir la imagen

```bash
bun run cli -- apps-workflow stardust.yaml --name tienda > deploy.yml
```

Desde Claude Code, la herramienta MCP `apps_workflow` devuelve el mismo archivo y el agente lo guarda. Guarde ese archivo en el repositorio de la app como `.github/workflows/deploy.yml`. El repositorio necesita un `Dockerfile` en la raíz, o el que indique `--dockerfile <archivo>` (ruta desde la raíz del repositorio). En cada `push` a `main` (o a la rama de `--branch`) sube dos etiquetas: la que sigue el clúster y una con el commit, que nunca se mueve.

Si la app vive en una carpeta de un repositorio más grande, añada `--context <carpeta>`: la imagen se construye con el `Dockerfile` de esa carpeta y solo cuando algo cambia dentro de ella. Así se construye la app de ejemplo de este repositorio ([`.github/workflows/hello-app.yml`](../../.github/workflows/hello-app.yml)).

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
- **Si un proceso se sale** (el `queue:work` de Laravel lo hace al perder la base, y muchos workers igual), Kubernetes lo vuelve a arrancar con esperas cada vez mayores. Sin límite llegan a 5 minutos; stardust las limita a **30 s** en el kubelet de cada nodo, así que el worker vuelve como mucho medio minuto después que la base. Necesita Kubernetes 1.35 o más nuevo (el que trae stardust); con un `kubernetesVersion` anterior queda el límite de 5 minutos. **Probado** el 7 de diciembre de 2026 en DigitalOcean (clúster `crash-do`) con una app que termina en cuanto arranca: el kubelet de los dos nodos tenía `maxContainerRestartPeriod: 30s`, y la app se reinició 9 veces en 5 minutos, cada 32 a 42 s, cuando con las esperas de siempre serían 5. Los clústeres que ya corren lo reciben en su próximo `rollout` o cuando el agente de autoescalado aplica (agente 0.1.9); eso, y la vuelta de un `queue:work` real tras perder la base, están sin probar.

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
bun run cli -- plan stardust.yaml
bun run cli -- apply stardust.yaml --plan-id <id> --email usted@dominio.com
```

Para cambiar solo las apps, sin un plan de las máquinas:

```bash
bun run cli -- apps stardust.yaml                                  # muestra lo que haría
bun run cli -- apps stardust.yaml --email usted@dominio.com --yes
```

- Comprueba que todas las imágenes existen antes de cambiar las apps.
- Si alguna app tiene `domain` o `domains`, instala Traefik y cert-manager. El correo es opcional y se envía a Let's Encrypt; páselo cada vez, porque sin él se quita.
- Instala el desplegador y crea las apps en `stardust-apps`.
- **Borra las apps que ya no están en el archivo**, también al quitar la sección `apps` entera. `apps` sin `--yes` las nombra antes; `apply` no avisa.
- Si `apply` cambia las máquinas pero las apps fallan (por ejemplo, una imagen que aún no existe), lo dice y termina con error; corríjalo y ejecute `apps --yes`.
- `rollout` no toca las apps.

Apunte el dominio (o cada uno de `domains`) a la IP del balanceador.

Si la red pierde conexiones con la API del clúster, `kubectl` y las órdenes de OpenTofu que no cambian máquinas lo intentan hasta 5 veces en unos 40 s.

## Contraseñas

> **Probado en DigitalOcean el 4 de diciembre de 2026:** `apply` creó el clúster y desplegó dos apps con su archivo cifrado en 207 s. Cambiar un valor con `secrets-set` modificó solo esa línea del archivo, y `apps --yes` reemplazó las réplicas de las dos apps con el valor nuevo en 42 s. Añadir `database:` dio a esa app las 6 variables de la base, que se alcanzó desde la app; la otra app no se reinició.

Las variables secretas van **cifradas en el repositorio**, junto al spec. Con el repositorio y una contraseña, cualquier clúster de cualquier nube las recibe igual, y git guarda su historia.

```yaml
apps:
  - name: web
    image: ghcr.io/su-usuario/tienda
    port: 80
    secrets: secrets/tienda.env    # desde la carpeta del spec; varias apps pueden compartirlo
    database: tienda               # opcional: una base del clúster (MySQL o PostgreSQL)
    redis: cola                    # opcional: un Redis del clúster; da REDIS_URL, REDIS_HOST, REDIS_PORT y REDIS_PASSWORD
```

| Orden | Qué hace |
|---|---|
| `secrets-set stardust.yaml --app web NOMBRE=valor ...` | Cifra esos valores en el archivo de la app; lo crea si no existe |
| `secrets-set stardust.yaml --app web --env-file produccion.env` | Cifra todas las variables de un `.env`, por ejemplo las de la plataforma anterior |
| `secrets-unset stardust.yaml --app web NOMBRE ...` | Las quita |
| `secrets-list stardust.yaml --app web` | Muestra los nombres, nunca los valores; no necesita la contraseña |

En lugar de `--app` se puede dar `--file <ruta>`. Los cambios llegan al clúster con `apps --yes` o `apply`: guardan las variables en el secreto `<app>-env` y **reinician las apps cuyo archivo o base cambió**, réplica a réplica. Sin `--yes`, `apps` dice qué nombres recibiría cada app, y avisa si no se pueden leer.

- **La contraseña** va en `STARDUST_SECRETS_PASSWORD` (16 caracteres o más) y no se guarda en ningún lado: sin ella no se recupera nada. Guárdela en un gestor de contraseñas.
- **Cómo se cifra:** cada valor por separado, con AES-256-GCM, una clave derivada de la contraseña (scrypt) y atado a su nombre: un valor copiado a otro nombre se rechaza. Los nombres quedan legibles, así que un diff dice qué variable cambió y no su valor. Cambiar un valor no toca las demás líneas.
- **Con `database`**, la app recibe `DATABASE_URL`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME` y `DB_PASSWORD`, que ganan a los del archivo. Para una base externa, ponga sus credenciales en el archivo.
- **Pasar valores en la línea de órdenes los deja en el historial de la terminal**: para contraseñas, mejor `--env-file` con un archivo temporal que luego borra. Nunca suba al repositorio el `.env` sin cifrar.
- Si en el spec hay variables con el mismo nombre en `env`, ganan las de `env`.
- **En un clúster nuevo**, declare la base en la sección [`platform`](platform.md): `apply` la crea antes de desplegar las apps. Si la base no está ahí ni existe, el despliegue de las apps se detiene con un aviso.

### Variables en Infisical

> **Probado en DigitalOcean el 7 de diciembre de 2026** con una app Laravel real (clúster `gol-inf`, nyc3), todo por el MCP: la app `web` recibió las 156 variables del entorno `dev` de su proyecto en Infisical más `DATABASE_URL` del clúster (157 en `web-env`), con `DB_HOST` y `DB_HOST_WRITE` apuntando al MySQL del clúster. `app_secrets` listó los nombres. Laravel arrancó y respondió 500 por la base vacía, como el 4 de diciembre. Sin probar en la nube: que cambiar un valor en Infisical reinicie la app (cubierto por una prueba unitaria), y un CI con `INFISICAL_TOKEN`.

Si las variables de la app ya viven en [Infisical](https://infisical.com), no hace falta copiarlas a un archivo: la app nombra el proyecto, el entorno y la carpeta, y `apply` (o `apps --yes`) las lee con el CLI de Infisical y las guarda en el secreto `<app>-env`, igual que las del archivo.

```yaml
apps:
  - name: web
    image: ghcr.io/su-usuario/tienda
    port: 80
    infisical: { project: dfabd144-51fb-44da-ac61-a415c293ffb8, environment: prod, path: / }   # path: / por defecto
    database: tienda
```

- `project` es el id del proyecto (Project Settings en Infisical); `environment`, el slug del entorno (`dev`, `staging`, `prod`).
- Quien despliega necesita el CLI con sesión (`infisical login`) y acceso de lectura a ese proyecto; en un CI, `INFISICAL_TOKEN` de una identidad de máquina. Vea [tokens.md](tokens.md#credenciales-en-infisical).
- Si la app también tiene `secrets`, el archivo gana a Infisical; `database`, `redis` y `env` ganan a ambos.
- Un valor cambiado en Infisical llega al clúster con el siguiente `apps --yes` o `apply`, que reinicia solo las apps afectadas. `app_secrets` lista los nombres que tiene cada app en Infisical, nunca los valores.
- **Cuidado al probar con las variables de otro entorno:** traen sus credenciales reales (colas, pagos, bases). Lo que el clúster no da, como un `DB_HOST_WRITE`, póngalo en `env` para que no apunte afuera, y no despliegue procesos de cola contra una cola real.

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
- **Service**, e **Ingress** con un certificado si hay `domain` o `domains` (una regla por dominio y todos en el mismo certificado).
- **HorizontalPodAutoscaler** si hay `autoscale`.
- **PodDisruptionBudget** con 2 réplicas o más, para que vaciar un nodo no las quite todas a la vez.

El desplegador es un pod con la imagen del agente de stardust. Solo puede leer y cambiar los despliegues de `stardust-apps`; no puede leer secretos ni tocar las máquinas.

## Logs

`app_logs` (MCP) y `stardust logs <spec> --app <nombre>` (CLI) leen los logs recientes de una app en vivo desde sus pods, con el mismo acceso al clúster que `status`. No cambian nada.

```bash
stardust logs stardust.yaml --app tienda --errors --since 15m
stardust logs stardust.yaml --app tienda --previous     # antes del último reinicio
```

Qué muestra:

- **Todos los pods de la app**, las últimas 200 líneas de cada contenedor (1000 con `since`; `lines` lo cambia), mezcladas en orden de tiempo (UTC) y marcadas con su pod.
- **Reinicios:** qué pods se reiniciaron, cuántas veces y la última salida (código, motivo como `OOMKilled`, y cuándo). Con reinicios, `previous` (`--previous`) lee cada contenedor antes de su último reinicio, que es donde suele estar el motivo de una caída.
- **Filtros:** `since` (`15m`, `2h`), `grep` (un texto, sin distinguir mayúsculas) y `errors`, que deja las líneas que parecen errores (`ERROR`, `FATAL`, `CRITICAL`, `Exception`, `…Error`, `panic:`, `Traceback`, `level=error`, `"level":"error"`, `[error]`, `PHP Fatal error`) y las trazas que les siguen. `errors` es una heurística: una app que escribe sus errores sin ninguna de esas palabras necesita leerse sin él. Con `errors` o `grep`, cada contenedor se lee más atrás (sus últimas 20.000 líneas, o toda la ventana de `since`) y `lines` cuenta las líneas que coinciden: una web escribe su revisión de salud cada pocos segundos, así que sus últimas 200 líneas son solo unos minutos.
- **No solo apps:** `app` puede ser también un MySQL, PostgreSQL o Redis de la [plataforma](platform.md) (espacio `databases`), o `deployer`, la pieza que sigue las imágenes (por qué no se despliega una imagen nueva).

**Los secretos se ocultan** antes de que salgan las líneas: los valores de los secretos de la app que parecen secretos (nombres con `PASSWORD`, `SECRET`, `TOKEN`, `KEY`, `URL`…), y por su forma `password=`, `token=`, `secret=`, `…key=` en query strings, JSON, arrays de PHP y líneas de entorno, `Authorization` y `Bearer`, cookies, URLs con `usuario:contraseña@`, llaves de AWS, tokens de GitHub y Stripe, JWT y llaves privadas. Quedan como `…`. Los filtros se aplican después de ocultar, así que `grep` no sirve para adivinar un valor oculto. Sigue siendo una suposición a partir del texto: un secreto con una forma que ninguna de estas conoce pasa. Por eso, a través del [gateway](remote-access.md), `app_logs` pide el rol `deployer`, no `viewer`.

**La respuesta tiene un tope** de unos 48.000 caracteres: guarda las líneas más nuevas y dice cuántas más viejas se dejaron fuera.

**Límites:** solo lo que los pods aún tienen. Kubernetes guarda el log del contenedor actual y el del anterior a su último reinicio; un pod borrado o reemplazado (una versión nueva, un nodo que murió), o un clúster cuya API no responde, no tiene logs aquí. Solo los contenedores de cada pod, no sus contenedores de inicio.

### Desde donde estén: `logs`

Un clúster con [telemetría](telemetry.md#logs) manda también las líneas de cada pod a su testigo, que las guarda por días. `logs` (MCP) y `stardust logs` (CLI) toman el clúster **por su nombre** y eligen dónde leer, con los mismos `app`, `since`, `lines`, `errors`, `grep` y `previous`:

```bash
stardust logs shop --app web --since 15m      # en vivo: los pods tienen toda la ventana
stardust logs shop --app web --since 2d       # el testigo: más de 1 hora
stardust logs shop --app cache --source witness
```

| El caso | Se lee de |
|---|---|
| El clúster responde, sus pods arrancaron antes de la ventana, `since` es 1 h o menos (o no se da) | Los pods, en vivo (como `app_logs`) |
| `previous` | Los pods, en vivo: solo ellos guardan el contenedor anterior al reinicio |
| `since` de más de 1 hora | El testigo |
| El clúster no responde | El testigo |
| No corre ningún pod suyo (borrado, escalado a cero, caído) | El testigo |
| Un pod arrancó dentro de la ventana (un despliegue, un reinicio, un nodo nuevo): las líneas del pod anterior ya no están en el clúster | El testigo |

Una hora porque un despliegue reemplaza todos los pods, y Kubernetes corta el log de un contenedor en 10 MiB: pasada una hora los pods rara vez tienen toda la ventana. La respuesta empieza (testigo) o termina (en vivo) con la fuente que usó, por qué, y si la otra puede tener más: el testigo recibe las líneas unos segundos tarde, y los pods no guardan lo que dijo un pod reemplazado. `source: live` o `source: witness` fuerza una. Sin telemetría en la spec siempre es en vivo, y dice que nada guarda las líneas de un pod borrado.

Desde el testigo arma la consulta [LogsQL](telemetry.md#logs) sola: el clúster, la app por su etiqueta (`app:="web"`), una base de datos o un Redis por sus pods (`namespace:="databases" pod:~"^cache-[0-9]+$"`), `errors` y `grep` como expresiones regulares sobre el mensaje, a lo sumo 1000 líneas (200 por defecto), `since` de 24 h si no se da. Los secretos ya se quitaron en el clúster, antes de que las líneas salieran; los valores de los secretos de la propia app, que `app_logs` además oculta por valor, allí no se conocen.

Probado en DigitalOcean el 9 de diciembre de 2026 ([detalles](mysql.md#probado-en-digitalocean-2026-12-09)), por el nombre del clúster desde otra carpeta: en vivo con una ventana que los pods tenían; el testigo con `since: 2h`, con un pod de un minuto y una ventana de 30 minutos (encontró las líneas del pod anterior), y después de `destroy` (por su archivo de spec); `source: witness` con un clúster que responde. Una línea leída en el testigo segundos después de escribirse aún no estaba: el testigo las recibe con ese retraso. No probado: un clúster con las máquinas apagadas pero con su carpeta de estado aquí, y el rol `deployer` del gateway para `logs`.

`app_logs`, `status`, `drift` y las herramientas `telemetry_*` toman también el nombre (`cluster: "shop"`, del [inventario](inventory.md)), o `specFile` como antes. En la CLI, `status`, `logs` y `drift` toman un nombre donde tomaban el archivo de la spec.

## Límites

- **Sin panel web:** los logs se leen con [`logs`, `app_logs` o `stardust logs`](#logs); cuando los pods ya no los guardan, solo desde un testigo con telemetría.
- **Sin discos ni bases de datos.** Son apps sin estado; los datos van aparte ([PostgreSQL](postgresql.md), [MySQL](mysql.md), [Redis](redis.md) o un servicio externo).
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

**Imagen pública de Docker Hub (2026-12-07).** Clúster `redis2-do` (1 nodo de control y 2 `web`, `small`, en `nyc3`) con el agente 0.1.7 y la app `nginx` con `image: docker.io/library/nginx:1.29` y 2 réplicas. `apply` la desplegó fijada al digest que da Docker Hub para esa etiqueta, el mismo que se obtuvo desde fuera del clúster. El desplegador la siguió más de 8 minutos, junto con una app de ghcr.io, sin un solo error, también tras moverse de nodo dos veces.

### Desde Claude Code, con las herramientas MCP (2026-12-06)

Clúster `mcpapps-do` (1 nodo de control y 1 `web`, `small`, en `nyc3`) con la app `hello` y su archivo `secrets/hello.env`, todo por el servidor MCP como lo usa el agente:

| Paso | Resultado |
|---|---|
| `app_secrets` y `app_secrets_edit` (cambiar `GREETING`, agregar `COLOR`) | La página guardó los dos, cifrados; `app_secrets` los listó sin valores |
| `apps_plan` | Listó las 2 variables y dio un identificador |
| `apps_apply` con el spec cambiado después del plan | Se negó: "The spec or its secrets files changed since that apps_plan" |
| `apps_apply` con un plan nuevo | Las réplicas se reiniciaron y tenían los valores nuevos |
| `platform_plan` y `platform_apply` tras agregar `platform: { storage: true }` | Instaló los volúmenes: "Volumes: ready." |
| `destroy_plan` y `destroy` | Borró los 12 recursos; no quedó ninguna máquina ni disco |

Con `STARDUST_REGISTRY_TOKEN` en el entorno sin `STARDUST_REGISTRY_USER`, `apply` se negó antes de crear nada; el mensaje ahora dice cómo arreglarlo. La prueba también encontró que `destroy_plan` no buscaba discos cuando los volúmenes se instalaron con `platform_apply`; ya los busca.

**El primer `apply`, con secretos (2026-12-06).** Hasta ese día, el `plan` del MCP solo recibía el texto del spec, y el primer `apply` se negaba a desplegar una app con archivo de secretos porque no sabía de qué carpeta leerlo. Ahora `plan` recibe `specFile`. Probado por el MCP con el clúster `mcpsec-do` (1 nodo de control y 1 `web`, `small`, en `nyc3`) y una app en segundo plano con `secrets/worker.env` (2 variables cifradas) y una variable pública: `plan` con `specFile` y `apply` lo crearon en 4 min 48 s, y las tres variables llegaron al pod con sus valores. `destroy_plan` y `destroy` lo borraron sin dejar nada en DigitalOcean.
