# MySQL

> **Probado en DigitalOcean el 4 de diciembre de 2026** con una copia de prueba de una app Laravel (web, cola y tareas programadas). `mysql`, `mysql-create`, `mysql-backup`, `mysql-backups` y `mysql-restore` funcionaron a la primera: una tabla de 400 filas con texto UTF-8 volvió con la misma suma de comprobación. `apps-env` cargó 31 variables en 3 apps y las reinició. Perder el nodo de la base se probó el 7 de diciembre: volvió en otro nodo en 6 min 48 s sin perder nada ([abajo](#perder-el-nodo-de-la-base-2026-12-07)). Recuperar desde los volcados de otro clúster se probó el 8 de diciembre, en la activación de un suplente en frío ([cold-standby.md](cold-standby.md#prueba)).

> Las órdenes sueltas `mysql`, `mysql-create`, `mysql-replica`, `mysql-promote` y `apps-env` se quitaron el 8 de diciembre de 2026: hacían lo que ya hace el spec, sin dejarlo escrito en él. Las pruebas de este documento las nombran porque se hicieron con ellas.

Una app que necesita MySQL tiene dos caminos, y en los dos recibe las mismas variables:

| | Cómo | Cuándo |
|---|---|---|
| **MySQL en el clúster** | La base en `platform.mysql` del spec, y `database: <nombre>` en la app | Sin depender de un servicio gestionado |
| **MySQL externo** | Sus credenciales en el archivo de secretos de la app (`secrets-set`, vea [Contraseñas](apps.md#contraseñas)) | Ya existe uno (por ejemplo, el de la plataforma anterior) o se quiere uno gestionado |

## MySQL en el clúster

Una instancia de MySQL 8.4 con su disco (`storage`), y un volcado diario a Spaces cifrado antes de salir del clúster (o uno por hora, más abajo).

| Qué | Cómo es |
|---|---|
| Se cae su nodo | La base vuelve en otro nodo con su disco: unos 80 s si la máquina se apagó, gracias al [vigía de nodos](volumes.md#vigía-de-nodos-apagados) (agente 0.1.8); unos 7 minutos si sigue encendida pero no responde ([probado](#perder-el-nodo-de-la-base-2026-12-07)) |
| Se pierde el clúster | Se recupera el último volcado: se pierde lo que cambió después, **hasta 24 horas** (o desde el último `mysql-backup`) |
| Cifrado | rclone cifra cada volcado con una clave derivada de `STARDUST_BACKUP_PASSWORD`. Con la clave del bucket sola no se leen. Sin la contraseña no se recupera nada |
| Retención | 30 días; los volcados viejos se borran después de guardar uno nuevo |

Para no perder datos si se pierde el clúster, añada una [réplica en otro clúster](#réplica-en-otro-clúster). Para no cortar al caer un nodo, use un MySQL gestionado como servicio externo.

Necesita las variables `STARDUST_BACKUP_*` de [postgresql.md](postgresql.md) y los discos (`storage: true` en la sección `platform`).

| Orden | Qué hace |
|---|---|
| `platform --yes` o `apply`, con la base en `platform.mysql` del spec ([plataforma.md](platform.md)) | Guarda en el clúster la clave del bucket y la de cifrado, y crea la base `app`, el usuario `app` y su volcado diario a las 03:45 UTC |
| `mysql-backup --name X` | Volcado ahora |
| `mysql-backups [--from-cluster C]` | Lista los volcados, como `X/20261204t034500z` |
| `mysql-restore --name Y --from X [--at fecha] [--from-cluster C] --yes` | Crea **otra** base con el último volcado de `X` anterior a esa fecha. Nunca escribe sobre la original |

La dirección y las contraseñas quedan en el secreto `X-app` del espacio `databases`, con las mismas claves que las bases de PostgreSQL.

**Volcados por hora.** Con `backups: hourly` en la base (`mysql: [{ name: sales, size: 5, backups: hourly }]`), se hace el volcado en el minuto 45 de cada hora en vez de una vez al día a las 03:45 UTC. Los volcados por hora se guardan 2 días; pasado ese tiempo solo quedan los de las horas 03 y 04, como los diarios, durante 30 días. En una base que ya existe, `platform_plan`/`platform_apply` (o `apply`) cambia el horario de su job de copia. Está pensado para un [suplente en frío](cold-standby.md), que se restaura desde los volcados: con volcados diarios podría perder hasta un día. Probado en DigitalOcean el 8 de diciembre de 2026 (el horario, y una restauración de sus volcados en otro clúster); la limpieza pasados 2 días y el cambio de horario de una base existente todavía no se han probado.

### Traer los datos de otra base

```bash
mysqldump --single-transaction --routines --triggers --set-gtid-purged=OFF -h <origen> -u <usuario> -p <base> > volcado.sql
kubectl -n databases exec -i X-0 -- sh -c 'mysql -u root -p"$MYSQL_ROOT_PASSWORD" app' < volcado.sql
```

## Réplica en otro clúster

**[Probado en DigitalOcean](#prueba-de-la-réplica-en-otro-clúster)** el 2026-12-05, entre Nueva York y Toronto: al destruir A mientras se escribía, no se perdió ninguna fila confirmada. Una réplica en el clúster B recibe cada cambio de la base de A en el momento, con la replicación de MySQL en modo **semisíncrono**. A confirma un commit cuando B lo recibió. Si B no responde en 5 s, A sigue sola hasta que B vuelve, así que sus escrituras no se detienen por B.

| Paso | Dónde | Qué |
|---|---|---|
| 1 | Specs de A y B | La sección `pair` en los dos, o `standby` en B, con las bases ([standby.md](standby.md)). El puerto `30306` de A queda abierto **solo** a las IP de los nodos de B |
| 2 | Clúster B | `plan` y `apply`: crea la réplica de cada base |
| Si A se pierde | Clúster B | `failover b.yaml --yes` |

Qué hace `apply` de B con cada base:

- **En A, sin reiniciarla**: activa los identificadores de cambio (GTID, por los pasos que MySQL permite en marcha), los complementos `clone` y semisíncrono, y un usuario `stardust_repl` que solo entra por TLS. Todo con `SET PERSIST`. También abre el puerto `30306` en sus nodos.
- **En B**: crea la base con las contraseñas de A y **la clona** por TLS, verificando la autoridad de certificados de A. Luego la deja en solo lectura y la conecta a A. Conoce las IP de todos los nodos de A y pasa a otro si uno falla.
- **Al final**: espera a que A cuente a B como réplica semisíncrona.
- **Al promover**: aplica todo lo que B ya recibió, deja de seguir a A y acepta escrituras. **Las contraseñas no cambian**, porque B es un clon de A: las apps de B no se tocan.

| Situación | Datos confirmados que se pierden si A se pierde |
|---|---|
| B conectada | Ninguno: B ya recibió cada commit confirmado |
| B cortada | Lo escrito desde el corte. B se pone al día sola al volver; A guarda su registro 30 días |

- **Latencia**: cada commit suma la ida y vuelta entre las nubes, como en PostgreSQL (23 ms entre Nueva York y Toronto).
- **El primer commit tras perder a B tarda 5 s**: es lo que A espera antes de seguir sola.
- **GTID con `enforce_gtid_consistency`**: MySQL rechaza unas pocas sentencias que no se pueden replicar con seguridad, como `CREATE TABLE ... SELECT` dentro de una transacción. Laravel no las usa en sus migraciones normales.
- **Sin copia continua al bucket**: si A y B se pierden a la vez, queda el volcado diario.
- **Si `apply` se corta a medias**, se repite igual: la base de B queda marcada con lo que sigue (`stardust.dev/replica-of`) y si ya se clonó (`stardust.dev/cloned`), y sigue desde ahí. `failover` la marca como promovida, y entonces `apply` se niega a tocarla.

### Prueba de la réplica en otro clúster

2026-12-05: A en `nyc3` y B en `tor1`, cada uno con 1 control plane y 2 nodos `web` `medium`. Base MySQL `tienda` de 2 GiB.

| Prueba | Resultado |
|---|---|
| Orden con el puerto cerrado en A | Se negó sin cambiar nada y mostró el bloque `inbound` con las 3 IP de B |
| `apply` de A con `inbound` | Cortafuegos y kube-proxy en el mismo `apply`; nada reemplazado |
| Primera ejecución | **Falló** dos veces, por dos errores que se arreglaron: la contraseña del usuario de replicación pasaba de 32 caracteres, y el clon no lleva `gtid_mode` a B |
| Repetir tras el fallo | Siguió desde el clon ya hecho, en 29 s |
| Desde cero, de una vez | Creó, clonó y conectó. **Falló la espera final**: tras quedarse sola, A no vuelve a marcar el modo semisíncrono como activo hasta el siguiente commit. Ahora espera a que B esté conectada y al día |
| Latencia por commit | 8,9 ms sin esperar a B; **29 ms** esperándola |
| B apagada | El primer commit tardó 5,0 s; los siguientes, 7,9 ms. A no se detuvo |
| B encendida de nuevo | Volvió a semisíncrona a los 16 s, con las mismas 652 filas que A |
| Destruir A mientras un programa en B escribía en ella | 33 s, con sus 3 discos |
| `mysql-promote` en B | 11 s. **0 de las 218 filas confirmadas faltaban**; acepta escrituras con las mismas contraseñas |

En la misma prueba, una réplica de PostgreSQL con `--sync`: **0 de 291 filas confirmadas faltaban**. Tras promoverla, el usuario `app` entró con la contraseña de A sin cambiar nada. `postgres-promote` falló al guardar la copia completa porque las instancias se estaban reiniciando. Repetida a mano, la copia salió bien. Ahora espera a que la base esté lista y reintenta la copia.

## Dar la base a las apps

Ponga `database: <nombre>` en la app del spec: la conecta en cada `apps --yes` o `apply` (vea [Contraseñas](apps.md#contraseñas)).

- Añade `DATABASE_URL`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME` y `DB_PASSWORD`, que ganan a los del archivo de secretos. Funciona con bases MySQL y PostgreSQL del clúster.
- **Para un servicio externo**, no ponga `database`: guarde sus credenciales en el archivo de secretos de la app con `secrets-set` (con el agente, `app_secrets_edit`).

## Consultas lentas en los logs

MySQL escribe sus propios errores en la salida del contenedor, así que llegan a [`logs`](apps.md#logs), `app_logs` y los [logs](telemetry.md#logs) del testigo. Su **registro de consultas lentas** y su registro general van a archivos dentro del contenedor, que ni `kubectl logs` ni Vector leen. Con `slowQueries` en la base de datos, las consultas que tardan más de esos segundos llegan también:

```yaml
platform:
  mysql: [{ name: tienda, size: 5, slowQueries: 2 }]   # segundos, desde 0.01; apagado sin él
```

- mysqld corre con `--slow-query-log=ON --long-query-time=<segundos>` y escribe el archivo en una carpeta del pod (`emptyDir`, a lo sumo 200 MiB). No puede escribir directo en `/dev/stderr`: pertenece a root, y mysqld corre como el usuario `mysql`.
- Un segundo contenedor del pod, `slow-queries`, con la misma imagen (nada nuevo que descargar), imprime cada línea nueva de ese archivo (`tail -F`) y lo vacía cuando pasa de 50 MiB. Pide 5m de CPU y 16 MiB de memoria.
- Se leen con `logs` y el nombre de la base: `stardust logs shop --app tienda --grep Query_time`. Cada consulta lenta llega como `# Query_time: … Rows_examined: …` y la sentencia, marcadas `tienda-0/slow-queries`.
- **Encenderlo, cambiar el umbral o apagarlo en una base que ya corre reinicia MySQL** (cerca de un minuto sin servicio con su única instancia): su pod cambia. `platform_plan` lo pone en el título del paso, y `platform_apply` dice `restarted to …`. El registro general sigue apagado: escribe cada consulta.

### Probado en DigitalOcean (2026-12-09)

En un clúster de 2 nodos pequeños (`nyc3`) que manda sus logs a un testigo en `tor1`:

| Paso | Resultado |
|---|---|
| Una base nueva con `slowQueries: 1`, luego `SELECT SLEEP(2)` | La consulta (`Query_time: 2.006410`) en `logs tel-do --app tienda` en vivo, marcada `tienda-0/slow-queries`, y en el testigo con `source: witness` |
| De 1 a 2 s en la base en marcha (`platform --yes`) | MySQL se reinició (2 min 31 s todo el `platform`); después `SLEEP(1)` no se registró y `SLEEP(3)` sí |
| `logs --since 30m` con el pod de un minuto | Leyó el testigo, y encontró la consulta del pod anterior al reinicio |
| Después de `destroy`, `logs` con su archivo de spec | El clúster no responde, así que leyó el testigo: las dos consultas estaban |

No probado: el archivo vaciado a los 50 MiB, una base con mucho tráfico (cuántas líneas escribe un umbral bajo), y encenderlo por el MCP (`platform_apply`; el `platform` de la CLI corre el mismo código).

## Desde Claude Code, con las herramientas MCP (2026-12-06)

Clúster `mcpdb-do` (1 nodo de control y 1 `web`, `small`, en `nyc3`) con `platform: { storage: true, mysql: [{ name: tienda }] }` y las copias en Cloudflare R2, todo por el servidor MCP como lo usa el agente:

| Paso | Resultado |
|---|---|
| Una fila en `tienda` | `1, antes de la migracion` |
| `database_backup` | "Saved a dump of 'tienda'." |
| `database_backups` | Listó `tienda/20261206t201349z` |
| `database_restore_plan` (a `tienda2`) | Dijo qué crearía y su costo, 1 USD al mes, y dio un identificador |
| `database_restore` con otros argumentos | Se negó |
| `database_restore` | `tienda2` tenía la fila |
| `destroy_plan` y `destroy` sin decir qué hacer con los discos | Listó los 2 discos con su costo y se negó a borrar |
| `destroy` con `volumes: delete` | Borró los 12 recursos y los 2 discos; no quedó nada |

PostgreSQL usa las mismas herramientas (`engine: postgres`), [probadas por el MCP](postgresql.md#desde-claude-code-con-las-herramientas-mcp-2026-12-07) el 7 de diciembre de 2026.

## Perder el nodo de la base (2026-12-07)

Clúster `lq-do` (1 nodo de control y 2 `web`, `small`, en `nyc3`) con MySQL `tienda`, Redis `cola` y la app de [`examples/apps/laravel-queue`](../../examples/apps/laravel-queue): un productor que encola un trabajo numerado por segundo y el `queue:work` de Laravel, que guarda cada uno en MySQL. Redis y las apps se pasaron al otro nodo antes, para que el apagado solo tocara la base. Se apagó el nodo de MySQL desde la API de DigitalOcean.

| Qué | Resultado |
|---|---|
| MySQL de vuelta en el otro nodo, con sus datos | 6 min 48 s |
| Trabajos perdidos | 0 de 753 |
| Trabajo más retrasado | 11 min 16 s |
| Reintentos | 6 trabajos necesitaron 2 o 3 intentos |

- **Casi todo el tiempo fue el disco.** MySQL tarda más que Redis en pararse, el nodo se apagó antes de que soltara su disco, y Kubernetes solo lo fuerza a soltarse a los 6 minutos. Redis, que se para en un instante, volvió en menos de un minuto en la misma situación ([redis.md](redis.md#cambiar-de-nodo-7-de-diciembre-de-2026)).
- **El worker de Laravel se sale al perder la base** (sale con código 0, a propósito) y Kubernetes lo reinicia con esperas cada vez mayores: 6 salidas en 6 minutos, y la última espera fue de 5 minutos. Por eso la cola no se movió hasta 4 minutos y medio después de que MySQL volviera. Los trabajos esperan en Redis y no se pierden, pero se retrasan. Desde entonces stardust limita esas esperas a 30 s en el kubelet ([apps.md](apps.md#procesos-de-fondo)).
- **El productor no notó nada**: solo escribe en Redis.

**Con el vigía de nodos (agente 0.1.8), el mismo día:** la misma prueba en el clúster `lq2-do`. El vigía marcó el nodo apagado a los 42 s y MySQL volvió en unos 80 s, sin perder ninguno de 171 trabajos; el más retrasado esperó 80 s. Detalle en [volumenes.md](volumes.md#quinta-prueba-vigía-de-nodos-apagados-2026-12-07).
