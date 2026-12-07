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
| Borrar los tokens de prueba de DigitalOcean | Hacerlo en el panel | Ya no se usan: el autoscaler viejo, `autoscaler-2`, `autoscaler-3`, `despliegue`, `volumenes`, `despliegue-lb`, `autoscaler-lb`, `testigo-telemetria`, y `stardust-pruebas-v3` si ya no hace falta. |

## Decisiones abiertas

Hoy funcionan con un valor por defecto; cambiar si hace falta.

- **Una contraseña o dos.** La misma `STARDUST_SECRETS_PASSWORD` cifra los tokens en `~/.stardust` y las variables de las apps en el repositorio. Separarlas antes de que otra persona despliegue Goliiive: compartiría la de las apps sin la de los tokens. Con Infisical, cada una sería un secreto con su propio acceso.

Decidido el 2026-12-07: los tokens y las contraseñas viven en Infisical Cloud y stardust los toma al arrancar (`docs/tokens.md`, "Credenciales en Infisical"), en vez del llavero del sistema. Goliiive: organización `goliiive`; sus variables de Laravel ya estaban en el proyecto `goliiive-laravel`, y `goliiive-infra` (vacío) es para los tokens de stardust.

## Menos pasos en los paneles

`cloudflare_setup` ya crea el token de Cloudflare y la llave de R2, y `vultr_setup` los usuarios y llaves de Vultr, cada uno desde una credencial de instalación (`docs/tokens.md`). Lo siguiente que las APIs permiten:

- **Google Cloud:** crear las cuentas de servicio, darles los roles de `requirements` y sus claves JSON, desde la sesión de `gcloud` de la persona.
- **Vultr, nodos nuevos sin `apply`:** con la llave de instalación, `apply` permite las direcciones de los nodos en *Access Control*. Falta hacerlo también en `rollout` y cuando el autoscaler crea un nodo (hoy: `vultr_setup_plan` a mano). Visto en la prueba real: el nodo que creó el autoscaler no estaba permitido para la llave de discos hasta correr `vultr-setup`. Desde el clúster pediría la llave de instalación dentro, que puede crear usuarios: mejor desde esta computadora.
- **Vultr, el testigo:** `vultr_setup` solo cubre los clústeres; el testigo en Vultr sigue pidiendo su llave a mano.
- **DigitalOcean Spaces:** el bucket de las copias y una llave limitada a él (`/v2/spaces/keys`), para quien no use R2.

Los tokens de DigitalOcean y de Hetzner no se pueden crear por API: siguen en el panel.

## Para equipos

- **Desplegar Goliiive desde GitHub Actions** ([docs/ci.md](docs/ci.md), ya probado en un repositorio de prueba): una identidad de máquina con acceso a `goliiive-infra`, sus dos secretos en el repositorio de Goliiive, y `deploy_workflow` cuando exista el clúster real. Necesita permiso para tocar ese repositorio.

- **Cambiar las instancias de una base que ya existe:** `platform` solo crea las bases; subir `instances` en el spec no hace nada. Un suplente exige 2 en el principal, y en la prueba entre nubes hubo que subirlas con `kubectl` ([docs/standby.md](docs/standby.md#prueba-entre-dos-nubes)).
- **Suplente entre dos nubes, lo que falta:** con MySQL, con el monitor y con `traffic: cloudflare`. Con apps, el DNS de un testigo, `failover` y la vuelta ya está probado.
- **`apps` no actualiza el spec aplicado:** tras cambiar un dominio con `apps`, el suplente compara con el spec viejo del principal y se niega hasta un `apply` completo ([docs/standby.md](docs/standby.md#con-apps-visitantes-y-la-vuelta)).
- **Usuarios de `vultr_setup`:** los tres probados en clústeres reales el 2026-12-07: despliegue y discos (`docs/standby.md`), y el autoscaler creciendo y encogiéndose (`docs/tokens.md`). Queda por borrar a mano en Vultr la llave `csi` y el usuario `stardust-pruebas` con su política `stardust-pruebas-k8s`, si ya no se usan.
- **Vigía de nodos apagados en Vultr:** hoy solo pregunta a DigitalOcean. Necesita una imagen nueva del agente.
- **Probar un segundo ambiente de verdad** ([docs/ambientes.md](docs/ambientes.md)): crear producción a partir de prueba con el agente, desplegarlo, y promover una versión con un pull request. Lo hecho hasta ahora no creó servidores.
- **Ambientes aislados en DigitalOcean:** un token vale para toda la cuenta, así que el de prueba puede tocar producción. Decidir si se recomienda un equipo de DigitalOcean por ambiente y cómo lo comprobaría `check`.

## Goliiive

Lo hecho: prueba del 4 de diciembre en DigitalOcean con una copia vacía (web, cola y tareas corrieron, HTTPS válido; la app respondía 500 por no tener tablas). Desde entonces ya existen: la imagen construida en GitHub Actions (`apps_workflow`), las variables importadas desde un `.env` a un archivo cifrado (`app_secrets_edit`), MySQL con copias, y suplente con failover y vuelta probados con MySQL.

Pasos cuando llegue el volcado:

1. Spec de Goliiive con el skill `stardust-design`: web, cola (`queue:work --timeout=420`) y tareas (`schedule:work`) con la misma imagen; MySQL en `platform`. Goliiive también necesita `DB_HOST_WRITE`.
2. Workflow de la imagen en el repositorio de Goliiive (`apps_workflow`), con permiso de la persona para subirlo, y finales de línea LF (con CRLF el entrypoint falla).
3. Variables: `infisical: { project: <goliiive-laravel>, environment: prod }` en cada app; ya probado con `dev` el 2026-12-07. Los tokens de stardust de la cuenta de DigitalOcean de Goliiive, en `goliiive-infra` (`prod`), creados con los permisos de `requirements`.
4. `plan` con `specFile`, costo, `apply`; restaurar el volcado; revisar la app en un dominio de prueba.
5. Para la migración real: suplente en otra nube, monitor, y el cambio de DNS.
