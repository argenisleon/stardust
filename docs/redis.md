# Redis: colas y cachés dentro del clúster

> **Probado en DigitalOcean el 6 de diciembre de 2026**; ver "Probado" al final.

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

- **Una instancia, con su disco.** Cada escritura va a un archivo en el disco (AOF), que se vuelca cada segundo: un reinicio o un cambio de nodo conserva los trabajos. Si su nodo se cae, puede perderse a lo sumo el último segundo, y espera su disco en otro nodo unos minutos, como [MySQL](mysql.md).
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

Sin probar: que Redis cambie de nodo cuando se cae el suyo (con un solo nodo de trabajo no había adónde moverlo), un worker real de Laravel con `predis`, y un clúster suplente con su propio Redis.
