# Clúster suplente en frío

> **[Probado en DigitalOcean](#prueba)** el 8 de diciembre de 2026, con PostgreSQL y MySQL y las copias en Cloudflare R2. El suplente se activó dos veces: una con el clúster principal apagado, y otra con el principal respondiendo. Sin probar todavía: el suplente en otra nube distinta de la del principal (los dos estaban en DigitalOcean, en nyc1 y tor1), `traffic: { witness }` y `setDns` en una activación (el mismo cambio de DNS que un failover, que está probado en [standby.md](standby.md)), y la limpieza por horas de los volcados viejos de MySQL.

Un suplente en frío es un clúster en otra nube que **no existe hasta que lo necesita**. Mientras el clúster principal funciona, lo único que existe es el archivo de spec del suplente y las copias del principal, que ya están en un bucket fuera de su nube. No se paga nada de más. Cuando el principal se pierde, una sola orden crea el suplente, restaura las bases de datos desde las copias más nuevas, arranca las apps y le manda los visitantes.

Un [suplente en caliente](standby.md) es la otra opción. Corre todo el tiempo con copias de las bases mantenidas en sincronía, así que cuesta un segundo clúster, pero un failover tarda unos 3 minutos y no pierde nada.

| | Suplente en caliente (`standby`, `pair`) | Suplente en frío (`standby: { cold: true }`) |
|---|---|---|
| Costo mientras espera | Un segundo clúster entero | Nada más que el bucket de las copias, que el principal paga de todos modos |
| Tiempo hasta que sirve | Unos 3 minutos | 15 a 30 minutos o más: se crean las máquinas y luego se cargan las copias |
| Datos perdidos si el principal se pierde | Ninguno de lo confirmado | PostgreSQL: hasta cerca de 1 minuto. MySQL: hasta el último volcado (un día, o una hora con `backups: hourly`) |
| Datos perdidos si el principal todavía responde | Ninguno | Ninguno: sus apps se detienen y antes se guarda una última copia |

## El spec

```yaml
# b.yaml, junto a a.yaml
name: shop-b
provider: vultr
region: ewr
# ... pools con loadBalancer 443 -> 30443, como el clúster principal
platform:
  storage: true              # discos para las bases restauradas
standby:
  of: a.yaml                 # el spec del clúster principal
  databases: [shop, sales]   # PostgreSQL o MySQL de su platform
  cold: true
  traffic: { witness: [witness.yaml, witness2.yaml] }   # opcional; aquí no se admite Cloudflare
apps:                        # las mismas apps que el principal, con los mismos dominios
  - { name: web, image: ghcr.io/acme/shop:main, port: 8080, domain: shop.example.com, healthcheck: /up, database: shop }
  - { name: queue, image: ghcr.io/acme/shop:main, command: [php, artisan, queue:work], database: shop }
```

En el clúster principal, haga el volcado de MySQL cada hora para que un suplente en frío pierda una hora como máximo en vez de un día:

```yaml
# a.yaml
platform:
  storage: true
  postgres: [{ name: shop, size: 10 }]
  mysql: [{ name: sales, size: 5, backups: hourly }]
```

`backups: hourly` hace el volcado en el minuto 45 de cada hora. Los volcados por hora se guardan 2 días. Pasado ese tiempo, solo quedan los de las horas 03:00 y 04:00, como los diarios, durante 30 días. En una base que ya existe, `platform_plan`/`platform_apply` (o `apply`) cambia su horario. PostgreSQL no necesita nada: ya guarda cada cambio en menos de un minuto.

## Lo que debe cumplirse antes de necesitarlo

1. **El bucket está fuera de la nube del clúster principal.** Si el principal está en DigitalOcean y sus copias en DigitalOcean Spaces, perder DigitalOcean pierde las dos cosas. Use Cloudflare R2, por ejemplo (`cloudflare_setup`).
2. **Las credenciales del suplente están guardadas** (`credentials` con `b.yaml`): el token de su proveedor, y los **mismos** valores `STARDUST_BACKUP_*` del clúster principal, que son el mismo bucket, las mismas llaves y la misma contraseña. `check` con `b.yaml` los prueba.
3. **Las copias están ahí.** `standby_ready` (`stardust standby-ready b.yaml`) lee el bucket con esas llaves y dice qué tan vieja es la copia más nueva de cada base. Solo lee. Córralo después de configurar, y de vez en cuando.
4. **Con `traffic: { witness }`**, los testigos deben responder los dominios antes de que usted los necesite. `standby_ready` con `setDns: true` (`--set-dns`) hace que respondan con la dirección del clúster principal. Luego delegue la zona a ellos una sola vez, como dice [witness.md](witness.md#dns-en-los-testigos). Una activación solo cambia la dirección que responden. Córralo otra vez si el balanceador del principal cambia de dirección. Sin `traffic`, una activación imprime la dirección a la que apuntar los dominios, y usted cambia el DNS.
5. **Despliegue desde la misma carpeta.** El estado del clúster principal en este computador es lo que permite a una activación preguntar si todavía responde y detener sus apps.

## Activar

`plan` se niega a planificar un suplente en frío, para que nunca se cree por error. Use en su lugar las órdenes de activación:

- Desde el agente: `activate_plan` con `b.yaml`, y luego `activate` con el id del plan, cuando usted lo apruebe.
- Desde la línea de comandos: `stardust plan b.yaml --activate`, y luego `stardust apply b.yaml --plan-id <id>`.

El plan muestra las máquinas, el costo mensual desde ese momento, qué tan vieja es cada copia, y estos pasos:

1. **Si el clúster principal responde**, detiene sus apps y guarda una última copia de cada base, para no perder nada. Si no responde, sigue con lo que tiene el bucket.
2. **Restaura** cada base desde la copia más nueva del clúster principal. PostgreSQL repite cada cambio que hay en el bucket, así que tiene hasta cerca de un minuto de antigüedad. MySQL carga el volcado más nuevo.
3. **Arranca todas las apps**, incluidas las colas y los programadores de tareas que un suplente en caliente mantiene detenidos.
4. **Manda aquí a los visitantes.** Con testigos, cada dominio apunta solo a este clúster, aunque el principal vuelva. Si el principal respondía, sus certificados se copian primero. Si no, cert-manager pide nuevos cuando el DNS ya apunta aquí, así que el HTTPS funciona unos minutos después.

No hay vuelta atrás. Desde ese momento, las bases del clúster principal no deben volver a usarse.

**Si un paso falla**, las máquinas existen y están cobrando. Arregle lo que dice y corra otra vez `activate_plan` y `activate`. Las bases ya restauradas se dejan como están. Una base cuya restauración se cortó se rechaza: el mensaje dice cómo borrarla para que se restaure desde el principio.

## Después

`activate` termina con el cambio que debe hacer en `b.yaml`: quite la sección `standby` y ponga las bases en `platform` (MySQL conserva `backups: hourly` si lo tenía). Hasta entonces, `plan` rechaza este spec y lo dice. Con ese cambio, `b.yaml` es un clúster principal corriente.

Para volver a estar protegido, destruya el antiguo clúster principal cuando responda, porque sus bases están desactualizadas. Luego haga un nuevo suplente de `b.yaml` en otra nube, en frío o en caliente.

## Límites

- **Cloudflare Load Balancing no se admite.** Necesita que existan los dos clústeres. Use el DNS de los testigos, o no ponga `traffic` y cambie usted el DNS.
- **Un Redis no se restaura.** Arranca vacío, así que los trabajos en cola se pierden ([redis.md](redis.md)).
- **Todavía no hay un simulacro automático.** `standby_ready` comprueba las copias, pero nada activa todavía una copia con un horario para demostrar que todo el camino funciona. Está en `TODO.md`.
- **El tiempo que tarda** depende del proveedor y del tamaño de las copias. Las máquinas tardan de 5 a 16 minutos (vea [cache.md](cache.md): una cache en la cuenta lo acelera), y cada base tarda lo que tarde en cargar sus datos.

## Prueba

En DigitalOcean, el 8 de diciembre de 2026. El clúster principal `cs-a` estaba en nyc1 y el suplente en frío `cs-b` en tor1. Cada uno tenía 1 nodo de plano de control y 2 nodos de trabajo (`s-2vcpu-4gb`). El principal tenía PostgreSQL `tienda` (2 instancias) y MySQL `ventas` con `backups: hourly`, y dos apps: una web y un worker en segundo plano. Las copias iban a Cloudflare R2. Todo se corrió desde la línea de comandos (`plan --activate`, `apply`, `standby-ready`).

| Paso | Resultado |
|---|---|
| `apply` del clúster principal | 6 min 25 s. El job de copia de MySQL tenía el horario `45 * * * *` |
| `plan` del suplente en frío | Rechazado, y señaló `--activate` |
| `standby-ready` antes de cualquier copia | "Not ready", para las dos bases |
| 10 filas (grupo 1), un volcado de MySQL, luego 5 filas más (grupo 2), y luego `standby-ready` | "Ready": el cambio más nuevo de PostgreSQL con 1 min, el volcado más nuevo con 2 min |
| **Clúster principal apagado**, luego `plan --activate` y `apply` | 12 min 16 s en total: 8 min 18 s dentro del clúster, de los cuales 5 min 46 s restaurando y 1 min 28 s decidiendo que el principal no respondía (kubectl reintenta antes de rendirse, como en `failover`) |
| Filas en el suplente | PostgreSQL: las 15. MySQL: las 10 del grupo 1, según su último volcado. El worker en segundo plano corrió |
| Suplente destruido, principal encendido, 7 filas más (grupo 3), **principal respondiendo**, activación otra vez | PostgreSQL y MySQL: las 22 filas. Las apps del principal se detuvieron y se guardó una última copia |

Lo que encontró la prueba, todo arreglado:

- **Una restauración que nunca terminaba.** Con las apps del principal detenidas, nada escribía en su PostgreSQL. CloudNativePG toma las copias desde la réplica, y el WAL que cierra la última copia quedó en un archivo que el primario nunca cerró: `archive_timeout` no cuenta eso como actividad. La restauración en el suplente fallaba con "WAL ends before end of online backup" hasta que CloudNativePG se rendía ("Cluster is unrecoverable"). Ahora la activación cierra el archivo de WAL del primario después de la última copia (`pg_switch_wal()`) y espera a que el bucket lo tenga. Nombra el archivo que termina justo antes del cambio: cuando no se escribió nada desde el último cambio, ese archivo ya está en el bucket.
- **30 minutos de silencio.** `apply` esperaba esa base con `kubectl wait --timeout=30m` y luego solo decía que se agotó el tiempo. Ahora comprueba cada minuto, y se detiene en cuanto CloudNativePG declara la base irrecuperable, diciendo dónde leer por qué y cómo borrarla.
- La siguiente activación rechazó el PostgreSQL que quedó a medio restaurar, y dijo cómo borrarlo. Tras borrarlo, la activación lo restauró desde el principio.
