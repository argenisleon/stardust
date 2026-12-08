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

## Menos pasos en los paneles

`cloudflare_setup` ya crea el token de Cloudflare y la llave de R2, `spaces_setup` el bucket de Spaces y su llave, y `vultr_setup` los usuarios y llaves de Vultr (también el del testigo), cada uno desde una credencial de instalación (`docs/tokens.md`). Lo siguiente que las APIs permiten:

- **Google Cloud:** crear las cuentas de servicio, darles los roles de `requirements` y sus claves JSON, desde la sesión de `gcloud` de la persona. En la prueba del 2026-12-07 se hizo a mano con `gcloud` (proyecto, facturación, APIs, imagen de Talos, cuentas y claves): son los pasos a automatizar.

Los tokens de DigitalOcean y de Hetzner no se pueden crear por API: siguen en el panel.

## Google Cloud, tras la primera prueba (2026-12-07)

- **Autoscaler con menos permisos:** hoy necesita `roles/compute.securityAdmin` solo para actualizar las reglas de firewall, que listan la IP pública de cada nodo; ese rol también deja crear y borrar firewalls. Opciones: un rol a medida con `compute.firewalls.get/update` y `compute.networks.updatePolicy`, o que las reglas usen la etiqueta del clúster en vez de las IPs (si el agente llega a los nodos por la red privada).
- **Despliegue sin balanceador:** las direcciones de los nodos piden `roles/compute.loadBalancerAdmin`; bastaría `roles/compute.publicIpAdmin`. Medirlo en una prueba.
- **Borrar lo de la prueba** cuando no haga falta: el proyecto `stardust-pruebas` (con la imagen `talos-v1-14-7` y las cuentas `stardust-deploy`, `stardust-autoscaler` y `stardust-csi`), o solo sus claves. La cuenta personal con la que se enlazó la facturación tiene en él el rol *Billing Project Manager*.

- **Controlador de discos de DigitalOcean en el plano de control:** hoy puede caer en un nodo de trabajo; si ese nodo se cae, ningún disco se mueve hasta que el vigía lo marca (en Google, sin vigía, MySQL estuvo 30 minutos detenido). Moverlo y probarlo con un nodo caído.

## Para equipos

- **Desplegar Goliiive desde GitHub Actions** ([docs/ci.md](docs/ci.md), ya probado en un repositorio de prueba): una identidad de máquina con acceso a `goliiive-infra`, sus dos secretos en el repositorio de Goliiive, y `deploy_workflow` cuando exista el clúster real. Necesita permiso para tocar ese repositorio.

- **Suplente entre dos nubes, lo que falta:** solo `traffic: cloudflare` (ver arriba). Con PostgreSQL, MySQL, apps, el DNS y los avisos de un testigo, `failover` y la vuelta ya está probado.
- **Vultr, apagados bruscos** (`docs/vultr.md`, "Alta disponibilidad, discos HDD y `rollout`"): (1) una imagen queda corrupta en el nodo tras un apagado o reinicio brusco y sus contenedores caen con código 139. Los nodos llevan ya `image_pull_with_sync_fs`, pero **no está demostrado que lo evite**: en `ewr` no se reprodujo ni con la opción ni sin ella. Falta reproducirlo (probar en `mia`, en un nodo de control, y con las imágenes de Talos justo tras instalar), y detectar el caso (un contenedor de stardust que cae con 139 varias veces) para volver a descargar la imagen (`talosctl image remove`) o decir cómo. (2) Un nodo detenido en el instalador de la ISO no se rescata con `apply`. (3) `apply` desconecta las ISO de todos los nodos a la vez: hacerlo de uno en uno, esperando a cada nodo. (4) Tras un `rollout`, `plan` propone actualizar la configuración de Talos de todos los nodos: ver por qué.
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
