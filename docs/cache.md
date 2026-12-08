# Cache

> **[Probado en DigitalOcean](#prueba) el 7 de diciembre de 2026:** el mismo clúster que tardó 16 min 31 s sin cache se levantó en **7 min 45 s** con ella. Las máquinas pasaron de 8 min 11 s a 2 min 36 s. Solo DigitalOcean por ahora, y solo la imagen de Talos.

La cache guarda en la cuenta del proveedor lo que un despliegue tiene que descargar, y lo deja ahí mientras exista la infraestructura. Así, crear un clúster de nuevo no vuelve a descargarlo, ni depende de que el origen responda en ese momento.

Hoy guarda **la imagen de Talos** de la que arrancan las máquinas. Sin cache, cada clúster sube la suya a la cuenta, y eso tarda entre 2 y 5 minutos de cada primer `apply`. Con cache se sube una vez y todos los clústeres que la nombran arrancan de ella.

Lo que viene después está en [TODO.md](../TODO.md): un registro espejo para las imágenes de contenedores, en una máquina propia de la cache.

## Cómo se usa

La cache tiene su propio archivo, como el testigo, porque varios clústeres apuntan a ella:

```yaml
# cache.yaml
cache:
  name: cache
  provider: digitalocean
  regions: [nyc3]            # dónde se guarda la imagen: las regiones de sus clústeres
  # talosVersions: [v1.14.7] # una imagen por versión; por omisión, la que stardust instala
```

```bash
bun run cli -- requirements cache.yaml              # el token que necesita
bun run cli -- cache cache.yaml                     # plan y costo
bun run cli -- cache cache.yaml --plan-id <id>      # la crea (unos minutos, una vez)
```

Y en el spec de cada clúster, una línea con la ruta desde su carpeta:

```yaml
name: tienda
cache: cache.yaml
provider: digitalocean
region: nyc3
```

`plan` dice entonces que las máquinas arrancan de la imagen de la cache, y ya no lista `digitalocean_custom_image.talos` entre lo que crea. Si la cache no guarda la versión de Talos del clúster o su región, `plan` se detiene y dice qué agregar.

Por el MCP: `cache_plan` y `cache_apply`; `requirements`, `credentials` y `check` aceptan el spec de la cache.

## Reglas

- **Una cache por cuenta.** La imagen se llama `stardust-talos-<versión>`, sin el nombre de la cache, para que un clúster la encuentre sabiendo solo su versión. Dos caches con la misma versión en la misma cuenta dejan dos imágenes con el mismo nombre, y `plan` falla.
- **`destroy` de un clúster no la toca.** La imagen es de la cache, no del clúster.
- **El token de la cache es aparte.** Es el único que crea y borra imágenes; con `cache`, los tokens del clúster solo necesitan `image: read` ([tokens.md](tokens.md#digitalocean_token-de-una-cache)).
- **Todavía no con autoescalado.** El agente que añade nodos dentro del clúster no lee la línea `cache` hasta su próxima imagen; `plan` rechaza un spec con `cache` y grupos con `autoscale`.
- **Cambiar de versión de Talos:** primero se agrega la versión nueva a `talosVersions` y se aplica la cache; después se cambia en los clústeres. La versión vieja se quita de la cache cuando ningún clúster la usa.

## Costo

DigitalOcean cobra por guardar la imagen según su tamaño. La de Talos ocupó 0.23 GiB en la prueba: alrededor de 0.02 USD al mes por imagen, con el precio de 0.06 USD por GiB que stardust usa para la estimación (no verificado contra la factura).

## Borrarla

```bash
bun run cli -- cache cache.yaml --remove         # dice qué pasa y qué clústeres la usan
bun run cli -- cache cache.yaml --remove --yes
```

Por el MCP: `cache_remove_plan` y `cache_remove`.

Las máquinas que ya corren siguen igual: no vuelven a leer la imagen. Pero un clúster que nombra la cache no puede crear máquinas sin ella (un `rollout`, un `apply` nuevo). Antes de borrarla, quite la línea `cache` de esos specs. El aviso nombra los clústeres desplegados desde esa carpeta que la usan; los desplegados desde otra computadora no los ve.

## Prueba

El 7 de diciembre de 2026, en `nyc3`, con el mismo spec de la [prueba de los pasos de `apply`](plataforma.md#probado-en-digitalocean-el-7-de-diciembre-de-2026): 1 nodo de control y 2 de trabajo, un balanceador, MySQL, PostgreSQL de 2 instancias, Redis y 2 apps.

| | Sin cache | Con cache |
|---|---|---|
| `apply` completo | 16 min 31 s | 7 min 45 s |
| Máquinas | 8 min 11 s | 2 min 36 s |
| Pasos dentro del clúster | 8 min 20 s | 5 min 9 s |
| Imagen de Talos | 4 min 39 s (subirla) | 0 s (ya estaba) |
| Balanceador | 2 min 22 s | 1 min 31 s |

Una segunda corrida con cache, el mismo día, dio casi lo mismo: 8 min 6 s (2 min 44 s las máquinas, 5 min 22 s los pasos).

- Crear la cache tardó 2 min 21 s. Subir la imagen varía: en el clúster sin cache, ese mismo día, fueron 4 min 39 s.
- **De la diferencia, solo las máquinas son mérito de la cache.** Los pasos de dentro también fueron 3 minutos más rápidos, con el mismo código, y la segunda corrida con cache repitió ese tiempo: la corrida sin cache fue la lenta (cert-manager tardó 1 min 27 s contra 29 y 32 s), sin que sepamos por qué. Lo que la cache ahorra de forma segura es subir la imagen.
- El clúster quedó igual que sin cache: 3 nodos `Ready`, las tres bases, Traefik y las apps.
- `destroy` del clúster borró sus 13 recursos y 4 discos, y la imagen de la cache siguió en la cuenta. Después `cache --remove --yes` la borró; no quedó nada.

### Cuánto tardan las descargas de contenedores

Para decidir si un registro espejo vale la pena, una segunda corrida igual (con cache, `apply` en 8 min 6 s: 2 min 44 s las máquinas y 5 min 22 s los pasos) guardó cuánto tardó cada nodo en bajar cada imagen.

- **23 imágenes distintas, 1.36 GB en total, de 4 registros**: `ghcr.io` (9), `registry.k8s.io` (7), `quay.io` (4) y `docker.io` (3: MySQL, Traefik y Valkey).
- **Sumando los tres nodos, 189 s de descarga**, pero los nodos bajan a la vez. En el camino de los pasos, que van uno tras otro, son cerca de **100 s de los 5 min 22 s**, como mucho.
- Las más lentas: PostgreSQL (221 MB, 12 s por nodo), MySQL (231 MB, 20 s), el agente de stardust (157 MB, 11 s por nodo), el plugin de copias (107 MB, 10 s por nodo) y el driver de discos (35 MB, 7 s por nodo).
- Lo demás no es descarga: de los 2 min 15 s de PostgreSQL, unos 45 s son bajar imágenes; el resto es arrancar la base, unir la réplica y la primera copia.

Conclusión: un registro espejo en la misma región ahorraría **alrededor de un minuto** de un despliegue de 8, si bajara las imágenes dos o tres veces más rápido. Su razón de ser no es la velocidad, sino no depender de cuatro registros ajenos al redesplegar, y del límite de descargas anónimas de `docker.io`.

Sin probar:

- Un token limitado para la cache: la prueba usó uno más amplio, así que sus permisos no están medidos.
- Un clúster con `cache` usando un token de despliegue que solo tenga `image: read`.
- Dos clústeres a la vez de la misma cache, y una cache con varias regiones o versiones.
- Un `rollout` de un clúster con `cache`.
- Por el MCP (`cache_plan`, `cache_apply`, `cache_remove_plan`, `cache_remove`): se probó la CLI.
