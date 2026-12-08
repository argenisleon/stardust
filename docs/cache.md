# Cache

> **[Probado en DigitalOcean](#prueba) el 7 de diciembre de 2026:** el mismo clúster que tardó 16 min 31 s sin cache se levantó en **7 min 45 s** con ella. Las máquinas pasaron de 8 min 11 s a 2 min 36 s. El [registro](#el-registro) no acelera el despliegue, pero sin salida a internet sirvió las 23 imágenes que había guardado. Solo DigitalOcean por ahora.

La cache guarda en la cuenta del proveedor lo que un despliegue tiene que descargar, y lo deja ahí mientras exista la infraestructura. Así, crear un clúster de nuevo no vuelve a descargarlo, ni depende de que el origen responda en ese momento.

Guarda dos cosas:

- **La imagen de Talos** de la que arrancan las máquinas. Sin cache, cada clúster sube la suya a la cuenta, y eso tarda entre 2 y 5 minutos de cada primer `apply`. Con cache se sube una vez y todos los clústeres que la nombran arrancan de ella.
- **Las imágenes de contenedores**, si se le pide un [registro](#el-registro): una máquina propia que guarda copia de lo que bajan los nodos.

El skill de diseño la pone sin preguntar cuando se van a crear clústeres más de una vez en la cuenta (producción, una pareja o un suplente, prueba y producción). `validate` y `plan` avisan cuando un clúster de DigitalOcean con `pair` o `standby` no tiene cache.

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

## El registro

Cada pieza que corre en el clúster (PostgreSQL, Traefik, las apps) viene en una imagen de contenedor que los nodos bajan de un registro público. Un despliegue de stardust baja 23 imágenes de cuatro: `docker.io`, `ghcr.io`, `registry.k8s.io` y `quay.io`. Con `registry` en su spec, la cache tiene una máquina que guarda copia de esas imágenes:

```yaml
cache:
  name: cache
  provider: digitalocean
  regions: [nyc3]
  registry: {}        # o { disk: 40 }: GiB del disco de las imágenes; 20 por omisión
```

- **Para qué sirve:** para poder redesplegar sin depender de que esos cuatro registros respondan, ni del límite de descargas anónimas de `docker.io`. **No acelera el despliegue** ([medido](#prueba-del-registro)).
- **Cómo funciona:** los nodos le piden cada imagen a ella primero. La primera vez, la máquina la baja del registro de origen y la guarda en su disco; después la sirve ella. Solo tiene lo que algún nodo ya pidió.
- **Si no tiene una imagen, el nodo va al origen.** Pero **si la máquina no responde, cada descarga tarda minutos**: el nodo espera a que el registro dé por perdida la conexión antes de ir al origen (2 min 31 s para una imagen de 2 MB, [medido](#prueba-del-registro-con-fallos)). Por eso `plan` comprueba antes que el registro responda: a un clúster nuevo no se lo da si está caído, y lo avisa; a uno que ya corre se lo deja y avisa que sus descargas van lentas hasta que vuelva.
- **Las imágenes privadas no se guardan:** copia sin credenciales, así que una imagen privada (sus apps en GHCR) no está en ella y los nodos la bajan de GHCR con el token del clúster, como siempre.
- **Nadie más la usa:** responde solo con su contraseña y su certificado, que stardust genera y pone en la configuración de los nodos.
- **Qué es:** una máquina `s-1vcpu-1gb` en la primera región de la cache, con una dirección fija y un disco propio. Corre el registro libre de Distribution, un proceso por cada registro de origen (puertos 5001 a 5004). Si la máquina se reemplaza, la dirección, el certificado, la contraseña y el disco se conservan, y los clústeres no cambian.
- **Costo:** unos 8 USD al mes: 6 la máquina y 0.10 por GiB de disco.
- **Si su disco se llena, deja de atender a propósito.** La máquina revisa su disco cada minuto y, por encima del 90 %, para los espejos: los nodos van directo al origen, a su velocidad normal, y `plan` avisa que el registro no responde. Suba `registry.disk` en el spec y aplique la cache: el disco crece sin perder nada y el registro vuelve solo en menos de un minuto. Sin esta guarda, un registro lleno entrega capas incompletas y los nodos se quedan reintentando contra él ([medido](#prueba-del-disco-lleno-y-de-dos-clústeres)).

### Llenarlo sin redesplegar

El registro solo guarda lo que algún nodo le pidió. Los nodos de un clúster que ya existía antes del registro ya tienen sus imágenes y no las vuelven a pedir, así que el registro quedaría vacío justo para ese clúster. Para eso:

```bash
bun run cli -- cache cache.yaml --fill stardust.yaml
```

Lanza un trabajo dentro del clúster que le pide al registro cada imagen que tienen sus nodos, capa por capa. Los datos van de los registros de origen a la cache, sin pasar por su computadora. Al terminar dice cuántas guardó y cuáles no: las privadas nunca se guardan, y eso es lo esperado. Por el MCP: `cache_fill`.

Un clúster creado con el registro ya lo llenó al desplegarse; no hace falta.

Dos cosas a tener en cuenta:

- **La cache con registro se aplica desde la carpeta donde se despliegan sus clústeres.** El `plan` de un clúster lee de ahí la dirección y la contraseña; si no las encuentra, se detiene y lo dice.
- **Agregar o quitar `registry` cambia la configuración de los nodos** de los clústeres que ya corren: hágalo con `rollout`, que no reinicia nodos (31 y 46 s en la prueba). Al quitarlo, aplique la cache y enseguida el `rollout` de cada clúster: mientras tanto sus nodos esperan a un registro que ya no existe.

## Reglas

- **Una cache por cuenta.** La imagen se llama `stardust-talos-<versión>`, sin el nombre de la cache, para que un clúster la encuentre sabiendo solo su versión. Dos caches con la misma versión en la misma cuenta dejan dos imágenes con el mismo nombre, y `plan` falla.
- **`destroy` de un clúster no la toca.** La imagen es de la cache, no del clúster.
- **El token de la cache es aparte.** Es el único que crea y borra imágenes; con `cache`, los tokens del clúster solo necesitan `image: read` ([tokens.md](tokens.md#digitalocean_token-de-una-cache)).
- **Con autoescalado, desde el agente 0.1.19.** El agente que añade nodos dentro del clúster arranca los nuevos de la imagen de la cache y les da los mismos espejos: `apply` le deja la configuración del registro en su secreto. Su token necesita `image: read`. Probado: 2 nodos nuevos listos en poco más de un minuto, con un token de autoescalado limitado.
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

### Prueba del registro

El mismo día y con el mismo spec, una cache con `registry: {}` y el clúster desplegado dos veces seguidas: la primera con el registro vacío, la segunda ya lleno.

| | Sin registro | Registro vacío | Registro lleno |
|---|---|---|---|
| `apply` completo | 8 min 6 s | 8 min 34 s | 8 min 28 s |
| Descargas, sumando los 3 nodos | 189 s | 266 s | 236 s |

- Crear la cache con su registro tardó 2 min 38 s, y los cuatro espejos respondieron al terminar.
- **No acelera.** Bajar a través del registro fue igual o algo más lento, también ya lleno: es la máquina más pequeña sirviendo a tres nodos a la vez, y buena parte del tiempo de cada descarga es descomprimir en el nodo, que no cambia.
- **Los nodos lo usaron:** el registro guardó las imágenes de los cuatro registros, también las que Talos baja al arrancar (`kubelet`, `etcd`, `kube-apiserver`). Los dos clústeres quedaron con todos sus pods corriendo.
- **Sin contraseña no responde** (401). Una imagen que no existe o es privada da 404, que es lo que hace que el nodo vaya al origen.
- **Sin salida a internet sirvió todo lo guardado.** Con el firewall de la máquina cerrando su salida, se le pidieron las 23 imágenes del despliegue como las piden los nodos: las 13 pedidas por su huella (`@sha256:...`) respondieron en menos de medio segundo, y las 10 pedidas por etiqueta respondieron tras 10 s, lo que tarda en dar por caído el origen. Una imagen nunca pedida dio 404.
- Al borrar la cache se fueron sus 10 recursos; no quedó nada.

### Prueba del registro con fallos

El 8 de diciembre de 2026, con la cache creada por el MCP y un clúster con autoescalado (agente 0.1.19), desplegado con un token de despliegue limitado y uno de autoescalado limitado.

- **Un despliegue entero solo desde la cache.** Con el registro lleno, se le cerró la salida a internet y se les quitó a los nodos la vuelta al origen (`skipFallback`, solo para la prueba). Un clúster nuevo se levantó completo en 9 min 17 s, con todos sus pods corriendo y ninguna descarga fallida. Lo que sí salió a internet fue stardust desde la computadora: los manifiestos de cert-manager y CloudNativePG, y la comprobación de las imágenes de las apps.
- **Autoescalado.** El agente añadió 2 nodos, listos en 66 y 90 s, arrancados de la imagen de la cache y con los mismos espejos. Un `plan` posterior no mostró ningún cambio: el agente no les quitó el registro a los nodos que ya estaban.
- **Imagen privada.** Una imagen privada de GHCR (4.2 GB) se bajó en 1 min 34 s con el secreto del clúster, y no quedó guardada en el registro. Sin credenciales, falla, como debe.
- **La máquina del registro apagada.** Un nodo que ya lo tenía tardó **2 min 31 s** en bajar una imagen de 2 MB. Con el clúster corriendo, `plan` avisó y no cambió nada. Un clúster nuevo desplegado así recibió el aviso, quedó sin registro y avanzó a ritmo normal.
- **La máquina reiniciada.** Al encenderla volvió con todo lo guardado y los cuatro espejos respondiendo, sin tocar nada.
- **Agregar el registro a un clúster en marcha.** `rollout` en 31 s, sin reiniciar nodos; una imagen nueva pedida después ya quedó guardada en el registro.
- **Llenarlo.** `cache_fill` por el MCP: 28 de 28 imágenes de los nodos en 65 s.
- **Quitar el registro.** El plan de la cache avisó que se borraba el disco; `rollout` del clúster en 46 s; una imagen nueva se bajó directo del origen en menos de un segundo.

Lo que encontró, ya corregido:

- Con el registro caído, cada descarga tardaba minutos: ahora `plan` lo comprueba y avisa.
- Un `apply` cortado después de crear un PostgreSQL y antes de su primera copia lo dejaba corriendo sin copia, y repetir `platform` solo decía que ya existía. Ahora, al repetir, hace la copia que falta y lo dice ([plataforma.md](plataforma.md)).

### Prueba del disco lleno y de dos clústeres

El 8 de diciembre de 2026, con una cache de dos regiones (`nyc3`, `sfo3`), dos versiones de Talos (v1.14.7 y v1.14.6) y un registro con disco de 10 GiB.

- **Dos clústeres a la vez de la misma cache**, uno en cada región y con distinta versión: creados en paralelo en 2 min 23 s y 2 min 45 s (1 nodo de control y 1 de trabajo, sin plataforma). Cada uno arrancó de la imagen de su versión en su región.
- **Una app de stardust con imagen privada**, desplegada por `apply` con el token del registro: quedó corriendo, y su imagen no quedó guardada en la cache.
- **Reemplazar la máquina del registro:** conservó la dirección, el certificado, la contraseña y los 15 repositorios guardados; volvió a responder en menos de 3 minutos.
- **El disco lleno.** Con unos 16 GB de imágenes públicas pedidas a un disco de 10 GiB, la tercera falló con `unexpected commit digest`: el registro, sin espacio, entregó una capa incompleta, y el nodo siguió reintentando contra él sin ir al origen, hasta 10 veces en 4 minutos. Lo ya guardado se seguía sirviendo.
- **Con la guarda del disco** (el arreglo): la máquina paró los espejos al ver el disco por encima del 90 %. La imagen atascada se bajó sola del origen en 1 min 53 s, y una imagen nueva en 0.7 s: un puerto cerrado se rechaza al instante, a diferencia de una máquina apagada.
- **Ampliar el disco** de 10 a 20 GiB: `cache` lo aplicó en 27 s y el registro volvió a atender solo, con los 21 repositorios que tenía.
- **Borrarla por el MCP:** `cache_remove_plan` nombró los dos clústeres que la usaban; destruidos estos, `cache_remove` borró sus 11 recursos. No quedó nada.

- **Tokens limitados.** Con un token de solo los permisos que `requirements` lista para la cache: creada con su registro en 3 min 33 s, cambiada en 34 s (disco de 10 a 20 GiB y una región más para la imagen) y borrada. Con un token de despliegue que solo lee imágenes (DigitalOcean le rechazó crear una, 403): un clúster con balanceador desplegado desde la cache en 2 min 50 s y destruido.

Lo que encontró, ya corregido: el disco lleno rompía las descargas (ahora la guarda para el registro), y aplicar la cache con el disco lleno esperaba 10 minutos sin decir la causa (ahora el mensaje la nombra).

Sin probar:

- Que el registro vuelva a atender solo cuando el disco baja del 90 % sin ampliarlo: nada borra imágenes del registro, así que hoy solo vuelve ampliando el disco.
