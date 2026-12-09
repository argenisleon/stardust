# Pendientes

Lo que falta hacer en stardust, fuera de las pruebas. Lo que todavía no se probó en una nube está en [docs/pruebas.md](docs/pruebas.md#sin-probar-todavía); cuando una prueba lo cubra, se quita de allí.

Al terminar una tarea, se quita de aquí y se anota donde corresponda (la sección "Probado" del documento del tema, `docs/pruebas.md`).

## Translate the docs to English

The README is in English since 2026-12-08 and the rule in `AGENTS.md` says everything is. Still in Spanish: every file in `docs/` and this file. Each one gets translated when it is next changed; translating them all at once is pending, updating the links between them (their anchors are Spanish headings).

## Necesitan algo de una persona

| Tarea | Qué hace falta | Para qué |
|---|---|---|
| Probar `traffic: cloudflare` | Activar Load Balancing en la cuenta de Cloudflare (5 USD al mes) y un token con **Load Balancing: Monitors and Pools: Edit** y **Load Balancers: Edit** | Que los visitantes pasen solos a B, y que A vuelva a recibirlos tras la vuelta. Y que `destroy` de cada uno deje bien Cloudflare (solo al otro, o sin balanceador y sin pools), que el renombrado de los pools viejos y la consulta de salud de los pools funcionen con la API real, y que el token no necesite más permisos para borrar. |
| Borrar los tokens de prueba de DigitalOcean | Hacerlo en el panel | Ya no se usan: el autoscaler viejo, `autoscaler-2`, `autoscaler-3`, `despliegue`, `volumenes`, `despliegue-lb`, `autoscaler-lb`, `testigo-telemetria`, y `stardust-pruebas-v3` si ya no hace falta. |
| Un solo llamador de la API de Vultr, con sus dos reintentos (límite de peticiones y dirección no autorizada) en todas las llamadas | Aprobar una imagen nueva del agente y, mejor, una prueba real en Vultr: `vultr-setup.ts`, `vultr-iso.ts` y `storage.ts` también corren dentro del clúster. Lo mismo para pasar `firewalls.ts` y `storage.ts` a `digitalocean-api.ts`, que ya usan las llamadas a DigitalOcean hechas desde el computador | Hoy cada reintento existe en un solo archivo, y las demás llamadas a Vultr fallan donde ese reintenta |

## Resiliencia entre nubes: del failover manual al automático

Plan acordado el 2026-12-08, en este orden; cada paso se apoya en el anterior y lleva su prueba real en dos nubes antes de darse por probado.

1. **El papel fuera del archivo (`pair`).** Hecho y [probado en DigitalOcean](docs/standby.md#prueba-de-la-pareja) el 2026-12-08: los dos specs llevan `pair`, el papel se lee de los clústeres y cada uno abre solo el puerto de sus bases al otro. Falta: probarlo entre dos nubes y con `traffic` (en [docs/pruebas.md](docs/pruebas.md#sin-probar-todavía)); y bajar de cuatro a tres las rondas de `plan` y `apply` para crear la pareja, haciendo que el `apply` del segundo espere a que el primero abra su firewall.
2. **Aprobar el failover desde el aviso.** Que el mensaje de ntfy traiga el plan resumido y un enlace para aprobar, y el agente dentro del suplente lo ejecute. Hoy `failover` solo se puede desde la computadora del dueño (`local` en `src/access.ts`). Necesita imagen nueva del agente.
3. **Que el principal se detenga solo** cuando no puede renovar su permiso con el testigo (un permiso con vencimiento): para sus apps y deja las bases en solo lectura. Una sola autoridad da el permiso (un testigo); el segundo testigo solo sirve DNS. Antes hay que medir qué hace hoy cada base cuando el suplente no responde: MySQL sigue sola a los 5 s (`src/mysql-sync.ts`); PostgreSQL, sin comprobar.
4. **Failover automático, opcional** y apagado por defecto: lo mismo que el paso 2, pero aprueba el testigo. Decidirlo con la experiencia de uso de los pasos 1 a 3. Cuatro pruebas: el principal apagado, aislado solo del suplente, aislado solo del testigo, y el testigo caído.
5. **Suplente más barato.** Mínimo: el suplente solo con las réplicas y sus grupos de apps en el mínimo, que crecen con el autoscaler (casi solo probar y documentar). En frío: una orden que despliega en otra nube, restaura la última copia y mueve el DNS, con un simulacro mensual automático.

## Gateway del equipo (fase 2 y siguientes)

La fase 1 está hecha ([docs/acceso-remoto.md](docs/acceso-remoto.md)): tokens con rol por clúster, herramientas filtradas, registro y la rama como fuente de verdad. También: ids de plan guardados en disco, límite de intentos, apply con dos personas y `env changes` en `apps_plan`. Falta:

- **Instalarlo dentro del clúster** desde `platform` (Deployment, Ingress con TLS, ServiceAccount con RBAC limitado, token de nube calculado por `requirements`), en vez de en una máquina aparte. Haría falta una imagen con `kubectl` y una etiqueta `vX.Y.Z` nueva.
- **OAuth 2.1** (el de la especificación de MCP) con GitHub o Google, para entrar sin pegar tokens y para usarlo desde claude.ai.
- **`rollout` por el gateway**, leyendo el spec de la rama en vez del texto que manda el agente.
- **Probar con un clúster real** lo hecho después de la fase 1 (solo tiene tests): ids de plan tras un reinicio, límite de intentos detrás de Caddy, dos personas en `shop-prod` y `env changes` en `apps_plan`. Cabe en la próxima prueba del gateway.

## Lo que encontró la prueba con un usuario nuevo (2026-12-08)

Ver [docs/flujo-usuario.md](docs/flujo-usuario.md#prueba-con-un-usuario-nuevo-8-de-diciembre-de-2026).

- **Quitar el bucket de R2 de los backups y su token** (`cloudflare_setup` los crea): `backups_remove` hoy solo borra el de Spaces.
- **Disco para las apps** (WordPress, cualquier app que guarde archivos): hoy no tienen, y lo que escriben se pierde al reiniciar. Decidir entre un disco por app (una sola réplica, o un disco compartido que DigitalOcean y Vultr no dan), o documentar el bucket de objetos como la forma de stardust.
- **La telemetría por defecto** ya no exige DigitalOcean: el testigo de métricas puede ir en DigitalOcean, Vultr o Google Cloud, y el skill lo pone por omisión en uno que no usa ningún clúster. Sigue pidiendo una cuenta en una tercera nube: decidir si el skill pregunta primero cuando la persona no la tiene, o si acepta la nube del clúster avisando que una caída de esa nube se lleva a la vez las métricas y los avisos.
- **Repetir la prueba en Vultr** cuando la cuenta vuelva a dejar crear usuarios, hasta el despliegue.

## Decisiones abiertas

Hoy funcionan con un valor por defecto; cambiar si hace falta.


Decidido el 2026-12-07: los tokens y las contraseñas viven en Infisical Cloud y stardust los toma al arrancar (`docs/tokens.md`, "Credenciales en Infisical"), en vez del llavero del sistema.

## Tiempo de despliegue

`apply` hace lo de dentro del clúster como pasos con dependencias, varios a la vez desde el 2026-12-08 (`src/steps.ts`, `src/cluster-steps.ts`; [plataforma.md](docs/plataforma.md#los-pasos-de-apply)): de 8 min 20 s a 3 min 52 s.

Medido en DigitalOcean el 2026-12-07 ([tiempos por paso](docs/plataforma.md#probado-en-digitalocean-el-7-de-diciembre-de-2026)): 16 min 31 s, de los que 8 min 11 s son las máquinas y 8 min 20 s lo de dentro. Por lo que ahorra cada cosa:

- **Hecho en DigitalOcean: la cache** ([cache.md](docs/cache.md)) guarda la imagen de Talos en la cuenta; con ella el mismo `apply` tardó 7 min 45 s. Falta de la cache:
  - **Hecho: el registro** de las imágenes de contenedores ([cache.md](docs/cache.md#el-registro)), con autoescalado, llenado (`cache --fill`) y la comprobación de que responde antes de cada plan. El disco lleno lo vigila la propia máquina, que para el registro al 90 %.
  - **Nada borra imágenes viejas del registro:** cuando el disco se llena hay que ampliarlo. Ver si conviene borrar lo que lleva más tiempo sin pedirse.
  - **Los nodos esperan minutos a un registro caído.** `plan` ya lo avisa; ver si Talos deja acortar esa espera en la configuración de los espejos.
  - **Llenar el registro antes del primer despliegue:** `cache --fill` lo llena con lo que tienen los nodos de un clúster que ya corre; para uno que aún no existe haría falta la lista de imágenes de un spec, que hoy stardust no tiene en un solo sitio.
  - **El agente de stardust pesa 157 MB** y se baja en 2 nodos (11 s cada uno): ver si la imagen puede ser más pequeña.
  - **Los manifiestos** de cert-manager, CloudNativePG y el plugin, guardados en la cache en vez de leerlos de GitHub en cada `apply`.
  - **Otras nubes:** en Vultr es una ISO y en Google Cloud la imagen ya se sube una vez por fuera.
- **El balanceador:** medido el 2026-12-08, OpenTofu lo espera 1 min 40 s, y los nodos quedan arrancados (`bootstrap`) unos 35 s después de crearse. No esperarlo ahorraría como mucho 1 minuto, y solo con balanceador, a cambio de partir el `apply` de OpenTofu en dos (`-exclude`) con el estado a medio mover al clúster. Por ahora no compensa; el camino más largo es PostgreSQL (3 min 32 s).
- **PostgreSQL más corto:** casi todo es crear la base con sus 2 instancias. No esperar su primera copia completa se probó el 2026-12-08 y se descartó: la copia de una base nueva tardó 11 s (el `apply` bajó solo 16 s), no compensa dejarla sin copia restaurable.
- **Sin decidir:** crear varias bases a la vez (sin probar: varios discos pedidos al proveedor al mismo tiempo en un clúster recién creado).
- **Vultr:** las máquinas tardan 4 min 41 s contra 1 min 50 s en DigitalOcean; una imagen de Talos ya instalada evitaría arrancar desde la ISO y reiniciar. En Google Cloud, con 3 nodos de control, `apply` ya no espera al balanceador de la API (de 5 min 49 s a 3 min 22 s); queda la creación del servicio *backend* del balanceador (1 min 24 s a 1 min 54 s), que solo empieza tras las máquinas.

## Menos pasos en los paneles

`cloudflare_setup` ya crea el token de Cloudflare y la llave de R2, `spaces_setup` el bucket de Spaces y su llave, y `vultr_setup` los usuarios y llaves de Vultr (también el del testigo), cada uno desde una credencial de instalación (`docs/tokens.md`). Lo siguiente que las APIs permiten:


Los tokens de DigitalOcean y de Hetzner no se pueden crear por API: siguen en el panel.

## Google Cloud, tras la primera prueba (2026-12-07)

- **`gcp_setup` para el testigo:** hoy solo toma el spec de un clúster, así que el proyecto, la API de Compute Engine y la cuenta de servicio del testigo en Google Cloud (`provider: gcp`, con los tres roles de `requirements`) se hacen a mano. Que tome también el spec de un testigo, como `vultr_setup`.

- **`gcp_setup` en un proyecto nuevo:** crear el proyecto y enlazar la facturación no se probó en real: la cuenta de `gcloud` de las pruebas no tiene *Billing Account User* en ninguna cuenta de facturación (el plan lo detecta y lo explica). Para probarlo, quien administra la facturación de `stardust-pruebas` le da ese rol, y se repite con un proyecto nuevo, que se borra al terminar.

- **Borrar lo de la prueba** cuando no haga falta: el proyecto `stardust-pruebas` (con la imagen `talos-v1-14-7`, el rol a medida `stardustFirewallRules` y las cuentas `stardust-deploy`, `stardust-autoscaler` y `stardust-volumes`, sin claves desde el 8 de diciembre). La cuenta personal con la que se enlazó la facturación tiene en él el rol *Billing Project Manager*.


## Para equipos

- **Suplente entre dos nubes, lo que falta:** solo `traffic: cloudflare` (ver arriba). Con PostgreSQL, MySQL, apps, el DNS y los avisos de un testigo, `failover` y la vuelta ya está probado.
- **Vultr, apagados bruscos** (`docs/vultr.md`, "Alta disponibilidad, discos HDD y `rollout`"): (1) una imagen queda corrupta en el nodo tras un apagado o reinicio brusco y sus contenedores caen con código 139. Los nodos llevan ya `image_pull_with_sync_fs`, pero **no está demostrado que lo evite**: no se reprodujo en `ewr` ni en `mia`, con `halt`, con la ISO desconectada ni con `reboot` durante la descarga, ni con la opción ni sin ella. Falta reproducirlo (lo no probado: las imágenes de Talos justo tras instalar, un clúster de 3 nodos de control con discos, y el controlador de discos arrancando durante el reinicio), y detectar el caso (un contenedor de stardust que cae con 139 varias veces) para volver a descargar la imagen (`talosctl image remove`) o decir cómo.
- **Usuarios de `vultr_setup`:** los tres probados en clústeres reales el 2026-12-07: despliegue y discos (`docs/standby.md`), y el autoscaler creciendo y encogiéndose (`docs/tokens.md`). Queda por borrar a mano en Vultr la llave `csi` y el usuario `stardust-pruebas` con su política `stardust-pruebas-k8s`, si ya no se usan.
- **Ambientes aislados en DigitalOcean:** un token vale para toda la cuenta, así que el de prueba puede tocar producción. Decidir si se recomienda un equipo de DigitalOcean por ambiente y cómo lo comprobaría `check`.

## Para apps que hoy corren en un PaaS

Lo que hace falta para llevar a stardust una app de producción como las de Sevalla o Heroku:

- **El tráfico de un dominio raíz entre dos clústeres.** El DNS de los testigos solo sirve una subzona delegada, así que un dominio raíz solo puede ir con `traffic: cloudflare`, que no se ha probado (necesita Load Balancing de pago).
- **IP de salida fija.** Las apps salen a internet por la IP de su nodo, que cambia con el autoscaler; una base de afuera (AWS RDS) solo se puede cerrar a los clústeres con una IP de salida que no cambie.

## Lo que no ve `check` (2026-12-08)

- **Un archivo de variables (`secrets:`) que no existe, o una app con `infisical:` cuyo proyecto no se puede leer.** `plan` dijo que nada fallaría y `apply` habría creado las máquinas para fallar en el paso que revisa las variables. Probar que cada archivo exista y se descifre, y que cada proyecto y entorno de Infisical se lea con las credenciales que usará el clúster, antes de planear.
