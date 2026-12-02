# Alternativas a Talos Linux con Cluster API (estado a 2 dic 2026)

Contexto: stardust, herramienta OSS mantenida por una sola persona; Kubernetes autogestionado sobre VMs en Hetzner Cloud, Vultr y DigitalOcean, posiblemente un mismo clúster en varios proveedores; ciclo de vida de nodos delegado en CAPI (reemplazo rolling sin downtime, escalado + Cluster Autoscaler). Ya verificado antes: CAPI v1.14.4 estable, contrato v1beta2, v1.16 (~abr 2027) deja de servir v1beta1 y elimina proveedores de contrato v1beta1; Sidero dejó los proveedores CAPI de Talos en ago 2026.

Nota sobre fechas: las páginas de releases de GitHub muestran día/mes sin año; cuando el año se deduce del orden se indica.

---

## Hallazgo transversal crítico: un Cluster CAPI = un único proveedor de infraestructura

- Los controladores de máquina de los tres proveedores leen el InfraCluster *propio* a partir de `cluster.Spec.InfrastructureRef.Name`:
  - CAPH: `hetznerCluster := &infrav1.HetznerCluster{}` ... `Name: cluster.Spec.InfrastructureRef.Name` y de ahí obtiene el token HCloud — https://raw.githubusercontent.com/syself/cluster-api-provider-hetzner/main/controllers/hcloudmachine_controller.go (líneas ~155-172)
  - CAPDO: `doCluster := &infrav1.DOCluster{}` ... `cluster.Spec.InfrastructureRef.Name` — https://raw.githubusercontent.com/kubernetes-sigs/cluster-api-provider-digitalocean/main/internal/controller/domachine_controller.go (~164-167)
  - Vultr: `vultrCluster := &v1beta2.VultrCluster{}` ... `cluster.Spec.InfrastructureRef.Name` — https://raw.githubusercontent.com/vultr/cluster-api-provider-vultr/main/internal/controller/vultrmachine_controller.go (~115-118)
- Consecuencia (inferencia): un MachineDeployment de Vultr no puede colgar de un `Cluster` cuyo infraRef es `HetznerCluster`. Un clúster k8s multinube gestionado por CAPI requiere trucos (p. ej. varios objetos `Cluster` CAPI que apuntan al mismo endpoint de control plane, con InfraCluster "externally managed" y bootstrap de solo workers) o un proveedor propio. Esto afecta por igual a kubeadm, Flatcar, k0s y RKE2. **Workaround concreto SIN VERIFICAR** (no encontré documentación oficial ni proposal CAPI sobre multi-infra en un Cluster).
- Excepción parcial: k0smotron `RemoteMachine` (SSH a máquinas ya existentes) no depende de un InfraCluster de nube (ver C), pero entonces stardust crea las VMs.

---

## A. Ruta kubeadm en CAPI

### A1. CABPK + KCP
- Se distribuyen con CAPI core: las notas de v1.15 hablan de "v1beta1 API in core CAPI, CABPK, and KCP will not be served in v1.16" — https://github.com/kubernetes-sigs/cluster-api/releases . v1.15.0-rc.1 publicado 1 dic (2026); v1.14.4 sigue siendo el estable (3 nov) — misma URL.
- v1beta2: tipos en `api/controlplane/kubeadm/v1beta2` y `api/core/v1beta2` en main — https://raw.githubusercontent.com/kubernetes-sigs/cluster-api/main/api/controlplane/kubeadm/v1beta2/kubeadm_control_plane_types.go , https://raw.githubusercontent.com/kubernetes-sigs/cluster-api/main/api/core/v1beta2/machinedeployment_types.go
- Rolling update:
  - KCP: estrategia única `RollingUpdate`; `maxSurge` "can be an absolute number 1 or 0. Defaults to 1" (0 = scale-in primero, útil para 1 CP/coste) — kcp types (líneas ~616-637), URL arriba.
  - MachineDeployment: `RollingUpdate` (maxSurge/maxUnavailable, no ambos 0) u `OnDelete` — md types (líneas ~39-48, 332-377).
