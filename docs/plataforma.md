# Plataforma: todo con un solo `apply`

> **Probado en DigitalOcean el 4 de diciembre de 2026:** un `apply` creó 3 máquinas, los discos, una MySQL, un PostgreSQL de 2 instancias y 2 apps conectadas a ellas (una con secretos cifrados) en **12 minutos**; la mayor parte es instalar el operador de PostgreSQL y su primera copia. Repetir `platform --yes` tardó 12 s y no cambió nada. Quitar el PostgreSQL del spec lo conservó, con aviso.

La sección `platform` de `stardust.yaml` dice qué necesita el clúster además de las máquinas. `apply` lo instala en este orden: **máquinas → discos → MySQL → PostgreSQL → Redis → apps**.

```yaml
platform:
  storage: true                      # discos de DigitalOcean; las bases los necesitan
  mysql:
    - { name: tienda, size: 20 }     # GiB de disco
  postgres:
    - { name: blog, size: 10, instances: 2 }   # GiB de cada instancia
  redis:
    - { name: cola, memory: 256Mi }  # para colas; size: GiB de disco, 1 por omisión

apps:
  - name: web
    image: ghcr.io/su-usuario/tienda
    port: 80
    secrets: secrets/tienda.env      # variables cifradas, ver apps.md
    database: tienda                 # recibe DB_HOST, DB_PASSWORD, DATABASE_URL...
    redis: cola                      # recibe REDIS_URL, REDIS_HOST, REDIS_PORT, REDIS_PASSWORD
```

Con el repositorio y dos contraseñas (`STARDUST_SECRETS_PASSWORD` y `STARDUST_BACKUP_PASSWORD`), el mismo clúster se levanta en cualquier momento:

```bash
bun run cli -- plan  stardust.yaml               # dice qué instalará, y falla ya si falta alguna variable
bun run cli -- apply stardust.yaml --plan-id <id>
```

| Pieza | Necesita | Detalle |
|---|---|---|
| `storage` | `STARDUST_CSI_TOKEN` | [volumenes.md](volumenes.md). En DigitalOcean, Vultr y Google Cloud |
| `mysql` | `storage`, `STARDUST_BACKUP_*` | Una instancia y un volcado diario cifrado; [mysql.md](mysql.md) |
| `postgres` | `storage`, `STARDUST_BACKUP_*` | Réplicas en otros nodos y copia continua; [postgresql.md](postgresql.md) |
| `redis` | `storage` | Una instancia de Valkey guardada en su disco, sin copias; [redis.md](redis.md) |
| `telemetry` | Un testigo con `telemetry`, `STARDUST_BACKUP_PASSWORD` | Envía las métricas de nodos, pods y bases al testigo, que las guarda y las muestra en Grafana; [telemetria.md](telemetria.md). Se instala después de las bases, para darle un exporter a cada MySQL y Redis |

## Reglas

- **Cada paso se puede repetir.** Lo que ya está se deja como está: una base existente conserva sus datos y su disco, aunque cambie su `size`. Dos cosas sí siguen al spec: la memoria de un Redis y las **instancias de un PostgreSQL** ([postgresql.md](postgresql.md#cambiar-las-instancias)).
- **`platform` y `apps` dejan su sección en el spec aplicado**, el que comparan el siguiente `plan` y un clúster suplente. Antes solo lo hacía un `apply` completo.
- **Nunca se borra una base por editar el archivo.** Si una base del clúster ya no está en `platform`, `apply` la conserva y lo dice. Se borra a mano.
- **Si falla la plataforma, no se despliegan las apps**, que podrían depender de ella. Las máquinas sí quedan creadas. Corrija el problema y ejecute `platform --yes` y luego `apps --yes`.
- Un nombre no puede repetirse entre MySQL, PostgreSQL y Redis: viven en el mismo espacio de nombres, con un servicio de su nombre.
- `cost` incluye los discos de las bases y de Redis (0,10 USD por GiB al mes). No incluye lo que ocupan las copias en el bucket.

## Sin `apply`

`platform --yes` instala solo lo que falta de la sección, en un clúster que ya existe. Los comandos sueltos (`storage`, `mysql-create`, `postgres-create`…) siguen funcionando.
