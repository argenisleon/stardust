# Plataforma: todo con un solo `apply`

> **Probado en DigitalOcean el 4 de diciembre de 2026:** un `apply` creó 3 máquinas, los discos, una MySQL, un PostgreSQL de 2 instancias y 2 apps conectadas a ellas (una con secretos cifrados) en **12 minutos**; la mayor parte es instalar el operador de PostgreSQL y su primera copia. Repetir `platform --yes` tardó 12 s y no cambió nada. Quitar el PostgreSQL del spec lo conservó, con aviso.

La sección `platform` de `stardust.yaml` dice qué necesita el clúster además de las máquinas. `apply` lo instala en este orden: **máquinas → discos → MySQL → PostgreSQL → Redis → apps**. `plan` muestra ese orden como una lista numerada de pasos, y `apply` dice al final cuánto tardó cada uno ([los pasos](#los-pasos-de-apply)).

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
| `storage` | `STARDUST_CSI_TOKEN` | [volumenes.md](volumenes.md). Por ahora, solo en DigitalOcean |
| `mysql` | `storage`, `STARDUST_BACKUP_*` | Una instancia y un volcado diario cifrado; [mysql.md](mysql.md) |
| `postgres` | `storage`, `STARDUST_BACKUP_*` | Réplicas en otros nodos y copia continua; [postgresql.md](postgresql.md) |
| `redis` | `storage` | Una instancia de Valkey guardada en su disco, sin copias; [redis.md](redis.md) |
| `telemetry` | Un testigo con `telemetry`, `STARDUST_BACKUP_PASSWORD` | Envía las métricas de nodos, pods y bases al testigo, que las guarda y las muestra en Grafana; [telemetria.md](telemetria.md). Se instala después de las bases, para darle un exporter a cada MySQL y Redis |

## Los pasos de `apply`

Después de las máquinas, `apply` hace dentro del clúster una lista de pasos. `plan` la muestra numerada antes de aprobar, y es la misma que `apply` ejecuta; `platform` sin `--yes` muestra los de la plataforma. Para el ejemplo de arriba, sin dominio en la app:

```text
After the machines, apply does these steps inside the cluster, one after another, and says how long each took:
  1. Volumes on DigitalOcean disks
  2. MySQL: what its databases share, with where their backups go
  3. MySQL 'tienda' (20 GiB)
  4. cert-manager, for the certificates PostgreSQL uses inside the cluster
  5. CloudNativePG, the PostgreSQL operator
  6. The backups plugin of PostgreSQL
  7. PostgreSQL 'blog' (2 x 10 GiB)
  8. Redis 'cola' (256Mi of memory, 1 GiB of disk)
  9. No telemetry: taken out, if the cluster had it
  10. Apps: web
```

Cada paso declara cuáles necesita antes (los discos antes de cualquier base; cert-manager, el operador y el plugin de copias antes de un PostgreSQL; las bases que usa una app antes de la app) y no termina hasta que lo que instala está listo. Hoy se ejecutan **uno a la vez**, en el orden de la lista, que es el orden que `apply` siempre tuvo.

Al terminar, `apply` escribe `Time of each step:` con lo que tardó cada paso. Si un paso falla, los que siguen no arrancan: `apply` dice cuál falló, por qué y cuáles no se hicieron, y las máquinas quedan creadas. Se corrige la causa y se repite `platform --yes` y luego `apps --yes`; cada paso salta lo que ya está.

> **Sin probar en una nube todavía.** Los pasos se probaron con las pruebas automáticas (el orden, los ciclos, los fallos, y que ninguna base va antes que los discos). Falta un `apply` real que confirme que nada cambió y deje los tiempos por paso; con ellos se decide qué pasos correr a la vez (ver [TODO.md](../TODO.md)).

En el código son dos capas: `src/steps.ts` ordena y ejecuta pasos sin saber nada de clústeres, y `src/cluster-steps.ts` convierte un spec en los pasos de dentro del clúster. Esa segunda capa es la que otra herramienta (Pulumi, por ejemplo) podría reemplazar algún día; lo que se hace a pedido (`rollout`, copias, restauraciones, `failover`, el autoescalado, el testigo, `destroy`) queda fuera de ella.

## Reglas

- **Cada paso se puede repetir.** Lo que ya está se deja como está: una base existente conserva sus datos y su disco, aunque cambie su `size`. Dos cosas sí siguen al spec: la memoria de un Redis y las **instancias de un PostgreSQL** ([postgresql.md](postgresql.md#cambiar-las-instancias)).
- **`platform` y `apps` dejan su sección en el spec aplicado**, el que comparan el siguiente `plan` y un clúster suplente. Antes solo lo hacía un `apply` completo.
- **Nunca se borra una base por editar el archivo.** Si una base del clúster ya no está en `platform`, `apply` la conserva y lo dice. Se borra a mano.
- **Si falla la plataforma, no se despliegan las apps**, que podrían depender de ella. Las máquinas sí quedan creadas. Corrija el problema y ejecute `platform --yes` y luego `apps --yes`.
- Un nombre no puede repetirse entre MySQL, PostgreSQL y Redis: viven en el mismo espacio de nombres, con un servicio de su nombre.
- `cost` incluye los discos de las bases y de Redis (0,10 USD por GiB al mes). No incluye lo que ocupan las copias en el bucket.

## Sin `apply`

`platform --yes` instala solo lo que falta de la sección, en un clúster que ya existe. Los comandos sueltos (`storage`, `mysql-create`, `postgres-create`…) siguen funcionando.
