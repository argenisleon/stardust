# Clúster suplente en otra nube

> **Probado en DigitalOcean** el 6 de diciembre de 2026 con PostgreSQL, con MySQL (ida y vuelta), con el [DNS de un testigo](witness.md#prueba-del-dns) y con [el principal apagado durante el failover](#prueba-con-a-sin-responder). Y el 7 de diciembre, [entre dos nubes](#prueba-entre-dos-nubes): el principal en DigitalOcean y el suplente en Vultr. Y el 8, [en Google Cloud](#en-google-cloud-con-el-dns-de-un-testigo). Sin probar: `traffic: cloudflare` (necesita Load Balancing de pago). Las réplicas están probadas por separado: [PostgreSQL](postgresql.md#réplica-síncrona-en-otro-clúster) y [MySQL](mysql.md#replica-in-another-cluster).

Un clúster B puede estar de **suplente** de un clúster A en otra nube. B tiene una copia en sincronía de las bases de A y las mismas apps. Si A se pierde, una orden hace de B el principal, y Cloudflare lleva a los visitantes a B.

```yaml
# b.yaml
name: tienda-b
provider: digitalocean
region: tor1
# ... pools con loadBalancer 443 -> 30443, como A
platform:
  storage: true            # los discos de las copias
standby:
  of: a.yaml               # el spec de A, desde la carpeta de este
  databases: [tienda]      # de la platform de A: PostgreSQL o MySQL, según A; un Redis no se copia (ver redis.md)
  traffic: cloudflare      # opcional: Cloudflare delante de los dos,
                           # o { witness: [testigo.yaml, testigo2.yaml] }: el DNS de los testigos
apps:                      # las mismas que A, con los mismos dominios
  - { name: web, image: ghcr.io/acme/tienda:main, port: 8080, domain: tienda.ejemplo.com, healthcheck: /up, database: tienda }
  - { name: cola, image: ghcr.io/acme/tienda:main, command: [php, artisan, queue:work], database: tienda }
```

A necesita en su spec el puerto de cada base (`inbound`) abierto a los nodos de B. Si falta, `apply` de B dice qué poner.

## Pareja: los dos specs iguales, sin editar nada tras un failover

> **[Probado en DigitalOcean](#prueba-de-la-pareja) el 8 de diciembre de 2026**, entre dos regiones, con PostgreSQL y MySQL: ida y vuelta completa (A → B → A) sin editar ningún spec. Sin probar: entre dos nubes, con `traffic`, con el principal apagado durante el failover, y un `failover` que queda a medias (estos dos últimos solo con pruebas automáticas).

Con `standby`, el archivo dice quién es el suplente, y después de cada `failover` hay que editar los dos specs. Con `pair`, los dos specs llevan lo mismo y ninguno dice quién es el principal: stardust lo lee de los clústeres.

```yaml
# a.yaml                                  # b.yaml
platform:                                 platform:
  storage: true                             storage: true
  postgres: [{ name: tienda, size: 10 }]    postgres: [{ name: tienda, size: 10 }]
pair:                                     pair:
  with: b.yaml                              with: a.yaml
  databases: [tienda]                       databases: [tienda]
  traffic: { witness: [testigo.yaml] }      traffic: { witness: [testigo.yaml] }
```

Las bases de `pair.databases` van en `platform` en los dos specs, con el mismo motor. `traffic` es opcional, igual que en `standby`. Con `traffic`, cada clúster se revisa por HTTPS en el `healthcheck` de la app, o en `/` si no tiene: dele a cada app con dominio una ruta que responda 200 rápido (en Laravel 11, `/up`); `validate` avisa cuando falta. Un spec lleva `pair` o `standby`, no los dos.

**Cómo se decide el papel.** `plan` y `apply` miran las bases de la pareja en los dos clústeres:

| Lo que encuentra | Papel de este clúster |
|---|---|
| Ninguno de los dos tiene las bases | Principal: el primero que se aplica las crea |
| El otro las tiene y este no | Suplente: las copia en sincronía |
| Las de este son copias | Suplente |
| Las de este aceptan escrituras y el otro no tomó el control | Principal |
| Las dos aceptan escrituras y el otro tomó el control después (`failover`) | Suplente: borra las suyas, con sus discos, y las copia de nuevo |

`plan` dice el papel antes de aplicar, por ejemplo `Pair with 'a': 'b' stands by ('a' holds the databases)`, y avisa cuando `apply` borraría bases. En ese caso `apply` se niega, sin cambiar nada, salvo con `--replace-databases` (`replaceDatabases` en el MCP).

**El ciclo completo, sin tocar archivos:**

1. `plan` y `apply` de A: queda de principal. Espere a que termine antes de planear B.
2. `plan` y `apply` de B: crea sus máquinas y se detiene, porque el firewall de A todavía no deja pasar a los nodos de B.
3. `plan` y `apply` de A otra vez: solo cambia su firewall. A sigue en marcha.
4. `plan` y `apply` de B otra vez: copia las bases y queda de suplente.
5. `failover b.yaml`: B pasa a principal. No se edita ningún spec.
6. Cuando A responde, `plan` y `apply --replace-databases` de A, tal como está: queda de suplente. `plan` avisa que borra sus bases de antes del failover, y sin esa opción `apply` se niega.

**El puerto de las bases se abre solo.** Con `standby` hay que escribir en el spec del principal las líneas de `inbound` con las direcciones de los nodos del suplente. Con `pair`, cada `plan` y cada `rollout` lee las direcciones de los nodos del otro clúster y abre a ellas el puerto de las bases de la pareja (30432 para PostgreSQL, 30306 para MySQL), en los dos sentidos. Por eso los pasos 2 a 4: las direcciones de B no existen hasta que B se crea. Si el otro clúster cambia de nodos, el siguiente `plan` de este actualiza las direcciones. Las reglas de `inbound` que el spec ya tenga se conservan.

**Cuando no puede saberlo, se niega y no cambia nada:**

- Este clúster no responde.
- El otro no responde y este no tiene todavía las bases: crearlas vacías podría dejar dos principales.
- Los dos tienen bases que aceptan escrituras y ninguno tomó el control del otro.
- Las bases del otro son copias de las de este, y este ya no las tiene: haga `failover` al otro primero.

Si el otro no responde pero este ya es el principal, sigue y lo avisa. En `plan`, un papel que no se puede leer es solo un aviso: el plan de las máquinas se muestra igual, porque puede ser lo que hace falta para recuperar el clúster.

**Un `failover` que quedó a medias** (promovió las bases y falló al arrancar las apps o al mover a los visitantes) se repite con el mismo spec y termina lo que faltaba.

**Límites:**

- Los dos clústeres se despliegan desde la misma carpeta, como con `standby`: stardust lee el otro con el estado que dejó su `apply` allí.
- Desde otro lugar (el gateway del equipo, GitHub Actions) stardust no ve el otro clúster y decide solo con las bases de este. Es correcto una vez que el suplente ya tiene sus copias; el primer `apply` de cada clúster hágalo desde la carpeta de los dos. Un `plan` hecho desde allí conserva las direcciones del otro clúster que dejó el último `apply`, así que no cierra el puerto.
- Si el autoscaler del suplente pone la copia de una base en un nodo nuevo, el principal no lo deja pasar hasta su siguiente `plan` y `apply`. El monitor avisa de la réplica sin sincronía.
- La copia toma el tamaño de disco y las instancias que la base tiene en el spec del principal.
- Un Redis no se copia: cada spec lleva el suyo.
- Sin probar: pasar de `standby` a `pair` en clústeres que ya corren.
- Para pasar de `standby` a `pair`: en el spec del suplente, ponga las bases en `platform` y cambie `standby: { of: ... }` por `pair: { with: ... }`; en el del principal, agregue `pair`. No cambia nada en los clústeres.

### Pareja sin bases: la base fuera de los dos clústeres

> **[Probado en DigitalOcean](#prueba-de-la-pareja-sin-bases) el 8 de diciembre de 2026**, entre dos regiones: ida y vuelta A → B → A sin editar ningún spec ni borrar nada. Sin probar: entre dos nubes, con `traffic`, y con el principal apagado durante el `failover`.

Cuando las apps usan una base que no está en ningún clúster (AWS RDS, por ejemplo), `pair` va sin `databases`:

```yaml
# a.yaml (DigitalOcean)                   # b.yaml (Google Cloud)
pair:                                     pair:
  with: b.yaml                              with: a.yaml
  traffic: { witness: [testigo.yaml] }      traffic: { witness: [testigo.yaml] }
```

Los dos clústeres corren las mismas apps contra la misma base. El suplente tiene sus apps con puerto (la web) en marcha y las que no tienen puerto (colas, tareas programadas) paradas, para que no corran dos veces. `failover` para las apps del principal si responde, arranca las del suplente y manda a los visitantes; no hay nada que promover.

**El papel se guarda en una marca.** Sin bases, cada clúster guarda su papel en el ConfigMap `stardust-pair` de `kube-system`, que `apply` escribe y `failover` mueve, con la misma lógica de la tabla de arriba: "main" cuenta como bases que aceptan escrituras y "standby" como copias. Al volver de un `failover`, el antiguo principal pasa a suplente con su `apply` sin borrar nada, así que no hace falta `--replace-databases`. Si los dos quedaran marcados como principal sin un `failover` entre ellos, `plan` se niega y dice qué marca borrar.

**Lo que protege y lo que no:** protege de la caída de una de las dos nubes de los clústeres, no de la de la base. Si la base cae, caen los dos.

**Cuidado:** si el principal no responde durante el `failover` y vuelve después, sus colas y tareas vuelven a correr contra la misma base que las del nuevo principal. Párelas, o destruya ese clúster, en cuanto vuelva; `plan` y `apply` de ese clúster lo dejan de suplente y las paran.

Los dos clústeres salen a internet por las direcciones de sus nodos: si la base solo deja entrar a ciertas direcciones, tienen que estar las de los dos.

La sección `standby` también puede ir sin `databases` (`standby: { of: a.yaml }`) y no necesita entonces `platform.storage`; después de un `failover` se editan los specs como siempre con `standby`.

#### Prueba de la pareja sin bases

En DigitalOcean, el 8 de diciembre de 2026: `pa-a` en nyc3 y `pa-b` en tor1, cada uno con 1 nodo de control y 1 de trabajo, sin bases ni `platform`, con una app web (`hello`, con puerto) y una de fondo (`worker`, sin puerto). Los dos specs con `pair: { with: ... }` y nada más. Ningún archivo se editó en toda la prueba.

| Paso | Resultado |
|---|---|
| `plan` y `apply` de A | 5 min 12 s. `plan` dijo que A sería el principal (B no estaba desplegado); la marca quedó en `main` y las dos apps corriendo |
| `plan` y `apply` de B | 3 min 25 s, en una sola vuelta (no hay puerto de bases que abrir). Marca `standby`; `hello` corriendo y `worker` en 0 |
| `failover` a B, con A respondiendo | 14 s. Paró las apps de A, marcó B como principal (`took-over-from: pa-a`) y arrancó `worker` en B |
| `plan` y `apply` de A otra vez | El plan no tocó máquinas y dijo que A queda de suplente (`'pa-b' took over from it`). `apply` en 40 s, sin `--replace-databases`: marca `standby`, `hello` corriendo, `worker` en 0 |
| `plan` de B después | `'pa-b' is the main cluster` |
| `destroy` de los dos | A la vez, 12 recursos cada uno. Nada quedó en DigitalOcean |

Lo que encontró: el suplente listaba sus apps paradas bajo "Running", justo encima de la línea que decía que estaban paradas. Arreglado: ya no las lista como corriendo.

### Prueba de la pareja

En DigitalOcean, el 8 de diciembre de 2026: `pr-a` en nyc3 y `pr-b` en tor1, cada uno con 1 nodo de control y 2 de trabajo, PostgreSQL `tienda` (2 instancias) y MySQL `ventas`, una app web y una de fondo. Los dos specs con `pair` y sin ninguna línea de `inbound`. Ningún archivo se editó en toda la prueba.

| Paso | Resultado |
|---|---|
| `plan` y `apply` de A | `plan` dijo que A era el principal. Creado en 8 min, con sus bases y sus dos apps |
| `plan` y `apply` de B | `plan` dijo que B quedaba de suplente. Creó las máquinas en 7 min y se detuvo: el firewall de A no dejaba pasar a sus nodos, y decía repetir A |
| `plan` y `apply` de A otra vez | El plan solo cambiaba el firewall (1 recurso). 1 min; A siguió en marcha |
| `plan` y `apply` de B otra vez | Sin cambios de máquinas. Copió las dos bases en 6 min; la app de fondo quedó parada |
| Datos | 100 filas de PostgreSQL y 5 de MySQL escritas en A estaban en B a los 3 s; B rechazó una escritura |
| `failover a.yaml` | Se negó: A ya era el principal |
| `failover b.yaml` | 111 s. Paró las apps de A, promovió las dos bases y arrancó la app de fondo de B. B aceptó escrituras (150 y 7 filas) |
| `plan` y `apply` de A, sin tocar su spec | `plan` dijo que A quedaba de suplente y que borraría sus bases con sus discos. Sin cambios de máquinas. En 4 min 17 s borró las dos bases viejas y las copió de B: 150 y 7 filas |
| `failover a.yaml` (el regreso) | 73 s. A aceptó escrituras (175 y 8 filas) |
| `plan` y `apply` de B, sin tocar su spec | B quedó de suplente en 5 min 27 s: borró sus bases, que ya habían sido promovidas una vez, y las copió de A: 175 y 8 filas |
| `destroy` de los dos | 1 min cada uno: 14 recursos y 3 discos borrados en cada clúster. En la cuenta no quedó ninguna máquina, disco ni firewall de la prueba |

Lo que encontró, y se cambió:

- **Un MySQL que ya había sido promovido no podía volver a ser suplente.** Se encontró al escribir las pruebas automáticas, antes de la nube: `apply` lo veía como una copia y se negaba. Ahora lo reemplaza, como al de PostgreSQL. El último paso de la tabla lo comprueba.
- **El primer `apply` de un clúster de pareja avisaba sin motivo** que los puertos podían responder solo en las direcciones privadas y pedía aplicar otra vez. Buscaba `kube-proxy` antes de que existiera; el clúster ya arranca con esa opción. Ya no avisa.

## Qué hace `apply` de B

En este orden, después de las máquinas y la platform:

1. **Bases**:
   - Crea la copia en sincronía de cada base que falte ([PostgreSQL](postgresql.md#réplica-síncrona-en-otro-clúster), [MySQL](mysql.md#replica-in-another-cluster)), con el tamaño y las instancias que tiene en A.
   - Renueva el certificado copiado de PostgreSQL cuando le quedan menos de 30 días. Para esto basta con aplicar B una vez al mes, o cuando el [monitor](monitor.md) lo avise.
2. **Apps**: despliega las apps. Las que no tienen puerto (colas, tareas programadas) quedan **paradas**, porque mientras B es suplente sus bases solo leen. Las apps web corren y responden lo que solo lee.
3. **Visitantes**:
   - Con `traffic: cloudflare`: crea o actualiza en Cloudflare un balanceador por cada dominio de las apps de B. Es la misma configuración que se describe abajo.
   - Con `traffic: { witness: [...] }`: copia de A a B los certificados de los dominios y envía la zona a cada testigo ([DNS en los testigos](witness.md#dns-en-los-testigos)).

Si B ya fue promovido, `apply` se niega y dice qué cambiar en el spec.

## Cloudflare delante de los dos

- **Por dónde entra el tráfico:** el dominio deja de apuntar a una IP. Cloudflare recibe a los visitantes (proxy) y los envía al balanceador del pool de A. Si A no responde, los envía al de B.
- **Revisión de cada clúster:** Cloudflare la hace cada minuto por HTTPS, desde varios lugares, a `healthcheck` de la primera app con dominio (o a `/`). Un clúster se da por caído tras 2 fallos seguidos.
- **Sin espera de DNS:** el cambio es inmediato, porque el dominio apunta a Cloudflare y no a los clústeres.
- **Certificados:** B recibe su certificado de Let's Encrypt cuando empieza a recibir visitantes. Hasta entonces usa uno propio de Traefik, que Cloudflare acepta con el modo SSL **Full** de la zona. Con **Full (strict)** no funcionaría.
- **Qué crea y cómo lo reconoce:** un monitor y un pool por clúster, con los nombres de los dos y el suyo (`stardust_a_b_a`, `stardust_a_b_b`), que no cambian tras un `failover`. Y un balanceador por dominio, con la descripción `stardust`. Los pools que se llamaban solo `stardust-<clúster>` (antes del 8 de diciembre de 2026) se renombran en el siguiente `apply` de B, sin crearse de nuevo.
- **Un balanceador que no es de stardust:** si el dominio ya tiene en Cloudflare un balanceador sin la descripción `stardust`, `apply` se niega y no cambia nada. Para dárselo a stardust, bórralo o ponle esa descripción.
- **Un dominio que se quita de las apps:** el `apply` de B borra su balanceador. Desde entonces el dominio no tiene dirección en Cloudflare.
- **`destroy`:** antes de borrar las máquinas, saca al clúster de los balanceadores. Si el otro clúster sigue desplegado desde esta carpeta, o Cloudflare lo ve responder, cada dominio pasa a ir solo a él. Si no queda ninguno, borra el balanceador, y el dominio se queda sin dirección hasta que lo apuntes a otro sitio. Después borra los pools y monitores que ya no use nadie. `destroy_plan` lo muestra antes, y los dos necesitan las credenciales de Cloudflare del spec.

**Importante**: si A cae, Cloudflare manda los visitantes a B **solo**, pero las bases de B siguen siendo de solo lectura hasta `failover`. Lo que escribe (formularios, compras, colas) falla mientras tanto. Promover sigue siendo decisión de una persona: si A solo estuviera aislado de B, promover sin parar A dejaría dos bases principales con datos distintos. El [monitor](monitor.md) avisa por correo.

| Cuesta | Cuánto |
|---|---|
| Cloudflare Load Balancing | 5 USD al mes, con 2 orígenes; se activa en el panel de Cloudflare |
| Las copias en B | Lo de sus discos, como una base más |
| Las máquinas de B | Las de su spec |

### Lo que necesita en Cloudflare

| Variable | Qué |
|---|---|
| `STARDUST_CLOUDFLARE_TOKEN` | Un token con **Account → Load Balancing: Monitors and Pools: Edit** y **Zone → Load Balancers: Edit** de la zona del dominio |
| `STARDUST_CLOUDFLARE_ACCOUNT` | El id de la cuenta |

Load Balancing tiene que estar activado en la cuenta (Traffic → Load Balancing).

## `failover`

```bash
npm run cli -- failover b.yaml          # muestra lo que haría
npm run cli -- failover b.yaml --yes
```

1. **Si A responde, para sus apps** (y sus escalados automáticos) para que nadie escriba en A. Es el caso de un cambio a propósito, o de una caída parcial.
2. **Promueve** a la vez todas las bases de `standby.databases`. Primero aplican todo lo que ya recibieron y después aceptan escrituras, con las mismas contraseñas.
3. **Arranca las apps** de B, también las que estaban paradas.
4. **Con `traffic`**: todos los dominios van solo a B. Con Cloudflare, A queda **desactivado** en el balanceador; con los testigos, los dominios pasan a apuntar solo a B. Si A vuelve, no recibe visitantes.
5. **Marca cada base promovida** con el clúster del que tomó el control (A) y la hora (`stardust.dev/took-over-from`, `stardust.dev/took-over-at`).
6. Dice qué cambiar en el spec de B (quitar `standby` y poner sus bases en `platform`) y cómo volver a proteger B con A.

Si una promoción falla, no arranca las apps ni mueve a los visitantes. Se puede repetir y sigue con lo que falta.

## Volver a estar protegido: A como suplente de B

Cuando A vuelve a responder, puede quedar como suplente de B en lugar de destruirlo:

1. En `b.yaml`: quitar `standby`, poner sus bases en `platform` y abrir el puerto de cada base a los nodos de A (`inbound`, 30432 para PostgreSQL y 30306 para MySQL). Si falta, el `apply` de A dice exactamente qué poner. `plan` y `apply` de B.
2. En `a.yaml`: quitar esas bases de `platform` y agregar `standby: { of: b.yaml, databases: [...], traffic: ... }`. `plan` y `apply` de A.

El `apply` de A encuentra sus bases de antes del failover, que aceptan escrituras y no pueden seguir a B. Si la base de B tiene la marca de que tomó el control de A, **las borra junto con sus discos** y las copia otra vez desde B. Lo que A haya escrito después del failover se pierde. Solo pasa si A no respondía durante el failover y sus apps volvieron a escribir; el `plan` de A lo avisa antes.

Como eso no se puede deshacer, `apply` solo borra con `--replace-databases` (`replaceDatabases: true` en el MCP). Sin la opción se niega antes de tocar las máquinas, nombra las bases y no cambia nada; con el mismo id de plan y la opción, sigue. Las pruebas de abajo son anteriores a esta opción (2026-12-08): hoy esos `apply` de A la necesitan.

Sin esa marca no borra nada y se detiene. También se detiene si la toma de control de A es más reciente que la de B: así una marca vieja, de un failover anterior en el otro sentido, no puede borrar la base que hoy es la principal.

Otra opción es destruir A y crear un suplente en otra nube con `standby: { of: b.yaml, ... }`. Su `apply` deja a B de principal.

**Probado:** el ciclo completo A → B → A con PostgreSQL desde la línea de comandos (aquí abajo) y con MySQL por el MCP ([más abajo](#mysql-ida-y-vuelta-por-el-mcp)).

### Prueba de la vuelta

En DigitalOcean, el 6 de diciembre de 2026: `rj-a` en nyc3 (principal), `rj-b` en tor1 (suplente) y el testigo `dns-prueba` en sfo3, con PostgreSQL `tienda` de 2 instancias y el DNS del testigo delante.

| Paso | Resultado |
|---|---|
| Crear A, y B como suplente | A en 10 min 18 s. El primer `apply` de B **falló**: buscaba las bases viejas antes de instalar PostgreSQL. Corregido (ahora busca después de instalar cada motor) y probado en el mismo B: réplica en sincronía, certificado copiado y zona en el testigo. |
| 100 filas en A y `failover b.yaml --yes` | 1 min 44 s. B tenía las 100 filas y quedó marcada `took-over-from=rj-a` con la hora; el DNS, solo en B. |
| 50 filas más en B | B con 150; la copia vieja de A, con 100. |
| B como principal y A como suplente (los specs como se describe arriba) | El `apply` de B solo cambió el firewall (el despliegue de sus apps falló una vez: `kubectl apply` no pudo leer de la API el esquema con el que valida, y se repitió a mano; ahora stardust lo repite solo, porque en ese punto aún no envió nada). El `apply` de A tardó 2 min 31 s: borró `tienda` con sus 2 discos, creó la réplica en sincronía con B y volvió a poner el DNS con failover, ahora con B de principal. |
| Comprobar | A con las 150 filas (100 de A y 50 de B) y en recuperación. B espera a A en cada commit (`streaming sync`), y una fila nueva en B llegó a A en menos de 2 s. En DigitalOcean, 4 discos: los 2 nuevos de A y los 2 de B; ninguno suelto. |
| Parar la app de B | El testigo respondió con A en 3 s, y A sirvió HTTPS con certificado válido. Al volver la app de B, el DNS volvió a B. |
| Borrar | A y B, 15 recursos y 2 discos cada uno; el testigo, 6. Sin máquinas, discos, balanceadores, IP ni etiquetas de discos en la cuenta, y los registros de prueba de Cloudflare borrados. |

### Prueba con A sin responder

En DigitalOcean, el 6 de diciembre de 2026: `dn-a` en nyc3 (principal), `dn-b` en tor1 (suplente) y el testigo en sfo3, como en la prueba anterior. Esta vez A se apagó de golpe, sin avisar a nadie: las 3 máquinas, desde la API de DigitalOcean.

| Paso | Resultado |
|---|---|
| Crear A, y B como suplente | A en 7 min 50 s. El primer `apply` de B se detuvo, como debe: el firewall de A no dejaba a los nodos de B llegar al 30432, y dijo qué poner en `inbound`. Con eso en A (solo el firewall), B quedó en sincronía con A. |
| 100 filas en A; apagar las 3 máquinas de A | El testigo dio la IP de B a los 28 s. |
| `failover b.yaml --yes` con A apagado | 2 min 50 s. Dijo «'dn-a' does not answer. If it comes back, its apps will run against its old databases». B tenía las 100 filas, quedó marcada `took-over-from=dn-a`, aceptó 50 filas más y sirvió HTTPS con certificado válido. |
| Encender A | Volvió solo, con su app sirviendo (200) sobre su base vieja, que acepta escrituras: se le escribieron 10 filas. El DNS **siguió en B**, aunque A respondía otra vez. |
| A como suplente de B | El `plan` de A no cambió máquinas. El `apply` tardó 2 min 38 s: borró la base vieja con sus discos y copió las 150 filas de B. Las 10 filas escritas en A después del failover se perdieron, como se avisa. A sigue a B en sincronía (una fila nueva en B llegó a A) y el DNS va a B, con A de respaldo. En DigitalOcean, 4 discos y ninguno suelto. |
| Borrar | A, B, el testigo y los registros de Cloudflare. |

Lo que se cambió: el `plan` de un suplente ahora dice que lo escrito en él después del failover se pierde (antes solo decía que borraba la base).

Sin probar: con `traffic: cloudflare` (A queda desactivado en su balanceador tras el failover, y falta comprobar que `apply` lo vuelve a activar como suplente).

### Prueba entre dos nubes

El 7 de diciembre de 2026: el principal `xc-a` en DigitalOcean (`nyc3`) y el suplente `xc-b` en Vultr (`ewr`), cada uno con 1 nodo de control y 2 de trabajo. PostgreSQL `tienda` de 1 GiB con 2 instancias y 100 filas; sin apps ni `traffic`.

| Paso | Resultado |
|---|---|
| `apply` del principal, con PostgreSQL | 7 min 45 s |
| `apply` del suplente en Vultr, hasta tener los nodos | 5 min 4 s |
| `apply` del suplente, crear la copia | 2 min 40 s; quedó con las 100 filas |
| Escribir una fila en DigitalOcean | En Vultr al momento; Vultr figura como réplica síncrona (`sync`) del principal |
| Escribir en Vultr antes del `failover` | Rechazado: solo lee |
| Apagar los 2 nodos de trabajo del principal y `failover` en Vultr | 142 s; las 101 filas estaban, y aceptó escrituras |
| `destroy` de los dos, con sus discos | Vultr: 27 recursos y 4 discos. DigitalOcean: 14 recursos y 2 discos en 41 s |

Lo que hubo que hacer a mano, y lo que enseñó:

- **Las direcciones de los nodos de Vultr** hay que permitirlas a la llave de sus discos antes de que el suplente pueda crear la copia ([vultr.md](vultr.md)). `apply` las lista; la copia espera hasta entonces.
- **El principal necesita 2 instancias** de la base. Se creó con 1, y stardust no cambia las instancias de una base que ya existe: se subió a 2 en el clúster con `kubectl`.
- **Aplicar el suplente mientras el principal se está creando** falla con un aviso que decía "este clúster" cuando hablaba del principal. Ahora nombra al principal y dice que se espere a su `apply`.
- **`destroy` del principal apagado** dice que se use `restore-state` y después `destroy`, y así funcionó. Un `destroy` cortado a medias dejó la carpeta sin su estado; `restore-state` lo recuperó de la copia en disco.

#### Con apps, visitantes y la vuelta

El mismo día, el caso completo: `xd-a` en DigitalOcean (`nyc3`) y `xd-b` en Vultr (`ewr`), cada uno con un balanceador delante de 2 nodos de trabajo, la app `hello` en `tienda2.stardust-prueba.example.com` sobre PostgreSQL `tienda`, y `traffic: { witness: [testigo.yaml] }` con un testigo en DigitalOcean (`sfo3`).

| Paso | Resultado |
|---|---|
| `apply` del suplente en Vultr: copia, app, certificado copiado y zona al testigo | Todo en un `apply`; el DNS quedó apuntando al principal |
| Apagar los 3 servidores del principal | El DNS del testigo pasó a Vultr a los 26 s |
| Visitar la app en Vultr antes del `failover` | 200 por HTTPS, con el certificado del dominio; escribir en la base, rechazado |
| `failover` en Vultr | 139 s; las 100 filas estaban y aceptó 50 más |
| El dominio por un resolver público (1.1.1.1) | Apunta a Vultr y responde 200 con certificado válido |
| Encender el principal viejo | Su API volvió a los 70 s; el DNS siguió en Vultr |
| La vuelta: `apply` de Vultr como principal y del viejo como suplente suyo | 33 s y 2 min 39 s; borró su base vieja con sus discos y copió las 150 filas; el DNS sigue en Vultr, con DigitalOcean de respaldo |
| `destroy` de los dos y del testigo | DigitalOcean: 15 recursos y 2 discos. Vultr: 33 recursos y 2 discos. Nada quedó en ninguna de las dos nubes ni en Cloudflare |

Lo que enseñó:

- **El balanceador de Vultr no respondía**: el firewall permitía su dirección pública, que no es desde donde llega a los nodos. Corregido ([vultr.md](vultr.md)).
- **Let's Encrypt da 5 certificados por semana para un mismo dominio.** Las pruebas anteriores los habían gastado con `tienda.stardust-prueba…`, y el principal se quedó sin certificado; el suplente lo dijo ("the main cluster has no certificate yet"). Se siguió con otro nombre. En una prueba repetida, cambie de nombre de dominio.
- **El comando `apps` no actualizaba el spec aplicado** que el suplente compara: tras cambiar el dominio con `apps`, el suplente dijo que el principal no servía ese dominio hasta que se hizo un `apply` completo del principal. Arreglado después: `apps` y `platform` dejan su sección en el spec aplicado (probado en un clúster solo: el dominio nuevo quedó en el spec aplicado; no se repitió con un suplente).
- **Aplicar el suplente mientras el principal se aplica** falla al leer su estado. Hay que esperar a que termine.

#### Con MySQL y los avisos del testigo

El mismo día: `xm-a` en DigitalOcean (`nyc3`) con MySQL `ventas`, `xm-b` en Vultr (`ewr`) como su suplente, y los dos con `monitor: { witness: testigo.yaml }`, un testigo en DigitalOcean (`sfo3`) que avisa por ntfy. El clúster de Vultr se desplegó con los usuarios y llaves que crea `vultr_setup` ([tokens.md](tokens.md#que-stardust-cree-los-usuarios-de-vultr)), no con llaves hechas a mano.

| Paso | Resultado |
|---|---|
| Crear el testigo | 2 min 34 s |
| `apply` del principal con MySQL, y abrir su puerto 30306 a los 3 nodos de Vultr (`inbound`) | 4 min 18 s y 41 s |
| `apply` del suplente: MySQL `ventas` como copia en sincronía | La copia quedó con las 10 filas. Antes se detuvo 5 minutos con el disco en `Pending`: ver abajo |
| `monitor` en los dos | 4 s cada uno |
| Apagar el MySQL del suplente | Aviso "xm-b: sin sincronía" a los 17 s: `MySQL ventas: no recibe de xm-a/ventas` |
| Encenderlo de nuevo | "xm-b: resuelto" a los 54 s |
| Apagar los 3 servidores del principal | "xm-b: sin sincronía" a los 45 s; "xm-a: no responde" a los 2 min 46 s |
| `failover` en Vultr | 113 s; las 10 filas estaban y aceptó otra. Un minuto después, "xm-b: resuelto" |
| `destroy` del suplente con su disco | 27 recursos y 1 disco, tras el arreglo de abajo |
| `destroy` del principal apagado | Se negó: no puede leer el estado de un clúster que no responde. Con `restore-state` antes, sí |

Lo que enseñó:

- **`apply` decía que Vultr ya permitía todos los nodos, y no permitía ninguno.** En un clúster nuevo, las máquinas existen antes de que los nodos se registren; `apply` no leyó ninguno y lo dio por hecho. El disco de MySQL quedó en `Pending` con `Unauthorized IP address`. Ahora `apply` espera a los nodos del spec (hasta 3 minutos) y, si faltan, lo avisa y dice que se llame a `vultr_setup_plan`.
- **`destroy` no podía listar los discos** con la llave que creó `vultr_setup`: su usuario solo permitía los nodos, y `destroy` llama a Vultr desde la computadora. Ahora ese usuario permite también las direcciones de `adminCidrs`.
- **El principal no avisó** de que se quedó sin réplica durante los 23 s que el MySQL del suplente estuvo apagado: su revisión de cada minuto no cayó en ese intervalo. Avisó el suplente.
- **Un principal apagado no se puede destruir sin `restore-state`**: `destroy` lo dice.

Repetido después con dos clústeres nuevos (`xn-a` y `xn-b`), ya con los arreglos, para lo que la primera vez no se llegó a comprobar:

| Paso | Resultado |
|---|---|
| `vultr-setup --yes` antes del primer `apply` | El usuario de discos nació permitiendo las direcciones de `adminCidrs` |
| Primer `apply` en Vultr | Permitió solo las 3 direcciones de los nodos (`Access Control of stardust-xn-b-disks: +…`); el disco de MySQL quedó `Bound` sin ningún paso a mano |
| Escribir en la copia de Vultr | Rechazada 5 veces de 5 (`mysql` terminó con error; su texto no quedó anotado) y la copia siguió con sus 5 filas; `read_only` y `super_read_only` en 1 |
| Apagar la copia y escribir en el principal | El primer commit tardó 6,1 s (la espera a la réplica) y el siguiente menos de 1 s: el principal no se detiene |
| Encender la copia | A los 18 s tenía las mismas 8 filas y el principal volvía a contar una réplica semisíncrona |
| Destruir el suplente y crearlo de nuevo con el mismo nombre | El `apply` permitió las 3 direcciones nuevas y quitó las 3 de los nodos anteriores |
| `destroy` del suplente y del principal | A la primera: 27 recursos y 1 disco en Vultr, 14 y 1 en DigitalOcean |

Los tiempos de commit incluyen la llamada por `kubectl exec` (2,4 s con la réplica conectada), así que solo sirven para comparar entre sí.

Sin probar entre dos nubes: `traffic: cloudflare`.

#### En Google Cloud, con el DNS de un testigo

El 8 de diciembre de 2026: el principal `gsa` en Google Cloud (`us-central1`) y el suplente `gsb` en Google Cloud (`us-east1`), cada uno con 1 nodo de control y 2 de trabajo detrás de un balanceador, la app `hello` en `tienda-g.stardust-prueba.example.com` sobre PostgreSQL `tienda` (2 instancias de 10 GiB, copias en R2), y `traffic: { witness: [testigo.yaml] }` con un testigo en DigitalOcean (`sfo3`). Las cuentas de servicio y sus claves las hizo `gcp_setup` ([google-cloud.md](google-cloud.md#gcp_setup-preparar-el-proyecto-sin-pasos-a-mano)).

| Paso | Resultado |
|---|---|
| `apply` del principal | Máquinas, volúmenes y PostgreSQL en 7 min 51 s; las apps fallaron por un corte de red de este computador al bajar cert-manager y `apps` las desplegó en 49 s |
| `apply` del suplente, primera vez | Máquinas en 3 min 29 s; se detuvo porque le faltaban las claves de las copias, que `requirements` no pedía y `credentials` no dejaba guardar (arreglado, abajo) |
| Abrir el puerto 30432 del principal con `rollout` | 27 s, sin tocar nodos. **Soltó los discos de PostgreSQL del principal** (abajo) |
| `apply` del suplente, con el principal reparado | 59 s: copia en sincronía (`sync` en el principal), app, certificado copiado y zona en el testigo |
| Apagar las 3 máquinas del principal (`instances stop`) | El DNS del testigo pasó al suplente a los 26 s |
| El suplente antes del `failover` | 200 por HTTPS con el certificado del dominio; escribir, rechazado |
| `failover` | 136 s; las 150 filas estaban y aceptó 50 más |
| El dominio por un resolver público (1.1.1.1) | Apunta al suplente y responde 200 con certificado válido |
| `destroy` de los dos y del testigo | 3 min 6 s y 3 min 19 s, a la vez, con sus discos; el testigo en 39 s. Nada quedó en Google, DigitalOcean ni Cloudflare |

Lo que encontró:

- **OpenTofu soltaba los discos de las máquinas de Google.** El controlador de discos los conecta, OpenTofu no los conoce y, en cualquier `apply`, `rollout` o cambio del autoscaler, los quitaba de la máquina. Kubernetes seguía creyéndolos conectados y PostgreSQL daba `Input/output error`. Arreglado (agente 0.1.20): las máquinas de Google ignoran los discos conectados; el plan del principal, con los discos puestos, ya no cambia las máquinas. Para recuperar una base así basta con borrar sus pods: el controlador vuelve a conectar los discos; volvió con sus 100 filas.
- **Un suplente necesita las claves de copias del principal**, `STARDUST_BACKUP_*` con los mismos valores: hace la copia desde ellas. `requirements` no las pedía si el suplente no tenía bases propias, y `credentials` se negaba a guardarlas. Arreglado: las pide, con la nota de que son las del principal, y no ofrece `cloudflare_setup` ni `spaces_setup`, que crearían otro bucket.
- Como en las otras nubes, el principal necesita el `inbound` que dice el suplente, y el `apply` del suplente se repite después.

## Límites

- Los dos clústeres se despliegan desde la misma carpeta, porque `apply` de B usa el estado de A para llegar a él.
- Solo los dominios de las apps de B pasan por el balanceador, y A debe servir los mismos.
- Con Cloudflare, el pool de A queda desactivado tras un `failover`: no recibe visitantes aunque A vuelva. No hay que borrarlo: cuando A pasa a ser el suplente, su `apply` lo vuelve a activar, y si A se destruye, `destroy` lo borra.
- Con `standby` (no con `pair`), el principal no sabe que tiene Cloudflare delante. Si se rehace su balanceador y cambia su dirección, hay que repetir el `apply` del suplente para que Cloudflare la conozca; con `pair`, el `apply` del principal la pone al día solo. Y al borrar los dos, conviene destruir el suplente el último: el `destroy` del principal no toca Cloudflare.
- `destroy` necesita a los dos clústeres en la misma carpeta para saber si el otro sigue desplegado. Si no lo está, se fija en si Cloudflare lo ve responder.

## Desde Claude Code

El skill `stardust-deploy` lo hace con las herramientas MCP `failover_plan` (qué pasaría, con un identificador) y `failover` (lo hace con ese identificador, tras un sí explícito). No se deshace. Para crear el suplente, `plan` recibe el archivo del spec (`specFile`), no su texto: `apply` lee el spec de A desde esa carpeta.

### Probado por el MCP

El 6 de diciembre de 2026 en DigitalOcean, todo con las herramientas MCP, como lo usa el agente: A `mcpfo-a` en nyc3 y B `mcpfo-b` en tor1 (1 control plane y 2 nodos pequeños cada uno), PostgreSQL `tienda` de 2 instancias y una app en segundo plano.

| Paso | Resultado |
|---|---|
| `plan` y `apply` de A | 9 min 23 s. |
| `apply` de B, con el spec como texto | Creó las máquinas, pero no la copia: no sabía en qué carpeta estaba el spec de A. **Corregido**: `plan` acepta `specFile`. |
| `apply` de B con `specFile` | Dijo qué `inbound` poner en A, sin cambiar nada. |
| `rollout_plan` y `rollout_run` de A | El puerto quedó abierto en 25 s. |
| `apply` de B otra vez | La copia, en sincronía (`sync`), con las 100 filas, y la app en segundo plano parada. |
| `failover` con un id equivocado | Se negó. |
| `failover_plan` y `failover` | 73 s: paró la app de A, promovió `tienda` (las 175 filas, y acepta escrituras) y arrancó la app en B. |
| B como principal: sin `standby` y con `tienda` en `platform` | `plan` sin cambios; `apply` dejó la base como estaba (`already there`), con sus filas. |
| `destroy_plan` y `destroy` de los dos | Destruidos con sus discos; no quedó nada en DigitalOcean. |

### MySQL, ida y vuelta, por el MCP

El 6 de diciembre de 2026 en DigitalOcean: A `mcpmy-a` en nyc3 y B `mcpmy-b` en tor1 (1 control plane y 1 nodo pequeños cada uno), MySQL `tienda` de 10 GiB y una app en segundo plano.

| Paso | Resultado |
|---|---|
| `plan` y `apply` de A | 6 min 42 s. |
| `apply` de B | Pidió el `inbound` 30306 en A; con `rollout_plan` y `rollout_run` de A (25 s) y otro `apply`, la copia siguió a A en modo semisíncrono, de solo lectura, con las 130 filas, y las nuevas llegaron. |
| `failover_plan` y `failover` a B | 18 s: paró la app de A, B aceptó escrituras con las 145 filas y arrancó su app. |
| B como principal, con `inbound` para A | `apply` dejó la base como estaba. |
| A como suplente de B | `apply` borró la base de A de antes del failover, con su disco, y la copió de B: las 150 filas, también las escritas en B después del failover. |
| `failover` de vuelta a A | 19 s, sin perder filas (153). |
| `destroy` de los dos | Destruidos con sus discos. |

Lo que encontró: el paso de `platform` de A decía que conservaba `tienda` y que se borrara a mano, justo antes de que el paso del suplente la reemplazara. Ya no lo dice para las bases de la sección `standby`.
