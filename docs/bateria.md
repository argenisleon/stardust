# Batería de pruebas en nubes reales

> **Sin correr todavía.** Diseñada el 8 de diciembre de 2026 a partir de [pruebas.md](pruebas.md). Las duraciones y el costo son estimados; la primera corrida está en [TODO.md](../TODO.md).

Hasta ahora cada prueba real creó sus propios clústeres: 109 pruebas, casi todas con uno a tres clústeres nuevos. La batería no repite esas pruebas una por una: reparte sus **casos**, y buena parte de [lo que sigue sin probar](pruebas.md#sin-probar-todavía), entre **4 clústeres y 2 máquinas compartidas**.

Sirve para comprobar que nada se rompió antes de dar por buena una versión (o una imagen nueva del agente), y para probar lo nuevo sin desplegar algo solo para eso: un caso nuevo se agrega como un paso en el despliegue que ya tiene lo que necesita.

## Cómo se ahorran despliegues

1. **Lo que no necesita máquinas va primero** (etapa 0) y gratis: si falla, no se crea nada.
2. **Cada clúster lleva todo lo que cabe en él.** Un solo `apply` con discos, PostgreSQL, MySQL, Redis, apps y telemetría cubre ocho piezas con las mismas máquinas.
3. **Cada clúster hace más de un papel.** El de Google Cloud corre sus casos solo y después es media pareja; el de Vultr corre los suyos mientras espera a la pareja y cuando le toca ser el principal; el de Hetzner es a la vez el primer despliegue en esa nube y el segundo ambiente; el `destroy` de cada uno es su prueba de `destroy`.
4. **Dentro de un clúster, de lo que no rompe a lo que rompe:** crear → repetir sin cambios → apps → datos → escalar → fallas provocadas → `destroy`. Ningún caso necesita que se vuelva a crear lo que rompió uno anterior.
5. **Un caso por cada cosa distinta, no por cada nube.** Lo que depende del proveedor (máquinas, discos, balanceadores, autoescalado, vigía de nodos) va en los tres clústeres que lo tienen; lo que no (secretos, HPA, restaurar a un momento, gateway) va una sola vez, en el más barato.
6. **Lo compartido se crea una vez:** un testigo para las métricas, los avisos, el monitor y el DNS de todos; una cache para DigitalOcean.
7. **Lo que nunca se probó no va en el camino de lo demás.** Los casos **nuevos** van al final de su etapa: si fallan, la batería sigue.

## Cada despliegue es una seguidilla

Un clúster se crea **una vez** y se borra **una vez**; todo lo demás son operaciones encadenadas sobre las mismas máquinas. `bat-do`, por ejemplo, se crea en el paso 1.1 y recibe después, sin volver a empezar: versiones nuevas de la app, cambios de secretos y dominios, copias y restauraciones, dos cambios de tamaño, autoescalado de ida y vuelta, tres nodos apagados y encendidos, un `apply` cortado y, al final, su `destroy`.

Para que la cadena no se rompa:

- **Apagar y encender en vez de volver a crear.** Una falla se provoca apagando una máquina, matando un proceso o cerrando un puerto, y se deshace con `power_on`, con lo que el clúster hace solo, o repitiendo el `apply`: recuperarse es parte del caso.
- **De vuelta a sano entre pasos.** Antes del siguiente, `status` sin nada pendiente y `plan` sin cambios. Si no lo están, eso es un hallazgo y se anota; no se sigue encima.
- **Un paso deja lo que el siguiente necesita.** El grupo crecido por el autoescalado sirve para probar el plan viejo; el `failover` deja a Vultr de principal para sus casos de bases; el nodo apagado sirve para `status` y para `power_on`.
- **Lo que no tiene vuelta va último**, y es un caso: borrar las máquinas en el panel (para `restore_state`) y `destroy`.
- **Si un paso deja el clúster sin arreglo**, se arregla con stardust (`platform_apply`, `rollout`, `restore_state`) antes que crear otro: que se pueda es justo lo que se quiere saber. Solo si no se puede, se destruye, se crea de nuevo y se retoma desde el bloque siguiente (**Crear**, **Apps**, **Datos**… no dependen entre sí más que del primero).

## Resumen

Los specs están en [`examples/bateria/`](../examples/bateria). Copie la carpeta fuera del repositorio antes de empezar: ahí se cambian las direcciones, los dominios y las imágenes marcados con `replace`, y ahí quedan los secretos y el estado.

| | Qué | Specs | Nube | Costo al mes | Duración estimada |
|---|---|---|---|---|---|
| 0 | Sin máquinas | todos | — | 0 | 45 min |
| Base | Cache y testigo | `cache.yaml`, `testigo.yaml` | DigitalOcean nyc3 y sfo3 | 21 USD | 10 min; viven toda la batería |
| 1 | Un clúster con todo, por el MCP | `bat-do.yaml` | DigitalOcean nyc3 | 147 a 195 USD | 5 h |
| 2 | Pareja entre dos nubes, por la CLI | `bat-g.yaml`, `bat-v.yaml` | Google Cloud us-central1 + Vultr ewr | 303 a 405 y 124 a 144 USD | 6 h |
| 3 | Segundo ambiente, en Hetzner, por el MCP | `bat-h.yaml` | Hetzner nbg1 | 25 EUR | 1 h, dentro del despliegue 1 |

Todo a la vez son unos 630 USD al mes, menos de 1 USD por hora: una corrida completa, con los despliegues 1 y 2 en paralelo, debería costar **unos 10 USD** y caber en un día. Cada `plan` muestra el costo real antes de su `apply`.

### Qué correr según lo que cambió

| Si cambió… | Correr |
|---|---|
| `check`, `plan`, credenciales, `*_setup`, gateway sin clúster | Etapa 0 |
| Apps, plataforma, bases, copias, telemetría, cache, autoescalado, `rollout`, `status`, `destroy`, gateway, GitHub Actions, ambientes | Base y despliegue 1 (con el 3 para ambientes) |
| `pair`, `standby`, `failover`, `monitor`, DNS del testigo, algo de Google Cloud o de Vultr | Base y despliegue 2 |
| Algo de Hetzner | Despliegue 3 solo |
| Código que corre dentro del clúster (imagen nueva del agente) | Despliegues 1 y 2: las tres nubes con autoescalado y vigía de nodos |

## Antes de empezar

- Cuentas: DigitalOcean, Google Cloud (el proyecto `stardust-pruebas`), Vultr, Hetzner, Cloudflare (R2 y el DNS del dominio de pruebas), Infisical, y un repositorio de GitHub para las imágenes y los workflows.
- Un dominio del que se pueda delegar una subzona (`apps.ejemplo.com` en los specs).
- Las imágenes de [`examples/apps/hello`](../examples/apps/hello) y [`examples/apps/laravel-queue`](../examples/apps/laravel-queue) publicadas en GHCR; `hello` privada, para cubrir el token de imágenes.
- Los tokens salen de la etapa 0, limitados a lo que dice `requirements`, y se guardan en Infisical: ninguno pasa por el chat.

En las tablas, **(nuevo)** marca un caso de «Sin probar todavía».

## Etapa 0: sin máquinas

| Paso | Qué se hace | Casos que cubre |
|---|---|---|
| 0.1 | `bun run lint`, `typecheck` y `test` | Las pruebas automáticas |
| 0.2 | `validate`, `estimate`, `diagram` y `requirements` de cada spec, por el MCP | Diseño sin credenciales; avisos y costo |
| 0.3 | `cloudflare_setup`, `spaces_setup`, `vultr_setup` y `gcp_setup` | Tokens, buckets, usuarios y cuentas de servicio limitados, sin pasos a mano |
| 0.4 | `credentials` y `check` de cada spec, con los tokens en Infisical | Credenciales desde Infisical; `check` con tokens limitados; el snapshot de Hetzner y una imagen privada **(nuevo)** |
| 0.5 | `plan` de `bat-v.yaml`, que crea la imagen de Talos; no se aplica y se guarda el id para el paso 2.9 | El plan de Vultr que vence en una hora **(nuevo)** |
| 0.6 | `plan` de una copia de `bat-do.yaml` con una clave SSH y una imagen que no existen, y con un token sin un permiso; por la CLI y el MCP, y con `skipCheck` | `Not planned` antes de crear nada; por el MCP, con `skipCheck` y por un permiso que falta **(nuevo)** |
| 0.7 | Gateway en local: sin token, con cada rol, y un token revocado por la rama | 401, herramientas según el rol, revocación |

## Base compartida

| Paso | Qué se hace | Casos que cubre |
|---|---|---|
| B.1 | `cache_plan` y `cache_apply` de `cache.yaml`, con un token solo de cache | Imagen de Talos y registro en la cuenta; token limitado de la cache |
| B.2 | `witness_plan`, `witness_apply` y `witness_test` de `testigo.yaml`, con ntfy y correo SMTP; delegar la zona | Testigo con telemetría y DNS; avisos de prueba; correo SMTP **(nuevo)** |

Se borran al final ([cierre](#cierre)), con sus propios casos.

## Despliegue 1: un clúster con todo (DigitalOcean, por el MCP)

`bat-do`: 3 nodos de control tras su balanceador, 2 a 4 de trabajo con el suyo, discos, PostgreSQL de 2 instancias, MySQL, Redis, telemetría, una app web con dos dominios, secretos y métricas, y un worker de Laravel. Sin `sshKeys`, con tokens limitados, arrancando de la cache, con las copias en el bucket de `spaces_setup`.

Todo por el MCP, con solo los skills `stardust-design` y `stardust-deploy`, como una persona nueva: cada vez que haga falta leer el código o usar `kubectl` para seguir, se anota como algo que el skill no dijo. Aquí va todo lo que no depende del proveedor.

| Paso | Qué se hace | Casos que cubre |
|---|---|---|
| **Crear** | | |
| 1.1 | `app_secrets_edit`, `plan` con `specFile`, `apply` | Primer despliegue con plataforma completa y los pasos a la vez; alta disponibilidad; tokens limitados; llave SSH propia; arranque desde la cache; secretos en el pod; certificado con varios dominios **(nuevo)** |
| 1.2 | `status`, `telemetry_query`, `telemetry_open`; `plan` y `platform_plan` de nuevo | Clúster sano; métricas de nodos, pods, bases y app; repetir sin cambios |
| **Apps** | | |
| 1.3 | `apps_workflow`, `git push` de una versión nueva, volver a la anterior | De push a desplegado; volver a una versión |
| 1.4 | Cambiar un secreto y una variable de `env`; `apps_plan` y `apps_apply`; repetir el `apply` con el id usado | Secretos por el MCP; plan viejo rechazado; `env changes` en un clúster real **(nuevo)** |
| 1.5 | Agregar un dominio que aún no apunta al clúster, apuntarlo y quitarlo | Añadir y quitar dominios; uno que no apunta **(nuevo)** |
| 1.6 | Agregar una app de `docker.io` con etiqueta y publicar una versión nueva | Imagen fijada a su digest; versión nueva en Docker Hub **(nuevo)** |
| 1.7 | Carga a `/work` hasta que el HPA añada réplicas y el autoscaler nodos; quitarla; `apply` de un plan anterior | HPA; autoescalado de ida y vuelta desde la cache; `Saved plan is stale`; reducir nodos con pods de la app y `safe-to-evict` desde el código **(nuevo)** |
| **Datos** | | |
| 1.8 | `database_backup`, `database_backups`, `database_restore` a un momento (PostgreSQL) y a otra base (MySQL) | Copias y restauración por el MCP; MySQL en un bucket de `spaces_setup` **(nuevo)** |
| 1.9 | `instances` de PostgreSQL de 2 a 1 y de vuelta; `memory` de Redis; un Redis creado fuera de `platform_apply` | Cambiar una base que ya existe; el vigilante de exporters |
| **Escalar** | | |
| 1.10 | `scale` del grupo a `medium`, `plan` y `apply`; después el mismo cambio con `rollout`, bajo carga y con una conexión larga abierta; de vuelta | La negativa de `apply` sin `allowOffline` **(nuevo)**; cambio de tamaño sin corte; discos que cambian de nodo; conexiones de más de 30 s **(nuevo)** |
| 1.11 | `rollout` de los nodos de control; una segunda dirección en `adminCidrs` | Alta disponibilidad bajo carga; dos salidas a internet |
| **Equipo** | | |
| 1.12 | `access_grant` de tres roles; gateway en otra máquina detrás de Caddy con el acceso de Infisical; reiniciarlo; pasar el límite de intentos; `access_second_person`; `database_restore` por el gateway | Plan de uno aplicado por otro; revocación; identidad de máquina, ids tras reiniciar, límite de intentos, dos personas y bases por el gateway **(nuevo)** |
| 1.13 | `deploy_workflow`: plan en un pull request y `apply` del plan revisado; un token del workflow sin un permiso | Desplegar desde GitHub Actions y sus negativas; `plan` que se detiene en el workflow **(nuevo)** |
| 1.14 | [Despliegue 3](#despliegue-3-el-segundo-ambiente-en-hetzner-por-el-mcp) | Ambientes |
| **Fallas** | | |
| 1.15 | Vaciar un nodo; matar el principal de PostgreSQL; matar el worker varias veces | Vaciado; failover de PostgreSQL; tope de reinicios |
| 1.16 | Apagar de golpe el nodo de MySQL y Redis; `status`; `power_on`. Después, el del principal de PostgreSQL | Vigía de nodos; avisos del testigo y su «resuelto»; `status` y `power-on`; el worker real tras perder la base **(nuevo)** |
| 1.17 | Congelar un nodo sin apagarlo | Un nodo que se cuelga, con PostgreSQL y Redis **(nuevo)** |
| 1.18 | Contenedor en bucle, base caída, volumen de una base lleno | Los avisos de las métricas |
| 1.19 | Parar el registro de la cache, `plan`, un nodo nuevo, encenderlo, `cache_fill`; llenar su disco y ampliarlo | La cache con fallos |
| 1.20 | Cortar un `platform_apply` a medias y repetirlo | Un `apply` cortado |
| **Borrar** | | |
| 1.21 | Con el grupo crecido, `destroy_plan` y `destroy` con discos, sin parar el agente a mano; `backups_remove` | `destroy` con balanceadores, discos, etiquetas y llave SSH; que pare él mismo el agente **(nuevo)**; borrar el bucket |

## Despliegue 2: pareja entre dos nubes (Google Cloud y Vultr, por la CLI)

`bat-g` y `bat-v`: 3 nodos de control cada uno, grupo con autoescalado y balanceador, las mismas bases y apps, `pair` con PostgreSQL y MySQL, el tráfico y el monitor en el testigo, las copias en un mismo bucket de R2. Ningún spec se edita por un `failover`. Aquí va todo lo que depende de Google Cloud, de Vultr o de tener dos clústeres.

| Paso | Qué se hace | Casos que cubre |
|---|---|---|
| **Google Cloud solo** | | |
| 2.1 | `plan` y `apply` de `bat-g`, con las cuentas de `gcp_setup` | Despliegue en Google Cloud con cuentas limitadas y rol a medida, sin esperar al balanceador; papel de principal; los pasos de `apply` en Google Cloud y con telemetría **(nuevo)** |
| 2.2 | La API desde fuera y desde dentro de `adminCidrs`; cambiar `adminCidrs` en marcha y poner más de 10 direcciones | Política de acceso de la API; cambiarla en marcha y más de 10 **(nuevo)** |
| 2.3 | Autoescalado bajo carga, de ida y vuelta; `rollout` a `medium` y de vuelta | Autoscaler tras un balanceador y en la política; cambio de tamaño y discos en Google Cloud |
| 2.4 | Borrar una máquina de trabajo sin vaciarla | Nodo que desaparece; vigía en Google Cloud; avisos de otra nube en el testigo |
| **Vultr solo, mientras se forma la pareja** | | |
| 2.5 | `apply` de `bat-v` con el id del paso 0.5; después `plan` y `apply` | Plan vencido **(nuevo)**; despliegue en Vultr con los usuarios de `vultr_setup`; la ISO de a un servidor; se detiene hasta que `bat-g` abra su firewall; los pasos de `apply` en Vultr **(nuevo)** |
| 2.6 | `plan` de nuevo; la API desde fuera de `adminCidrs`, por IPv4 e IPv6 | Sin cambios tras el `apply`; el balanceador del API cerrado **(nuevo)** |
| 2.7 | Autoescalado de 2 a 3 y de vuelta | Autoscaler de Vultr tras un balanceador, sin tocar *Access Control* |
| **Formar la pareja** | | |
| 2.8 | `plan` y `apply` de `bat-g`, y de `bat-v` otra vez | Puerto de las bases abierto solo; copia en sincronía; `pair` entre dos nubes y con `traffic` **(nuevo)**; certificado de varios dominios en el suplente **(nuevo)** |
| 2.9 | `monitor` de los dos; escribir sin parar; cerrar y abrir a mano el puerto de las bases | Monitor en el testigo; sincronía de PostgreSQL y MySQL; avisos de «sin sincronía» y por correo **(nuevo)** |
| **Failover con el principal respondiendo** | | |
| 2.10 | `failover bat-v.yaml`; `dig` de los dominios | `failover` sin perder filas; DNS del testigo; todos los dominios **(nuevo)** |
| 2.11 | `plan` y `apply` de `bat-g` sin opciones; después con `--replace-databases` | La negativa en real **(nuevo)**; la vuelta como suplente sin editar specs |
| **Vultr de principal** | | |
| 2.12 | Crear, mover y ampliar un disco; `mysql-backup`, `mysql-restore` y `postgres-restore`; esperar la copia diaria | Volúmenes y copias en Vultr; la copia programada **(nuevo)** |
| 2.13 | `mysql-restore --from-cluster bat-g` en otra base | Recuperar desde otro clúster **(nuevo)** |
| 2.14 | `rollout` de los nodos de trabajo y de los de control | `rollout` en Vultr; el de los nodos de control **(nuevo)** |
| 2.15 | Apagar un nodo de control; apagar de golpe el nodo de MySQL; `status` | Alta disponibilidad y vigía en Vultr; `What to do:` si el controlador de discos cae **(nuevo, si se reproduce)** |
| **Failover con el principal apagado** | | |
| 2.16 | Apagar todas las máquinas de `bat-v` | «No responde»; el DNS pasa solo a `bat-g` |
| 2.17 | `failover bat-g.yaml`, cortado tras promover las bases; repetirlo | `pair` con el principal apagado y `failover` a medias **(nuevo)** |
| 2.18 | Encender `bat-v`; `plan`; `apply --replace-databases` | El DNS no vuelve solo; el viejo principal como suplente |
| 2.19 | Carga en el suplente hasta que el autoscaler ponga la copia de una base en un nodo nuevo | El aviso del monitor hasta el siguiente `apply` del principal **(nuevo)** |
| **El testigo** | | |
| 2.20 | Cambiar un ajuste del testigo y aplicarlo | Reemplazo sin perder muestras, dirección ni zona |
| 2.21 | `witness` de `testigo-hetzner.yaml`; agregarlo a `traffic` de los dos specs; apagar uno durante un `failover` | Dos testigos; testigo en Hetzner **(nuevo)** |
| **Borrar** | | |
| 2.22 | `destroy --delete-volumes` de los dos, a la vez | Nada queda en ninguna cuenta: discos, direcciones, política de acceso, ISO |

## Despliegue 3: el segundo ambiente, en Hetzner (por el MCP)

Hetzner no tiene ninguna prueba real, y los casos de ambientes necesitan un segundo clúster que no necesita bases. El mismo clúster cubre las dos cosas. Corre mientras `bat-do` vive (paso 1.14). Si Hetzner falla, se cambia el proveedor del spec a `digitalocean` y los casos de ambientes siguen.

| Paso | Qué se hace | Casos que cubre |
|---|---|---|
| 3.1 | `environment_new` de `bat-do.yaml` a `prueba/`; `environment_diff`; un intento con el mismo dominio | Crear y comparar ambientes; sus negativas |
| 3.2 | En `prueba/stardust.yaml`, cambiar el proveedor a Hetzner y quitar `platform` y el worker (queda como `bat-h.yaml`); subir el snapshot de Talos; `check`, `plan` y `apply` con tokens de su ambiente de Infisical | Primer despliegue en Hetzner con un token limitado **(nuevo)**; apps en otro proveedor **(nuevo)**; cada ambiente con sus tokens |
| 3.3 | `app_secrets_edit` con `like`; un workflow por ambiente; promover una versión con un pull request; una rama por ambiente | Variables que faltan; promover sin tocar el otro ambiente |
| 3.4 | `scale` horizontal y `rollout` vertical | Escalar en Hetzner **(nuevo)** |
| 3.5 | Borrar sus máquinas en el panel; `plan`; `restore_state`; `destroy` | El error que dice `restore-state`, en real **(nuevo)**; recuperar el estado; `destroy` en Hetzner **(nuevo)** |

## Cierre

| Paso | Qué se hace | Casos que cubre |
|---|---|---|
| C.1 | Llenar el volumen de las métricas del testigo; subir `telemetry.disk` | El aviso y el volumen ampliado |
| C.2 | Quitar `telemetry` de `testigo.yaml` y aplicar; después `witness_remove` de los dos testigos | La negativa sin `deleteMetrics` **(nuevo)**; borrar el testigo |
| C.3 | `cache_remove_plan` y `cache_remove` | Borrar la cache |
| C.4 | Revisar cada cuenta: máquinas, discos, balanceadores, direcciones, imágenes, llaves SSH, etiquetas, buckets, registros DNS; borrar los tokens y usuarios de la corrida | Nada sigue cobrando |

## Lo que queda fuera

| Qué | Por qué |
|---|---|
| `traffic: cloudflare`, y su token en un balanceador real | Necesita Load Balancing de pago ([TODO.md](../TODO.md)) |
| Lo que tarda días o semanas: una réplica de días, el disco del testigo durante semanas, renovar certificados, borrar copias de más de 30 días | No cabe en un día |
| Una base grande; actualizar CloudNativePG | Piden datos o una versión nueva, no un paso |
| `gcp_setup` en un proyecto nuevo | Falta el permiso de facturación ([TODO.md](../TODO.md)) |
| Un corte de luz de verdad en Google Cloud; el límite de discos por nodo; un disco que no se suelta | No se pueden provocar a voluntad |
| Volúmenes en Hetzner | stardust no los tiene todavía |

**Variantes, por turno.** El despliegue 2 tiene formas que no caben a la vez en los mismos dos clústeres. Cada corrida usa una, y se anota cuál:

| Variante | Qué cambia en los specs |
|---|---|
| Pareja con bases (la escrita) | — |
| Pareja sin bases | Sin `databases` en `pair`; el suplente con el worker parado, y la vuelta sin `--replace-databases` |
| `standby` en vez de `pair` | `standby: { of: bat-g.yaml }` en `bat-v`, con `inbound` a mano; y pasar de `standby` a `pair` en marcha **(nuevo)** |
| Monitor en Cloudflare | `monitor: cloudflare` en vez del testigo |
| DigitalOcean en vez de Vultr o de Google Cloud | Cambiar el proveedor de uno de los dos; con `cache: cache.yaml` |

## Al terminar una corrida

1. Una sección «Probado» en el documento de cada tema que tuvo un caso nuevo o un fallo, con lo que se midió.
2. En [pruebas.md](pruebas.md), una fila por despliegue de la batería (no una por paso), y fuera de «Sin probar todavía» lo que quedó cubierto.
3. En este documento, la fecha de la corrida, la variante usada y las duraciones medidas; se quita el aviso de arriba tras la primera.
4. Lo que un skill no supo decir, al skill; lo que falló y no se arregló, a [TODO.md](../TODO.md).
5. Un caso nuevo se agrega como paso del despliegue que ya tiene lo que necesita, y solo si no cabe en ninguno, como despliegue nuevo.
