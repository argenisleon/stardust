# Ambientes: prueba y producción

> **Probado el 7 de diciembre de 2026** en DigitalOcean: producción creada a partir de prueba con el agente, los dos desplegados, y una versión promovida con un pull request; ver "Probado" al final.

Un ambiente es un clúster propio, con su spec. Prueba y producción son dos specs con nombres distintos, cada uno en su carpeta del mismo repositorio de despliegue:

```
.infisical.json            # un solo enlace: el proyecto de Infisical con los tokens de stardust
test/
  stardust.yaml            # name: shop-test   credentials: { infisical: staging }
  secrets/web.env          # variables secretas de las apps de prueba, cifradas
prod/
  stardust.yaml            # name: shop-prod   credentials: { infisical: prod }
  secrets/web.env          # las de producción
.github/workflows/
  stardust-shop-test.yml   # un workflow de despliegue por ambiente
  stardust-shop-prod.yml
```

Todo lo de un clúster cuelga de su nombre, así que dos ambientes no chocan: su estado (`.stardust/<nombre>`), sus credenciales guardadas (`~/.stardust/credentials/<nombre>.enc`), su acceso para GitHub (`STARDUST_ACCESS_<NOMBRE>`), su workflow y la carpeta de sus copias de bases de datos en el bucket (`postgres/<nombre>`, `mysql/<nombre>`).

## Crear un ambiente a partir de otro

Con el agente, la herramienta `environment_new`; a mano:

```bash
stardust env-new test/stardust.yaml --name shop-prod --folder prod \
  --infisical-env prod --domain web=shop.example.com
```

Escribe `prod/stardust.yaml` como copia del de prueba, con sus comentarios, y cambia solo lo que no puede ser igual:

| Qué | Cómo queda |
|---|---|
| `name` | El nuevo |
| `credentials.infisical` | El ambiente de Infisical de sus tokens, con `--infisical-env` |
| `domain` o `domains` de cada app | Los que se den con `--domain <app>=<dominio>`: uno queda como `domain`; varios (`--domain web=tienda.com,www.tienda.com`, o `--domain` repetido para la misma app) quedan como `domains`. No tienen que ser tantos como en el original: una prueba puede tener uno donde producción tiene once, pero ninguno puede ser del original |
| `infisical.environment` de cada app | El mismo de `--infisical-env`, en el proyecto de la app |
| `standby` | Se quita: el ambiente nuevo no es la copia de otro clúster |
| `pair` | Se quita: el ambiente nuevo tiene sus propias bases, sin pareja |
| Rutas a un testigo (`monitor`, `telemetry`) | Se reescriben para llegar al mismo archivo desde la carpeta nueva |

No crea nada en ningún proveedor ni cuesta dinero. **Se niega** si los dos ambientes compartirían algo: el nombre, la carpeta, un dominio o el ambiente de Infisical de los tokens.

Al terminar dice lo que queda por decidir:

1. **Tamaños.** Copia los de prueba (nodos, réplicas, discos). Cambie en el archivo lo que producción necesite y mire el costo con `cost`.
2. **Variables secretas.** Los archivos de `secrets` no se copian: producción tiene sus propias llaves. Con el agente, `app_secrets_edit` con `like` (el spec de prueba) abre la página con un campo por cada variable que prueba tiene y producción no; solo hay que escribir los valores.
3. **Imágenes.** Ver "Promover una versión".
4. **Bases de datos.** Empiezan vacías. Para traer datos, restaure una copia de otro clúster (`database_restore_plan` con `fromCluster`; ver [postgresql.md](postgresql.md) y [mysql.md](mysql.md)).
5. **Credenciales.** `requirements`, `credentials` y `check` con el spec nuevo. **Use tokens hechos para ese ambiente.**
6. `plan` y `apply`, como cualquier clúster nuevo, y `deploy_workflow` si el equipo despliega desde GitHub ([ci.md](ci.md)).

## Comparar dos ambientes

```bash
stardust env-diff test/stardust.yaml prod/stardust.yaml
```

Con el agente, `environment_diff`. Solo lee. Dice:

- **Cada valor del spec que no es igual**: tamaños, número de nodos, imágenes, dominios, variables de `env`.
- **Qué variables secretas tiene uno y le faltan al otro**, por app. Solo nombres, nunca valores; lee los archivos cifrados sin su contraseña, y las de Infisical si hay sesión.
- **Lo que comparten y cada uno debería tener propio**: un dominio, el ambiente de Infisical de los tokens, las mismas variables de una app, o una etiqueta de imagen que se mueve.

