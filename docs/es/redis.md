# Redis: colas y cachés dentro del clúster

> **Probado en DigitalOcean el 6 y el 7 de diciembre de 2026**; ver "Probado" al final.

Para las apps que necesitan una cola (Laravel, Sidekiq, BullMQ, Celery…) o una caché. stardust instala **Valkey**, que habla el mismo protocolo que Redis y tiene licencia BSD: los clientes de Redis funcionan sin cambios.

```yaml
platform:
  storage: true                       # el disco de Redis
  redis:
    - { name: cola, memory: 256Mi }   # size: GiB de disco, 1 por omisión

apps:
  - name: web
    image: ghcr.io/su-usuario/tienda
    port: 80
    redis: cola
  - name: worker                      # sin port: corre en segundo plano
    image: ghcr.io/su-usuario/tienda
    command: [php, artisan, queue:work]
    redis: cola
```

Cada app con `redis:` recibe `REDIS_URL`, `REDIS_HOST`, `REDIS_PORT` y `REDIS_PASSWORD`, junto con sus otras variables secretas. Solo se alcanza desde dentro del clúster.

## Cómo es

- **Una instancia, con su disco.** Cada escritura va a un archivo en el disco (AOF), que se vuelca cada segundo: un reinicio o un cambio de nodo conserva los trabajos. Si su nodo se apaga, Redis vuelve en otro nodo con todos los trabajos escritos: en menos de un minuto si se paró antes de que cayera el nodo, y en un minuto y medio si el nodo cayó primero, porque el [vigía de nodos](volumes.md#vigía-de-nodos-apagados) suelta su disco al ver la máquina apagada (probado con [MySQL](mysql.md#perder-el-nodo-de-la-base-2026-12-07); sin el vigía eran 6 o 7 minutos). Mientras tanto las apps no pueden encolar: deben reintentar la conexión. Si el nodo se cuelga sin apagarse, Kubernetes no mueve Redis hasta que la máquina vuelve o se borra (sin probar).
- **Nunca descarta datos para hacer sitio** (`maxmemory-policy noeviction`). Una cola que pierde claves pierde trabajos. Cuando la memoria se llena, rechaza las escrituras nuevas con `OOM command not allowed`, y la app ve el error al encolar.
- **`memory`** es la memoria del contenedor. Los datos pueden ocupar el 75 %; el resto queda para reescribir su archivo y para las conexiones. Hay que calcularla para los trabajos que pueden acumularse si los workers se paran.
- **Sin copias de seguridad.** Lo que guarda una cola es para procesarse, no para conservarse. Si la usa para datos que importan, guárdelos en una base de datos.
- **No se copia a un clúster suplente** ([standby.md](standby.md)). El suplente pone su propio Redis en su `platform`, que empieza vacío. Si hay failover, los trabajos que esperaban en la cola del principal se pierden.

## Cambiar la memoria

Cambie `memory` en el spec y ejecute `platform --yes`, o `platform_plan` y `platform_apply` desde el agente. Redis se reinicia unos segundos con la memoria nueva, la misma contraseña y sus trabajos. El disco (`size`) no cambia una vez creado.

## Laravel

```dotenv
QUEUE_CONNECTION=redis     # las apps antiguas leen QUEUE_DRIVER
REDIS_CLIENT=predis        # o phpredis, si la imagen tiene la extensión redis
CACHE_DRIVER=redis         # opcional
```

Esas variables van en el archivo de secretos de la app ([apps.md](apps.md#contraseñas)). `REDIS_HOST`, `REDIS_PORT` y `REDIS_PASSWORD` las pone stardust.

**¿Hace falta Redis?** Laravel también puede guardar la cola en la base de datos (`QUEUE_CONNECTION=database`, con su migración `jobs`). Para pocos trabajos por minuto es suficiente y no añade nada al clúster.

## Probado

En DigitalOcean (nyc3), el 6 de diciembre de 2026, con 1 nodo de control y 1 nodo de trabajo `s-2vcpu-4gb`:

- **Crear:** `platform --yes` instaló los volúmenes y el Redis `cola` en **28 s**. La primera prueba encontró un fallo: con Redis como única pieza de la plataforma no se creaba el espacio de nombres `databases`; ya está corregido.
- **Apps:** un app en segundo plano recibió las cuatro variables, se autenticó con `REDIS_URL` y encoló un trabajo cada 5 s.
- **Reinicio:** al borrar el pod de Redis volvió en **6 s** con los mismos 14 trabajos.
- **Memoria:** de 128Mi a 256Mi con `platform_plan`/`platform_apply` (las tools MCP) en **10 s**. Conservó la contraseña y los trabajos. Repetir `platform --yes` respondió "already there" sin reiniciarlo.
- **Llena:** escribiendo hasta pasar los 192 MB de datos, Redis respondió `OOM command not allowed`, tanto al script como al app que encolaba. No borró ningún trabajo y el contenedor no se reinició.
- **Destruir:** `destroy --delete-volumes` borró las 12 piezas y el disco de Redis.

### Cambiar de nodo (7 de diciembre de 2026)

En DigitalOcean (nyc3), con 1 nodo de control y 2 nodos de trabajo `s-2vcpu-4gb`, el agente 0.1.7, y una app que encolaba un trabajo por segundo (cada trabajo, su hora en milisegundos). El clúster se creó en 5 min 18 s.

| Qué | Redis sin aceptar trabajos | Trabajos perdidos |
|---|---|---|
| Apagar su nodo desde la API de DigitalOcean (`power_off`) | 53,5 s, hasta volver en el otro nodo con su disco | 0: el último trabajo antes del apagado seguía en la lista |
| Apagar su nodo nuevo con `talosctl shutdown --force` | 45,8 s | 0 |

- **Los dos apagados fueron ordenados.** Talos recibe el apagado de DigitalOcean y el kubelet para los pods antes de caer, aun con `--force` (que solo se salta el vaciado). Por eso Kubernetes recrea Redis enseguida y el disco se suelta sin esperar. Un nodo que se cuelga sin apagarse, o que se queda sin red, no se pudo provocar: los firewalls de DigitalOcean no filtran la red privada y Talos no deja parar el kubelet. Ese caso sigue sin probar.
- **La app que encolaba se reinició 3 veces** mientras Redis no respondía, porque salía con el primer error de conexión, y siguió sola al volver. Una app que reintente no se reinicia.
- **Los nodos encendidos de nuevo** volvieron `Ready` en 25 a 70 s. Los pods que murieron con su nodo quedan listados como `Error`; no cuentan para su app.

### Un worker de Laravel real (7 de diciembre de 2026)

Con la app de [`examples/apps/laravel-queue`](../../examples/apps/laravel-queue) (Laravel 12 y `predis`), en el clúster de la prueba de [MySQL](mysql.md#perder-el-nodo-de-la-base-2026-12-07): `php artisan migrate --force` corrió contra la base de la plataforma, y `queue:work` procesó cada trabajo en unos 10 ms, con las variables `REDIS_*` y `DB_*` que pone stardust y solo `QUEUE_CONNECTION=redis` y `REDIS_CLIENT=predis` añadidas. Al mover Redis de nodo, el productor no pudo encolar durante 5 s y `predis` se reconectó solo.

Sin probar: un nodo que se cuelga sin apagarse, y un clúster suplente con su propio Redis.