- In-place updates: feature gate `InPlaceUpdates` **Alpha**, requiere `RuntimeSDK` (Alpha) — https://raw.githubusercontent.com/kubernetes-sigs/cluster-api/main/docs/book/src/reference/feature-gates.md . Introducido en v1.12 (ene 2026) junto a "chained upgrades"; KCP y MD lo soportan — https://www.kubernetes.io/blog/2026/01/27/cluster-api-v1-12-release/ . CAPI NO trae un actualizador in-place: hay que registrar una Runtime Extension (`CanUpdateMachine`, `CanUpdateMachineSet`, `UpdateMachine`, solo una registrada); si la extensión no cubre el cambio, CAPI vuelve a reemplazar máquinas; respeta maxSurge/maxUnavailable; no se aplica con `OnDelete` — https://raw.githubusercontent.com/kubernetes-sigs/cluster-api/main/docs/book/src/developer/runtime-extensions/implement-in-place-update-hooks.md . v1.15 añade in-place para CP de una sola máquina y mejoras en hooks — releases.
- Otros gates relevantes: `ClusterTopology` Beta, `MachinePool` Beta, `KubeadmBootstrapFormatIgnition` Alpha — feature-gates.md.
- Cluster Autoscaler (proveedor clusterapi): anotaciones `cluster.x-k8s.io/cluster-api-autoscaler-node-group-min-size/max-size` en MD/MS/MachinePool; usa la versión más reciente servida (o `CAPI_VERSION`); scale-from-zero requiere soporte del proveedor o anotaciones de capacidad — https://github.com/kubernetes/autoscaler/blob/master/cluster-autoscaler/cloudprovider/clusterapi/README.md

### A2. Imágenes de SO
- kubernetes-sigs/image-builder: activo (último release v0.1.55, 13 jul, año deducido 2026; ~4.159 commits) — https://github.com/kubernetes-sigs/image-builder/releases , https://github.com/kubernetes-sigs/image-builder . Targets (Makefile): `build-hcloud-ubuntu-2204/2404/2604`, `build-hcloud-rockylinux-9`, `build-hcloud-flatcar`, `build-hcloud-flatcar-arm64`; `build-do-ubuntu-2204/2404/2604`; `build-vultr-ubuntu-2204/2404/2604`. Sin Flatcar para DO ni Vultr — https://raw.githubusercontent.com/kubernetes-sigs/image-builder/main/images/capi/Makefile . Ninguno de los tres tiene CI de imágenes (solo Azure, GCE, OVA) — README del repo.
- CAPH: la imagen debe traer container runtime, kubelet y kubeadm; Hetzner no admite subir imágenes, así que se hace snapshot (a mano, Packer con builder `hcloud` y label `caph-image-name`, o script con API); `imageName` en `HCloudMachineTemplate`. Alternativa: instalar paquetes en `preKubeadmCommands` (cloud-init) — https://raw.githubusercontent.com/syself/cluster-api-provider-hetzner/main/docs/caph/02-topics/03-node-image.md , README https://github.com/syself/cluster-api-provider-hetzner ("Reference images are available in kubernetes-sigs/image-builder"; imágenes gestionadas = producto comercial Syself). CAPH pasa el bootstrap data tal cual como `UserData` — https://raw.githubusercontent.com/syself/cluster-api-provider-hetzner/main/pkg/services/hcloud/server/server.go (~1618-1689).
- CAPH estado: releases v1.1.13 (19 nov), v1.1.12, v1.1.11... ; v1.1.5 implementó condiciones v1beta2 pero metadata.yaml mapea series 1.0 y 1.1 a contrato **v1beta1** — https://github.com/syself/cluster-api-provider-hetzner/releases , https://raw.githubusercontent.com/syself/cluster-api-provider-hetzner/main/metadata.yaml
- CAPDO: snapshots construidos con image-builder vía `hack/images/build-do-images.sh` (Ubuntu 24.04 por defecto, 15-25 min), regionales (`transfer-do-images.sh`), en `DOMachineTemplate.spec.template.spec.image`; la versión k8s debe coincidir con la imagen — https://raw.githubusercontent.com/kubernetes-sigs/cluster-api-provider-digitalocean/main/docs/images.md . Requiere "a current cloud-init"; alpha; v1.6/v1.7 contrato v1beta1 — https://github.com/kubernetes-sigs/cluster-api-provider-digitalocean . Releases: v1.7.0-rc.0 (1 dic), v1.7.0-beta.0 (26 nov), v1.6.0 estable (29 abr) — https://github.com/kubernetes-sigs/cluster-api-provider-digitalocean/releases
- Vultr: `make build-vultr-ubuntu-2204` en image-builder → snapshot; `MACHINE_IMAGE=<snapshot_id>`; usa KubeadmControlPlane/KubeadmConfigTemplate; la guía aún muestra CAPI v1.7.4 (desactualizada) — https://raw.githubusercontent.com/vultr/cluster-api-provider-vultr/main/docs/getting-started.md . Tabla compat: v0.5.0/v0.6.0 → v1beta2, v0.6.0 ↔ CAPI v1.14 — https://github.com/vultr/cluster-api-provider-vultr

