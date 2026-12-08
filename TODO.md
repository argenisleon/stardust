# Pendientes

Lo que falta hacer en stardust, fuera de las pruebas. Lo que todavía no se probó en una nube está en [docs/pruebas.md](docs/pruebas.md#sin-probar-todavía); cuando una prueba lo cubra, se quita de allí.

Al terminar una tarea, se quita de aquí y se anota donde corresponda (la sección "Probado" del documento del tema, `docs/pruebas.md`).

## Necesitan algo de una persona

| Tarea | Qué hace falta | Para qué |
|---|---|---|
| Permisos del equipo en Infisical | Dar a los desarrolladores acceso a `goliiive-laravel` y no a `goliiive-infra`; revisar si el plan gratuito alcanza para 5 personas | Que nadie más que quien despliega tenga el token que borra los servidores |
| Llevar Goliiive de Sevalla a DigitalOcean | Un volcado de la base de Sevalla: solo el esquema para una copia de prueba (`mysqldump --no-data --routines --triggers <base>`), o esquema y datos para la migración real, acordando cuándo parar el worker y el scheduler de Sevalla | Las migraciones de Goliiive no corren desde cero (`2022_09_01_113611` declara dos veces `AddTipomapaToExperiencias`). Es el primer uso en producción. Ver abajo. |
| Probar `traffic: cloudflare` | Activar Load Balancing en la cuenta de Cloudflare (5 USD al mes) y un token con **Load Balancing: Monitors and Pools: Edit** y **Load Balancers: Edit** | Que los visitantes pasen solos a B, y que A vuelva a recibirlos tras la vuelta. |
| Borrar los tokens de prueba de DigitalOcean | Hacerlo en el panel | Ya no se usan: el autoscaler viejo, `autoscaler-2`, `autoscaler-3`, `despliegue`, `volumenes`, `despliegue-lb`, `autoscaler-lb`, `testigo-telemetria`, y `stardust-pruebas-v3` si ya no hace falta. |

## Gateway del equipo (fase 2 y siguientes)

La fase 1 está hecha ([docs/acceso-remoto.md](docs/acceso-remoto.md)): tokens con rol por clúster, herramientas filtradas, registro y la rama como fuente de verdad. Falta:

- **`apps_plan` debería decir qué variables de `env` cambian**: en la prueba del gateway, cambiar `GREETING` mostró lo mismo que no cambiar nada, aunque `apps_apply` lo aplicó.
- **Instalarlo dentro del clúster** desde `platform` (Deployment, Ingress con TLS, ServiceAccount con RBAC limitado, token de nube calculado por `requirements`), en vez de en una máquina aparte. Haría falta una imagen con `kubectl` y una etiqueta `vX.Y.Z` nueva.
- **Apply con dos personas**: una opción por clúster para que quien aplica no pueda ser quien hizo el plan, en producción.
- **OAuth 2.1** (el de la especificación de MCP) con GitHub o Google, para entrar sin pegar tokens y para usarlo desde claude.ai.
- **`rollout` por el gateway**, leyendo el spec de la rama en vez del texto que manda el agente.
- **Ids de plan que sobreviven a un reinicio**: hoy viven en memoria, y tras reiniciar el gateway hay que repetir el `_plan`.
- **Límite de intentos** con tokens inválidos.

## Decisiones abiertas

Hoy funcionan con un valor por defecto; cambiar si hace falta.

- **Una contraseña o dos.** La misma `STARDUST_SECRETS_PASSWORD` cifra los tokens en `~/.stardust` y las variables de las apps en el repositorio. Separarlas antes de que otra persona despliegue Goliiive: compartiría la de las apps sin la de los tokens. Con Infisical, cada una sería un secreto con su propio acceso.

Decidido el 2026-12-07: los tokens y las contraseñas viven en Infisical Cloud y stardust los toma al arrancar (`docs/tokens.md`, "Credenciales en Infisical"), en vez del llavero del sistema. Goliiive: organización `goliiive`; sus variables de Laravel ya estaban en el proyecto `goliiive-laravel`, y `goliiive-infra` (vacío) es para los tokens de stardust.

## Tiempo de despliegue

`apply` ya hace lo de dentro del clúster como pasos con dependencias (`src/steps.ts`, `src/cluster-steps.ts`; [plataforma.md](docs/plataforma.md#los-pasos-de-apply)), todavía uno a la vez.

Medido en DigitalOcean el 2026-12-07 ([tiempos por paso](docs/plataforma.md#probado-en-digitalocean-el-7-de-diciembre-de-2026)): 16 min 31 s, de los que 8 min 11 s son las máquinas y 8 min 20 s lo de dentro. Por lo que ahorra cada cosa:

- **Hecho en DigitalOcean: la cache** ([cache.md](docs/cache.md)) guarda la imagen de Talos en la cuenta; con ella el mismo `apply` tardó 7 min 45 s. Falta de la cache:
  - **Medir los permisos** del token de la cache con un token limitado (hace falta crear uno en DigitalOcean con los permisos de `requirements`), y un clúster con `cache` y solo `image: read`. El de autoescalado limitado (15 permisos) sí se probó.
  - **Hecho: el registro** de las imágenes de contenedores ([cache.md](docs/cache.md#el-registro)), con autoescalado, llenado (`cache --fill`) y la comprobación de que responde antes de cada plan. Falta probar: reemplazar su máquina conservando el disco, y el disco lleno.
  - **La vista previa de `rollout`** dice que nada cambia cuando lo único que cambia es el registro de los nodos: debería decirlo.
  - **Los nodos esperan minutos a un registro caído.** `plan` ya lo avisa; ver si Talos deja acortar esa espera en la configuración de los espejos.
  - **`Warning: staged_if_needing_reboot is not supported on Talos 1.14+`** aparece en cada `apply` desde que la rama principal lo añadió a la configuración de los nodos: revisar si sigue haciendo lo que se esperaba.
  - **Llenar el registro antes del primer despliegue:** `cache --fill` lo llena con lo que tienen los nodos de un clúster que ya corre; para uno que aún no existe haría falta la lista de imágenes de un spec, que hoy stardust no tiene en un solo sitio.
  - **El agente de stardust pesa 157 MB** y se baja en 2 nodos (11 s cada uno): ver si la imagen puede ser más pequeña.
  - **Los manifiestos** de cert-manager, CloudNativePG y el plugin, guardados en la cache en vez de leerlos de GitHub en cada `apply`.
  - **Otras nubes:** en Vultr es una ISO y en Google Cloud la imagen ya se sube una vez por fuera.
- **Fase 2: pasos a la vez.** Los operadores de PostgreSQL (cert-manager, CloudNativePG y el plugin: 2 min 54 s) pueden correr mientras se instalan los discos y MySQL (1 min 39 s), y Traefik (19 s) también: ahorra cerca de 2 minutos. Antes hay que separar la comprobación de la instalación de PostgreSQL, que lee la clase de discos (por eso cert-manager espera a los discos). También hay que decidir cómo se muestra el progreso de varios pasos a la vez.
- **El balanceador** (2 min 22 s): ver si `apply` espera por él antes de seguir con lo de dentro, y si puede no esperar.
- **Sin decidir:** no esperar la primera copia completa de PostgreSQL antes de desplegar las apps (la base estaría unos minutos sin copia restaurable), y crear varias bases a la vez (sin probar: varios discos pedidos al proveedor al mismo tiempo en un clúster recién creado).
- **Vultr y Google Cloud:** las máquinas tardan más del doble que en DigitalOcean (4 min 41 s y 5 min 32 s contra 1 min 50 s). En Vultr, una imagen de Talos ya instalada evitaría arrancar desde la ISO y reiniciar.

## Menos pasos en los paneles

`cloudflare_setup` ya crea el token de Cloudflare y la llave de R2, `spaces_setup` el bucket de Spaces y su llave, y `vultr_setup` los usuarios y llaves de Vultr (también el del testigo), cada uno desde una credencial de instalación (`docs/tokens.md`). Lo siguiente que las APIs permiten:


Los tokens de DigitalOcean y de Hetzner no se pueden crear por API: siguen en el panel.

## Google Cloud, tras la primera prueba (2026-12-07)

- **`gcp_setup` en un proyecto nuevo:** crear el proyecto y enlazar la facturación no se probó en real: la cuenta de `gcloud` de las pruebas no tiene *Billing Account User* en ninguna cuenta de facturación (el plan lo detecta y lo explica). Para probarlo, quien administra la facturación de `stardust-pruebas` le da ese rol, y se repite con un proyecto nuevo, que se borra al terminar.

- **Despliegue sin balanceador:** las direcciones de los nodos piden `roles/compute.loadBalancerAdmin`; bastaría `roles/compute.publicIpAdmin`. Medirlo en una prueba.
- **Borrar lo de la prueba** cuando no haga falta: el proyecto `stardust-pruebas` (con la imagen `talos-v1-14-7` y las cuentas `stardust-deploy`, `stardust-autoscaler` y `stardust-csi`), o solo sus claves. La cuenta personal con la que se enlazó la facturación tiene en él el rol *Billing Project Manager*.


## Para equipos

- **Desplegar Goliiive desde GitHub Actions** ([docs/ci.md](docs/ci.md), ya probado en un repositorio de prueba): una identidad de máquina con acceso a `goliiive-infra`, sus dos secretos en el repositorio de Goliiive, y `deploy_workflow` cuando exista el clúster real. Necesita permiso para tocar ese repositorio.

- **Suplente entre dos nubes, lo que falta:** solo `traffic: cloudflare` (ver arriba). Con PostgreSQL, MySQL, apps, el DNS y los avisos de un testigo, `failover` y la vuelta ya está probado.
- **Vultr, apagados bruscos** (`docs/vultr.md`, "Alta disponibilidad, discos HDD y `rollout`"): (1) una imagen queda corrupta en el nodo tras un apagado o reinicio brusco y sus contenedores caen con código 139. Los nodos llevan ya `image_pull_with_sync_fs`, pero **no está demostrado que lo evite**: no se reprodujo en `ewr` ni en `mia`, con `halt`, con la ISO desconectada ni con `reboot` durante la descarga, ni con la opción ni sin ella. Falta reproducirlo (lo no probado: las imágenes de Talos justo tras instalar, un clúster de 3 nodos de control con discos, y el controlador de discos arrancando durante el reinicio), y detectar el caso (un contenedor de stardust que cae con 139 varias veces) para volver a descargar la imagen (`talosctl image remove`) o decir cómo. (2) Un nodo detenido en el instalador de la ISO no se rescata con `apply`. (3) `apply` desconecta las ISO de todos los nodos a la vez: hacerlo de uno en uno, esperando a cada nodo. (4) Tras un `rollout`, `plan` propone actualizar la configuración de Talos de todos los nodos: ver por qué.
- **Usuarios de `vultr_setup`:** los tres probados en clústeres reales el 2026-12-07: despliegue y discos (`docs/standby.md`), y el autoscaler creciendo y encogiéndose (`docs/tokens.md`). Queda por borrar a mano en Vultr la llave `csi` y el usuario `stardust-pruebas` con su política `stardust-pruebas-k8s`, si ya no se usan.
- **Ambientes aislados en DigitalOcean:** un token vale para toda la cuenta, así que el de prueba puede tocar producción. Decidir si se recomienda un equipo de DigitalOcean por ambiente y cómo lo comprobaría `check`.

## Goliiive

Lo hecho: prueba del 4 de diciembre en DigitalOcean con una copia vacía (web, cola y tareas corrieron, HTTPS válido; la app respondía 500 por no tener tablas). Desde entonces ya existen: la imagen construida en GitHub Actions (`apps_workflow`), las variables importadas desde un `.env` a un archivo cifrado (`app_secrets_edit`), MySQL con copias, y suplente con failover y vuelta probados con MySQL.

Pasos cuando llegue el volcado:

1. Spec de Goliiive con el skill `stardust-design`: web, cola (`queue:work --timeout=420`) y tareas (`schedule:work`) con la misma imagen; MySQL en `platform`. Goliiive también necesita `DB_HOST_WRITE`.
2. Workflow de la imagen en el repositorio de Goliiive (`apps_workflow`), con permiso de la persona para subirlo, y finales de línea LF (con CRLF el entrypoint falla).
3. Variables: `infisical: { project: <goliiive-laravel>, environment: prod }` en cada app; ya probado con `dev` el 2026-12-07. Los tokens de stardust de la cuenta de DigitalOcean de Goliiive, en `goliiive-infra` (`prod`), creados con los permisos de `requirements`.
4. `plan` con `specFile`, costo, `apply`; restaurar el volcado; revisar la app en un dominio de prueba.
5. Para la migración real: suplente en otra nube, monitor, y el cambio de DNS.