Úselo después de crear un ambiente, antes de promover una versión y cuando algo funciona en prueba y no en producción.

## Tokens: cada ambiente los suyos

`credentials.infisical` dice en qué ambiente del proyecto de Infisical enlazado están los tokens de ese clúster ([tokens.md](tokens.md)). stardust lee ese y ningún otro; si después trabaja con otro spec, quita primero lo que tomó del anterior. Lo mismo con las credenciales guardadas en el ordenador: las de un clúster nunca se usan en otro que no guardó las suyas, que las pide.

Sin `credentials.infisical`, vale `STARDUST_INFISICAL_ENV` y, si no está, `prod`, como antes.

**Límite que no depende de stardust:** un token de DigitalOcean vale para toda la cuenta (o equipo), no para un clúster. Con el token de prueba se pueden borrar los servidores de producción si están en la misma cuenta. Para aislarlos de verdad, producción va en otro equipo de DigitalOcean (u otro proyecto de Hetzner, que sí limita por proyecto).

## Promover una versión

El clúster despliega cada versión nueva que llega a la etiqueta que nombra la app. El workflow de la app (`apps_workflow`) sube dos etiquetas por cada push: la de la rama, que se mueve (`:main`), y la del commit, que no se mueve nunca.

- **Prueba** nombra la etiqueta de la rama: cada push se despliega solo.
- **Producción** nombra la etiqueta del commit que ya se probó: `image: ghcr.io/acme/web:<commit>`.

Promover es cambiar esa etiqueta en `prod/stardust.yaml`. Con el workflow de despliegue es un pull request: GitHub comenta el plan, y alguien con permiso lo aplica. Volver atrás es poner la etiqueta anterior.

### Una rama por ambiente

Si prefiere que cada rama del repositorio de la app llegue sola a su ambiente (`develop` a prueba, `main` a producción), cada spec nombra una etiqueta distinta y cada rama tiene su workflow:

| Ambiente | En su spec | Workflow de la app |
|---|---|---|
| Prueba | `image: ghcr.io/acme/web:develop` | `apps-workflow test/stardust.yaml --name web --branch develop` |
| Producción | `image: ghcr.io/acme/web:main` | `apps-workflow prod/stardust.yaml --name web --branch main` |

Con el agente, `apps_workflow` una vez por ambiente, con su spec y su rama. Salen dos archivos, `build-web-develop.yml` y `build-web.yml`, que conviven en el repositorio de la app. GitHub ejecuta cada workflow desde la rama que recibe el push, así que cada archivo debe estar en la rama que construye; lo más simple es tener los dos en ambas.

Así, promover es hacer merge de `develop` a `main`: producción despliega sola lo que llega a `main`. Es más cómodo y tiene menos control: no hay un plan que revisar, y la imagen de producción se construye de nuevo en vez de ser la misma que se probó. Para exigir revisión, proteja la rama `main` en GitHub (pull request obligatorio y revisores).

La rama del **repositorio de despliegue** (el de los specs) es otra cosa: `deploy_workflow` tiene también `branch`, la rama cuyos cambios del spec se planifican y aplican. Con una carpeta por ambiente basta una sola rama, `main`.

Si los dos ambientes nombran la misma etiqueta que se mueve, cada push llega a los dos a la vez; `env-new` y `env-diff` lo avisan.

## Siempre desde la misma carpeta

stardust guarda el estado local de cada clúster en `.stardust/<nombre>` de la carpeta **desde donde se ejecuta**, no la del spec. Ejecútelo siempre desde la raíz del repositorio (`stardust plan prod/stardust.yaml`), que es también desde donde corre el agente. En un ordenador que no tiene esa carpeta, el acceso al clúster se toma de Infisical si se guardó con `deploy_workflow`.

## Probado

El 7 de diciembre de 2026, sin crear servidores:

| Paso | Resultado |
|---|---|
| `env-new` de un spec de ejemplo, y `validate` del resultado | Spec válido, con el nombre nuevo y lo demás igual |
| `env-diff` tras cambiar el número de nodos | Una línea, con el valor de cada ambiente |
| `requirements` de dos specs con `credentials.infisical` distinto (`staging` y `prod`), contra Infisical Cloud | Cada uno tomó solo lo de su ambiente |
| Un mismo proceso, como el servidor MCP, alternando entre los dos specs | En cada cambio tuvo el token de su ambiente; lo que solo estaba en `prod` no quedó para `staging` |

### Un segundo ambiente de verdad