---

## B. Flatcar Container Linux

### B1. Estado
- CNCF **Incubating**, aceptado directamente el 2 ago 2024 — https://www.cncf.io/projects/flatcar/
- Releases: Stable 4757.2.4, Beta 4865.1.0, Alpha 4890.0.0 (24 nov 2026), LTS 4081.3.12 (29 oct 2026) — https://www.flatcar.org/releases
- Gobernanza comunitaria, 16 maintainers en MAINTAINERS.md (sin afiliaciones en el fichero); cadencia de 14 días por canal, LTS anual — https://github.com/flatcar/Flatcar , https://raw.githubusercontent.com/flatcar/Flatcar/main/MAINTAINERS.md . Respaldo de Microsoft (Kinvolk adquirida): **SIN VERIFICAR** en fuentes primarias consultadas (solo un ponente "Microsoft" en el README).

### B2. Disponibilidad en los tres proveedores
- Lista oficial: Hetzner y DigitalOcean "oficialmente soportados"; Vultr "community support (best-effort)" — https://www.flatcar.org/docs/latest/deploy/cloud/
- Hetzner: no está en el selector de SO; snapshot vía `hcloud-upload-image` desde `flatcar_production_hetzner_image.bin.bz2`, o Packer en rescue + `flatcar-install -o hetzner` — https://www.flatcar.org/docs/latest/deploy/cloud/hetzner/
- DigitalOcean: custom image importada (`flatcar_production_digitalocean_image.bin.bz2`; bzip2 puede fallar, usar gzip); Terraform `digitalocean_custom_image` — https://www.flatcar.org/docs/latest/deploy/cloud/digitalocean/
- Vultr: solo iPXE ("Custom" OS + script iPXE que ejecuta `flatcar-install`) — https://www.flatcar.org/docs/latest/deploy/cloud/vultr/ . Encaja mal con CAPI (el provider espera `snapshot_id`); snapshot de una VM Flatcar instalada por iPXE: **SIN VERIFICAR**.

### B3. Flatcar + CAPI
- CABPK formato Ignition: gate `KubeadmBootstrapFormatIgnition` (`EXP_KUBEADM_BOOTSTRAP_FORMAT_IGNITION`) **alpha**, Ignition v2, "tested with Flatcar Container Linux only"; guía solo para AWS — https://raw.githubusercontent.com/kubernetes-sigs/cluster-api/main/docs/book/src/user/guide/configuration/bootstrap/kubeadm-bootstrap/ignition.md
- Docs Flatcar: CAPI con imágenes de image-builder, "Flatcar support is in-progress regarding the various providers"; lista AWS, Akamai/Linode, Azure, KubeVirt, OpenStack, Proxmox, vSphere (no Hetzner/DO/Vultr) — https://www.flatcar.org/docs/latest/orchestrate/kubernetes/getting-started-with-kubernetes/
- CAPH: image-builder tiene `build-hcloud-flatcar`; CAPH pasa user-data sin transformar (ver A2), por lo que Ignition podría funcionar, pero no hay plantilla/flavor Flatcar ni mención en releases — **SIN VERIFICAR**. CAPDO: exige cloud-init, sin target Flatcar → no soportado. Vultr: sin target ni docs → no soportado.

### B4. sysext
- flatcar/sysext-bakery: recetas `kubernetes`, k3s, rke2, containerd...; builds diarios automáticos (release-checker); Kubernetes requiere elegir release explícito (sub-path) porque no se actualiza solo entre minors; sin mención a CAPI — https://github.com/flatcar/sysext-bakery
- Docs Flatcar: kubeadm vía Ignition o sysext; sysext permite actualizar in situ con systemd-sysupdate + Kured; matriz k8s 1.35-1.37 probada — https://www.flatcar.org/docs/latest/orchestrate/kubernetes/getting-started-with-kubernetes/

---

## C. k0s + k0smotron (Mirantis)

