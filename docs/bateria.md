# Batería de pruebas en nubes reales

> **Sin correr todavía.** Diseñada el 8 de diciembre de 2026 a partir de las 109 pruebas de [pruebas.md](pruebas.md). Los tiempos de «Referencia» son los que midió cada prueba original; las duraciones y el costo de la batería son estimados. La primera corrida está en [TODO.md](../TODO.md).

Hasta ahora cada prueba real creó sus propios clústeres: más de cien pruebas, casi todas con uno a tres clústeres nuevos. La batería repite lo mismo con **6 clústeres y 2 máquinas compartidas**, y de paso cubre buena parte de [lo que sigue sin probar](pruebas.md#sin-probar-todavía).

Sirve para dos cosas: comprobar que nada se rompió antes de dar por buena una versión (o una imagen nueva del agente), y probar lo nuevo sin desplegar algo solo para eso: un caso nuevo se agrega como un paso en el despliegue que ya tiene lo que necesita.

## Cómo está pensada

1. **Lo que no necesita máquinas va primero** (etapa 0). Las negativas de `plan` y `check`, los `*_setup`, el gateway en local y los ambientes fallan en minutos y gratis; si fallan, no se crea nada.
2. **Lo compartido se crea una vez.** Una cache y un testigo sirven a todos los clústeres: la cache baja el `apply` de DigitalOcean de 16 min 31 s a 7 min 45 s, y el testigo recibe las métricas de todos, vigila la pareja y responde su DNS.
3. **Cada clúster lleva todo lo que cabe en él.** Un `apply` con discos, PostgreSQL, MySQL, Redis, apps y telemetría prueba ocho cosas con las mismas máquinas.
4. **Dentro de un clúster, de lo que no rompe a lo que rompe:** crear → repetir sin cambios → cambios de apps → datos → escalar → fallas provocadas → `destroy`. Un paso nunca necesita que se vuelva a crear lo que rompió uno anterior.
5. **Cada despliegue hace de dos.** El clúster de Google Cloud corre solo sus casos y después es la mitad de la pareja; el de DigitalOcean de la pareja prueba la alta disponibilidad cuando le toca ser el principal; el `destroy` de cada uno es su prueba de `destroy`.
6. **Las esperas se aprovechan.** Un plan de Vultr se deja vencer mientras corre la etapa 0; los despliegues 1 a 4 corren a la vez, cada uno en su sesión.
7. **Lo que nunca se probó no va en el camino de lo demás.** Los pasos marcados **Nuevo** van después de los ya probados de su etapa, o son un clúster aparte (Hetzner): si fallan, la batería sigue.
8. **Se reparte entre el MCP y la CLI.** El despliegue 1 va todo por el MCP, con solo los skills, como lo usa una persona; el 2 por la CLI; el 3 y el 4 por el MCP.

## Resumen

Los specs están en [`examples/bateria/`](../examples/bateria). Copie la carpeta fuera del repositorio antes de empezar: ahí se cambian las direcciones, los dominios y las imágenes marcados con `replace`, y ahí quedan los archivos de secretos y el estado.

| | Qué | Specs | Nube | Máquinas | Costo al mes | Duración estimada |
|---|---|---|---|---|---|---|
| 0 | Sin máquinas | todos | — | 0 | 0 | 45 min |
| Base | Cache y testigo | `cache.yaml`, `testigo.yaml` | DigitalOcean nyc3, tor1 y sfo3 | 2 | 22 USD | 10 min; viven toda la batería |
| 1 | Un clúster con todo, y un segundo ambiente | `bat-do.yaml`, `prueba/stardust.yaml` | DigitalOcean nyc3 | 3 a 5, más 2 | 87 a 135 USD, más unos 50 | 5 h |
| 2 | Pareja entre dos nubes | `bat-g.yaml`, `bat-d.yaml` | Google Cloud us-central1 + DigitalOcean tor1 | 5 a 7 cada uno | 303 a 405 y 147 a 195 USD | 5 h |
| 3 | Vultr, alta disponibilidad | `bat-v.yaml` | Vultr ewr | 5 a 6 | 121 a 141 USD | 3 h |
| 4 | Hetzner, primer despliegue | `bat-h.yaml` | Hetzner nbg1 | 3 | 25 EUR | 45 min |

Todo a la vez son unos 760 USD al mes, cerca de 1 USD por hora: una corrida completa, con los cuatro despliegues en paralelo, debería costar **entre 10 y 15 USD** y caber en un día. Cada `plan` muestra el costo real antes de su `apply`.

### Qué correr según lo que cambió

La batería entera es para una versión. Para un cambio, basta la etapa 0 y el despliegue que lo toca:

| Si cambió… | Correr |
|---|---|
| `check`, `plan`, credenciales, `*_setup`, ambientes, gateway sin clúster | Etapa 0 |
| Apps, plataforma, bases, Redis, copias, telemetría, cache, autoescalado, `rollout`, `status`, `destroy`, gateway, GitHub Actions | Base y despliegue 1 |
| `pair`, `standby`, `failover`, `monitor`, DNS del testigo, algo de Google Cloud | Base y despliegue 2 |
| Algo de Vultr | Etapa 0 (`vultr_setup`) y despliegue 3; la base solo si toca la telemetría |
| Algo de Hetzner | Despliegue 4 |
| Código que corre dentro del clúster (imagen nueva del agente) | Despliegues 1, 2 y 3: los tres tienen autoescalado y vigía de nodos |

## Antes de empezar

- Cuentas: DigitalOcean, Google Cloud (el proyecto `stardust-pruebas`), Vultr, Hetzner, Cloudflare (R2 y el DNS del dominio de pruebas), Infisical, y un repositorio de GitHub para las imágenes y los workflows.
- Un dominio del que se pueda delegar una subzona (`apps.ejemplo.com` en los specs).
- Las imágenes de [`examples/apps/hello`](../examples/apps/hello) y [`examples/apps/laravel-queue`](../examples/apps/laravel-queue) publicadas en GHCR; `hello` privada, para probar el token de imágenes.
- Los tokens salen de la etapa 0, limitados a lo que dice `requirements`, y se guardan en Infisical: ninguno pasa por el chat.

## Etapa 0: sin máquinas

No crea servidores. Si algo falla aquí, se arregla antes de seguir.

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 0.1 | `bun run lint`, `typecheck` y `test` | Todo pasa | |
| 0.2 | `validate`, `estimate`, `diagram` y `requirements` de cada spec, por el MCP | Avisos y costo de la tabla de arriba | |
| 0.3 | `cloudflare_setup`, `spaces_setup`, `vultr_setup` y `gcp_setup` desde sus credenciales de instalación | Tokens, buckets y usuarios en segundos (10 s, 13 s, 7,6 s; `gcp_setup` 4 min 19 s); cada llave lee su bucket y no otro | |
| 0.4 | `credentials` y `check` de cada spec, con los tokens en Infisical | `check` acepta todos; el de despliegue no necesita `account: read` | |
| 0.5 | `plan` de `bat-v.yaml` (crea la imagen de Talos); **no se aplica**: se guarda el id para el paso 3.1 | El campo `expires` dice una hora | |
| 0.6 | `check` y `plan` de una copia de `bat-do.yaml` con una clave SSH y una imagen que no existen, por la CLI y el MCP | 2 líneas fallidas; `Not planned` sin planificar nada | Por el MCP y con `skipCheck` |
| 0.7 | `plan` de `bat-do.yaml` con un token al que se le quitó un permiso de lectura | Se detiene antes de planificar y nombra el permiso | Sí |
| 0.8 | `check` de `bat-h.yaml` sin el snapshot de Talos en Hetzner, y de `bat-do.yaml` con `hello` privada sin su token | Nombra lo que falta | Sí |
| 0.9 | `environment_new` de `bat-do.yaml` a `prueba/`, `environment_diff`, y los tokens de cada uno en su ambiente de Infisical | Se niega si comparten nombre, dominio o ambiente; cada spec toma solo lo suyo | |
| 0.10 | Gateway en local: 401 sin token, herramientas según el rol, revocación por la rama | Un `viewer` no ve `apps_apply`; el token revocado deja de valer en unos 15 s | |

## Base compartida

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| B.1 | `cache_plan` y `cache_apply` de `cache.yaml`, con un token solo de cache | Imagen de Talos en nyc3 y tor1; el registro responde | |
| B.2 | `witness_plan`, `witness_apply` y `witness_test` de `testigo.yaml`, con ntfy y correo SMTP | Creado en unos 2 min; un aviso de prueba por cada canal | El correo SMTP |
| B.3 | Delegar la zona al testigo en el DNS del dominio (las 2 líneas que dice `apply`) | `dig` de la zona responde desde el testigo | |

Se borran al final ([cierre](#cierre)), con sus propias pruebas.

## Despliegue 1: un clúster con todo (DigitalOcean, por el MCP)

`bat-do`: 1 nodo de control, 2 a 4 de trabajo con balanceador, discos, PostgreSQL de 2 instancias, MySQL, Redis, telemetría, una app web con dos dominios, secretos y métricas, y un worker de Laravel. Sin `sshKeys`, con tokens limitados, arrancando de la cache. Las copias van al bucket de Spaces de `spaces_setup`.

Todo por el MCP, con solo los skills `stardust-design` y `stardust-deploy`: cada vez que haga falta leer el código o usar `kubectl` para seguir, se anota como algo que el skill no dijo.

### 1.A Crear

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 1.1 | `app_secrets_edit` de `secrets/web.env` con 3 variables; `plan` con `specFile` | Pasos numerados, avisos, costo con mínimo y máximo; dice que arranca de la cache | |
| 1.2 | `apply` | Unos 8 a 10 min (7 min 45 s con cache, 3 min 52 s los pasos); sin 403; las 3 variables en el pod; la app responde por HTTPS en los dos dominios | Certificado con varios nombres |
| 1.3 | `status`, `telemetry_query` y `telemetry_open` | Clúster sano; llegan métricas de nodos, pods, las 3 bases y la app (`metrics: {}`) | |
| 1.4 | `plan` de nuevo; `platform_plan` y `platform_apply` | Sin cambios; `platform` en unos 12 s | |

### 1.B Apps

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 1.5 | `apps_workflow`, `git push` de una versión nueva de `hello`; después, volver a la anterior | De push a versión nueva en unos 42 s | |
| 1.6 | Cambiar una variable con `app_secrets_edit` y una de `env`; `apps_plan` y `apps_apply` | Aplicado en unos 42 s; `apps_plan` dice `env changes`; se niega con un plan viejo | `env changes` en un clúster real |
| 1.7 | Agregar un tercer dominio que aún no apunta al clúster; apuntarlo; quitarlo | El certificado no se pierde mientras falta; al apuntar entra; al quitar sale | Sí |
| 1.8 | Agregar una app de `docker.io` con etiqueta; publicar una versión nueva en esa etiqueta | El desplegador la fija a su digest y despliega la nueva | La versión nueva en Docker Hub |
| 1.9 | Carga a `/work` de `hello` hasta que el HPA añada réplicas y el autoscaler nodos; quitar la carga | Nodo nuevo en 62 a 90 s, arrancado de la cache; 0 peticiones fallidas; el nodo sale después sin cortar escrituras de PostgreSQL | Reducir nodos con pods de la app; `safe-to-evict` desde el código |
| 1.10 | Con el grupo crecido, `apply` del plan de 1.4 | `Saved plan is stale`; planifica de nuevo y el nodo del autoscaler sigue | |
| 1.11 | Matar el proceso del worker varias veces | Reinicios cada 32 a 42 s, no cada 5 min | |

### 1.C Datos

Antes de cada paso se escriben filas con una suma de comprobación, y un proceso escribe sin parar para contar lo que se pierde.

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 1.12 | `database_backup` y `database_backups` de `tienda` y `pedidos` | Copias en el bucket de `spaces_setup` | MySQL en un bucket de `spaces_setup` |
| 1.13 | `database_restore_plan` y `database_restore` de `tienda` a un momento, y de `pedidos`, en bases nuevas | PostgreSQL en unos 81 s con solo las filas de antes del momento; MySQL con la misma suma | |
| 1.14 | `instances` de `tienda` de 2 a 1 y de vuelta, con `platform_apply` | De 1 a 2 en unos 68 s sin perder filas | |
| 1.15 | Cambiar `memory` de `cola`; llenarla | Aplicado; `OOM` sin perder trabajos | |
| 1.16 | Redis creado y borrado fuera de `platform_apply` | El vigilante pone su exporter en unos 8 s y lo quita | |

### 1.D Escalar y cambiar máquinas

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 1.17 | `scale` del grupo a `medium`, `plan` y `apply` | `apply` se niega y nombra las máquinas; no cambia nada | La negativa sin `allowOffline` |
| 1.18 | El mismo cambio con `rollout_plan` y `rollout_run`, bajo carga; y de vuelta a `small` | Unos 4 min cada uno; las bases cambian de nodo con sus discos (cortes de 9 a 20 s); pocas peticiones fallidas (11 de 82 000) | |
| 1.19 | Durante 1.18, una conexión abierta más de 30 s | Qué le pasa al sacar el nodo del balanceador | Sí |
| 1.20 | Agregar una segunda dirección a `adminCidrs` | 8 de 8 conexiones desde las dos | |

### 1.E Equipo: gateway, GitHub Actions y el segundo ambiente

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 1.21 | `access_grant` de un `viewer`, un `deployer` y un `operator`; gateway en otra máquina detrás de Caddy, con el acceso de Infisical | Plan de un `viewer` aplicado por un `deployer`; el id de otro y un id usado, rechazados; 401 a los 16 s de revocar | Identidad de máquina de Infisical |
| 1.22 | Reiniciar el gateway con un plan pendiente; pasar el límite de intentos; `access_second_person` | El id sigue valiendo; el límite corta detrás de Caddy; el `apply` pide a la segunda persona | Sí |
| 1.23 | `database_restore` y `monitor_apply` por el gateway | Funcionan con el rol que les toca | Sí |
| 1.24 | `deploy_workflow`: plan en un pull request, `apply` del plan revisado | Comentario con plan y costo; se niega con una ejecución de PR y con un plan ya aplicado | `plan` desde el workflow con un token sin permiso |
| 1.25 | `plan` y `apply` de `prueba/stardust.yaml` (1 nodo de trabajo, bases de 1 instancia); `app_secrets_edit` con `like` | Un clúster no toca al otro; la página muestra las variables que faltan | |
| 1.26 | En `prueba`, `database_restore` con `fromCluster: bat-do` de `tienda` y `pedidos` | Las mismas filas que en `bat-do` | MySQL desde otro clúster |
| 1.27 | Promover una versión de `prueba` a `bat-do` con un pull request; una rama por ambiente | Producción cambia en unos 2 min sin tocar prueba | |
| 1.28 | Borrar las máquinas de `prueba` en el panel; `plan`; `restore_state_plan` y `restore_state`; `destroy_plan` y `destroy` con discos | El error de `plan` dice `restore-state`; recupera el estado; `destroy` borra lo que quedaba | El párrafo de remedio en real |

### 1.F Fallas provocadas

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 1.29 | Vaciar un nodo de trabajo | La app sigue; fallos sueltos de 5 a 6 s | |
| 1.30 | Matar el pod principal de `tienda` | 0 escrituras confirmadas perdidas | |
| 1.31 | Apagar de golpe el nodo de `pedidos` y `cola` | Vigía a los 42 a 48 s; MySQL de vuelta en unos 80 s; 0 trabajos perdidos; el worker no se retrasa más de un reinicio; aviso de nodo apagado y su «resuelto» | El tope de reinicios con `queue:work` tras perder la base |
| 1.32 | `status` con el nodo apagado; `power_on_plan` y `power_on` | Ve el nodo, la marca del vigía y por qué espera cada pod; todo vuelve en 1 min 34 s | |
| 1.33 | Apagar de golpe el nodo del principal de `tienda` | Unos 8 s de escrituras fallidas con 2 instancias | |
| 1.34 | Congelar un nodo sin apagarlo (`talosctl` o pausar el kubelet) | Qué hacen PostgreSQL, Redis y el vigía | Sí |
| 1.35 | Contenedor en bucle, base caída y volumen de una base lleno | Cada aviso llega por ntfy y se resuelve (reinicios a los 3 min) | |
| 1.36 | Parar el registro de la cache; `plan`; crear un nodo; volver a encenderlo; `cache_fill` | `plan` avisa; el nodo tarda minutos por imagen pero entra; `cache_fill` dice cuántas guardó | |

El paso 1.36 hace lentas las descargas de `bat-d`: hágalo cuando el despliegue 2 no esté creando nodos.

### 1.G Un `apply` cortado y borrar

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 1.37 | Cortar un `platform_apply` a medias y repetirlo | Dice el paso que falló y los que no se hicieron; el segundo termina | |
| 1.38 | Con el grupo crecido por el autoescalado, `destroy_plan` y `destroy` con discos, sin parar el agente a mano | `destroy` para el agente él mismo; borra todo, la llave SSH y las etiquetas de los discos; la imagen de la cache sigue | Que `destroy` pare el agente |
| 1.39 | `backups_remove_plan` y `backups_remove` | Borra el bucket y su llave | |

## Despliegue 2: pareja entre dos nubes (Google Cloud y DigitalOcean, por la CLI)

`bat-g` y `bat-d`: 3 nodos de control cada uno, 2 a 4 de trabajo con balanceador, las mismas bases y apps, `pair` con `tienda` y `pedidos`, el tráfico y el monitor en el testigo, y las copias en R2. Ningún spec se edita por un `failover`.

### 2.A Google Cloud solo

`bat-g` se aplica primero y queda de principal. Antes de crear `bat-d` corren en él los casos de Google Cloud.

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 2.1 | `plan` y `apply` de `bat-g`, con las cuentas de `gcp_setup` | `Pair with 'bat-d': 'bat-g' is the main cluster`; unos 35 recursos; no espera al balanceador de la API (3 min 22 s las máquinas); tiempo de cada paso | Los pasos de `apply` en Google Cloud y con telemetría |
| 2.2 | La API desde fuera de `adminCidrs`, desde dentro y desde un nodo | Cortada fuera; responde dentro | |
| 2.3 | Cambiar `adminCidrs` en marcha, y poner más de 10 direcciones | La política se actualiza sin cortar a los nodos | Sí |
| 2.4 | Autoescalado bajo carga, de ida y vuelta | Nodo nuevo en 87 a 95 s; quitado en 3 a 13 min; 0 peticiones fallidas; su dirección entra en la política; ningún 403 con el rol a medida | |
| 2.5 | `rollout` a `medium` y de vuelta, bajo carga | Pocas peticiones fallidas (29 de 317 768); disco movido en unos 55 s | |
| 2.6 | `postgres-restore` y `mysql-restore` en otra base | La misma suma en 2 min 13 s y 38 s | |
| 2.7 | Borrar una máquina de trabajo sin vaciarla | Vigía a los 49 s; MySQL y Redis de vuelta en 34 s a 1 min 40 s | |
| 2.8 | Telemetría y avisos hacia el testigo de DigitalOcean | Unas 4 100 series; aviso de reinicios a los 3 min | |

### 2.B Formar la pareja

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 2.9 | `plan` y `apply` de `bat-d`; de `bat-g`; de `bat-d` otra vez | `bat-d` se detiene hasta que `bat-g` abre su firewall; luego copia las bases y queda de suplente (4 a 5 min); el certificado de los dos dominios copiado | Pareja entre dos nubes y con `traffic`; el certificado de varios dominios en el suplente; los pasos de `apply` de un suplente |
| 2.10 | `monitor` de los dos; escribir en `bat-g` sin parar | `ok` al minuto; cada fila confirmada está en `bat-d` | Revisiones de MySQL del monitor |
| 2.11 | Cerrar a mano el puerto de las bases entre los dos, y abrirlo | «Sin sincronía» a los 17 s y «resuelto» a los 54 s | Con PostgreSQL y por correo |
| 2.12 | `dig` de los dominios | Responden la dirección de `bat-g`, TTL de 30 s | |

### 2.C Failover con el principal respondiendo, y la vuelta

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 2.13 | `failover bat-d.yaml` | En 73 a 111 s; 0 filas confirmadas perdidas; el DNS de los dos dominios pasa a `bat-d`; el worker corre solo en `bat-d` | Todos los dominios en el `failover` |
| 2.14 | `plan` y `apply` de `bat-g`, sin opciones | `plan` avisa que borra sus bases; `apply` se niega y las nombra | La negativa en real |
| 2.15 | El mismo id con `--replace-databases` | `bat-g` borra sus bases y discos y vuelve como suplente en 2 min 30 s a 5 min | |
| 2.16 | Con `bat-d` de principal: `rollout` de sus nodos de control a `medium` bajo carga | 0 fallos (81 065 peticiones) con 3 nodos de control y 2 balanceadores | |

### 2.D Failover con el principal apagado

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 2.17 | Apagar todas las máquinas de `bat-d` | «No responde» en unos 3 min; el DNS en `bat-g` a los 26 a 28 s | |
| 2.18 | `failover bat-g.yaml`, cortado tras promover las bases; repetirlo | El segundo termina lo que faltaba (113 a 170 s en total) | Pareja con el principal apagado; `failover` a medias |
| 2.19 | Encender `bat-d` | El DNS sigue en `bat-g`; `plan` de `bat-d` dice que queda de suplente | |
| 2.20 | `apply --replace-databases` de `bat-d` | De vuelta como suplente en unos 2 min 40 s | |
| 2.21 | Autoescalado del suplente con la copia de una base en el nodo nuevo | El monitor avisa hasta el siguiente `plan` y `apply` del principal | Sí |

### 2.E El testigo

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 2.22 | Cambiar un ajuste del testigo y aplicarlo (reemplaza la máquina) | Unos 4 min; ninguna muestra perdida; conserva la dirección y la zona | |
| 2.23 | `vultr_setup`, `witness_plan` y `witness_apply` de `testigo-vultr.yaml`; agregarlo a `traffic` de los dos specs y aplicar | Los dos responden la zona | Testigo en Vultr |
| 2.24 | Apagar un testigo, hacer un `failover`, encenderlo | Las consultas siguen con uno; al volver toma la zona nueva en unos 39 s | |
| 2.25 | `destroy --delete-volumes` de los dos, a la vez | Nada queda en ninguna de las dos cuentas: discos, direcciones, política de acceso, reglas de firewall | |

## Despliegue 3: Vultr (por el MCP)

`bat-v`: 3 nodos de control tras el balanceador de la API, 2 a 3 de trabajo con balanceador, discos, MySQL, Redis, telemetría hacia el testigo de DigitalOcean y dos apps. Con los usuarios de `vultr_setup` y las llaves en Infisical.

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| 3.1 | `apply` con el id del paso 0.5, más de una hora después | Se niega: plan vencido | Sí |
| 3.2 | `plan` y `apply` | Las ISO desconectadas de a una (7 min 37 s); `plan` después, sin cambios; tiempo de cada paso | Los pasos de `apply` en Vultr |
| 3.3 | La API desde fuera de `adminCidrs`, por IPv4 e IPv6 | No responde | Sí |
| 3.4 | Crear, mover y ampliar un disco | Listo en 12 a 15 s; ampliado en 68 s | |
| 3.5 | Autoescalado de 2 a 3 y de vuelta, con un disco en el nodo nuevo | Crece en unos 2 min; disco en 17 s; entra al balanceador; sin tocar *Access Control* | |
| 3.6 | `database_backup` y `database_restore` de `pedidos`; esperar la copia diaria programada | Copia en 14 s y restauración en 50 s; la programada aparece en `database_backups` | La copia programada |
| 3.7 | `rollout` de los nodos de trabajo y de los de control | Trabajo: 16 min 27 s con el dato de Redis intacto | Los de control |
| 3.8 | Apagar un nodo de control; apagar de golpe el nodo de MySQL | La API sigue; vigía a los 94 s y MySQL de vuelta a los 123 s | |
| 3.9 | Tras 3.8, `status` | Si el controlador de discos cae con código 139, `What to do:` dice qué nodo y qué pod | Sí, si se reproduce |
| 3.10 | `destroy_plan` y `destroy` con discos | Unos 21 recursos en 37 s; la ISO y los discos borrados | |

## Despliegue 4: Hetzner (por el MCP)

Hetzner no tiene ninguna prueba real. `bat-h` es el clúster más chico, sin `platform` (Hetzner no tiene volúmenes en stardust), y no bloquea a los demás.

| Paso | Qué se hace | Qué se comprueba | Nuevo |
|---|---|---|---|
| 4.1 | Subir el snapshot de Talos; `check` con un token limitado | Encuentra el snapshot por su etiqueta | Sí |
| 4.2 | `plan` y `apply` | 3 nodos en `Ready`; la app responde por HTTPS | Sí |
| 4.3 | `scale` horizontal y vertical con `rollout`; `telemetry` hacia el testigo | La app nunca queda sin pods listos | Sí |
| 4.4 | `destroy` | No queda nada | Sí |

Lo que encuentre se anota en [primer-despliegue.md](primer-despliegue.md), que hoy no tiene resultados.

## Cierre

Cuando los cuatro despliegues terminaron:

| Paso | Qué se hace | Qué se comprueba (referencia) | Nuevo |
|---|---|---|---|
| C.1 | Llenar el volumen de las métricas del testigo; subir `telemetry.disk` | Avisa antes de llenarse; el sistema de archivos crece | |
| C.2 | Quitar `telemetry` de `testigo.yaml`; `witness_plan` y `witness_apply` | Se niega sin `deleteMetrics` | Sí |
| C.3 | `witness_remove_plan` y `witness_remove` de los dos testigos | Borra sus recursos (6 el de DigitalOcean) | |
| C.4 | `cache_remove_plan` y `cache_remove` | Borra las imágenes y la máquina del registro | |
| C.5 | Revisar cada cuenta: máquinas, discos, balanceadores, direcciones reservadas, imágenes, llaves SSH, etiquetas, buckets, registros DNS | Nada sigue cobrando | |
| C.6 | Borrar los tokens, usuarios y cuentas de servicio de la corrida | | |

## Lo que cubre de «Sin probar todavía»

Con los pasos marcados **Nuevo**, una corrida completa saca de [esa lista](pruebas.md#sin-probar-todavía), enteros o en parte:

| De la lista | Pasos |
|---|---|
| Varios dominios por app | 1.2, 1.7, 2.9, 2.13 |
| Política de acceso de la API en Google Cloud (más de 10 direcciones, cambiar `adminCidrs`) | 2.3 |
| Párrafos de remedio y `What to do:` en real | 1.28, 3.9 |
| Las negativas de `apply` y `witness_apply` | 1.17, 2.14, 3.1, C.2 |
| `plan` con un token sin permiso, con `skipCheck` y desde el workflow | 0.6, 0.7, 1.24 |
| Los pasos de `apply` en Vultr, Google Cloud, un suplente y con telemetría | 2.1, 2.9, 3.2 |
| `check`: el snapshot de Hetzner y una imagen privada | 0.8, 4.1 |
| El gateway: identidad de máquina, ids tras reiniciar, límite de intentos, dos personas, `env changes`, `database_restore` y `monitor_apply` | 1.6, 1.21 a 1.23 |
| `pair` entre dos nubes, con `traffic`, con el principal apagado y con un `failover` a medias | 2.9, 2.13, 2.17, 2.18 |
| Testigo en Vultr; avisos por correo; avisos de réplica sin sincronía | B.2, 2.11, 2.23 |
| Revisiones de MySQL del monitor | 2.10 |
| Que `destroy` pare él mismo el agente de autoescalado; reducir nodos con pods de la app | 1.9, 1.38 |
| Conexiones de más de 30 s al sacar un nodo del balanceador | 1.19 |
| Copias de MySQL en un bucket de `spaces_setup`; MySQL desde otro clúster | 1.12, 1.26 |
| `safe-to-evict` desde el código | 1.9 |
| Un nodo que se cuelga sin apagarse (PostgreSQL, Redis) | 1.34 |
| Una versión nueva en una etiqueta de Docker Hub; el tope de reinicios con `queue:work` | 1.8, 1.31 |
| Apps en otros proveedores; imagen privada | 2.1, 3.2, 4.2, 0.8 |
| Vultr: copia programada, `rollout` de los nodos de control, el balanceador del API | 3.3, 3.6, 3.7 |
| Hetzner en real; tokens limitados en Hetzner | 4.1 a 4.4 |

## Lo que queda fuera

| Qué | Por qué |
|---|---|
| `traffic: cloudflare`, y su token en un balanceador real | Necesita Load Balancing de pago ([TODO.md](../TODO.md)) |
| Lo que tarda días o semanas: una réplica de días, el disco del testigo durante semanas, renovar certificados, borrar copias de más de 30 días | No cabe en un día. Dejar `bat-do` una semana una vez por trimestre lo cubriría |
| Una base grande; actualizar CloudNativePG | Piden datos o una versión nueva, no un paso |
| `gcp_setup` en un proyecto nuevo | Falta el permiso de facturación ([TODO.md](../TODO.md)) |
| Un corte de luz de verdad en Google Cloud; el límite de discos por nodo; un disco que no se suelta | No se pueden provocar a voluntad |
| El apagado brusco en Vultr que corrompe imágenes | No se reprodujo en 4 intentos; 3.8 y 3.9 lo miran por si aparece |

**Variantes, por turno.** El despliegue 2 tiene formas que no caben a la vez en los mismos clústeres. Cada corrida completa usa una, y se anota cuál:

| Variante | Qué cambia en los specs |
|---|---|
| Pareja con bases (la escrita) | — |
| Pareja sin bases | Sin `databases` en `pair` ni bases en `platform`; el `failover` tarda unos 14 s y la vuelta no pide `--replace-databases` |
| `standby` en vez de `pair` | `standby: { of: bat-g.yaml }` en `bat-d`, con `inbound` a mano; tras cada `failover` se editan los specs. Y pasar de `standby` a `pair` en marcha, sin probar |
| Monitor en Cloudflare | `monitor: cloudflare` en vez del testigo |
| Vultr en vez de DigitalOcean como segunda nube | `bat-v` con `pair`, y el despliegue 3 se ahorra |

## Al terminar una corrida

1. Una sección «Probado» en el documento de cada tema que tuvo algo nuevo o un resultado distinto de la referencia, con los tiempos medidos.
2. En [pruebas.md](pruebas.md), una fila por despliegue de la batería (no una por paso), y fuera de «Sin probar todavía» lo que quedó cubierto.
3. En este documento, la fecha de la corrida, la variante usada y los tiempos de referencia que cambiaron; se quita el aviso de arriba tras la primera.
4. Lo que un skill no supo decir, al skill; lo que falló y no se arregló, a [TODO.md](../TODO.md).
5. Un caso nuevo se agrega como paso del despliegue que ya tiene lo que necesita, y solo si no cabe en ninguno, como despliegue nuevo.