El mismo día, en DigitalOcean (`nyc3`), con el repositorio privado `stardust-deploy-test`, todo por las herramientas MCP: `shop-test` y `shop-prod` (1 nodo de control, 1 `web` con balanceador), la app `hello` en un dominio por ambiente, y los tokens de cada uno en su ambiente de Infisical (`staging` y `prod`).

| Paso | Resultado |
|---|---|
| `environment_new` desde `test/stardust.yaml` | Escribió `prod/stardust.yaml` con su nombre, su dominio y `credentials.infisical: prod`, y dijo lo que faltaba: variables, imagen y credenciales |
| `app_secrets_edit` con `like`, en un navegador | La página mostró un campo por cada variable que prueba tiene y producción no (`API_KEY`, `GREETING`). **Guardar falló**: ver abajo. Arreglado, guardó `prod/secrets/hello.env` |
| `environment_diff` | Las 3 diferencias del spec (dominio, imagen, ambiente de Infisical), "los mismos 2 nombres" de variables y nada compartido |
| `plan` y `apply` de los dos, a la vez | 13 recursos cada uno; prueba en 4 min 11 s y producción en 5 min 42 s. Cada uno tomó los tokens de su ambiente de Infisical |
| Las dos apps por HTTPS | 200 con certificado válido en cada dominio; prueba en la versión 2 (`:latest`) y producción en la 1 (etiqueta de un commit) |
| `deploy_workflow` de cada uno | Dos archivos, `stardust-shop-test.yml` y `stardust-shop-prod.yml`; cada acceso guardado en su ambiente de Infisical |
| Subir los dos workflows a `main` | Corrieron los dos, cada uno desde su carpeta y con su ambiente de Infisical, con el enlace `.infisical.json` en la raíz; sin cambios |
| Pull request que cambia la etiqueta de `hello` en `prod/stardust.yaml` | Solo corrió el workflow de producción; comentó el plan (sin cambios de máquinas) y el costo |
| Merge y *Run workflow* con el id de la ejecución de `main` | 136 s; producción pasó de la versión 1 a la 2. Prueba no se tocó (el mismo pod) |
| Segundo pull request, con el workflow regenerado | El comentario dice qué cambia en la app: la etiqueta nueva y `image changes: it runs …` con la que corre |
| `destroy` de los dos | 13 recursos cada uno; después se borraron los registros DNS de prueba y los tokens del proyecto de prueba de Infisical |

Lo que encontró, ya arreglado:

- **Las páginas locales no guardaban desde Chromium** (la de `credentials` y la de `app_secrets_edit`): al pulsar *Save* salía la página de error del navegador y no se guardaba nada. La página pedía no enviar el *referrer*, y con eso el navegador manda `Origin: null` con el formulario, que la página rechaza por venir de otro sitio. Ahora envía su propio origen.
- **El comentario del pull request no decía qué cambiaba en las apps**: al promover una versión solo se leía "apply then deploys the apps". Ahora el workflow añade lo que haría `apps`, y esa vista nombra la imagen que corre cuando el spec nombra otra. Los workflows ya generados hay que regenerarlos con `deploy_workflow`.

Los dos ambientes usaron el mismo token de DigitalOcean, guardado dos veces: no había otro. La separación probada es la de dónde lee stardust cada token, no la de permisos.

### Una rama por ambiente, probado

El mismo día, con el repositorio privado `stardust-branches-test` (la app de ejemplo, ramas `develop` y `main`) y dos clústeres en DigitalOcean (`nyc3`): `br-test` con `image: …:develop` y `br-prod` con `image: …:main`.

| Paso | Resultado |
|---|---|
| `apps-workflow` de cada spec, con `--branch develop` y `--branch main` | Dos archivos, `build-web-develop.yml` y `build-web.yml`, los dos en las dos ramas |
| Primer push de cada rama | Cada rama ejecutó solo su workflow y subió su etiqueta (`:develop`, `:main`) y la del commit |
| `apply` de los dos clústeres | Los dos con la versión 1, cada uno de su etiqueta |
| Push de la versión 2 a `develop` | Prueba pasó a la versión 2 a los 79 s; producción siguió en la 1 |
| Pull request de `develop` a `main`, y merge | Producción pasó a la versión 2 a los 87 s del merge |

Las apps no tenían dominio; la versión se leyó del registro del pod.

**Sin probar todavía:** la página con `like` usada por una persona (la llenó el agente en un navegador, con valores de prueba); `--environment` con revisores; la rama `main` protegida con revisores obligatorios.