- Releases: v2.3.1 "Latest" (29 oct), v2.3.0 (20 oct), v2.2.0 (30 sep), v2.1.0 (6 ago) + rama de mantenimiento v1.10.x (v1.10.11, 4 nov) — https://github.com/k0sproject/k0smotron/releases . Apache-2.0, ~762 estrellas — https://github.com/k0sproject/k0smotron
- Contrato: series v2.0-v2.3 → **v1beta2**; v1.x → v1beta1 — https://raw.githubusercontent.com/k0sproject/k0smotron/main/metadata.yaml . v2.2.0 sube a CAPI v1.13.6; v2.3.1 trae herramienta convert-v1beta1-to-v1beta2 — releases.
- Proveedores: bootstrap (K0sWorkerConfig, cloud-init), control plane en VMs (`K0sControlPlane`), control plane hospedado como pods en el clúster de gestión (`K0smotronControlPlane`), infraestructura `RemoteMachine` por SSH. Ejemplos documentados: AWS, OpenStack, **Hetzner Cloud (solo HCP)**, Docker, KubeVirt, vSphere, Remote Machine; DigitalOcean y Vultr no aparecen — https://docs.k0smotron.io/stable/cluster-api/ , https://docs.k0smotron.io/stable/capi-controlplane-bootstrap/
- Funciona con cualquier infra provider que acepte cloud-init (inferencia; CAPDO/Vultr no probados → **SIN VERIFICAR**). Ventaja: k0s es binario único descargado en `preK0sCommands`/arranque, con lo que puede usar imágenes base de Ubuntu del proveedor sin snapshot (inferencia apoyada en docs de orden de ejecución "pre-commands, download and install, k0s start").
- Actualizaciones: `K0sControlPlane.spec.updateStrategy` `InPlace` (por defecto, vía autopilot) — https://blog.k0sproject.io/posts/k0smotron-v2.1.0-worker-inplace-upgrades/ (10 ago 2026). `Recreate` (crea antes de borrar) y `RecreateDeleteFirst` (≥3 CPs) aparecen en un índice de docs pero no en la referencia Go v1beta1 → **SIN VERIFICAR** en v2.x. Workers: in-place vía Runtime Extension propia + gate `InPlaceUpdates`, requiere CAPI ≥ v1.12, `maxUnavailable` ≥1; si no, rollout normal de MD — blog citado. v2.3.1 añade gate experimental `InPlaceVersionWithDeleteFirst` — releases.
- Downscale de CP elimina miembros etcd automáticamente; si se pierden todos los CPs no reinicializa etcd — https://docs.k0smotron.io/stable/capi-controlplane-bootstrap/
- Madurez: base de Mirantis k0rdent (k0rdent Enterprise 1.3.0, 25 mar 2026; bundlea CAPI) — https://www.mirantis.com/blog/k0rdent-enterprise-1-3-0-released/ , https://docs.mirantis.com/k0rdent-enterprise/1.2.3/release-notes/release-notes-v1.2.3 . Sin ADOPTERS.md (404). Lista pública de usuarios de producción: **SIN VERIFICAR**.

---

## D. RKE2 / k3s

### D1. CAPRKE2 (rancher/cluster-api-provider-rke2)
- Releases: v0.27.3 (24 nov), v0.27.2 (11 nov), v0.27.0 (19 oct, añade manifiesto de extensión in-place), v0.26.0 (2 oct, handler in-place); bump a CAPI v1.14.4; parches de seguridad en v0.21/v0.24/v0.25 — https://github.com/rancher/cluster-api-provider-rke2/releases
- Contrato: v0.1-v0.21 → v1beta1; **v0.22-v0.28 → v1beta2** — https://raw.githubusercontent.com/rancher/cluster-api-provider-rke2/main/metadata.yaml
- Mantenedores: CODEOWNERS `@rancher/highlander` (SUSE/Rancher) — https://raw.githubusercontent.com/rancher/cluster-api-provider-rke2/main/CODEOWNERS ; ~113 estrellas — https://github.com/rancher/cluster-api-provider-rke2 . SUSE lo documenta como producto ("SUSE cloudnative cluster-api v0.28, in-place updates") — https://documentation.suse.com/cloudnative/cluster-api/v0.28/en/operator/in-place-updates.html (contenido no leído en detalle).
- Rollout: `RKE2ControlPlane.spec.rolloutStrategy` solo `RollingUpdate` (con maxSurge) — https://raw.githubusercontent.com/rancher/cluster-api-provider-rke2/main/controlplane/api/v1beta2/rke2controlplane_types.go (~600-614).
- Infra probados/ejemplos: AWS, vSphere, Docker; temas: registro de nodos, air-gap, CIS — https://caprke2.docs.rancher.com/ . Hetzner/DO/Vultr: sin mención (**SIN VERIFICAR** compatibilidad; en teoría cualquier proveedor cloud-init).

