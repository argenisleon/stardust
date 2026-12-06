# Clúster suplente en otra nube

> **Sin probar en clústeres todavía.** Las piezas que usa sí están probadas en DigitalOcean: la réplica síncrona de [PostgreSQL](postgresql.md#réplica-síncrona-en-otro-clúster) y de [MySQL](mysql.md#réplica-en-otro-clúster), y el [monitor](monitor.md).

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
  databases: [tienda]      # de la platform de A: PostgreSQL o MySQL, según A
  traffic: cloudflare      # opcional: Cloudflare delante de los dos,
                           # o { witness: [testigo.yaml, testigo2.yaml] }: el DNS de los testigos
apps:                      # las mismas que A, con los mismos dominios
  - { name: web, image: ghcr.io/acme/tienda:main, port: 8080, domain: tienda.ejemplo.com, healthcheck: /up, database: tienda }
  - { name: cola, image: ghcr.io/acme/tienda:main, command: [php, artisan, queue:work], database: tienda }
```

A necesita en su spec el puerto de cada base (`inbound`) abierto a los nodos de B. Si falta, `apply` de B dice qué poner.

## Qué hace `apply` de B

En este orden, después de las máquinas y la platform:

1. **Bases**:
   - Crea la copia en sincronía de cada base que falte, como `postgres-replica --sync` y `mysql-replica`, con el tamaño y las instancias que tiene en A.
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
5. Dice qué cambiar en el spec de B: quitar `standby` y poner sus bases en `platform`.

Si una promoción falla, no arranca las apps ni mueve a los visitantes. Se puede repetir y sigue con lo que falta.

Para volver a estar protegido, se crea otro clúster con `standby: { of: b.yaml, ... }`. Su `apply` deja el balanceador con B de principal.

## Límites

- Los dos clústeres se despliegan desde la misma carpeta, porque `apply` de B usa el estado de A para llegar a él.
- Solo los dominios de las apps de B pasan por el balanceador, y A debe servir los mismos.
- El balanceador de A que queda desactivado tras un `failover` se borra a mano en Cloudflare.

## Desde Claude Code

El skill `stardust-deploy` lo hace con las herramientas MCP `failover_plan` (qué pasaría, con un identificador) y `failover` (lo hace con ese identificador, tras un sí explícito). No se deshace. Por el MCP solo se probó que las herramientas se negaran sin un plan; el failover en sí se probó desde la línea de comandos (arriba), y ambas usan el mismo código (`src/operations.ts`).
