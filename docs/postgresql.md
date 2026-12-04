# PostgreSQL con copias continuas

**[Probado en DigitalOcean](#prueba-en-digitalocean)** el 2026-12-03. Es la fase 4 de [volumenes.md](volumenes.md).

## Qué se usa

Son piezas ya hechas; stardust solo las instala y las configura.

| Pieza | Versión | Para qué |
|---|---|---|
| [CloudNativePG](https://cloudnative-pg.io) | 1.30.2 | Crea PostgreSQL, sus réplicas y el cambio automático de principal |
| [Complemento Barman Cloud](https://cloudnative-pg.io/plugin-barman-cloud/) | 0.16.0 | Copias continuas a Spaces y recuperación |
| cert-manager | el de Canine | Lo necesita el complemento. Si falta, `postgres` lo instala |

Los manifiestos de ambos se aceptan en una API de Kubernetes 1.37 real, sin nodos. **CloudNativePG 1.30 dice «probado, pero no soportado» para Kubernetes 1.37**; la 1.31, prevista para diciembre de 2026, sí lo soporta.

## Copia diaria y copia continua

| | `pg_dump` diario (lo que tiene Canine) | Continua |
|---|---|---|
| Datos que se pueden perder si se pierde el clúster | Hasta 24 horas | Como máximo unos 5 minutos; 122 s en la prueba |
| Recuperar un momento exacto | No | Sí, dentro de la ventana de retención |
| Cae un nodo | Se espera al disco | Pasa a la réplica: 25 s en la prueba |

La base de datos interna de Canine seguiría con su copia diaria.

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

## Cómo se usaría

| Orden | Qué hace |
|---|---|
| `postgres --yes` | Instala CloudNativePG, el complemento y la configuración de copias |
| `postgres-create --name X --size 10` | Crea una base de datos: 2 instancias en nodos distintos, disco `stardust`, copia diaria completa y registro continuo |
| `postgres-backup --name X` | Copia completa ahora |
| `postgres-backups` | Lista lo que se puede recuperar |
| `postgres-restore --name X --from Y [--at fecha] [--from-cluster C]` | Crea **otra** base de datos con los datos de `Y` en ese momento. Nunca escribe sobre la original |

Conexión desde una app de Canine: la dirección y la contraseña quedan en un secreto del espacio `databases`; se copian a `DATABASE_URL` en las variables del proyecto.

## Decisiones

- **Retención de 30 días**, como en la copia diaria. Una base restaurada usa otra ruta, y el complemento no limpia las rutas anteriores (incidencia 1253): se borran a mano.
- **Con 2 instancias se pueden perder las últimas escrituras** si el principal muere de golpe, porque la réplica es asíncrona. Hacerla síncrona detendría las escrituras al faltar un nodo.
- **Con 1 instancia no se crea presupuesto de interrupción**: impediría vaciar su nodo. Con 2, CloudNativePG cambia de principal antes de vaciarlo.
- **Imágenes fijadas por huella**, como el resto. Los manifiestos se descargan al instalar y se rechazan si no son los revisados.
- **Cada base de datos guarda en su propia carpeta**, con la fecha de creación (`postgres/<clúster>/app-20261203t221500z`). Así, crear otra con el mismo nombre nunca pisa las copias de la anterior.
- **Con otra contraseña, `postgres` se niega a cambiar nada**: las bases existentes no podrían leer sus copias.
- **Con 2 o más instancias, el autoescalado puede quitar el nodo de una**, y mover el principal corta unos segundos. Con 1 no lo quita, porque sería un corte.
- **Al vaciar un nodo con todos los demás ocupados por la base, el autoescalado añade uno**: la instancia desalojada no cabe junto a la otra. Luego se quita solo.
- **`--at` espera a que se guarde ese momento**, hasta 5 minutos.
- **Memoria de cada instancia:** pide 512 MiB y como máximo 1 GiB. Por ahora no se puede cambiar.
- **Canine puede leerlo todo**: tiene control total del clúster.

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

## Problemas encontrados

- **El autoescalado no quitaba ningún nodo con una base de datos**, ni el que él mismo había añadido al vaciar otro: 17 minutos sin candidatos. Arreglado con la marca `safe-to-evict`; aplicada a mano en la prueba, quitó el nodo en 12 minutos sin cortar las escrituras (movió una réplica). **El cambio en el código no se ha probado con un clúster nuevo.**

## Lo que falta por probar

- Que el autoescalado quite el nodo del **principal**.
- Perder un nodo de golpe, con su disco aún conectado.
- Que se borren las copias de más de 30 días.
- Una base grande: las copias y la recuperación tardan según su tamaño.
- Actualizar CloudNativePG y PostgreSQL.
