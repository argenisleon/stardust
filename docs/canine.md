# Canine: desplegar repositorios de GitHub

[Canine](https://github.com/CanineHQ/canine) construye la imagen de un repositorio y la despliega en el clúster. Stardust lo instala con un comando aparte; no cambia la especificación ni lo que hace `apply`.

> **Sin probar en real.** Solo hay tests de los manifiestos; nunca se ha instalado en un clúster. Vea [Lo más incierto](#lo-más-incierto).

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

## Lo más incierto

- **Carpeta de PostgreSQL** (`/var/lib/stardust/canine-postgres`): falta ver que Talos la cree y la conserve al reiniciar.
- **Builds:** Canine construye para amd64 y arm64; en estos nodos, arm64 se emula y puede ser lento.
- **Reconocer lo instalado:** según su código, Canine detecta Traefik, cert-manager y metrics-server y no instala los suyos.
- **Compatibilidad:** Canine trae kubectl 1.31 y el clúster usa Kubernetes 1.37.
- **Versiones:** Canine no las publica; la imagen está fijada por digest y hay que actualizarla a mano en `src/canine.ts`.
