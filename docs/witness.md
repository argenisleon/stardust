# Testigo

> **[Probado en DigitalOcean](#prueba) el 6 de diciembre de 2026**, con el testigo en San Francisco y un clúster en Nueva York: aviso de prueba, «no responde» y «resuelto» por ntfy, y reemplazo de la máquina sin tocar el clúster. Sin probar en una nube: Hetzner, Vultr, Google Cloud (nuevo, solo con pruebas automáticas y `tofu validate`) y el correo por SMTP (probado solo con pruebas automáticas). Los avisos de réplica sin sincronía se probaron el 7 de diciembre con MySQL entre DigitalOcean y Vultr ([standby.md](standby.md#con-mysql-y-los-avisos-del-testigo)).

El [monitor](monitor.md) puede vivir en Cloudflare o en un **testigo**: una máquina pequeña en un proveedor distinto al de los clústeres, que también es software abierto de punta a punta. Los clústeres le informan cada minuto y él envía los avisos. Las reglas son las mismas que en Cloudflare (un aviso por incidente, otro cuando termina, «no responde» a los 3 minutos sin señal).

¿Por qué en un tercer proveedor? Si cada clúster vigilara al otro, no habría forma de distinguir un clúster caído de un corte de red entre ambos, y si cayeran los dos nadie avisaría. El testigo los ve desde fuera.

## Cómo funciona

- **Una máquina**: la más pequeña del proveedor, con Debian 13, que solo acepta conexiones en el puerto 443. No tiene SSH abierto.
- **Una dirección fija**: la IP reservada del proveedor. Si la máquina se reemplaza (al cambiar el servidor o sus ajustes), la dirección se mantiene y los clústeres no necesitan cambios.
- **Un certificado propio**: lo genera OpenTofu para esa dirección, con 10 años de validez. Cada clúster recibe ese certificado y solo confía en él. No hace falta dominio ni autoridad externa.
- **El servidor**: un archivo para [Bun](https://bun.sh) (versión fija, comprobada contra su suma publicada) que guarda los informes en SQLite. Corre como un usuario creado por systemd para él, que solo puede escribir en su carpeta.
- **Actualizaciones de seguridad** de Debian automáticas (unattended-upgrades).

| Proveedor | Máquina | Dirección fija | Total aprox. por mes |
|---|---|---|---|
| Hetzner | cx23 | IPv4 primaria, 0,50 € | 6,49 € |
| Vultr | vc2-1c-1gb, 5 USD | IP reservada, 3 USD | 8 USD |
| DigitalOcean | s-1vcpu-1gb, 6 USD | IP reservada, gratis mientras está asignada | 6 USD |
| Google Cloud | e2-small, 12,23 USD en us-central1 (más un disco de arranque de 10 GiB, 1 USD) | IPv4 estática en uso, 3,65 USD | 16,88 USD |

Con [telemetría](telemetria.md) la máquina es más grande y lleva un volumen: ver los precios allí. La telemetría está en DigitalOcean, Vultr y Google Cloud; en Hetzner no, porque sus máquinas aceptan como mucho 32 KiB de datos de arranque y el testigo con telemetría necesita unos 54 KiB.

**Dónde ponerlo:** en un proveedor que no use ninguno de los clústeres que vigila, y eso vale también para el testigo de métricas. Si comparte nube con el clúster principal, una caída de esa nube se lleva a la vez el clúster, sus métricas y los avisos.

### En Google Cloud

El testigo de Google Cloud (`provider: gcp`) tiene su propia red y subred (`stardust-witness-<nombre>`), así que no comparte nada con los clústeres del proyecto ni le llegan las reglas de la red `default` (que abren SSH a todo el mundo). La red deja entrar solo lo que permiten sus reglas (443, y 53 con `dns`) y salir todo. La máquina no lleva cuenta de servicio: no llama a ninguna API de Google.

Las imágenes de Debian de Google Cloud no traen cloud-init: el agente de Google corre el script de arranque de los metadatos (`startup-script`). Por eso, en Google Cloud, stardust da el mismo arranque como script: escribe los mismos archivos, instala los mismos paquetes y corre los mismos comandos que el cloud-config de los otros proveedores, en una unidad de systemd propia (para que una actualización del agente no lo corte), y deja una marca al terminar para no repetirlo en cada reinicio. Cambiar el script reemplaza la máquina, como cambiar el user data en los otros proveedores. Los ajustes y la llave del certificado van en ese script, así que cualquiera con permiso para ver la máquina en el proyecto puede leerlos: un proyecto solo para el testigo lo evita.

Región: una de las del catálogo (`us-central1`, `us-east1`, `europe-west1`, `europe-west3`, `southamerica-east1`); la zona es la primera de la región, como en los clústeres. Credenciales: `GOOGLE_CREDENTIALS` (la llave JSON de una cuenta de servicio con los roles que da `requirements`) y `GOOGLE_PROJECT`. `gcp_setup` todavía no toma el spec de un testigo: la cuenta se crea a mano ([tokens.md](tokens.md#testigo)), y la API de Compute Engine debe estar activada en el proyecto.

## Avisos

Por correo, por [ntfy](https://ntfy.sh) (notificaciones al celular) o por los dos. Si uno falla, basta con que el otro llegue. Si no llega ninguno, el testigo lo vuelve a intentar cada minuto.

| Variable | Para qué |
|---|---|
| `STARDUST_BACKUP_PASSWORD` | La clave con que informan los clústeres, la misma que ya tienen. Obligatoria. |
| `STARDUST_SMTP_URL` | Correo: `smtps://usuario:contraseña@host:465` (SMTP con TLS; usuario y contraseña codificados para URL). Por ejemplo, las credenciales SMTP de Amazon SES. |
| `STARDUST_MONITOR_FROM`, `STARDUST_MONITOR_TO` | Remitente y destinatario del correo. |
| `STARDUST_NTFY_URL` | ntfy: la dirección de un tema, como `https://ntfy.sh/un-nombre-dificil-de-adivinar`. En ntfy.sh cualquiera que conozca el nombre puede leer el tema. |

El token del proveedor del testigo necesita, en DigitalOcean, el permiso `reserved_ip`, que el de los clústeres no tiene. Estos valores se leen al hacer el plan y viajan a la máquina sin escribirse en `main.tf.json`. Sí quedan en el plan y en el estado de OpenTofu (`.stardust/witness-<nombre>/`), igual que los secretos de los clústeres.

## Uso

Un archivo para el testigo, junto a los specs de los clústeres:

```yaml
# testigo.yaml
witness:
  name: testigo
  provider: hetzner     # hetzner, vultr, digitalocean o gcp; distinto al de los clústeres
  region: fsn1
```

```sh
stardust requirements testigo.yaml                 # qué credenciales necesita, con qué permisos
stardust check testigo.yaml                        # las prueba solo leyendo, sin crear nada
stardust witness testigo.yaml                      # plan: qué crea y cuánto cuesta
stardust witness testigo.yaml --plan-id <id>       # lo crea y espera a que responda (unos 3-5 minutos)
stardust witness testigo.yaml --test               # envía un aviso de prueba por cada canal
```

En Vultr, `stardust vultr-setup testigo.yaml` crea el usuario y la llave del testigo, con solo sus permisos, en vez de hacerlo a mano en el panel. Para eso el spec lleva `adminCidrs: ["<su dirección>/32"]`: un usuario nuevo de Vultr no permite ninguna dirección ([tokens.md](tokens.md#que-stardust-cree-los-usuarios-de-vultr)).

Y en el spec de cada clúster:

```yaml
monitor: { witness: testigo.yaml }
```

```sh
stardust monitor a.yaml --yes
stardust monitor b.yaml --yes
```

Para cambiar los ajustes (otro correo, añadir ntfy), se repiten el plan y el `--plan-id`: la máquina se reemplaza y durante unos 3 minutos nadie vigila. Los clústeres siguen informando a la misma dirección.

Para dejar de vigilar un clúster: `stardust monitor a.yaml --remove --yes`. Para borrar el testigo: `stardust witness testigo.yaml --remove --yes`. No deja nada en la cuenta: en DigitalOcean la máquina no lleva etiquetas, que sobrevivirían al testigo. Hasta el 2026-12-06 llevaba `stardust-witness`; si queda vacía en la cuenta, se puede borrar a mano. En un testigo creado antes, el siguiente plan quita la etiqueta; el proveedor de DigitalOcean la cambia sin recrear la máquina, pero revise que el plan diga `update` y no `replace` (no se ha probado).

## DNS en los testigos

> **[Probado en DigitalOcean](#prueba-del-dns) el 6 de diciembre de 2026** con un testigo, y [con dos](#prueba-con-dos-testigos) el 7 de diciembre. Sin probar: Hetzner y Vultr.

La alternativa abierta al balanceador de Cloudflare de un [clúster suplente](standby.md): los testigos responden el DNS de los dominios de las apps.

- **Cómo:** [PowerDNS](https://www.powerdns.com) en cada testigo, con un registro Lua por dominio. Da la IP del balanceador de A mientras A responde con 200 al `healthcheck` de la app por HTTPS, y la de B cuando no. Cada testigo revisa por su cuenta cada 5 segundos, y un clúster se da por caído tras 2 fallos seguidos.
- **TTL de 30 segundos:** el cambio tarda eso más lo que guarden algunos resolvers. Los visitantes llegan directo a los clústeres, así que sus IP son públicas y no hay protección DDoS.
- **Certificados:** B tiene que tener ya un certificado válido cuando recibe visitantes, y también para pasar la revisión por HTTPS. Por eso `apply` de B copia los certificados de los dominios desde A. cert-manager en B los da por buenos hasta su fecha de renovación, y cada `apply` los vuelve a copiar: conviene aplicar B una vez al mes (lo mismo que pide el certificado de PostgreSQL).
- **Seguridad:** la zona solo cambia con una clave de administración que sale de `STARDUST_BACKUP_PASSWORD`, distinta de la de los clústeres. El servidor del testigo recibe los registros descritos (nombre, IP, ruta) y escribe él el Lua, después de validar cada valor. Nadie puede meter código en PowerDNS. Su API solo escucha dentro de la máquina.

### Uso

En el spec de cada testigo, la zona delegada y el nombre del testigo como servidor de nombres (fuera de la zona):

```yaml
witness:
  name: testigo
  provider: hetzner
  region: fsn1
  dns:
    zone: apps.ejemplo.com          # los dominios de las apps van dentro: tienda.apps.ejemplo.com
    nameserver: ns-testigo.ejemplo.com
```

En el spec de B:

```yaml
standby:
  of: a.yaml
  databases: [tienda]
  traffic: { witness: [testigo.yaml, testigo2.yaml] }   # dos testigos en proveedores distintos
```

`apply` de B dice qué poner, una vez, en el DNS de la zona de arriba (donde se maneja hoy `ejemplo.com`):

```
apps.ejemplo.com NS ns-testigo.ejemplo.com
apps.ejemplo.com NS ns-testigo2.ejemplo.com
ns-testigo.ejemplo.com A <IP del testigo>
ns-testigo2.ejemplo.com A <IP del segundo testigo>
```

Con un solo testigo funciona, pero si se cae ese testigo, los dominios dejan de resolver: el sitio se cae aunque A y B estén bien. Por eso se recomiendan dos, en proveedores distintos entre sí y de los clústeres.

**Si un testigo está caído cuando cambia la zona** (en un `failover`, por ejemplo), no la recibe, y al volver respondería la vieja: con A de vuelta, mandaría a A a parte de los visitantes. Para evitarlo, cada zona lleva un número de versión (`serial`), más alto que el de cualquier testigo que responda, y la lista de testigos. Cada testigo pregunta a los demás cada minuto, y al arrancar, y toma una zona con un número más alto. `failover` y `apply` avisan qué testigo no la recibió. Los testigos creados antes del 7 de diciembre de 2026 no lo hacen: hay que aplicar su spec de nuevo, lo que reemplaza la máquina y conserva la IP. En los clústeres no corre ningún servidor de nombres: Talos ocupa el puerto 53 de los nodos con su propio DNS, y los balanceadores de DigitalOcean y Hetzner no reciben UDP.

## Límites

- **El testigo es una sola máquina.** Si se cae, el tráfico y las bases de datos siguen igual, pero nadie avisa. Por ahora no hay nada que vigile al testigo.
- **Al reemplazar la máquina se pierde la lista de clústeres.** Se rellena con el siguiente informe de cada uno, pero un clúster que ya estuviera caído en ese momento no aparece hasta que vuelva.
- **Las métricas son aparte.** Con `telemetry` en su spec, el testigo guarda también las métricas de los clústeres y las muestra en Grafana: [telemetria.md](telemetria.md).
- **Solo vigila lo que los clústeres informan.** Todavía no revisa desde fuera que las apps respondan.
- **No decide nada.** Avisa, pero no hace el failover. Eso sigue siendo `stardust failover`.

## Prueba

En DigitalOcean, el 5 y 6 de diciembre de 2026: testigo `prueba` en sfo3 y clúster `wt-a` en nyc3 (1 control plane y 1 nodo pequeños, PostgreSQL de 1 instancia), avisos por ntfy.

| Paso | Resultado |
|---|---|
| Crear el testigo | Respondió 2 min 7 s después de `--plan-id` (OpenTofu, cloud-init, Bun y el servicio). |
| `--test` | El aviso llegó a ntfy. |
| `stardust monitor wt-a.yaml --yes` | La tarea del clúster informó al testigo con `--cacert` (el certificado propio, para la IP reservada). |
| Suspender la tarea del clúster | «no responde» llegó 3 min 51 s después del último informe. |
| Reanudarla | «resuelto» al minuto. |
| Cambiar un ajuste (otro tema de ntfy) | La máquina se reemplazó en 2 min 44 s. La IP y el certificado se mantuvieron y el clúster siguió informando sin cambios. |
| Borrar | Testigo y clúster destruidos. |

Lo que encontró la prueba, ya corregido:

- DigitalOcean ya no ofrece Debian 12: el testigo usa Debian 13 en los tres proveedores.
- El token de DigitalOcean necesita el permiso `reserved_ip` (create, read, update, delete), que los clústeres no usan.

## Prueba del DNS

En DigitalOcean, el 6 de diciembre de 2026: clúster `dns-a` en nyc3, su suplente `dns-b` en tor1 (PostgreSQL en sincronía) y el testigo `dns-prueba` en sfo3, con la zona `stardust-prueba.example.com` delegada en él desde Cloudflare.

| Paso | Resultado |
|---|---|
| PowerDNS en el testigo | LMDB, API y puerto 53 bien. `ifurlup` **no verifica** el certificado TLS; pasa al segundo grupo cuando el primero falla, y los registros viejos se borran. |
| Parar la app de A | El testigo respondió con B en unos 6 s; 1.1.1.1 y 8.8.8.8, en 30 s o menos. B sirvió HTTPS con el certificado copiado de A. |
| Volver a arrancarla | El DNS volvió a A en 24 s o menos. |
| `failover b.yaml --yes` | 72 s: paró las apps de A, promovió PostgreSQL (las 100 filas, y acepta escrituras) y dejó el DNS solo en B, aunque la app de A respondiera. |
| Borrar | Los tres destruidos, y los registros de prueba de Cloudflare borrados. |

Lo que encontró la prueba:

- PostgreSQL con 2 instancias necesita 2 nodos: cada instancia va en uno distinto.
- Dos `apply` a la vez en el mismo computador se quedaron sin memoria y dejaron el bloqueo del estado tomado. Se aplican de uno en uno.

## Prueba con dos testigos

En DigitalOcean, el 7 de diciembre de 2026: los testigos `dns-prueba` en sfo3 y `dns-prueba2` en ams3, con la zona `stardust-prueba.example.com` delegada en los dos desde Cloudflare. Sin clústeres: las zonas se enviaron con el código de stardust (`trafficFor(...).switch`), con direcciones de documentación (192.0.2.1 para A y 192.0.2.2 para B).

| Paso | Resultado |
|---|---|
| Crear los dos | 2 min 8 s y 2 min 49 s. |
| Zona a A | Los dos testigos, 1.1.1.1, 8.8.8.8 y los DNS por HTTPS de Cloudflare y Google respondieron A. |
| Apagar el testigo 2 | 36 de 36 consultas a 1.1.1.1, 8.8.8.8 y 9.9.9.9, durante 2 minutos, respondieron bien con el otro. |
| Zona a B con el testigo 2 apagado | El testigo 1 la tomó, y stardust avisó que el 2 no. |
| Encender el testigo 2 | Respondió a los 39 s, y ya con B: lo tomó del testigo 1. Revisando cada 2 s, nunca respondió la zona vieja. |
| Borrar | Los dos testigos y los 4 registros de Cloudflare. La IP fija del segundo tardó menos de un minuto en desaparecer de la cuenta, después de que OpenTofu la diera por borrada. |

Lo que se cambió por esta prueba, antes de hacerla: el número de versión de la zona y la consulta entre testigos (arriba).

## Desde Claude Code

El token del testigo se guarda como el de un clúster: `requirements`, `credentials` y `check` aceptan su spec (empieza con `witness:`), y lo guardan cifrado en `~/.stardust/credentials/witness-<nombre>.enc`; también `credentials-set` en la línea de comandos. Las herramientas MCP son `witness_plan` y `witness_apply` (con plan y costo), `witness_test` y `witness_remove_plan`/`witness_remove`. Probado el 2026-12-06 por el servidor MCP, como lo usa el agente: con el token guardado con `credentials-set` (no en el entorno), `requirements` y `check` aceptaron el spec del testigo; `witness_plan` dio el costo (6 USD al mes en DigitalOcean); `witness_apply` lo creó; `witness_test` mandó la alerta y llegó al canal de ntfy; `witness_remove` se negó con un identificador equivocado y, con el de `witness_remove_plan`, borró los 6 recursos sin dejar máquina ni dirección reservada.