### D2. k3s (k3s-io/cluster-api-k3s)
- "Project and documentation are in an early stage"; probado en AWS, Azure, AzureStackHCI, Nutanix, OpenStack, Docker, vSphere — https://github.com/k3s-io/cluster-api-k3s
- Releases: v0.5.1 (25 nov), v0.5.0 (10 nov), v0.4.0 (5 may, CAPI v1.11) — https://github.com/k3s-io/cluster-api-k3s/releases . metadata.yaml mapea v0.1-v0.5 a contrato **v1beta1** (aunque su API propia es v1beta2) → riesgo con CAPI v1.16 — https://raw.githubusercontent.com/k3s-io/cluster-api-k3s/main/metadata.yaml

---

## E. Red de pods multinube sin KubeSpan

- **Cilium WireGuard**: `encryption.type=wireguard`, UDP 51871, claves publicadas en CiliumNode; nodeEncryption beta; Cilium desactiva node-to-node encryption hacia/desde nodos control-plane (el tráfico pod-to-pod sí se cifra); no habla de NAT traversal: "ensure that all Cilium cluster nodes can reach each other via that port" — https://docs.cilium.io/en/stable/security/network/encryption-wireguard/ . Para multinube: InternalIP de los nodos = IP pública (kubelet `--node-ip`) y puertos abiertos entre nubes; Hetzner/Vultr/DO asignan IPv4 pública directamente a la VM (sin NAT 1:1) → **SIN VERIFICAR** como configuración soportada; un blog reporta fallos de Cilium WG entre fronteras (anecdótico) — https://dev.to/yepchaos/multi-region-kubernetes-cluster-onprempublic-cloud-4ifl
- **Calico WireGuard**: túneles automáticos entre nodos, cifra pod-to-pod inter-nodo; host-to-host solo EKS/AKS; sin mención de NAT/multinube — https://docs.tigera.io/calico/latest/network-policy/encrypt-cluster-pod-traffic
- **Kilo (squat/kilo)**: malla WireGuard L3 por "locations", funciona tras NAT (persistent-keepalive), manifiesto kubeadm, modo add-on con Flannel; 0.7.0 (4 mar, año probablemente 2026) reescribe la capa de compatibilidad con Cilium — https://github.com/squat/kilo , https://github.com/squat/kilo/releases/tag/0.7.0 . Actividad baja: últimos commits 13 sep 2026 (typo), 30 jul, 15 jul 2026; 58 issues abiertas — https://github.com/squat/kilo/commits/main . Uso en producción: Cozystack ofrece variante `cilium-kilo` (WireGuard entre líderes de cada location, Cilium dentro de cada location, `enable-ipip-termination`) — https://cozystack.io/docs/v1.0/operations/multi-location/networking-mesh/
- **Netmaker**: v1.8.0 (17 nov), operador K8s (beta en v1.4.0) para acceso/ingress/egress, no CNI — https://github.com/gravitl/netmaker/releases
- **Tailscale operator**: ingress, egress, proxy API server, routing multicluster; no CNI ni red pod-to-pod — https://tailscale.com/kb/1236/kubernetes-operator . Headscale: no investigado (**SIN VERIFICAR**).
- Valoración (inferencia): opción más mantenida y simple = Cilium (o Calico) con WireGuard sobre IPs públicas, ya que las VMs de los tres proveedores tienen IP pública en la interfaz; Kilo solo si se necesita topología por location/NAT; Tailscale/Netmaker no sustituyen al CNI.

---

## F. Tabla resumen

Leyenda CAPI: ✔ viable hoy; ~ con trabajo propio; ✘ no viable. Para todos: multinube en un único `Cluster` CAPI choca con el hallazgo transversal.

