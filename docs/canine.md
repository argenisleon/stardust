# Canine: desplegar repositorios de GitHub

[Canine](https://github.com/CanineHQ/canine) construye la imagen de un repositorio y la despliega en el clúster. Stardust lo instala con un comando aparte; no cambia la especificación ni lo que hace `apply`.

> **Probado tres veces en DigitalOcean**, la última con dominio y HTTPS. Vea [Lo que está comprobado](#lo-que-está-comprobado) y [Lo que falta por probar](#lo-que-falta-por-probar).

## Antes de instalarlo

- **Canine puede hacer de todo en el clúster**, igual que con su propio chart. Eso incluye leer los secretos de `kube-system`: el estado de OpenTofu y, con escalado automático, el token del proveedor. Quien administre Canine controla también sus máquinas.
- **Canine guarda sin cifrar** las variables de entorno y los tokens en su base de datos.
- **Las variables de entorno llegan al build** como argumentos, así que pueden quedar en la imagen. Use un registro privado.
- **Los volúmenes de Canine no sirven aquí**: guardan los datos en una carpeta del nodo que Talos probablemente no deja escribir.

## Instalar

El grupo que recibe tráfico necesita un balanceador de 80 a 30080 y de 443 a 30443, como en [`examples/digitalocean-canine.yaml`](../examples/digitalocean-canine.yaml).

```bash
npm run cli -- canine stardust.yaml                                # muestra lo que instalaría
npm run cli -- canine stardust.yaml --email usted@dominio.com --yes
```

Instala Traefik (2 réplicas), cert-manager, PostgreSQL y Canine. El correo es opcional; si lo pone, se envía a Let's Encrypt como contacto. Se puede repetir: conserva las contraseñas.

El panel **no se publica en internet**, porque el primero que lo abre se queda con la cuenta de administrador:

```bash
kubectl --kubeconfig .stardust/<nombre>/kubeconfig -n canine port-forward svc/canine 3000:3000
```

En `http://localhost:3000`, cree la cuenta, deje marcado *Connect Canine to this cluster* y marque *Install Build Cloud on this cluster*. Desmarque Telepresence: no hace falta.

## Conectar GitHub

1. En GitHub, cree un token clásico con los permisos `repo` y `write:packages` (Canine exige los dos). Da acceso a **todos** sus repositorios; póngale vencimiento.
2. En Canine, añada un proveedor de GitHub con ese token.
3. Cree un proyecto: repositorio, rama y Build Cloud. La imagen se sube a GHCR.
4. Añada el servicio web y su dominio, y apunte el dominio a la IP del balanceador.
5. Despliegue otra vez: un despliegue hecho antes de crear el servicio no crea nada.

Fuera de su nube, Canine no usa webhooks: **consulta GitHub cada minuto**. No hay que abrir nada hacia el clúster.

## Réplicas y nodos

Canine decide cuántos pods tiene una app; stardust, cuántos nodos tiene el clúster. Si las réplicas no caben, un grupo con `autoscale` añade nodos.

- **Use 2 réplicas o más.** Con 1, `rollout` se niega a vaciar nodos y quitar un nodo corta la app.
- **Rellene CPU y memoria pedidas** en cada servicio. El autoscaler solo ve lo que los pods piden.
- **Ponga una URL de healthcheck.** Sin ella, un pod cuenta como listo en cuanto arranca.
- **Haga que la app espere unos segundos antes de apagarse** al recibir SIGTERM, y siga respondiendo mientras. Si se apaga al instante, Traefik le sigue enviando peticiones un momento, que fallan: en la prueba, entre 24 y 39 por vaciado (unas 20 por segundo), frente a 0 de la que esperaba 10 s.
- **No use un HPA** sobre estas apps: cada despliegue de Canine vuelve a poner su número de réplicas.

Cada 5 minutos, stardust crea un PodDisruptionBudget para los despliegues de Canine con 2 réplicas o más, para que vaciar un nodo no quite todas a la vez. Se borra con el despliegue. Si la app ya tiene uno, no crea otro; si quiere añadir el suyo después, borre antes el de stardust (`stardust-<app>`), porque dos sobre los mismos pods impiden vaciar el nodo. No cubre fallos repentinos de un nodo ni obliga a repartir los pods.

Al apagarse, Traefik sigue aceptando conexiones 10 s, mientras los nodos dejan de enviárselas, y da otros 10 s a las peticiones en curso. Al actualizarse, sus copias nuevas se reparten entre los nodos sin contar las que van a sustituir. Una instalación anterior recibe ambas cosas al repetir el comando `canine`.

## Copia de seguridad

La base de datos vive en el disco del primer nodo de control: si se pierde, o con `destroy`, se pierde la configuración de Canine. Las copias diarias van a DigitalOcean Spaces (5 USD al mes) u otro almacenamiento compatible con S3.

1. Cree un bucket **privado**, usado solo para esto, y una clave limitada a él con lectura, escritura y borrado.
2. Ponga en `.env`:

```bash
STARDUST_BACKUP_ENDPOINT=nyc3.digitaloceanspaces.com
STARDUST_BACKUP_BUCKET=
STARDUST_BACKUP_ACCESS_KEY=
STARDUST_BACKUP_SECRET_KEY=
STARDUST_BACKUP_PASSWORD=       # 16 caracteres o más
```

3. Ejecute `canine --yes` otra vez.

Las copias se cifran en el clúster con esa contraseña. **Guárdela también fuera del clúster y de este equipo: sin ella no se pueden recuperar.** Se hacen a las 03:15 UTC y se conservan 30 días; cada una se descarga y se compara antes de borrar las antiguas.

```bash
npm run cli -- canine-backup  stardust.yaml                          # copia ahora
npm run cli -- canine-restore stardust.yaml --backup latest --yes    # o un nombre del bucket
```

Restaurar sustituye toda la base de datos. Canine se detiene mientras tanto; las aplicaciones siguen funcionando. Si falla, la base de datos queda como estaba.

- Para recuperar un clúster perdido: despliegue otro **con el mismo nombre**, instale Canine, restaure, guarde otra vez Build Cloud (*Editar* y guardar sin cambios) y vuelva a desplegar cada proyecto. El panel muestra Build Cloud activo aunque no exista, porque ese dato viene en la copia. En un clúster nuevo no use `latest` si ya se hizo una copia de la base vacía; elija el nombre.
- Solo se copia la base de datos de Canine, no los datos de sus aplicaciones.
- La clave del bucket está en el clúster y quien administre Canine puede leerla y borrar las copias.
- **Aviso:** cree un monitor diario en un servicio como healthchecks.io y ponga su dirección en `STARDUST_BACKUP_PING_URL`. Se abre tras cada copia correcta; si deja de llegar (copia fallida, clúster caído o perdido), el servicio le avisa. Póngale un margen de 1 hora. Una copia manual también cuenta. Esa dirección es privada. Sin ella, nadie avisa.

## Lo que está comprobado

Con Talos 1.14.7, Kubernetes 1.37.0, el ejemplo `digitalocean-canine.yaml` y un repositorio privado con una app de Node.js:

| Paso | Resultado | Tiempo |
|---|---|---|
| Despliegue del clúster | 15 recursos | 5 min 38 s |
| Instalación de Canine | Todos los pods en marcha | 1 min 41 s |
| PostgreSQL | Conserva los datos al borrar su pod | – |
| Balanceador | Llega a Traefik: redirige el 80 a HTTPS y responde 404 sin apps | – |
| Let's Encrypt | Cuenta registrada | – |
| `push` | Canine construye y despliega solo | 78 s (construir y subir la imagen, 13 s) |
| `destroy` | 15 de 15 | 28 s |
| PDB: vaciar el nodo con las 2 réplicas, con tráfico | 0 de 6.292 peticiones fallidas; sin PDB, 22 de 3.519 | 67 s |
| Copia a Spaces | Cifrada; sin clave responde 403 | 17 s |
| Restaurar una copia dañada | Falla y la base no cambia; Canine vuelve a arrancar | – |
| Perder el clúster y restaurar en otro | Cuenta, token y proyecto idénticos | Restaurar, 27 s |
| `push` tras restaurar y guardar Build Cloud | Desplegado | 63 s |
| Dominio y certificado de Let's Encrypt, sin correo | Válido desde fuera | 30 s |
| Desplegar una versión nueva, con tráfico HTTPS | 0 de 5.841 peticiones fallidas | – |
| Copia programada y borrado de antiguas | Borra solo las copias de más de 30 días | 17 s |
| Reiniciar el nodo de control, con tráfico | 0 de 7.093 peticiones fallidas; base intacta | 2 min |

- Build Cloud funciona en Talos con el namespace que prepara stardust.
- Canine puede dejar el dominio en *comprobando DNS*, aunque funcione.
- Canine dio por instalados Traefik, cert-manager y metrics-server.
- En la primera prueba el worker arrancó antes de existir la base de datos; en la segunda, con el orden corregido, no hubo errores.

### Traefik al vaciar y reiniciar

2026-12-04, sin Canine: 2 nodos `web`, el balanceador y dos apps de 2 réplicas con PDB, una que tarda 10 s en apagarse y otra que se apaga al instante. Unas 40 conexiones HTTPS nuevas por segundo desde fuera, a través del balanceador. Solo cuentan los vaciados que se llevaron una copia de Traefik.

| | Antes | Ahora |
|---|---|---|
| Reiniciar Traefik (`rollout restart`) | Fallos en 4 de 4 reinicios: 15 de 6.068 peticiones, casi todas conexiones cortadas | 0 de 6.072, en 4 reinicios |
| Vaciar un nodo, app que espera | 7 conexiones cortadas en 3 vaciados; 0 en otros 2 en los que el nodo solo tenía Traefik | 0 en 10 vaciados |
| Vaciar un nodo, app que se apaga al instante | De 23 a 39 fallos por vaciado | De 26 a 27: es la app, no Traefik |
| Copias de Traefik tras actualizarlo | Las dos en el mismo nodo en 7 de 10 | Una en cada nodo en 10 de 10 |

Vaciar un nodo con Traefik tarda unos 7 s más (11 s en vez de 4), lo que Traefik espera al apagarse.

## Lo que falta por probar

- **`rollout`** con Canine instalado.
- **Dominio a través del proxy de Cloudflare** (nube naranja).
- **Renovación** del certificado.
- **Imágenes grandes o con compilación:** Canine construye para amd64 y arm64; en estos nodos, arm64 se emula y puede ser lento.
- **Compatibilidad:** Canine trae kubectl 1.31 y el clúster usa Kubernetes 1.37. En la prueba no dio problemas.
- **Versiones:** Canine no las publica; la imagen está fijada por digest y hay que actualizarla a mano en `src/canine.ts`.
