# Convex: un backend reactivo autoalojado dentro del clúster

> **Todavía no probado en una nube real.** El código, el spec y las pruebas unitarias están; lo que falta confirmar en un despliegue real está en "Lo que falta por probar" al final. Tómalo como una primera versión.

[Convex](https://www.convex.dev/) es un backend reactivo: base de datos, funciones de servidor y suscripciones en tiempo real en una sola pieza. stardust corre el Convex **autoalojado** de código abierto (las imágenes `convex-backend` y `convex-dashboard`) dentro del clúster, guardando sus datos en una **base de datos PostgreSQL del mismo platform**, así que las copias, la réplica en un clúster en espera y el failover que [PostgreSQL](postgresql.md) ya tiene cubren también los datos de Convex. Sin cuenta de Convex Cloud, sin lock-in.

```yaml
platform:
  storage: true                 # el disco propio del backend
  postgres:
    - { name: convexdb, instances: 2 }   # dedica una base PostgreSQL a Convex
  convex:
    - name: back
      postgres: convexdb        # dónde guarda Convex sus datos
      memory: 1Gi               # memoria del backend; storage: GiB de su disco, 10 por defecto
      cloudDomain: api.example.com     # opcional: publica la API por HTTPS (puerto 3210)
      siteDomain: hooks.example.com    # opcional: publica las HTTP actions (puerto 3211)

apps:
  - name: web
    image: ghcr.io/tu-usuario/app
    port: 80
    convex: back                # recibe CONVEX_URL y el admin key
```

Agrégalo a un clúster ya desplegado con `platform --yes` (o `platform_plan` y `platform_apply` desde el agente). Crearlo tarda unos minutos.

## Qué recibe una app

Cada app con `convex:` recibe estas variables, junto con sus demás secretos:

| Variable | Qué es |
|---|---|
| `CONVEX_URL` | El origen de la API al que se conecta un cliente (el `cloudDomain` público cuando está publicado, el servicio interno del clúster si no). Tu build de frontend puede esperarlo con otro nombre, como `VITE_CONVEX_URL` o `NEXT_PUBLIC_CONVEX_URL`: cópialo ahí. |
| `CONVEX_SELF_HOSTED_URL` | El mismo origen, como lo espera `npx convex deploy` para subir funciones. |
| `CONVEX_SELF_HOSTED_ADMIN_KEY` | El admin key, generado por stardust y guardado en el clúster. |
| `CONVEX_SITE_URL` | El origen de las HTTP actions. |

## Publicarlo, o no

- **Con `cloudDomain` y `siteDomain`** el backend se publica por HTTPS en esos dos nombres de host (la API en 3210, las HTTP actions en 3211), porque los clientes del navegador se conectan a Convex directo. Deben ser **dos nombres de host distintos**, y apuntas ambos al balanceador de carga del clúster (un registro `A` cada uno) para que Let's Encrypt emita el certificado. Pasa `--email` a `platform` (o `email` a `platform_apply`) la primera vez, para el certificado.
- **Sin ellos** el backend solo se alcanza dentro del clúster, para otras apps del clúster (servidor a servidor). Puedes agregar los dominios después y correr `platform` otra vez.

## El dashboard

El dashboard de Convex (su UI web de administración) siempre corre junto al backend, alcanzable **solo dentro del clúster**. Ábrelo por un túnel:

```sh
kubectl -n databases port-forward svc/back-dashboard 6791:6791
# luego abre http://127.0.0.1:6791 y pega el admin key
```

Lee el admin key y la URL (para el dashboard, o para CI):

```sh
kubectl -n databases get secret back-convex -o jsonpath='{.data.adminKey}' | base64 -d
kubectl -n databases get secret back-convex -o jsonpath='{.data.url}' | base64 -d
```

## Desplegar tus funciones (CI)

`npx convex deploy` sube tus funciones de Convex al backend. Desde CI, pon `CONVEX_SELF_HOSTED_URL` con la URL de la API y `CONVEX_SELF_HOSTED_ADMIN_KEY` con el admin key (ambos se leen con los comandos de arriba), y corre `npx convex deploy`. Mira la [guía de autoalojamiento de Convex](https://github.com/get-convex/convex-backend/blob/main/self-hosted/README.md).

## Cómo funciona

- **Un backend de un solo nodo.** El Convex autoalojado no es de alta disponibilidad: corre como una réplica. Si su nodo se apaga vuelve en otro nodo con su disco (como [Redis](redis.md#cómo-es) y [MySQL](mysql.md)), y entretanto no se alcanza. Sus clientes deben reintentar.
- **Datos en PostgreSQL.** Convex guarda sus datos en una base que posee dentro del PostgreSQL que nombras (la base se crea como el superusuario de PostgreSQL, propiedad del usuario de app con el que Convex se conecta). Así, las copias continuas, la réplica síncrona en un clúster en espera y `failover` cubren los datos de Convex. Dedica ese PostgreSQL a un solo Convex.
- **Archivos en su propio disco.** Los archivos subidos y algo de estado local viven en el disco del backend (`storage`), que **no** se replica a un clúster en espera. Para archivos que deban sobrevivir la pérdida de un clúster, apunta Convex a almacenamiento compatible con S3 (aún no conectado por el spec; mira abajo).
- **No llama a casa.** El backend corre con `DISABLE_BEACON`.

## Cambiar la memoria

Cambia `memory` en el spec y corre `platform --yes` (o `platform_plan`/`platform_apply`). El backend reinicia unos segundos con la nueva memoria, el mismo instance secret, admin key, disco y base de datos. Publicar o dejar de publicar (agregar o quitar los dominios) también surte efecto en el siguiente `platform`. El disco (`storage`) no cambia una vez creado.

## Lo que falta por probar

Esta función no se ha corrido en una nube real. Confírmalo antes de depender de ella:

- **La conexión a PostgreSQL.** Convex se conecta a CloudNativePG con una cadena de conexión armada del secreto de la base. Si el handshake TLS y los permisos son correctos, y si hace falta `DO_NOT_REQUIRE_SSL`, está sin confirmar.
- **El admin key.** stardust lo lee corriendo `./generate_admin_key.sh` en el pod del backend. La ruta del script dentro de la imagen, y que el key sea estable entre reinicios, están sin confirmar.
- **Publicar.** El ingress de dos hosts (API y HTTP actions en un certificado), el tráfico WebSocket por Traefik, e instalar el ingress desde la fase del platform.
- **Standby y failover.** Que Convex vuelva contra la base replicada tras un `failover`, y qué se pierde de los archivos del disco local.
- **Almacenamiento S3.** El backend acepta variables `AWS_*`/`S3_*` para los archivos; stardust todavía no las conecta por el spec.

Mira [TODO.md](../../TODO.md) para los pendientes.