| Opción | Hetzner | Vultr | DigitalOcean | Carga SO | Malla multinube | Madurez/riesgo |
|---|---|---|---|---|---|---|
| kubeadm + Ubuntu | ✔ CAPH (contrato v1beta1, debe migrar antes de CAPI v1.16), snapshot image-builder o preKubeadmCommands | ✔ v0.6.0 v1beta2, snapshot image-builder; mono-mantenedor | ~ CAPDO alpha v1beta1, v1.7.0-rc.0 | Alta: snapshots por versión k8s × región, parches de SO (unattended-upgrades) | Cilium/Calico WG sobre IPs públicas | Ruta más estándar; riesgo = proveedores infra |
| kubeadm + Flatcar | ~ `build-hcloud-flatcar` + Ignition alpha, sin flavor CAPH | ✘ solo iPXE, sin target | ✘ CAPDO exige cloud-init | Baja en SO (autoupdate atómico) pero Ignition alpha | Igual que arriba | CNCF incubating, sano; integración CAPI débil fuera de AWS/Azure/vSphere |
| k0s + k0smotron | ~/✔ ejemplo oficial Hetzner (HCP); VMs vía CAPH sin documentar | ~ sin documentar (cloud-init) | ~ sin documentar; CAPDO alpha | Media: imagen base del proveedor, k0s se descarga | Igual + RemoteMachine (SSH) evita InfraCluster por nube | v1beta2, activo, respaldo Mirantis; in-place por autopilot |
| RKE2 (CAPRKE2) | ~ sin documentar | ~ sin documentar | ~ sin documentar | Media: imagen base + instalador RKE2 | Canal/Cilium/Calico de RKE2 + WG | v1beta2, SUSE, releases frecuentes |
| k3s (cluster-api-k3s) | ~ | ~ | ~ | Media | ídem | "early stage", contrato v1beta1 → riesgo alto |
| Talos (proveedores comunitarios) | ~ (CABPT/CACPPT) | ~ | ~ | Mínima | KubeSpan | Sidero dejó el desarrollo (19 ago 2026), traspaso a kubernetes-sigs sin fecha, sin plan v1beta2 conocido — https://siderolabs.com/blog/talos-linux-capi-community-maintenance/ |

### Recomendación (INFERENCIA, no verificada en producción)
1. Para un mantenedor único, la combinación con menos piezas propias es **kubeadm (CABPK/KCP de CAPI core) + Ubuntu con snapshots de image-builder** (targets existentes para los tres proveedores) + **Cilium WireGuard** sobre IPs públicas. CABPK/KCP son el camino mejor mantenido y ya v1beta2.
2. El riesgo real no es el SO sino los **proveedores de infraestructura** (CAPH v1beta1, CAPDO alpha v1beta1, Vultr mono-mantenedor) y la **ausencia de soporte multi-infra en un `Cluster`**. Antes de abril 2027 hay que confirmar que CAPH y CAPDO publican contrato v1beta2; si no, stardust queda bloqueado en CAPI ≤1.15.
3. **k0smotron** es la alternativa más interesante si se quiere evitar snapshots por versión (k0s binario único, in-place con autopilot) y si `RemoteMachine` o control plane hospedado ayudan al caso multinube; coste: dependencia de Mirantis y menos ejemplos en DO/Vultr.
4. Flatcar solo compensa si stardust se limita a Hetzner; en Vultr/DO la integración CAPI no existe.
5. Mitigar el hallazgo transversal: un `Cluster` CAPI "primario" por clúster + clústeres CAPI "satélite" solo-workers por proveedor, o un único proveedor de infraestructura propio/genérico (p. ej. RemoteMachine de k0smotron, o que stardust cree VMs y CAPI solo haga bootstrap). Requiere prototipo.

---

## Sin verificar
- Respaldo/afiliación actual de Microsoft en Flatcar (no consta en MAINTAINERS.md).
- Que CAPH funcione con Flatcar/Ignition (solo indicios: target `build-hcloud-flatcar` y user-data sin transformar).
- Snapshot de Flatcar en Vultr instalado vía iPXE y uso con `snapshot_id`.
- Estrategias `Recreate`/`RecreateDeleteFirst` de K0sControlPlane en v2.x (fuente indexada, no doc oficial leída).
- k0smotron/CAPRKE2/k3s con CAPDO o Vultr (cualquier combinación no documentada).
- Usuarios de producción de k0smotron fuera de Mirantis k0rdent.
- Cilium WireGuard entre nubes usando IPs públicas como InternalIP; ausencia de NAT 1:1 en las VMs de Hetzner/Vultr/DO.
- Headscale como malla de nodos (no investigado).
- Año exacto de releases (image-builder v0.1.55, Kilo 0.7.0, k3s v0.4.0 etc.): GitHub no muestra año.
- Existencia de un fork comunitario activo con contrato v1beta2 de los proveedores CAPI de Talos (issue de seguimiento: https://github.com/siderolabs/cluster-api-bootstrap-provider-talos/issues/262).
- Cualquier proposal o issue de CAPI para mezclar varios proveedores de infraestructura en un mismo `Cluster`.
