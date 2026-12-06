# Testigo

> **[Probado en DigitalOcean](#prueba) el 6 de diciembre de 2026**, con el testigo en San Francisco y un clúster en Nueva York: aviso de prueba, «no responde» y «resuelto» por ntfy, y reemplazo de la máquina sin tocar el clúster. Sin probar en una nube: Hetzner, Vultr, el correo por SMTP (probado solo con pruebas automáticas) y los avisos de réplica sin sincronía con el testigo.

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
  provider: hetzner     # hetzner, vultr o digitalocean; distinto al de los clústeres
  region: fsn1
```

```sh
stardust requirements testigo.yaml                 # qué credenciales necesita, con qué permisos
stardust check testigo.yaml                        # las prueba solo leyendo, sin crear nada
stardust witness testigo.yaml                      # plan: qué crea y cuánto cuesta
stardust witness testigo.yaml --plan-id <id>       # lo crea y espera a que responda (unos 3-5 minutos)
stardust witness testigo.yaml --test               # envía un aviso de prueba por cada canal
```

Y en el spec de cada clúster:

```yaml
monitor: { witness: testigo.yaml }
```

```sh
stardust monitor a.yaml --yes
stardust monitor b.yaml --yes
```

Para cambiar los ajustes (otro correo, añadir ntfy), se repiten el plan y el `--plan-id`: la máquina se reemplaza y durante unos 3 minutos nadie vigila. Los clústeres siguen informando a la misma dirección.

Para dejar de vigilar un clúster: `stardust monitor a.yaml --remove --yes`. Para borrar el testigo: `stardust witness testigo.yaml --remove --yes`.

## Límites

- **El testigo es una sola máquina.** Si se cae, el tráfico y las bases de datos siguen igual, pero nadie avisa. Por ahora no hay nada que vigile al testigo.
- **Al reemplazar la máquina se pierde la lista de clústeres.** Se rellena con el siguiente informe de cada uno, pero un clúster que ya estuviera caído en ese momento no aparece hasta que vuelva.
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
