# Pruebas en nubes reales

Índice de todo lo probado de verdad, con clústeres reales, y de lo que falta. Cada prueba está escrita en el documento de su tema; aquí solo va el resumen y el enlace. Las pruebas automáticas (`bun run test`) no cuentan aquí.

Al terminar una prueba real: escriba su sección en el documento del tema (pasos, tiempos, lo que encontró y lo que no se probó), agregue una fila aquí y quite de "Sin probar todavía" lo que haya cubierto.

## Pruebas hechas

| Fecha | Qué | Nube / región | Resultado | Dónde |
|---|---|---|---|---|
| 2026-12-02 | Primer despliegue completo: imagen de Talos, despliegue, red, escalado horizontal y vertical, `destroy` | DigitalOcean, nyc3 | 3 nodos en `Ready` en 1 min 50 s; `destroy` de 16 de 16 en 28 s | [digitalocean.md](digitalocean.md#lo-que-ya-está-comprobado-en-una-cuenta-real) |
| sin fecha | Alta disponibilidad (3 nodos de control, 2 balanceadores) | DigitalOcean | 0 fallos en 81 065 peticiones (vertical) | [digitalocean.md](digitalocean.md#alta-disponibilidad) |
| sin fecha | Autoescalado de 2 a 4 nodos | DigitalOcean | Subida en 62 s; 93 533 peticiones sin fallos | [digitalocean.md](digitalocean.md#autoescalado) |
| 2026-12-03 | Volúmenes (fase 1): `storage`, mover el pod, ampliar, `destroy` con discos | DigitalOcean | Datos idénticos; cortes de 13 a 20 s | [volumenes.md](volumenes.md#lo-que-está-comprobado) |
| 2026-12-03 | Volúmenes (fase 2): `rollout`, autoescalado y nodo caído | DigitalOcean | Con el arreglo, corte de 9 s; nodo apagado recuperado en 369 s | [volumenes.md](volumenes.md#segunda-prueba-rollout-autoescalado-y-nodo-caído) |
| 2026-12-03 | Canine con volumen y PostgreSQL como add-on (Canine ya retirado) | DigitalOcean | Datos idénticos; app 309 s sin responder en el primer vaciado | [volumenes.md](volumenes.md#tercera-prueba-canine) |
| 2026-12-03 | Vaciar nodos con Canine (agente 0.1.3) | DigitalOcean | La app volvió sola en 75 y 78 s | [volumenes.md](volumenes.md#cuarta-prueba-vaciar-nodos-con-canine) |
| sin fecha | Traefik con dos vaciados, sin Canine | DigitalOcean | 5 250 de 5 250 conexiones; fallos sueltos de unos 5 y 6 s al vaciar | [volumenes.md](volumenes.md#problemas-encontrados) |
| 2026-12-03 | Spaces acepta SSE-C | DigitalOcean Spaces, nyc3 | Sin la clave, rechazado (400/501) | [postgresql.md](postgresql.md#cifrado) |
| 2026-12-03 y 04 | PostgreSQL: crear, vaciar el nodo, matar el principal, PITR, perder el clúster | DigitalOcean | 0 de 633 escrituras perdidas; al perder el clúster se perdieron 122 s | [postgresql.md](postgresql.md#prueba-en-digitalocean) |
| sin fecha | Autoescalado con PostgreSQL y `safe-to-evict` (puesto a mano) | DigitalOcean | Quitó el nodo en 12 min sin cortar escrituras | [postgresql.md](postgresql.md#problemas-encontrados) |
| 2026-12-04 | Cambio de tamaño de ida y vuelta (`resize_disk = false`) | DigitalOcean, nyc3 | `small` → `medium` → `small`, 4 min 14 s cada uno | [digitalocean.md](digitalocean.md#cambio-de-tamaño-de-ida-y-vuelta) |
| 2026-12-04 | Apps: despliegue, `git push`, HPA, vaciado, volver a una versión | DigitalOcean, nyc3 | De push a versión nueva en 42 s; 11 de unas 82 000 peticiones fallaron al vaciar | [apps.md](apps.md#prueba-en-digitalocean) |
| 2026-12-04 | Contraseñas de las apps: `secrets-set`, `apps --yes`, `database:` | DigitalOcean | Clúster y 2 apps en 207 s; cambio aplicado en 42 s | [apps.md](apps.md#contraseñas) |
| 2026-12-04 | `platform` completa con un solo `apply` | DigitalOcean | Todo en 12 minutos; repetirlo, 12 s sin cambios | [plataforma.md](plataforma.md) |
| 2026-12-04 | MySQL: crear, copia, listar y recuperar (app Laravel); `apps-env` | DigitalOcean | 400 filas con la misma suma de comprobación; 31 variables en 3 apps | [mysql.md](mysql.md) |
| 2026-12-04 | Réplica de PostgreSQL entre clústeres (desde el bucket) | DigitalOcean, nyc3 → sfo3 | Promovida en 59 s; 3 711 filas sin huecos | [postgresql.md](postgresql.md#prueba-de-la-réplica-entre-clústeres) |
| 2026-12-04 | PostgreSQL con copias en Cloudflare R2 | DigitalOcean nyc3 + R2 | Restauradas 1 999 filas en 2 min 8 s | [postgresql.md](postgresql.md#prueba-con-cloudflare-r2) |
| 2026-12-04 | Réplica síncrona de PostgreSQL (`--sync`) | DigitalOcean, nyc3 → tor1 | 0 de 330 filas confirmadas perdidas; 23 ms por commit | [postgresql.md](postgresql.md#prueba-de-la-réplica-síncrona) |
| 2026-12-05 | Réplica semisíncrona de MySQL en otro clúster | DigitalOcean, nyc3 → tor1 | 0 de 218 filas confirmadas perdidas; promovida en 11 s | [mysql.md](mysql.md#prueba-de-la-réplica-en-otro-clúster) |
| 2026-12-05 | Segunda réplica `--sync` de PostgreSQL (contraseña copiada) | DigitalOcean, nyc3 → tor1 | 0 de 291 filas confirmadas perdidas | [mysql.md](mysql.md#prueba-de-la-réplica-en-otro-clúster) |
| 2026-12-05 | Monitor de sincronía en Cloudflare (Worker + D1) | DigitalOcean nyc3 / tor1 + Cloudflare | «no responde» 3 min 40 s después del último informe | [monitor.md](monitor.md#prueba) |
| 2026-12-05 y 06 | Testigo: crear, `--test`, «no responde», «resuelto», reemplazo | DigitalOcean, sfo3 (testigo) + nyc3 | Creado en 2 min 7 s; «no responde» en 3 min 51 s | [witness.md](witness.md#prueba) |
| 2026-12-06 | DNS en el testigo (PowerDNS) y `failover` | DigitalOcean nyc3 / tor1 / sfo3 + Cloudflare | DNS en B en unos 6 s (30 s en resolvers); `failover` en 72 s | [witness.md](witness.md#prueba-del-dns) |
| 2026-12-06 | Vuelta: el principal viejo como suplente del nuevo (A → B → A) | DigitalOcean nyc3 / tor1 / sfo3 + Cloudflare | A borró su base vieja y sus 2 discos y copió las 150 filas de B en 2 min 31 s; DNS a A en 3 s al parar B | [standby.md](standby.md#prueba-de-la-vuelta) |
| 2026-12-06 | `failover` con el principal apagado, y su vuelta como suplente | DigitalOcean nyc3 / tor1 / sfo3 + Cloudflare | DNS en B a los 28 s; `failover` en 2 min 50 s; al volver A, el DNS siguió en B; A se reincorporó en 2 min 38 s | [standby.md](standby.md#prueba-con-a-sin-responder) |
| 2026-12-06 | Vuelta (A → B → A) con MySQL, por el MCP | DigitalOcean | Vea la sección | [standby.md](standby.md#mysql-ida-y-vuelta-por-el-mcp) |
| 2026-12-06 | `destroy --delete-volumes` borra también la etiqueta de los discos | DigitalOcean | Sin etiquetas `stardust-<nombre>-volumes` tras borrar 2 clústeres | [volumenes.md](volumenes.md#2-destroy) |
| 2026-12-06 | Suplente y `failover` por el MCP | DigitalOcean, nyc3 → tor1 | `failover` en 73 s; 175 filas | [standby.md](standby.md#probado-por-el-mcp) |
| 2026-12-06 | Monitor por el MCP (`monitor_plan` / `monitor_apply`) | DigitalOcean, nyc3 / tor1 | `ok` al minuto; una vez falló con `ECONNRESET` | [monitor.md](monitor.md#desde-claude-code) |
| 2026-12-06 | Testigo por el MCP (`witness_plan`, `witness_apply`, `witness_test`, `witness_remove`) | DigitalOcean | 6 USD al mes; borró los 6 recursos | [witness.md](witness.md#desde-claude-code) |
| 2026-12-06 | MySQL por el MCP: copia, restore, `destroy` con discos | DigitalOcean nyc3 + R2 | `tienda2` tenía la fila; borró 12 recursos y 2 discos | [mysql.md](mysql.md#desde-claude-code-con-las-herramientas-mcp-2026-12-06) |
| 2026-12-06 | Apps por el MCP: `app_secrets`, `apps_plan` / `apps_apply`, `platform_apply` | DigitalOcean, nyc3 | Se negó con un plan viejo; borró 12 recursos | [apps.md](apps.md#desde-claude-code-con-las-herramientas-mcp-2026-12-06) |
| 2026-12-06 | Primer `apply` por el MCP con secretos de apps (`plan` con `specFile`) | DigitalOcean, nyc3 | 4 min 48 s; las 3 variables llegaron al pod | [apps.md](apps.md#desde-claude-code-con-las-herramientas-mcp-2026-12-06) |
| 2026-12-06 | `destroy_plan` / `destroy` por el MCP, clúster con balanceador | DigitalOcean | Borró 13 recursos | [digitalocean.md](digitalocean.md#6-borrar-todo) |
| 2026-12-06 | `restore-state` por el MCP tras borrar las máquinas fuera de stardust | DigitalOcean | Recuperó el estado; `destroy` borró lo que quedaba | [digitalocean.md](digitalocean.md#si-algo-falla-a-medias) |
| 2026-12-06 | `apply` con un plan viejo por el autoscaler ("Saved plan is stale") | DigitalOcean | Planificó de nuevo y lo aplicó; `web-2` siguió | [digitalocean.md](digitalocean.md#si-algo-falla-a-medias) |
| 2026-12-06 | Red con dos salidas a internet en `adminCidrs` | DigitalOcean | Con las dos IP, 8 de 8 conexiones | [digitalocean.md](digitalocean.md#alta-disponibilidad) |
| 2026-12-06 | Tokens limitados: despliegue, autoscaler y volúmenes | DigitalOcean | Funcionó; el autoscaler necesitó `tag: create` y `firewall: update` | [tokens.md](tokens.md#qué-se-probó-de-verdad) |
| 2026-12-06 | Tokens con balanceador | DigitalOcean | El autoscaler creó `lbtok-do-web-2` en 93 s | [tokens.md](tokens.md#qué-se-probó-de-verdad) |
| 2026-12-06 | Redis (`platform.redis`): crear, app que encola, reinicio, memoria por el MCP, memoria llena | DigitalOcean, nyc3 | Creado en 28 s; 14 de 14 trabajos tras el reinicio; `OOM` sin perder trabajos | [redis.md](redis.md#probado) |
| 2026-12-07 | PostgreSQL por el MCP: copia, lista, restaurar a un momento, `destroy` con discos | DigitalOcean nyc3 + R2 | Restaurada en 81 s con solo la fila de antes del momento pedido | [postgresql.md](postgresql.md#desde-claude-code-con-las-herramientas-mcp-2026-12-07) |
| 2026-12-07 | DNS con dos testigos; uno apagado durante un cambio de zona | DigitalOcean sfo3 / ams3 + Cloudflare | 36 de 36 consultas bien con uno apagado; al volver, tomó la zona nueva del otro en 39 s | [witness.md](witness.md#prueba-con-dos-testigos) |
| 2026-12-07 | Redis cambiando de nodo al apagarse el suyo (dos veces); app con imagen de Docker Hub seguida por el agente 0.1.7 | DigitalOcean, nyc3 | 53,5 s y 45,8 s sin cola, 0 trabajos perdidos; nginx fijado a su digest sin errores | [redis.md](redis.md#cambiar-de-nodo-7-de-diciembre-de-2026), [apps.md](apps.md#prueba-en-digitalocean) |
| 2026-12-07 | MySQL perdiendo su nodo, con un worker de Laravel real (`queue:work`, `predis`) | DigitalOcean, nyc3 | MySQL de vuelta en 6 min 48 s; 0 de 753 trabajos perdidos; el worker se retrasó 4 min y medio más por las esperas de reinicio | [mysql.md](mysql.md#perder-el-nodo-de-la-base-2026-12-07), [redis.md](redis.md#un-worker-de-laravel-real-7-de-diciembre-de-2026) |
| 2026-12-07 | Credenciales y variables de la app desde Infisical: Goliiive con sus variables de `dev`, por el MCP | DigitalOcean, nyc3 | El MCP tomó los 9 tokens de Infisical; `web` arrancó con 157 variables y la base del clúster; `apply` 10 min | [apps.md](apps.md#variables-en-infisical), [tokens.md](tokens.md#credenciales-en-infisical) |
| 2026-12-07 | Telemetría: métricas de nodos, pods y 3 bases en el testigo, Grafana, reemplazo del testigo | DigitalOcean, sfo3 (testigo) + nyc3 | 8 107 series; el reemplazo (3 min 56 s) no perdió ninguna muestra | [telemetria.md](telemetria.md#probado) |
| 2026-12-07 | Vigía de nodos apagados (agente 0.1.8): MySQL perdiendo su nodo | DigitalOcean, nyc3 | Nodo marcado a los 42 s; MySQL de vuelta en unos 80 s (antes 6 min 48 s); 0 trabajos perdidos; marca quitada al volver el nodo | [volumenes.md](volumenes.md#quinta-prueba-vigía-de-nodos-apagados-2026-12-07) |
| 2026-12-07 | Telemetría por el MCP, con un token del testigo limitado a `requirements`; `apply` cortado a medias | DigitalOcean, sfo3 (testigo) + nyc3 | El token bastó; tras el corte, `plan` terminó de mover el estado y `apply` siguió | [telemetria.md](telemetria.md#por-el-mcp-con-un-token-limitado) |
| 2026-12-07 | PostgreSQL perdiendo el nodo del principal, con 2 y con 1 instancia, y el vigía de nodos | DigitalOcean, nyc3 | 2 instancias: 8 s de escrituras fallidas; 1 instancia: 62 s; 0 filas confirmadas perdidas. Encontró y arregló un `platform` que no terminaba una instalación cortada | [postgresql.md](postgresql.md#perder-el-nodo-del-principal-2026-12-07) |
| 2026-12-07 | `cloudflare_setup`: crear el token de Cloudflare, el bucket de R2 y su llave desde un token de instalación, por el CLI y el MCP | Cloudflare (R2) | 3 tokens y el bucket en unos 10 s; la llave leyó su bucket y no otro. Encontró que `check` rechazaba los tokens de cuenta | [tokens.md](tokens.md#probado-el-7-de-diciembre-de-2026) |
| 2026-12-07 | `spaces_setup`: crear el bucket de Spaces de las copias y una llave limitada a él desde un token de instalación de DigitalOcean, por el CLI y el MCP | DigitalOcean Spaces, fra1 y nyc3 | Bucket, llave y contraseña en 10 a 13 s; la llave leyó y escribió su bucket y no otro; la llave temporaria siempre se borró. En un clúster real con PostgreSQL, la copia y la restauración funcionaron con esa llave: 2 000 filas idénticas | [tokens.md](tokens.md#probado-el-7-de-diciembre-de-2026-spaces) |
| 2026-12-07 | `vultr_setup`: crear los usuarios de despliegue, autoscaler y discos con sus políticas y llaves, y mantener su *Access Control* | Vultr | 3 usuarios, políticas y llaves en 7,6 s; las 3 llaves pasaron `check` con los nodos permitidos; quitó la dirección de un nodo reemplazado | [tokens.md](tokens.md#probado-el-7-de-diciembre-de-2026-1) |
| 2026-12-07 | Clúster real en Vultr solo con las llaves de `vultr_setup`: despliegue, discos, autoescalado de 2 a 3 y de vuelta, `destroy` | Vultr, ewr | Disco en 12 s; creció en 2 min y se encogió; midió los permisos del autoscaler (ISO y firewall); encontró el agente 0.1.9 sin discos de Vultr y un grupo bajo su mínimo tras un `apply` cortado | [tokens.md](tokens.md#en-un-clúster-real-el-mismo-día) |
| 2026-12-07 | Vultr: controlador de discos en el plano de control; un disco en un nodo creado por el autoscaler sin tocar *Access Control* | Vultr, ewr | Creció en 2 min 18 s; disco en el nodo nuevo en 17 s; solo se permitió el plano de control | [tokens.md](tokens.md#en-un-clúster-real-el-mismo-día) |
| 2026-12-07 | Vultr con las llaves en Infisical, autoescalado detrás de un balanceador y `rollout` del plano de control | Vultr, ewr + Infisical | Llaves desde Infisical en cada comando; el nodo nuevo entró al balanceador; encontró que tras un cambio de tamaño el nodo arrancaba la ISO de Talos y no volvía (arreglado: `rollout` a `large` en 2 min 23 s) | [tokens.md](tokens.md#con-infisical-balanceador-y-rollout-clúster-vlb-el-mismo-día) |
| 2026-12-07 | Tope de 30 s entre reinicios de un contenedor que termina (agente 0.1.9) | DigitalOcean, nyc3 | 9 reinicios en 5 min, cada 32 a 42 s (antes hasta 5 min) | [apps.md](apps.md#procesos-de-fondo) |
| 2026-12-07 | Desplegar desde GitHub Actions (`deploy-workflow`): plan en el PR, apply del plan revisado, negativas | DigitalOcean, nyc3 + Infisical + GitHub | Comentario con plan y costo; `web-2` creado desde GitHub; se negó con una ejecución de PR y con un plan ya aplicado. Encontró y arregló el `--projectId` de Infisical | [ci.md](ci.md#probado) |
| 2026-12-07 | Ambientes: `env-new`, `env-diff` y los tokens de cada spec leídos de su ambiente de Infisical (sin crear servidores) | Infisical Cloud | Cada spec tomó solo lo suyo; un proceso que alterna entre dos no los cruzó | [ambientes.md](ambientes.md#probado) |
| 2026-12-07 | Un segundo ambiente real por el MCP: `environment_new`, variables con `like`, dos workflows en un repositorio y promover una versión con un pull request | DigitalOcean, nyc3 + Infisical + GitHub | Producción pasó de la versión 1 a la 2 en 136 s sin tocar prueba. Encontró y arregló que las páginas locales no guardaban desde Chromium, y que el comentario del PR no decía qué cambiaba en las apps | [ambientes.md](ambientes.md#un-segundo-ambiente-de-verdad) |
| 2026-12-07 | Instancias de un PostgreSQL que ya existe (1 → 2 → 1) con `platform`, y el spec aplicado tras `apps` y `platform` | DigitalOcean, nyc3 | De 1 a 2 en 68 s sin perder filas; el dominio cambiado con `apps` quedó en el spec aplicado | [postgresql.md](postgresql.md#cambiar-las-instancias) |
| 2026-12-07 | Una rama por ambiente: `develop` a prueba y `main` a producción, con un workflow de la app por rama | DigitalOcean, nyc3 + GitHub | El push a `develop` llegó solo a prueba en 79 s; el merge a `main`, a producción en 87 s | [ambientes.md](ambientes.md#una-rama-por-ambiente-probado) |
| 2026-12-07 | Vultr: vigía de nodos apagados (agente 0.1.12), MySQL creado allí, `mysql-backup` y `mysql-restore` | Vultr, ewr | Nodo marcado a los 94 s y MySQL de vuelta a los 123 s; copia en 14 s y restauración en 50 s. Encontró que un clúster nuevo no arrancaba al desconectar la ISO demasiado pronto | [volumenes.md](volumenes.md#vigía-de-nodos-apagados), [vultr.md](vultr.md#probado) |
| 2026-12-07 | Primer despliegue en Vultr con una llave limitada, tercer nodo, controlador de discos instalado y `destroy` | Vultr, ewr | 3 nodos en `Ready` en 4 min 41 s; `destroy` de 21 en 37 s; la ISO y la versión de Talos fallaban y se arreglaron | [vultr.md](vultr.md#probado) |
| 2026-12-07 | Volúmenes en Vultr: crear, mover y ampliar un disco, Redis de la plataforma y `destroy` con discos | Vultr, ewr | Disco listo en 15 s; ampliado en 68 s; Redis cambió de nodo en 19 s; `destroy` borró 3 discos | [vultr.md](vultr.md#probado) |
| 2026-12-07 | Suplente en otra nube: principal en DigitalOcean, suplente en Vultr, PostgreSQL en sincronía y `failover` con el principal apagado | DigitalOcean nyc3 + Vultr ewr | Copia creada en 2 min 40 s; `failover` en 142 s; 101 de 101 filas | [standby.md](standby.md#prueba-entre-dos-nubes) |
| 2026-12-07 | Suplente en otra nube con apps, balanceadores, DNS de un testigo, `failover` y la vuelta | DigitalOcean nyc3 / sfo3 + Vultr ewr + Cloudflare | DNS en Vultr a los 26 s; `failover` en 139 s; el viejo principal volvió como suplente en 2 min 39 s | [standby.md](standby.md#con-apps-visitantes-y-la-vuelta) |
| 2026-12-07 | Suplente en otra nube con MySQL, avisos del testigo por ntfy y un clúster de Vultr con los usuarios de `vultr_setup` | DigitalOcean nyc3 / sfo3 + Vultr ewr | "Sin sincronía" a los 17 s, "resuelto" a los 54 s, "no responde" a los 2 min 46 s; `failover` en 113 s sin perder filas. Encontró y arregló dos fallos de *Access Control* en `vultr_setup`, comprobados después con dos clústeres nuevos | [standby.md](standby.md#con-mysql-y-los-avisos-del-testigo) |
| 2026-12-07 | Primer despliegue en Google Cloud con cuentas de servicio limitadas: 3 nodos de control tras el balanceador, balanceador del grupo, autoescalado de ida y vuelta, `destroy` | Google Cloud, us-central1 | 35 recursos en 5 min 32 s; nodo nuevo en `Ready` en 2 min. Encontró que al autoscaler le faltaban los permisos de direcciones y de firewall, y que `check` no lo veía | [google-cloud.md](google-cloud.md#probado) |
| 2026-12-08 | Telemetría automática (agente 0.1.15): campo `metrics` de las apps, puertos llamados `metrics`, vigilante de exporters con una Redis creada y borrada fuera de `platform_apply` | DigitalOcean, sfo3 (testigo) + nyc3 | `gw` leída y `quiet` no; un pod con puerto `metrics` leído sin anotaciones; exporter puesto a los 8 s y quitado a 1 s; quitar `telemetry` no dejó nada | [telemetria.md](telemetria.md#medición-automática) |
| sin fecha | `check` con el token real de despliegue | DigitalOcean | No necesita `account: read` | [flujo-usuario.md](flujo-usuario.md#pasos-para-implementarlo) |
| 2026-12-07 | Los pasos de `apply` dentro del clúster, con el tiempo de cada uno, y un paso que falla | DigitalOcean, nyc3 | `apply` en 16 min 31 s (8 min 11 s las máquinas, 8 min 20 s los pasos); PostgreSQL, 5 min 21 s; el fallo nombró el paso y los que no se hicieron | [plataforma.md](plataforma.md#probado-en-digitalocean-el-7-de-diciembre-de-2026) |

## Sin probar todavía

| Qué | Dónde |
|---|---|
| Los pasos de `apply`: un fallo en un paso de la plataforma, y los pasos en Vultr, Google Cloud, un suplente y con telemetría | [plataforma.md](plataforma.md#probado-en-digitalocean-el-7-de-diciembre-de-2026) |
| La vuelta (A → B → A) con `traffic: cloudflare` (reactivar A en el balanceador) | [standby.md](standby.md#prueba-de-la-vuelta) |
| `traffic: cloudflare` (necesita Load Balancing de pago) | [standby.md](standby.md) |
| Suplente entre dos nubes con `traffic: cloudflare`, y con el monitor de Cloudflare (se probó el del testigo) | [standby.md](standby.md#prueba-entre-dos-nubes) |
| Testigo en Hetzner y Vultr | [witness.md](witness.md) |
| Telemetría: varios clústeres en un testigo, volumen lleno | [telemetria.md](telemetria.md#sin-probar-todavía) |
| Avisos por correo SMTP del testigo, y avisos de réplica sin sincronía con el testigo | [witness.md](witness.md) |
| Revisiones de MySQL del monitor con clústeres; por el MCP, el monitor con testigo y las alertas | [monitor.md](monitor.md) |
| `destroy` que para solo el agente de autoescalado | [digitalocean.md](digitalocean.md#autoescalado) |
| Autoescalado: reducir nodos con pods de la app, y un `apply` del agente que falle a medias | [digitalocean.md](digitalocean.md#lo-que-falta-por-probar) |
| Conexiones de más de 30 s al sacar un nodo del balanceador | [digitalocean.md](digitalocean.md#lo-que-falta-por-probar) |
| Réplica entre clústeres: una réplica de días y dos nubes distintas | [postgresql.md](postgresql.md#lo-que-falta-por-probar) |
| Contar las escrituras perdidas sin `--sync` | [postgresql.md](postgresql.md#lo-que-falta-por-probar) |
| Réplica síncrona: clúster nuevo con `inbound` desde el principio, renovar tras caducar el certificado, otros proveedores | [postgresql.md](postgresql.md#lo-que-falta-por-probar) |
| Réplica entre clústeres que lea de R2 | [postgresql.md](postgresql.md#lo-que-falta-por-probar) |
| PostgreSQL: que el autoescalado quite el nodo del principal; un nodo que se cuelga sin apagarse | [postgresql.md](postgresql.md#lo-que-falta-por-probar) |
| PostgreSQL: borrar copias de más de 30 días, una base grande, actualizar CloudNativePG | [postgresql.md](postgresql.md#lo-que-falta-por-probar) |
| Copias de MySQL en un bucket creado por `spaces_setup` | [tokens.md](tokens.md#probado-el-7-de-diciembre-de-2026-spaces) |
| Marca `safe-to-evict` desde el código, con un clúster nuevo | [postgresql.md](postgresql.md#problemas-encontrados) |
| MySQL: recuperar desde otro clúster | [mysql.md](mysql.md) |
| Redis: un nodo que se cuelga sin apagarse, un suplente con su propio Redis | [redis.md](redis.md#cambiar-de-nodo-7-de-diciembre-de-2026) |
| Apps: que el desplegador despliegue una versión nueva publicada en una etiqueta de Docker Hub | [apps.md](apps.md#prueba-en-digitalocean) |
| Apps: el tope de 30 s entre reinicios en un clúster que ya corría, y con un `queue:work` real tras perder la base | [apps.md](apps.md#procesos-de-fondo) |
| Apps: otros proveedores, renovación del certificado, imagen privada | [apps.md](apps.md#prueba-en-digitalocean) |
| Volúmenes: perder un nodo sin apagado ordenado, disco que no se suelta, reconectar un disco conservado, límite de discos por nodo | [volumenes.md](volumenes.md#lo-que-falta-por-probar) |
| Vultr: MySQL creado allí desde cero, copias diarias de una base propia, balanceador del API, `rollout`, autoescalado, 3 nodos de control, regiones con HDD | [vultr.md](vultr.md#probado) |
| Volúmenes en Hetzner y Google Cloud | [volumenes.md](volumenes.md#fases) |
| Token de Cloudflare para el balanceador usado en un balanceador real (se creó, pero Load Balancing es de pago); llave de backups escribiendo (se probó leyendo) | [tokens.md](tokens.md#qué-se-probó-de-verdad) |
| Tokens limitados en Hetzner | [tokens.md](tokens.md#qué-se-probó-de-verdad) |
| Google Cloud: volúmenes, apps, bases de datos, `rollout`, cambio de tamaño | [google-cloud.md](google-cloud.md#probado) |
| Hetzner en real: [primer-despliegue.md](primer-despliegue.md) no anota ningún resultado | [primer-despliegue.md](primer-despliegue.md) |
