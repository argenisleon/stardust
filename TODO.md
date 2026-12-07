# Pendientes

Lo que falta hacer en stardust, fuera de las pruebas. Lo que todavía no se probó en una nube está en [docs/pruebas.md](docs/pruebas.md#sin-probar-todavía); cuando una prueba lo cubra, se quita de allí.

Al terminar una tarea, se quita de aquí y se anota donde corresponda (la sección "Probado" del documento del tema, `docs/pruebas.md`).

## Necesitan algo de una persona

| Tarea | Qué hace falta | Para qué |
|---|---|---|
| Permisos del equipo en Infisical | Dar a los desarrolladores acceso a `goliiive-laravel` y no a `goliiive-infra`; revisar si el plan gratuito alcanza para 5 personas | Que nadie más que quien despliega tenga el token que borra los servidores |
| Llevar Goliiive de Sevalla a DigitalOcean | Un volcado de la base de Sevalla: solo el esquema para una copia de prueba (`mysqldump --no-data --routines --triggers <base>`), o esquema y datos para la migración real, acordando cuándo parar el worker y el scheduler de Sevalla | Las migraciones de Goliiive no corren desde cero (`2022_09_01_113611` declara dos veces `AddTipomapaToExperiencias`). Es el primer uso en producción. Ver abajo. |
| Probar `traffic: cloudflare` | Activar Load Balancing en la cuenta de Cloudflare (5 USD al mes) y un token con **Load Balancing: Monitors and Pools: Edit** y **Load Balancers: Edit** | Que los visitantes pasen solos a B, y que A vuelva a recibirlos tras la vuelta. |
| Probar un suplente en otra nube | Un token de Hetzner o de Vultr | Un suplente en la misma nube no protege de la caída de esa nube. |
| Borrar los tokens de prueba de DigitalOcean | Hacerlo en el panel | Ya no se usan: el autoscaler viejo, `autoscaler-2`, `autoscaler-3`, `despliegue`, `volumenes`, `despliegue-lb`, `autoscaler-lb`, y `stardust-pruebas-v3` si ya no hace falta. |

## Decisiones abiertas

Hoy funcionan con un valor por defecto; cambiar si hace falta.

- **Una contraseña o dos.** La misma `STARDUST_SECRETS_PASSWORD` cifra los tokens en `~/.stardust` y las variables de las apps en el repositorio. Separarlas antes de que otra persona despliegue Goliiive: compartiría la de las apps sin la de los tokens. Con Infisical, cada una sería un secreto con su propio acceso.

Decidido el 2026-12-07: los tokens y las contraseñas viven en Infisical Cloud y stardust los toma al arrancar (`docs/tokens.md`, "Credenciales en Infisical"), en vez del llavero del sistema. Goliiive: organización `goliiive`; sus variables de Laravel ya estaban en el proyecto `goliiive-laravel`, y `goliiive-infra` (vacío) es para los tokens de stardust.

## Mejoras propuestas

- **Soltar antes el disco de un nodo caído.** Cuando un nodo se apaga sin que su base suelte el disco, Kubernetes espera 6 minutos para forzarlo ([mysql.md](docs/mysql.md#perder-el-nodo-de-la-base-2026-12-07)). El agente del clúster podría ver en la API del proveedor que la máquina está apagada y marcar el nodo con `node.kubernetes.io/out-of-service`, que suelta el disco enseguida. Bajaría de unos 7 minutos a 1 o 2. Hay que probar que no suelta un disco de una máquina que sigue escribiendo.
- **Que el worker de Laravel vuelva en cuanto vuelve la base.** `queue:work` se sale al perder la conexión, y las esperas de reinicio de Kubernetes llegan a 5 minutos. Ver si Kubernetes 1.37 permite acortarlas en el kubelet desde la configuración de Talos.

## Para equipos

- **Desplegar desde GitHub Actions** (`deploy_workflow`, como `apps_workflow`): `plan` en cada PR que cambie el spec, con el costo en un comentario, y `apply` al unir con aprobación. El CI lee de Infisical con una identidad de máquina (`INFISICAL_TOKEN`), así ningún desarrollador tiene el token de despliegue. Falta: el workflow, un `plan`/`apply` que no dependa de los ids de 15 minutos de una sesión, y probarlo en el repositorio de Goliiive con permiso.

## Goliiive

Lo hecho: prueba del 4 de diciembre en DigitalOcean con una copia vacía (web, cola y tareas corrieron, HTTPS válido; la app respondía 500 por no tener tablas). Desde entonces ya existen: la imagen construida en GitHub Actions (`apps_workflow`), las variables importadas desde un `.env` a un archivo cifrado (`app_secrets_edit`), MySQL con copias, y suplente con failover y vuelta probados con MySQL.

Pasos cuando llegue el volcado:

1. Spec de Goliiive con el skill `stardust-design`: web, cola (`queue:work --timeout=420`) y tareas (`schedule:work`) con la misma imagen; MySQL en `platform`. Goliiive también necesita `DB_HOST_WRITE`.
2. Workflow de la imagen en el repositorio de Goliiive (`apps_workflow`), con permiso de la persona para subirlo, y finales de línea LF (con CRLF el entrypoint falla).
3. Variables: `infisical: { project: <goliiive-laravel>, environment: prod }` en cada app; ya probado con `dev` el 2026-12-07. Los tokens de stardust de la cuenta de DigitalOcean de Goliiive, en `goliiive-infra` (`prod`), creados con los permisos de `requirements`.
4. `plan` con `specFile`, costo, `apply`; restaurar el volcado; revisar la app en un dominio de prueba.
5. Para la migración real: suplente en otra nube, monitor, y el cambio de DNS.
