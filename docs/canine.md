# Canine: desplegar repositorios de GitHub

[Canine](https://github.com/CanineHQ/canine) construye la imagen de un repositorio y la despliega en el clúster. Stardust lo instala con un comando aparte; no cambia la especificación ni lo que hace `apply`.

> **Probado una vez en DigitalOcean**, sin dominio ni HTTPS. Vea [Lo que está comprobado](#lo-que-está-comprobado) y [Lo que falta por probar](#lo-que-falta-por-probar).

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

Instala Traefik (2 réplicas), cert-manager, PostgreSQL y Canine. El correo es para los certificados de Let's Encrypt. Se puede repetir: conserva las contraseñas.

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

Fuera de su nube, Canine no usa webhooks: **consulta GitHub cada minuto**. No hay que abrir nada hacia el clúster.

## Copia de seguridad

La base de datos vive en el disco del primer nodo de control. `destroy` la borra.

```bash
kubectl -n canine-db exec deploy/canine-postgres -- pg_dump -U postgres canine_production > canine.sql
```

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

- Build Cloud funciona en Talos con el namespace que prepara stardust.
- Canine dio por instalados Traefik, cert-manager y metrics-server.
- En esa prueba el worker arrancó antes de existir la base de datos y hubo que reiniciarlo. Ahora se instala después; eso, y un límite de memoria mayor para el panel, solo tienen tests.

## Lo que falta por probar

- **Dominio y HTTPS** de una app.
- **Reinicio del nodo de control** con la base de datos, y un `rollout`.
- **Peticiones perdidas** al desplegar una versión nueva.
- **Imágenes grandes o con compilación:** Canine construye para amd64 y arm64; en estos nodos, arm64 se emula y puede ser lento.
- **Compatibilidad:** Canine trae kubectl 1.31 y el clúster usa Kubernetes 1.37. En la prueba no dio problemas.
- **Versiones:** Canine no las publica; la imagen está fijada por digest y hay que actualizarla a mano en `src/canine.ts`.
