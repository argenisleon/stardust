# AWS

stardust usa AWS como máquinas planas: instancias de EC2 en una red propia del clúster, grupos de seguridad, Elastic IPs y Network Load Balancers. No usa EKS ni grupos de Auto Scaling.

> **Todavía no probado en una cuenta real** (ver [Probado](#probado)). La configuración pasa `tofu validate` y un `tofu plan` con el proveedor de AWS, se encuentra la imagen oficial de Talos de la región y los tests unitarios pasan. No se creó nada en AWS: los permisos de IAM están escritos a partir del proveedor de AWS, el driver de EBS y la referencia de IAM, no medidos. El autoescalado y el vigilante de nodos esperan una imagen nueva del agente ([Lo que aún no hay](#lo-que-aún-no-hay)).

## En qué se diferencia de las otras nubes

- **No hay imagen que subir.** Sidero Labs publica una imagen oficial de Talos (AMI) en cada región, listada en el `cloud-images.json` de cada versión de Talos. OpenTofu lee esa lista durante `plan` y elige la imagen de la región, así que no hay nada que preparar, a diferencia de [Google Cloud](google-cloud.md). En una región sin imagen oficial, `plan` se detiene y lo dice; `providers.aws.ami` da una imagen propia.
- **Una red propia.** Cada clúster crea su VPC (`10.0.0.0/16`), un internet gateway y una subred pública en una zona de disponibilidad (la `a` de la región, o `providers.aws.zone`). Borrar el clúster borra también la red; nada toca la VPC por defecto de la cuenta.
- **Red privada.** Como en Google Cloud, la dirección pública no está en la máquina sino traducida por AWS. Los nodos se hablan por la VPC, sin WireGuard, y la dirección pública es para administrar el clúster.
- **Elastic IPs.** Cada nodo y cada balanceador tiene una dirección fija, así que un nodo la conserva cuando un cambio de tamaño detiene y arranca la máquina. AWS cobra cada dirección IPv4 pública, 3,65 USD al mes.
- **Network Load Balancers.** La API de un clúster con 3 nodos de plano de control y cada pool con `loadBalancer` tienen un Network Load Balancer con dirección fija, así que la dirección a la que apunta el DNS de un standby no cambia. Cada uno tiene un grupo de seguridad: en el de la API solo entran `adminCidrs` y los nodos. Los balanceadores no conservan la dirección del cliente (`preserve_client_ip` apagado), porque AWS no deja que una máquina se alcance a sí misma a través de un balanceador que la conserva, y el plano de control llega a la API así. Por eso las apps ven la dirección privada del balanceador, no la del visitante.
- **Cambios de tamaño en el sitio.** Un cambio de tamaño detiene la máquina, cambia su tipo y la vuelve a arrancar, con el mismo disco y la misma dirección; una máquina también puede bajar de tamaño (`downsize: any`).
- **Volúmenes en EBS.** Con `platform.storage`, el driver de discos de EBS les da a las bases de datos, Redis y Convex discos gp3, desde 1 GiB ([volumes.md](volumes.md#aws)). Su llave es de otro usuario de IAM.
- **La llave de despliegue son dos valores.** `AWS_ACCESS_KEY_ID` y `AWS_SECRET_ACCESS_KEY`, como las leen todas las herramientas de AWS. Una llave guardada en el clúster (la del autoscaler y la de los discos) es un solo valor, `<access key id>:<secret access key>`.

| Tamaño | Tipo | USD/mes aprox. (us-east-1, bajo demanda) |
|---|---|---|
| `small` (2 vCPU / 4 GB) | `c6a.large` | 55,84 |
| `medium` (4 vCPU / 8 GB) | `c6a.xlarge` | 111,69 |
| `large` (8 vCPU / 16 GB) | `c6a.2xlarge` | 223,38 |

C6a es la única familia con exactamente estas formas que no es de ráfagas; Talos no corre en T2. Por nodo, suma 3,65 USD por la dirección y 4 USD por el disco (50 GB de gp3). Cada balanceador cuesta unos 16,43 USD más 3,65 USD por su dirección, y AWS cobra aparte su tráfico (LCUs), que `cost` no incluye. Los discos de los volúmenes cuestan 0,08 USD por GiB al mes. `us-east-2` y `us-west-2` cuestan lo mismo que `us-east-1`; las máquinas cuestan un 9,4% más en `ca-central-1`, un 7,3% en `eu-west-1`, un 14,1% en `eu-central-1` y un 54,1% en `sa-east-1`. Leído de la lista pública de precios de AWS el 2026-12-11.

## 1. Credenciales

Crea un usuario de IAM solo para stardust en <https://console.aws.amazon.com/iam/home#/users>, adjúntale una política con las acciones que lista `requirements` (abajo, la de [`examples/aws-ha.yaml`](../../examples/aws-ha.yaml)) y crea una llave de acceso para él ("Application running outside AWS"). Nunca la llave del usuario root: `check` la rechaza.

Introduce los dos valores con `credentials` (la página local): `AWS_ACCESS_KEY_ID` y `AWS_SECRET_ACCESS_KEY`. `check` le pregunta a AWS de quién es la llave (`GetCallerIdentity`) y prueba algunas llamadas con `DryRun`, que responde si la llave puede hacerlas sin hacer nada.

<details>
<summary>La política de la llave de despliegue, para un clúster con balanceadores</summary>

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "ec2:CreateVpc", "ec2:DeleteVpc", "ec2:ModifyVpcAttribute",
        "ec2:CreateInternetGateway", "ec2:DeleteInternetGateway", "ec2:AttachInternetGateway", "ec2:DetachInternetGateway",
        "ec2:CreateSubnet", "ec2:DeleteSubnet", "ec2:ModifySubnetAttribute",
        "ec2:CreateRouteTable", "ec2:DeleteRouteTable", "ec2:CreateRoute", "ec2:DeleteRoute", "ec2:ReplaceRoute",
        "ec2:AssociateRouteTable", "ec2:DisassociateRouteTable",
        "ec2:CreateSecurityGroup", "ec2:DeleteSecurityGroup",
        "ec2:AuthorizeSecurityGroupIngress", "ec2:RevokeSecurityGroupIngress", "ec2:UpdateSecurityGroupRuleDescriptionsIngress",
        "ec2:AuthorizeSecurityGroupEgress", "ec2:RevokeSecurityGroupEgress", "ec2:UpdateSecurityGroupRuleDescriptionsEgress",
        "ec2:ModifySecurityGroupRules",
        "ec2:AllocateAddress", "ec2:ReleaseAddress", "ec2:AssociateAddress", "ec2:DisassociateAddress",
        "ec2:RunInstances", "ec2:TerminateInstances", "ec2:StopInstances", "ec2:StartInstances", "ec2:ModifyInstanceAttribute",
        "ec2:Describe*", "ec2:CreateTags", "ec2:DeleteTags",
        "elasticloadbalancing:CreateLoadBalancer", "elasticloadbalancing:DeleteLoadBalancer",
        "elasticloadbalancing:ModifyLoadBalancerAttributes", "elasticloadbalancing:SetSecurityGroups",
        "elasticloadbalancing:CreateTargetGroup", "elasticloadbalancing:DeleteTargetGroup",
        "elasticloadbalancing:ModifyTargetGroup", "elasticloadbalancing:ModifyTargetGroupAttributes",
        "elasticloadbalancing:CreateListener", "elasticloadbalancing:DeleteListener", "elasticloadbalancing:ModifyListener",
        "elasticloadbalancing:RegisterTargets", "elasticloadbalancing:DeregisterTargets",
        "elasticloadbalancing:Describe*", "elasticloadbalancing:AddTags", "elasticloadbalancing:RemoveTags"
      ],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": "iam:CreateServiceLinkedRole",
      "Resource": "*",
      "Condition": { "StringEquals": { "iam:AWSServiceName": "elasticloadbalancing.amazonaws.com" } }
    }
  ]
}
```

La segunda declaración deja que el primer balanceador de la cuenta cree el rol que AWS usa para ellos; cuando ya existe no hace falta. Sin balanceadores (un nodo de plano de control, ningún pool con `loadBalancer`), quita todas las acciones `elasticloadbalancing` y esa declaración.

</details>

Con autoescalado (cuando esté disponible, abajo) el autoscaler tiene una llave propia, y con volúmenes el driver de discos otra, cada una de otro usuario de IAM: [tokens.md](tokens.md#aws).

## 2. Desplegar

```bash
stardust plan examples/aws-ha.yaml
stardust apply examples/aws-ha.yaml
```

O `plan` y `apply` desde el agente. El primer `plan` descarga el proveedor de AWS de OpenTofu. Nada más cambia respecto a las otras nubes.

## Lo que aún no hay

| Pieza | Estado |
|---|---|
| Autoescalado (`autoscale` en un pool) | `plan` lo rechaza en AWS: el agente que lo corre en el clúster lee el spec con la imagen del agente publicada, que no conoce AWS. Funciona cuando se publique una imagen nueva y stardust apunte a ella |
| Vigilante de nodos (marca un nodo cuya máquina está apagada) | Escrito (le pregunta a AWS con la llave de los discos), pero apagado por la misma razón: corre desde la imagen del agente. Hasta entonces una base de datos en una máquina que se apaga espera unos 6 minutos por su disco |
| Testigo en AWS | Un testigo va en Hetzner, Vultr, DigitalOcean o Google Cloud; puede vigilar un clúster en AWS |
| Caché (`cache`) | Solo en DigitalOcean, como antes |
| Desplegar desde un workflow (`ci`) | Solo en DigitalOcean, como antes |

`inventory` también lee AWS: con la llave de despliegue, lista en cada región del catálogo las instancias, Elastic IPs y balanceadores con la etiqueta `stardust-cluster` y los discos con `stardust-volumes`, con lo que cuesta cada uno al mes.

## Probado

Nada en una cuenta real de AWS todavía. Lo que se comprobó, el 2026-12-11:

- La configuración de `examples/aws-ha.yaml` pasa `tofu validate` con el proveedor 6 de AWS, y `tofu plan` (con la comprobación de credenciales de AWS desactivada, así que no se le pidió nada a AWS) crea 75 recursos y elige `ami-0bceced1945c81880`, la imagen oficial de Talos v1.14.7 en `us-east-1`.
- En una región sin imagen oficial (`mx-central-1`), `plan` se detiene con "Talos v1.14.7 has no official image in mx-central-1: choose another region, or give providers.aws.ami."
- La firma SigV4 de las llamadas propias de stardust (`check`, `power_on`, los tamaños de máquina, el `destroy` de los discos, el inventario, el vigilante de nodos) coincide con la batería de pruebas de AWS.
- Los precios del catálogo contra la lista pública de precios de AWS.

### Lo que una primera prueba real debe confirmar

1. Talos arranca desde la imagen oficial en `c6a.large` y recibe su configuración por la Elastic IP una vez asociada.
2. El plano de control llega a la API a través de su balanceador con `preserve_client_ip` apagado, y los nodos aceptan los health checks del balanceador por la regla que nombra su grupo de seguridad.
3. Un cambio de tamaño con `rollout` conserva la dirección y el disco.
4. Con `platform.storage`: un PostgreSQL recibe su disco gp3, el disco pasa a otro nodo con sus datos, crece montado, y `destroy` lo encuentra por su etiqueta y lo borra.
5. Tras una imagen nueva del agente: el autoscaler crea y borra nodos con su llave, y el vigilante de nodos marca una máquina detenida. Después se miden los permisos de las tres llaves, como pide el repositorio, y se corrigen esta página y `requirements`.
6. `destroy` no deja nada facturando: `inventory` no encuentra nada del clúster en AWS.

## Lo más incierto

- **Las acciones exactas de IAM.** El proveedor de AWS hace llamadas que solo se conocen ejecutándolo; una acción que falta aparece como `UnauthorizedOperation` en medio de un `apply`, con su nombre. `ec2:Describe*` cubre todas las lecturas.
- **El disco de instalación.** La imagen oficial ya viene instalada, así que Talos no la instala de nuevo; `/dev/xvda` es el disco que nombra la guía de Talos para AWS. Una actualización podría necesitar otro nombre en máquinas Nitro, donde el disco es `/dev/nvme0n1`.
- **El tráfico no está en `cost`:** los LCUs de los balanceadores y los datos que salen de AWS se cobran aparte.
