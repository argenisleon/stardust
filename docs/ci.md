# Desplegar desde GitHub Actions

> **Probado en DigitalOcean el 7 de diciembre de 2026**; ver "Probado" al final.

Para un equipo: nadie necesita el token de despliegue en su ordenador. Cada cambio del spec se propone con un pull request, GitHub muestra en él lo que cambiaría y cuánto costaría, y alguien con permiso de escritura en el repositorio aplica el plan revisado.

```mermaid
flowchart LR
  A[PR que cambia el spec] --> B[plan en GitHub Actions]
  B --> C[Comentario con el plan y el costo]
  C --> D[Merge]
  D --> E[plan de la rama, guardado]
  E --> F[Run workflow con el id de esa ejecución]
  F --> G[plan otra vez: si es el mismo, apply]
```

## Qué hace falta

1. **Un clúster creado desde un ordenador**, con la carpeta del spec enlazada a un proyecto de Infisical (`infisical init`) que guarda las credenciales de stardust ([tokens.md](tokens.md)). El primer despliegue nunca se hace desde GitHub: si se cortara, el estado quedaría en una máquina que desaparece, con servidores cobrando.
2. **`deploy-workflow`** (o la herramienta `deploy_workflow` del agente) desde esa carpeta. Hace dos cosas:
   - guarda en Infisical el acceso al clúster, como `STARDUST_ACCESS_<NOMBRE>`: su `kubeconfig` y dónde vive su estado. **Es acceso de administrador**: ese proyecto de Infisical debe darse solo a quien despliega.
   - imprime el workflow, que va en `.github/workflows/stardust-<nombre>.yml` del repositorio del spec, junto con `.infisical.json`.

   Con varios ambientes ([ambientes.md](ambientes.md)) hay un workflow por spec, y cada uno lee de Infisical el ambiente que su spec nombra en `credentials.infisical`. Una sola identidad de máquina sirve a todos; para que la de prueba no pueda leer lo de producción, cree dos identidades con acceso a un ambiente cada una y dé a cada workflow sus secretos.
3. **Una identidad de máquina de Infisical** con acceso a ese proyecto (rol *Member*: cada `apply` actualiza el acceso), con *Universal Auth*. Su *Client ID* y *Client Secret* van como secretos del repositorio: `INFISICAL_CLIENT_ID` e `INFISICAL_CLIENT_SECRET`.

## Cómo funciona

- **En cada pull request** que cambie el spec, sus secretos o el propio workflow, GitHub hace `plan` y deja un comentario con los recursos que se crearían, cambiarían o borrarían, y el costo al mes. Cada push al PR actualiza el mismo comentario.
- **Cada `plan` prueba antes las credenciales** que la máquina de GitHub recibió de Infisical, y falla si alguna falta o no sirve ([por qué](flujo-usuario.md#lo-que-plan-hace-por-su-cuenta)). Sin probar todavía en un workflow real.
- **En cada push a la rama** (por defecto `main`), hace `plan` y guarda lo revisado.
- **Para aplicar**, alguien con permiso de escritura lanza el workflow (*Actions → Run workflow*) con el id de esa ejecución. El workflow comprueba que es una ejecución correcta de un push a la rama, toma su commit, vuelve a planificar y aplica **solo si** los cambios y el spec son los revisados. Si el clúster cambió entretanto, se niega y pide revisar el plan nuevo. También se niega a un plan que cambia de golpe máquinas que ya corren o que borra las bases de un clúster que perdió un failover ([por qué](flujo-usuario.md#lo-que-apply-se-niega-a-hacer)): el workflow no pasa `--allow-offline` ni `--replace-databases`, así que esos cambios se hacen desde un ordenador (`rollout`, o `apply` con la opción).
- **Si el plan de GitHub lo permite** (repositorios públicos, o planes Team y superiores en privados), `--environment <nombre>` hace que cada `apply` espere además la aprobación de los revisores de ese *environment*. En repositorios privados de cuentas gratuitas GitHub no lo permite.
- **El firewall:** la API del clúster solo acepta las IP de `adminCidrs`, y la máquina de GitHub cambia de IP en cada ejecución. Cada ejecución crea un firewall propio (`<nombre>-ci-<id>`) que abre los puertos 6443 y 50000 solo a su IP, y lo borra al terminar, también si algo falló. OpenTofu no lo ve. El token de despliegue ya puede crear y borrar firewalls.
- **Versión de stardust:** el workflow fija el commit de stardust con el que se generó, para que un cambio en stardust nunca llegue a un clúster sin revisarse. Para actualizarlo, se vuelve a generar o se cambia `STARDUST_REF` en un PR.
- Solo DigitalOcean por ahora (la apertura del firewall).

## Probado

En DigitalOcean (nyc3), el 7 de diciembre de 2026, con el repositorio privado `stardust-deploy-test` y el clúster `ci-do` (1 nodo de control y 1 `web`, `small`). El token de despliegue solo estaba en Infisical, en un proyecto de prueba.

| Paso | Resultado |
|---|---|
| `apply` desde el ordenador, sin el token en el entorno | Lo tomó de Infisical; clúster creado en 3 min 54 s |
| `deploy-workflow` | Guardó `STARDUST_ACCESS_CI_DO` en Infisical e imprimió el workflow |
| Primer `plan` en GitHub | **Falló**: la CLI de Infisical exige `--projectId` con una identidad de máquina. Arreglado: stardust lo pasa siempre |
| `plan` del push a `main` | Tomó el acceso de Infisical, abrió y cerró su firewall; sin cambios |
| PR que sube `web` de 1 a 2 | Comentario con el plan (crear `web_2`, cambiar `peers`) y el costo, 72 USD al mes |
| *Run workflow* con el id de la ejecución del PR | Se negó: "did not plan a push" |
| *Run workflow* con el id del plan de `main` | "2 added, 1 changed"; `ci-do-web-2` en `Ready`; ningún firewall abierto al terminar |
| El mismo id otra vez, ya aplicado | Se negó: "the resources to create are not the ones reviewed (the cluster changed since)" |

También encontró que un workflow que solo cambiaba de versión de stardust no volvía a planificar (ahora el workflow se vigila a sí mismo), y que el paso que cierra el firewall fallaba cuando la ejecución se paraba antes de instalar stardust (ahora no hace nada en ese caso).

El mismo día, con dos ambientes en el mismo repositorio y un spec con una app y sus variables secretas ([ambientes.md](ambientes.md#un-segundo-ambiente-de-verdad)): dos workflows, uno por carpeta, y una versión de la app promovida con un pull request. Desde entonces el comentario del pull request dice también qué cambia en las apps: cada app con su imagen y, si corre otra, `image changes: it runs …`. Un workflow generado antes no lo hace: regenérelo con `deploy_workflow`.

Sin probar: `--environment` con revisores (el plan de la cuenta no lo permite en repositorios privados) y otros proveedores.
