# Plataforma: todo con un solo `apply`

> **Probado en DigitalOcean el 4 de diciembre de 2026:** un `apply` creó 3 máquinas, los discos, una MySQL, un PostgreSQL de 2 instancias y 2 apps conectadas a ellas (una con secretos cifrados) en **12 minutos**; la mayor parte es instalar el operador de PostgreSQL y su primera copia (los tiempos de cada paso, medidos el 7 de diciembre, están en [los pasos de `apply`](#probado-en-digitalocean-el-7-de-diciembre-de-2026)). Repetir `platform --yes` tardó 12 s y no cambió nada. Quitar el PostgreSQL del spec lo conservó, con aviso.

La sección `platform` de `stardust.yaml` dice qué necesita el clúster además de las máquinas. `apply` lo instala en este orden: **máquinas → discos → MySQL → PostgreSQL → Redis → Convex → apps**. `plan` muestra ese orden como una lista numerada de pasos, y `apply` dice al final cuánto tardó cada uno ([los pasos](#los-pasos-de-apply)).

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
| `storage` | `STARDUST_CSI_TOKEN` | [volumenes.md](volumes.md). En DigitalOcean, Vultr, Google Cloud y AWS (allí todavía sin probar) |
| `mysql` | `storage`, `STARDUST_BACKUP_*` | Una instancia y un volcado diario cifrado; [mysql.md](mysql.md) |
| `postgres` | `storage`, `STARDUST_BACKUP_*` | Réplicas en otros nodos y copia continua; [postgresql.md](postgresql.md) |
| `redis` | `storage` | Una instancia de Valkey guardada en su disco, sin copias; [redis.md](redis.md) |
| `convex` | `storage`, un `postgres` del platform | Un backend de Convex autoalojado y su dashboard, datos en ese PostgreSQL; [convex.md](convex.md) |
| `telemetry` | Un testigo con `telemetry`, `STARDUST_BACKUP_PASSWORD` | Envía las métricas de nodos, pods y bases al testigo, que las guarda y las muestra en Grafana; [telemetria.md](telemetry.md). Se instala después de las bases, para darle un exporter a cada MySQL y Redis |

## Los pasos de `apply`

Después de las máquinas, `apply` hace dentro del clúster una lista de pasos. `plan` la muestra numerada antes de aprobar, y es la misma que `apply` ejecuta; `platform` sin `--yes` muestra los de la plataforma. Para el ejemplo de arriba, sin dominio en la app:

```text
After the machines, apply does these steps inside the cluster, several at once when they do not need each other, and says how long each took:
  1. Volumes on DigitalOcean disks
  2. MySQL: what its databases share, with where their backups go (after 1)
  3. MySQL 'tienda' (20 GiB) (after 2, 1)
  4. cert-manager, for the certificates PostgreSQL uses inside the cluster
  5. CloudNativePG, the PostgreSQL operator (after 4)
  6. The backups plugin of PostgreSQL (after 5)
  7. PostgreSQL 'blog' (2 x 10 GiB) (after 6, 1)
  8. Redis 'cola' (256Mi of memory, 1 GiB of disk) (after 1)
  9. No telemetry: taken out, if the cluster had it (after 3, 7, 8)
  10. Check that the images of the apps exist and their secret variables can be read (after 3, 8, 4)
  11. Apps: web (after 10, 3, 8, 4)
```

Cada paso declara cuáles necesita antes (los discos antes de cualquier base; cert-manager, el operador y el plugin de copias antes de un PostgreSQL; las bases que usa una app antes de la app) y no termina hasta que lo que instala está listo. Desde el 8 de diciembre de 2026 los que no se necesitan **corren a la vez**, hasta 4: cert-manager y el operador de PostgreSQL mientras se instalan los discos, MySQL y Redis a la vez que PostgreSQL, y Traefik mientras se crean las bases. `plan` dice tras cuáles va cada uno.

Al terminar, `apply` escribe `Time of each step:` con lo que tardó cada paso y el total. Si un paso falla, no arrancan los que lo necesitan; los demás siguen. `apply` dice cuáles fallaron, por qué y cuáles no se hicieron, y las máquinas quedan creadas. Se corrige la causa y se repite `platform --yes` y luego `apps --yes`; cada paso salta lo que ya está.

### Probado en DigitalOcean el 7 de diciembre de 2026

Un clúster nuevo en `nyc3`: 1 nodo de control y 2 de trabajo (`small`), un balanceador, discos, una MySQL, un PostgreSQL de 2 instancias, un Redis y 2 apps, una con dominio. El `apply` completo tardó **16 min 31 s**: 8 min 11 s las máquinas y 8 min 20 s los pasos de dentro del clúster. Todo quedó arriba: 3 nodos `Ready`, las tres bases, Traefik y las apps con sus réplicas.

| Paso | Tiempo |
|---|---|
| Discos | 31 s |
| MySQL: lo que comparten sus bases | 7 s |
| MySQL `tienda` | 1 min 1 s |
| cert-manager | 1 min 27 s |
| CloudNativePG | 40 s |
| Plugin de copias de PostgreSQL | 47 s |
| PostgreSQL `blog` (2 instancias, con su primera copia) | 2 min 27 s |
| Redis `cola` | 23 s |
| Telemetría (no había: nada que quitar) | 1 s |
| Traefik, cert-manager y el emisor de Let's Encrypt | 19 s |
| Apps `hello` y `worker` | 37 s |

Lo que mostró:

- **PostgreSQL es la mitad de lo de dentro:** 5 min 21 s entre cert-manager, el operador, el plugin y la base. MySQL, 1 min 8 s.
- **De las máquinas, lo más lento es subir la imagen de Talos a la cuenta: 4 min 39 s**, y se sube de nuevo con cada clúster. El balanceador tardó 2 min 22 s y las máquinas 32 s.
- **Un paso que falla.** Un segundo `apply` con una imagen que no existe (`plan` sin cambios en las máquinas) repitió los pasos de la plataforma en 31 s sin cambiar nada, y paró en la comprobación de las apps: dijo la causa (`... does not exist yet. Push it first.`), el paso que falló y los dos que no se hicieron (Traefik y las apps). Las apps que ya corrían siguieron igual.
- `destroy --delete-volumes` borró los 15 recursos y los 4 discos; no quedó nada en la cuenta.

**Un fallo en un paso de la plataforma, el 8 de diciembre de 2026.** Un `apply` perdió la conexión con el clúster mientras creaba el PostgreSQL: dijo el paso que falló y los cinco que no se hicieron. `platform --yes` repitió en 29 s, saltó lo ya hecho y creó el Redis; `apps --yes` desplegó las apps en 34 s. Encontró que la base había quedado sin su primera copia y que repetir no la hacía: ahora `platform` la hace cuando una base existente no tiene ninguna copia completa, y lo dice (51 s en la prueba).

Sin probar: los pasos en Vultr y Google Cloud, un suplente y el tráfico, y la telemetría como paso.

### Pasos a la vez, el 8 de diciembre de 2026

El mismo clúster (`nyc3`, 1 nodo de control y 2 de trabajo `small`, un balanceador, discos, MySQL, PostgreSQL de 2 instancias, Redis y 2 apps, una con dominio), sin cache.

| | Uno a la vez (7 de diciembre) | A la vez |
|---|---|---|
| Dentro del clúster | 8 min 20 s | **3 min 52 s** |
| `apply` completo | 16 min 31 s | **10 min 4 s** |

Ahora el camino más largo es el de PostgreSQL: cert-manager (30 s), el operador (21 s), el plugin (20 s) y la base con su primera copia (2 min 21 s). Todo lo demás cabe a su lado.

Se probó también no esperar la primera copia completa de una base nueva: la copia tardó solo **11 s** (casi todo el paso es crear la base con sus 2 instancias) y el total dentro del clúster bajó de 3 min 52 s a 3 min 36 s. No compensa dejar la base sin copia restaurable: se descartó y `apply` la sigue esperando.

El primer intento encontró dos fallos que los tests no veían, ya arreglados:

- **Dos pasos creaban a la vez el namespace de las bases** y uno fallaba con `AlreadyExists`: `kubectl apply` lee y después crea. Ahora un `apply` que choca así se repite.
- **La comprobación de las apps lee si existen sus bases**, así que va después de ellas; Traefik no, y se instala mientras.

`destroy` borró los 15 recursos y los 4 discos; no quedó nada.

En el código son dos capas: `src/steps.ts` ordena y ejecuta pasos sin saber nada de clústeres, y `src/cluster-steps.ts` convierte un spec en los pasos de dentro del clúster. Esa segunda capa es la que otra herramienta (Pulumi, por ejemplo) podría reemplazar algún día; lo que se hace a pedido (`rollout`, copias, restauraciones, `failover`, el autoescalado, el testigo, `destroy`) queda fuera de ella.

## Reglas

- **Cada paso se puede repetir.** Lo que ya está se deja como está: una base existente conserva sus datos y su disco, aunque cambie su `size`. Dos cosas sí siguen al spec: la memoria de un Redis y las **instancias de un PostgreSQL** ([postgresql.md](postgresql.md#cambiar-las-instancias)).
- **`platform` y `apps` dejan su sección en el spec aplicado**, el que comparan el siguiente `plan` y un clúster suplente. Antes solo lo hacía un `apply` completo.
- **Nunca se borra una base por editar el archivo.** Si una base del clúster ya no está en `platform`, `apply` la conserva y lo dice. Se borra a mano.
- **Si falla la plataforma, no se despliegan las apps**, que podrían depender de ella. Las máquinas sí quedan creadas. Corrija el problema y ejecute `platform --yes` y luego `apps --yes`.
- Un nombre no puede repetirse entre MySQL, PostgreSQL, Redis y Convex: viven en el mismo espacio de nombres, con un servicio de su nombre.
- `cost` incluye los discos de las bases, de Redis y de Convex (0,10 USD por GiB al mes). No incluye lo que ocupan las copias en el bucket.

## Sin `apply`

`platform --yes` instala solo lo que falta de la sección, en un clúster que ya existe. Los comandos sueltos (`storage`, `mysql-create`, `postgres-create`…) se quitaron el 8 de diciembre de 2026: hacían lo mismo sin dejarlo escrito en el spec.
