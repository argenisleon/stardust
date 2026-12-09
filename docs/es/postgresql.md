# PostgreSQL con copias continuas

**[Probado en DigitalOcean](#prueba-en-digitalocean)** el 2026-12-03. Es la fase 4 de [volumenes.md](volumes.md).

> Las órdenes sueltas `postgres`, `postgres-create`, `postgres-replica` y `postgres-promote` se quitaron el 8 de diciembre de 2026: hacían lo que ya hace el spec, sin dejarlo escrito en él. Las pruebas de este documento las nombran porque se hicieron con ellas.

## Qué se usa

Son piezas ya hechas; stardust solo las instala y las configura.

| Pieza | Versión | Para qué |
|---|---|---|
| [CloudNativePG](https://cloudnative-pg.io) | 1.30.2 | Crea PostgreSQL, sus réplicas y el cambio automático de principal |
| [Complemento Barman Cloud](https://cloudnative-pg.io/plugin-barman-cloud/) | 0.16.0 | Copias continuas a Spaces y recuperación |
| cert-manager | el de las [apps](apps.md) | Lo necesita el complemento. Si falta, la plataforma lo instala |

Los manifiestos de ambos se aceptan en una API de Kubernetes 1.37 real, sin nodos. **CloudNativePG 1.30 dice «probado, pero no soportado» para Kubernetes 1.37**; la 1.31, prevista para diciembre de 2026, sí lo soporta.

## Copia diaria y copia continua

| | `pg_dump` diario | Continua |
|---|---|---|
| Datos que se pueden perder si se pierde el clúster | Hasta 24 horas | Como máximo 1 minuto (eran 5; 122 s en la prueba con 5) |
| Recuperar un momento exacto | No | Sí, dentro de la ventana de retención |
| Cae un nodo | Se espera al disco | Pasa a la réplica: de 8 a 25 s en las pruebas |

## Cifrado

Las copias actuales se cifran **antes de salir** del clúster. El complemento oficial no hace eso, pero admite **SSE-C**: se envía una clave propia en cada petición, y quien guarda los datos cifra con ella sin conservarla. Spaces lo admite: probado el 2026-12-03 con archivos temporales, en nyc3.

| Prueba en Spaces | Resultado |
|---|---|
| Subir y leer con la clave, también por partes y por rangos | Correcto, contenido idéntico |
| Leer sin clave, o con otra | Rechazado (400) |
| Consultar sin clave | Rechazado (400) |
| Copiar dentro del bucket sin clave | Rechazado (501) |

| | Cifra antes de salir | Robo de la clave de Spaces | El proveedor puede leerlas | Estado |
|---|---|---|---|---|
| Barman Cloud sin más | No | Se leen | Sí | Oficial |
| **Barman Cloud + SSE-C** | No | **No se leen** (sí se pueden borrar) | Solo mientras procesa una petición | **Oficial** |
| pgBackRest (Opera) 0.10.0 | Sí | No se leen (sí se pueden borrar) | No | Experimental; solo se ha probado recuperar hasta la última copia, y no con Spaces |
| pgBackRest (Dalibo) 0.0.3 | No se ha mirado | – | – | Experimental |

Se usa **Barman Cloud + SSE-C**. Una copia que no se sabe recuperar no sirve, y es la opción con la recuperación más probada. El nombre y el tamaño de los archivos no se cifran. La clave se deriva de `STARDUST_BACKUP_PASSWORD`, para no tener otro secreto que guardar; **sin ella no se recupera nada**. Para cambiarla hay que usar otra ruta.

## Cómo se usa

| Orden | Qué hace |
|---|---|
| `platform --yes` o `apply`, con la base en `platform.postgres` del spec ([plataforma.md](platform.md)) | Instala CloudNativePG, el complemento y la configuración de copias, y crea cada base: 2 instancias en nodos distintos, disco `stardust`, copia diaria completa y registro continuo |
| `postgres-backup --name X` | Copia completa ahora |
| `postgres-backups` | Lista lo que se puede recuperar |
| `postgres-restore --name X --from Y [--at fecha] [--from-cluster C]` | Crea **otra** base de datos con los datos de `Y` en ese momento. Nunca escribe sobre la original |
| `apply` del clúster suplente, con `pair` o `standby` en el spec ([standby.md](standby.md)) | Crea en él una réplica de cada base, que recibe cada cambio en el momento; ver [Réplica síncrona](#réplica-síncrona-en-otro-clúster) |
| `failover --yes` | Convierte las réplicas del suplente en las bases principales. No se puede deshacer |

Conexión desde una [app](apps.md): la dirección y la contraseña quedan en un secreto del espacio `databases`; se copian como `DATABASE_URL` al secreto `<app>-env` de la app.

## Réplica en otro clúster

**[Probado en DigitalOcean](#prueba-de-la-réplica-entre-clústeres)** el 2026-12-04, entre dos regiones. Es la réplica que solo lee del bucket, sin conexión entre los clústeres. La creaba la orden `postgres-replica` sin `--sync`, que ya no existe: hoy la réplica de un suplente es siempre la [síncrona](#réplica-síncrona-en-otro-clúster), que lee del bucket de esta misma forma cuando su conexión directa se corta. Lo de abajo describe esa parte.

La réplica no se conecta al otro clúster. Lee del bucket el registro de cambios que la base principal ya guarda como copia continua, y lo va aplicando. Por eso sigue funcionando cuando el otro clúster no responde, y no hay que abrir ningún puerto entre ellos.

```mermaid
flowchart LR
  A[Base principal<br>clúster A] -- guarda cada cambio --> B[(Bucket de copias)]
  B -- lee y aplica --> C[Réplica de solo lectura<br>clúster B]
  C -- guarda sus propias copias --> B
```

Los dos clústeres usan las mismas variables `STARDUST_BACKUP_`: el mismo bucket y la misma contraseña.

- **Retraso de hasta 1 minuto.** La principal guarda un trozo del registro cuando se llena (16 MB) o al minuto (`archive_timeout`, `POSTGRES.archiveSeconds`). Lo que no llegó al bucket se pierde al promover. **Promover no espera a nada**: aplica lo que ya está en el bucket; 12 s hasta aceptar escrituras en la prueba.
- **Las bases creadas antes de este cambio siguen con 5 minutos** hasta que se cambie su `archive_timeout` (`kubectl -n databases patch clusters.postgresql.cnpg.io <base> --type merge -p '{"spec":{"postgresql":{"parameters":{"archive_timeout":"60s"}}}}'`); PostgreSQL lo aplica sin reiniciar.
- **La promoción es manual y no tiene vuelta atrás.** Desde ese momento son dos bases distintas. Si la antigua principal vuelve y alguien escribe en ella, esos datos no están en la nueva.
- **Para volver al clúster A**, se borra allí la base antigua y se copia de nuevo de la de B: lo hace `apply` de A cuando se le acepta reemplazar sus bases ([standby.md](standby.md)). No hay cambio ordenado sin pérdida: CloudNativePG lo permite con su «topología distribuida», que aquí no se usa.
- **La réplica guarda sus propias copias desde el principio**, en su carpeta. Así, al promoverla no hay que cambiarle nada más. Ocupa en el bucket lo mismo que la principal.
- **La primera copia completa de la réplica no se espera**: termina con el siguiente cambio de la principal, y con la base sin uso puede tardar. Al promover se guarda una completa antes de terminar.
- **La contraseña cambia al promover.** Mientras es réplica valen los usuarios de la principal. Al promover, CloudNativePG pone la del secreto `<nombre>-app` del clúster B, que es la que deben usar las apps de ese clúster.
- **El bucket debe estar fuera de la nube del clúster A.** Si están en la misma y cae, la réplica deja de recibir cambios, aunque se puede promover con lo que ya tenía.
- **El disco** (`--size`) debe ser al menos como el de la principal.

## Réplica síncrona en otro clúster

**[Probado en DigitalOcean](#prueba-de-la-réplica-síncrona)** el 2026-12-04, entre Nueva York y Toronto: al destruir A mientras se escribía, no se perdió ninguna fila confirmada. La réplica del clúster B recibe cada cambio de A en el momento, por una conexión directa, y A **no confirma un commit hasta que B lo tiene en disco**. Si A se pierde mientras B estaba conectada, no se pierde nada de lo confirmado.

```mermaid
flowchart LR
  A[Principal<br>clúster A] -- cada commit espera a B --> B[Réplica<br>clúster B]
  A -. si B no responde, espera a su réplica local .-> A2[Réplica local<br>clúster A]
  A -- cada cambio, en menos de 1 min --> S[(Bucket)]
  S -. si la conexión se corta .-> B
```

| Paso | Dónde | Qué |
|---|---|---|
| 1 | Specs de A y B | La sección `pair` en los dos, o `standby` en B, con las bases ([standby.md](standby.md)). El puerto `30432` de A queda abierto **solo** a las IP de los nodos de B |
| 2 | Clúster B | `plan` y `apply`: crea la réplica de cada base |
| Cada mes | Clúster B | `apply` otra vez: renueva el certificado copiado y las direcciones |
| Si A se pierde | Clúster B | `failover b.yaml --yes` |

Qué hace `apply` de B con cada base:

- **En A**: añade a la base un servicio `NodePort` en el puerto `30432` que apunta siempre a la instancia principal, y la lista síncrona `FIRST 1 ("<B>-tienda", tienda-1, tienda-2)`.
- **En B**: copia la autoridad de certificados de A (`ca.crt`, nunca su llave), el certificado de replicación y el secreto `tienda-app` con el usuario y la contraseña de A (con las direcciones de B). Luego crea la réplica con la conexión directa además del bucket. **Al promover, la contraseña no cambia**: las apps de B usan el mismo secreto antes y después.
- **Al final**: espera hasta que A muestre la réplica como `streaming sync` en `pg_stat_replication`. Si no llega en 10 minutos, lo dice; la réplica sigue funcionando desde el bucket.

Cómo se comporta:

| Situación | Datos confirmados que se pierden | Escrituras en A |
|---|---|---|
| Todo funciona | Ninguno | Cada commit espera una ida y vuelta a B |
| B cortada o atrasada | Hasta 1 minuto si A se pierde en ese tiempo | Siguen: espera a su réplica local |
| B y la réplica local de A caídas | – | **Se detienen** hasta que una vuelva: nunca se confirma un commit con una sola copia |

- **Latencia**: cada `INSERT`, `UPDATE` o `COMMIT` suma la ida y vuelta entre las nubes: 1 a 5 ms en la misma zona, unos 65 ms entre Nueva York y San Francisco. Las lecturas no cambian.
- **Lo garantizado es el disco de B, no lo que se lee en B**: una lectura en B puede ir milisegundos atrás.
- **A necesita 2 instancias**; con una sola `apply` se niega, porque cada corte de B detendría sus escrituras.
- **La conexión va cifrada y con certificado**: CloudNativePG solo deja entrar al usuario de replicación con un certificado firmado por la autoridad de A. El cortafuegos es una segunda barrera.
- **Hay que repetir `apply` de B cada mes**: CloudNativePG renueva sus certificados (duran unos 3 meses) y el copiado en B caduca. Si caduca, B sigue desde el bucket y A escribe con su réplica local; no se para nada, pero se pierde la sincronía. También hay que repetirlo si cambian las IP de los nodos de cualquiera de los dos clústeres (autoescalado, reemplazo de una máquina), y antes actualizar `inbound` en A.
- **Volver a A tras promover B** es lo mismo de antes: borrar la base en A y copiarla de B, ahora en sentido contrario. Lo hace `apply` de A.
- **Por qué no `dataDurability: preferred`**: CloudNativePG no lo admite con réplicas de fuera del clúster. La prioridad `FIRST` con la réplica local detrás da el mismo efecto.

## Cambiar las instancias

Las instancias de una base que ya existe siguen al spec: cambie `instances` y ejecute `apply`, o `platform --yes` (con el agente, `platform_plan` y `platform_apply`). Sirve para dar a una base creada con una instancia la segunda que exige un [clúster suplente](standby.md).

- Cada instancia va en un nodo distinto: pedir más instancias que nodos fuera del plano de control se rechaza antes de cambiar nada.
- Una base que un suplente sigue en sincronía no baja de 2: se niega y lo dice.
- El disco no cambia con `size`: sigue siendo el que se creó.

Probado en DigitalOcean (`nyc3`) el 7 de diciembre de 2026, con una base de 1 GiB y 100 filas en un clúster de 2 nodos `web`:

| Paso | Resultado |
|---|---|
| De 1 a 2 instancias con `platform --yes` | 68 s; la segunda instancia en el otro nodo, las 100 filas, presupuesto de interrupción activado y la marca `safe-to-evict` en los dos pods |
| Repetirlo sin cambios | "already there", sin tocar nada |
| De 2 a 1 | 15 s; las 100 filas |
| El spec aplicado | Quedó con `instances: 2`, y un `plan` después no mostró cambios |

Sin probar: con un suplente siguiéndola (la negativa a bajar de 2 solo está en las pruebas automáticas), y de 2 a 3.

## Sentencias lentas en los logs

CloudNativePG escribe todo lo que registra PostgreSQL en la salida del contenedor como líneas JSON, así que llegan tal cual a [`logs`](apps.md#logs), `app_logs` y los [logs](telemetry.md#logs) del testigo. stardust no pone ningún parámetro de registro propio (solo `archive_timeout`), así que por defecto PostgreSQL registra errores, conexiones rechazadas y checkpoints, pero **ninguna sentencia lenta**. Con `slowQueries` en la base, se registran las sentencias que tardan más de esos segundos (`log_min_duration_statement`):

```yaml
platform:
  postgres: [{ name: pedidos, size: 10, slowQueries: 0.5 }]   # segundos; apagado sin él
```

Cada una llega como una línea JSON cuyo `record.message` es `duration: 1001.853 ms  statement: …`: se leen con `stardust logs shop --app pedidos --grep duration`. Cambiarlo en una base en marcha (`platform_plan`/`platform_apply`) **no la reinicia**: CloudNativePG recarga el parámetro.

Probado en DigitalOcean el 9 de diciembre de 2026, con la [prueba de MySQL](mysql.md#probado-en-digitalocean-2026-12-09): una base nueva con `slowQueries: 0.5` registró un `pg_sleep(1)`, en vivo y en el testigo; quitarlo de la spec y `platform --yes` quitó el parámetro sin reiniciar el pod, y un `pg_sleep(1)` después no se registró. No probado: cambiar el umbral por el MCP, y con 2 instancias (CloudNativePG lo aplica a cada una).

## Decisiones

- **Retención de 30 días**, como en la copia diaria. Una base restaurada usa otra ruta, y el complemento no limpia las rutas anteriores (incidencia 1253): se borran a mano.
- **Con 2 instancias se pueden perder las últimas escrituras** si el principal muere de golpe, porque la réplica es asíncrona. Hacerla síncrona detendría las escrituras al faltar un nodo.
- **Con 1 instancia no se crea presupuesto de interrupción**: impediría vaciar su nodo. Con 2, CloudNativePG cambia de principal antes de vaciarlo.
- **Imágenes fijadas por huella**, como el resto. Los manifiestos se descargan al instalar y se rechazan si no son los revisados.
- **Cada base de datos guarda en su propia carpeta**, con la fecha de creación (`postgres/<clúster>/app-20261203t221500z`). Así, crear otra con el mismo nombre nunca pisa las copias de la anterior.
- **Con otra contraseña, la plataforma se niega a cambiar nada**: las bases existentes no podrían leer sus copias.
- **Con 2 o más instancias, el autoescalado puede quitar el nodo de una**, y mover el principal corta unos segundos. Con 1 no lo quita, porque sería un corte.
- **Al vaciar un nodo con todos los demás ocupados por la base, el autoescalado añade uno**: la instancia desalojada no cabe junto a la otra. Luego se quita solo.
- **`--at` espera a que se guarde ese momento**, hasta 1 minuto.
- **Memoria de cada instancia:** pide 512 MiB y como máximo 1 GiB. Por ahora no se puede cambiar.

## Costo

| Qué | USD al mes |
|---|---|
| 2 discos de 10 GiB | 2 |
| Spaces | Incluido en la suscripción que ya se paga, hasta su límite |
| Memoria | La que se pida por instancia; puede hacer falta un nodo mayor |

## Pruebas

| Fase | Qué | Dónde |
|---|---|---|
| 4a | Spaces acepta SSE-C | Hecha |
| 4b | Implementación y tests, también contra una API 1.37 real sin nodos | Hecha |
| 4c | Hecha, [resultados](#prueba-en-digitalocean): crear, vaciar el nodo del principal, matar el principal, recuperar un momento exacto, **destruir el clúster y recuperar en otro** | DigitalOcean |

## Prueba en DigitalOcean

2026-12-03 y 04: dos clústeres, uno después de destruir el otro, con 1 control plane y 2 nodos `web` `medium`. Base de 2 GiB y 2 instancias, con un programa que escribía unas 4 filas por segundo y anotaba cada confirmación.

| Prueba | Resultado |
|---|---|
| `postgres --yes` | 53 s, con cert-manager |
| `postgres-create` | 2 min 18 s, con la primera copia completa |
| Archivos en Spaces | 37 de 37 se rechazan sin la clave y se leen con ella |
| Vaciar el nodo del principal | 7,5 s sin escribir |
| Matar el principal (`--force`) | 25 s sin escribir; a los 61 s, al comprobarlo, ya había 2 instancias |
| Escrituras confirmadas perdidas en ambas | 0 de 633 |
| Recuperar una tabla borrada, a un momento exacto, en otra base | 1 000 filas idénticas; 4 min 9 s. La original siguió funcionando |
| Destruir el clúster y sus discos mientras escribía, y recuperar en otro de otro nombre | 7 min 9 s desde que no había nada (2 min 46 s la base). Se perdieron los últimos 122 s (500 filas); sin huecos en las 11 767 anteriores, y se puede escribir con la contraseña nueva |

## Prueba de la réplica entre clústeres

2026-12-04: dos clústeres a la vez, A en `nyc3` y B en `sfo3`, cada uno con 1 control plane y 2 nodos `web` `medium`. Base de 2 GiB y 2 instancias en cada uno, bucket de Spaces en `nyc3`, y un programa que escribía unas 3 filas por segundo en A.

| Prueba | Resultado |
|---|---|
| `postgres-replica` en B | 4 min 33 s hasta quedar lista, con sus 2 instancias. Su primera copia completa terminó sola |
| Retraso de la réplica, 12 minutos de muestras | Entre 5 s y unos 4 min 30 s, en ciclos de 5 minutos: avanza de golpe cuando A guarda un trozo del registro |
| Segunda instancia de la réplica | Siempre a 1 o 2 s de la primera. El fallo de PostgreSQL del que avisa CloudNativePG no apareció |
| Destruir A y sus discos mientras escribía | 33 s |
| `postgres-promote` en B | 59 s en total; aceptaba escrituras a los 12 s, y el resto fue la copia completa |
| Filas tras promover | 3 711, sin huecos; la última, de menos de 1 s antes de destruir A |
| Escribir en B con la contraseña de su secreto | Correcto, y la segunda instancia lo siguió |

**La pérdida de menos de 1 s fue casualidad**: A acababa de guardar un trozo del registro. Según las muestras, lo normal es perder entre unos segundos y 5 minutos, según el momento. El registro local de escrituras confirmadas no se guardó, así que no se pudo contar una a una cuántas se perdieron.

## Prueba con Cloudflare R2

2026-12-04: un clúster en `nyc3` (1 control plane, 2 nodos `web` `medium`) con las copias en un bucket de R2 en vez de Spaces. Las variables `STARDUST_BACKUP_` son las mismas; solo cambian sus valores:

```
STARDUST_BACKUP_ENDPOINT=<id de la cuenta>.r2.cloudflarestorage.com
STARDUST_BACKUP_BUCKET=stardust-backups
STARDUST_BACKUP_ACCESS_KEY / STARDUST_BACKUP_SECRET_KEY = una llave de R2 con "Object Read & Write" solo para ese bucket
```

**Región.** Todo lo que habla con el bucket (el listado de stardust, el plugin de PostgreSQL y rclone en los volcados de MySQL) firman con `us-east-1` salvo que se defina `STARDUST_BACKUP_REGION`. Spaces y R2 aceptan `us-east-1` (comprobado en los dos); solo hace falta la variable con almacenamiento que exija la suya, como Amazon S3 fuera de `us-east-1`. Si se define, llega igual a todos.

| Prueba | Resultado |
|---|---|
| `postgres-create` de 2 GiB, con su primera copia completa | 2 min 44 s |
| Copia completa y registro de cambios en R2 | Llegaron, cifrados con SSE-C; sin la clave R2 no los entrega |
| `postgres-backups` | Fallaba: stardust deducía la región del nombre del servidor, y en R2 ahí está el ID de la cuenta. Ya no se deduce (ver abajo) |
| `postgres-restore` desde R2 a otra base | 2 min 8 s; 1 999 filas sin huecos, idénticas a la original, y acepta escrituras |
| La llave fuera de su bucket | No puede listar los demás buckets de la cuenta |

## Prueba de la réplica síncrona

2026-12-04: A en `nyc3` y B en `tor1`, cada uno con 1 control plane y 2 nodos `web` `medium`. Base `tienda` de 2 GiB con 2 instancias en cada uno; copias en Spaces.

| Prueba | Resultado |
|---|---|
| `--sync` con el puerto aún cerrado en A | Se negó sin cambiar nada y mostró el bloque `inbound` exacto, con las 3 IP de B |
| `plan` de A tras añadir `inbound` | Solo cambió el cortafuegos; nada reemplazado |
| Primera conexión | **Falló**: kube-proxy (modo nftables) solo atendía el puerto en la IP privada de los nodos. La orden esperó 10 minutos, lo dijo y la réplica siguió desde el bucket. Arreglado, ver abajo |
| Tras el arreglo | B conectada como `streaming sync`; la réplica local de A, `potential` |
| Repetir la orden (renovar) | 10 s; confirmó la sincronía sola |
| Latencia por commit, 1 conexión | 1,55 ms sin `--sync`; **23 ms** con B en Toronto |
| Latencia con 8 conexiones a la vez | 27 ms cada commit, 296 por segundo en total |
| B apagada (hibernación) | A siguió escribiendo, esperando a su réplica local: 7 ms por commit |
| B encendida de nuevo | En sincronía otra vez a los 24 s, con la misma última fila que A |
| Destruir A mientras un programa en B escribía en ella | 33 s. La última fila que A confirmó (31 471) ya estaba en B antes de promoverla |
| `postgres-promote` en B | 68 s. **0 de las 330 filas confirmadas al programa faltaban**; 31 471 filas sin huecos, y B acepta escrituras |

2026-12-05, segunda prueba ([en mysql.md](mysql.md#prueba-de-la-réplica-en-otro-clúster)): con la contraseña copiada, **el usuario `app` de B entró con la contraseña de A tras promover**, y de nuevo no faltó ninguna de las 291 filas confirmadas.

**Arreglo de kube-proxy.** Con `inbound` en la spec, Talos configura kube-proxy con `--nodeport-addresses=0.0.0.0/0`, para que el puerto responda también en la IP pública. Talos solo escribe kube-proxy al crear el clúster, así que en uno existente `apply` cambia ese parámetro directamente. Probado así en A. El cortafuegos del proveedor sigue dejando pasar solo los puertos y direcciones de `inbound`.

## Desde Claude Code, con las herramientas MCP (2026-12-07)

Clúster `mcppg-do` en nyc3 (1 nodo de control y 2 `web`, `small`) con `platform: { storage: true, postgres: [{ name: tienda, size: 1 }] }` y las copias en Cloudflare R2, todo por el servidor MCP como lo usa el agente:

| Paso | Resultado |
|---|---|
| `plan` con `specFile` y `apply` | 8 min 13 s; `tienda` con 2 instancias de 1 GiB. |
| Una fila, `database_backup`, anotar la hora, otra fila | La copia terminó en 13 s. |
| `database_backups` | Listó `tienda-20261207t071718z`: el **archivo** de la base, no la copia que dio `database_backup` (`tienda-20261207t071948z`). Parecía que la copia faltaba; ahora los dos mensajes dicen qué es cada cosa. |
| `database_restore_plan` a `tienda2` con `at` (la hora anotada) y 1 instancia | Dijo qué crearía, 0.10 USD al mes, y dio un identificador. |
| `database_restore` con otro nombre | Se negó. |
| `database_restore` | 81 s. `tienda2` tenía solo la fila de antes de esa hora; `tienda`, las dos. |
| `destroy_plan` y `destroy` sin decir qué hacer con los 3 discos | Se negó; ese identificador deja de valer y hay que pedir otro `destroy_plan`. |
| `destroy` con `volumes: delete` | Borró 14 recursos y los 3 discos en 54 s; no quedó nada en la cuenta. Las copias siguen en R2. |

## Perder el nodo del principal (2026-12-07)

Clúster `pgg-do` (1 nodo de control y 2 `web`, `small`, en `nyc3`) con el agente 0.1.8 y su [vigía de nodos](volumes.md#vigía-de-nodos-apagados), dos bases y un escritor por base que inserta una fila numerada por segundo y apunta si se confirmó. El principal de `tienda` (2 instancias) y la única instancia de `solo` estaban en el mismo nodo, y los escritores en el otro. Se apagó ese nodo por la API de DigitalOcean.

| | `tienda`, 2 instancias | `solo`, 1 instancia |
|---|---|---|
| Escrituras que fallaron | 8 (unos 8 s) | 58 (unos 62 s) |
| Filas confirmadas que faltaban | 0 de 454 | 0 de 391 |
| Qué pasó | La réplica pasó a principal | El vigía marcó el nodo a los 46 s; el disco se soltó entonces y la base arrancó en el otro nodo |
| Al encender el nodo | La instancia caída volvió como réplica, con las mismas 1 018 filas | — |

- **Con 2 instancias el apagado no tocó los discos**: CloudNativePG cambió de principal mientras Talos cerraba el nodo. La instancia caída esperó (`Pending`) hasta que volvió su nodo, porque no puede compartir nodo con la otra.
- **Con 1 instancia, el disco esperó al vigía**: sin él habrían sido unos 7 minutos, como [MySQL](mysql.md#perder-el-nodo-de-la-base-2026-12-07).
- El vigía quitó la marca 15 s después de encender la máquina.
- **La prueba encontró un fallo**: el primer `apply` se cortó mientras instalaba PostgreSQL, justo después del plugin de copias. `platform --yes` daba PostgreSQL por instalado y fallaba al crear la base (`namespaces "databases" not found`). Ahora comprueba también el secreto de las copias, que se aplica al final, y termina la instalación.

## Problemas encontrados

- **El autoescalado no quitaba ningún nodo con una base de datos**, ni el que él mismo había añadido al vaciar otro: 17 minutos sin candidatos. Arreglado con la marca `safe-to-evict`; aplicada a mano en la prueba, quitó el nodo en 12 minutos sin cortar las escrituras (movió una réplica). **El cambio en el código no se ha probado con un clúster nuevo.**

## Lo que falta por probar

- De la réplica entre clústeres: volver al clúster original, una réplica que lleve días siguiendo, y dos nubes distintas (las pruebas fueron entre regiones de DigitalOcean). Contar las escrituras perdidas ya está hecho para `--sync` (ninguna); sin `--sync` sigue sin contar.
- De la réplica síncrona: un clúster nuevo creado con `inbound` desde el principio (el arreglo de kube-proxy por configuración de Talos solo se probó en uno existente), la renovación tras caducar de verdad el certificado, y otros proveedores (`inbound` compila para los cuatro, pero solo se probó en DigitalOcean).
- Una réplica entre clústeres que lea de R2 (la réplica se probó con Spaces, y R2 con una sola base).
- Que el autoescalado quite el nodo del **principal**.
- Perder un nodo que se cuelga sin apagarse, con su disco aún conectado: el vigía no actúa si la máquina sigue encendida, y el disco se suelta a los 6 minutos.
- Que se borren las copias de más de 30 días.
- Una base grande: las copias y la recuperación tardan según su tamaño.
- Actualizar CloudNativePG y PostgreSQL.
