# MySQL

> **Probado en DigitalOcean el 4 de diciembre de 2026** con una copia de prueba de una app Laravel (web, cola y tareas programadas). `mysql`, `mysql-create`, `mysql-backup`, `mysql-backups` y `mysql-restore` funcionaron a la primera: una tabla de 400 filas con texto UTF-8 volvió con la misma suma de comprobación. `apps-env` cargó 31 variables en 3 apps y las reinició. Sin probar: perder el nodo de la base, y recuperar desde otro clúster.

Una app que necesita MySQL tiene dos caminos, y en los dos recibe las mismas variables:

| | Cómo | Cuándo |
|---|---|---|
| **MySQL en el clúster** | `mysql-create`, y `apps-env --database <nombre>` | Sin depender de un servicio gestionado |
| **MySQL externo** | Sus credenciales en el archivo de `apps-env` | Ya existe uno (por ejemplo, el de la plataforma anterior) o se quiere uno gestionado |

## MySQL en el clúster

Una instancia de MySQL 8.4 con su disco (`storage`), y un volcado diario a Spaces cifrado antes de salir del clúster.

| Qué | Cómo es |
|---|---|
| Se cae su nodo | La base espera a que su disco pase a otro nodo: unos minutos sin base de datos |
| Se pierde el clúster | Se recupera el último volcado: se pierde lo que cambió después, **hasta 24 horas** (o desde el último `mysql-backup`) |
| Cifrado | rclone cifra cada volcado con una clave derivada de `STARDUST_BACKUP_PASSWORD`. Con la clave del bucket sola no se leen. Sin la contraseña no se recupera nada |
| Retención | 30 días; los volcados viejos se borran después de guardar uno nuevo |

Si hace falta perder menos datos o no cortar al caer un nodo, use un MySQL gestionado como servicio externo.

Necesita las variables `STARDUST_BACKUP_*` de [postgresql.md](postgresql.md) y los discos (`storage --yes`).

| Orden | Qué hace |
|---|---|
| `mysql --yes` | Guarda en el clúster la clave del bucket y la de cifrado |
| `mysql-create --name X --size 20 --yes` | Crea la base `app`, el usuario `app` y su volcado diario a las 03:45 UTC |
| `mysql-backup --name X` | Volcado ahora |
| `mysql-backups [--from-cluster C]` | Lista los volcados, como `X/20261204t034500z` |
| `mysql-restore --name Y --from X [--at fecha] [--from-cluster C] --yes` | Crea **otra** base con el último volcado de `X` anterior a esa fecha. Nunca escribe sobre la original |

La dirección y las contraseñas quedan en el secreto `X-app` del espacio `databases`, con las mismas claves que las bases de PostgreSQL.

### Traer los datos de otra base

```bash
mysqldump --single-transaction --routines --triggers --set-gtid-purged=OFF -h <origen> -u <usuario> -p <base> > volcado.sql
kubectl -n databases exec -i X-0 -- sh -c 'mysql -u root -p"$MYSQL_ROOT_PASSWORD" app' < volcado.sql
```

## Dar la base a las apps

Lo más sencillo es `database: <nombre>` en la app del spec, que la conecta en cada `apps --yes` o `apply` (vea [Contraseñas](apps.md#contraseñas)). Para apps sin archivo cifrado sigue existiendo `apps-env`:

`apps-env` sustituye las variables secretas de una o varias apps por las de un archivo `.env`, y reinicia las que están corriendo:

```bash
npm run cli -- apps-env stardust.yaml --name web,cola,tareas --env-file produccion.env --database X        # muestra los nombres
npm run cli -- apps-env stardust.yaml --name web,cola,tareas --env-file produccion.env --database X --yes
```

- Con `--database X` añade `DATABASE_URL`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME` y `DB_PASSWORD`, que ganan a los del archivo. Funciona con bases MySQL y PostgreSQL del clúster.
- **Para un servicio externo**, no pase `--database`: ponga sus credenciales en el archivo.
- Las variables que la app tenía y el archivo no tiene se quitan.
- Los valores no quedan en ninguna anotación del clúster ni se muestran sin `--yes`. El archivo sí los tiene: no lo suba al repositorio.
