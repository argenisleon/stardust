# AWS

stardust uses AWS as flat machines: EC2 instances in a network of the cluster's own, security groups, Elastic IPs and Network Load Balancers. It does not use EKS or Auto Scaling groups.

> **Not tested on a real account yet** (see [Tested](#tested)). The configuration passes `tofu validate` and a `tofu plan` with the AWS provider, the official Talos image of the region is found, and the unit tests pass. Nothing has been created on AWS: the IAM permissions are written from the AWS provider and the IAM reference, not measured, and volumes, the node guard, the inventory and the witness are not there yet ([What is not there yet](#what-is-not-there-yet)).

## How it differs from the other clouds

- **No image to upload.** Sidero Labs publishes an official Talos image (AMI) in each region, listed in the `cloud-images.json` of every Talos release. OpenTofu reads that list during `plan` and picks the image of the region, so there is nothing to prepare, unlike [Google Cloud](google-cloud.md). In a region without an official image, `plan` stops and says so; `providers.aws.ami` gives an image of your own.
- **A network of its own.** Each cluster creates its VPC (`10.0.0.0/16`), an internet gateway and one public subnet in one availability zone (the region's `a`, or `providers.aws.zone`). Deleting the cluster deletes the network too; nothing touches the account's default VPC.
- **Private network.** As on Google Cloud, the public address is not on the machine but translated by AWS. The nodes talk to each other over the VPC, without WireGuard, and the public address is for managing the cluster.
- **Elastic IPs.** Each node and each load balancer has a fixed address, so a node keeps it when a resize stops and starts the machine. AWS charges every public IPv4 address, 3.65 USD per month.
- **Network Load Balancers.** The API of a cluster with 3 control plane nodes and each pool with `loadBalancer` get a Network Load Balancer with a fixed address, so the address a standby's DNS points to does not change. Each has a security group: on the API one, only `adminCidrs` and the nodes get in. The balancers do not keep the client's address (`preserve_client_ip` off), because AWS does not let a machine reach itself through a balancer that keeps it, and the control plane reaches the API that way. So the apps see the balancer's private address, not the visitor's.
- **Resizes in place.** A change of size stops the machine, changes its type and starts it again, with the same disk and address; a machine can go down in size too (`downsize: any`).
- **The deploy key is two values.** `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, as every AWS tool reads them. A key kept in the cluster (the autoscaler's) is one value, `<access key id>:<secret access key>`.

| Size | Type | Approx. USD/month (us-east-1, on demand) |
|---|---|---|
| `small` (2 vCPU / 4 GB) | `c6a.large` | 55.85 |
| `medium` (4 vCPU / 8 GB) | `c6a.xlarge` | 111.69 |
| `large` (8 vCPU / 16 GB) | `c6a.2xlarge` | 223.38 |

C6a is the only family with exactly these shapes that does not burst; Talos does not run on T2. Per node, add 3.65 USD for the address and 4 USD for the disk (50 GB of gp3). Each load balancer costs about 16.43 USD plus 3.65 USD for its address, and AWS charges its traffic (LCUs) apart, which `cost` does not include. Other regions cost more: about 12% in `eu-west-1`, 20% in `eu-central-1` and 59% in `sa-east-1` (approximate factors in the catalog).

## 1. Credentials

Create an IAM user only for stardust at <https://console.aws.amazon.com/iam/home#/users>, attach to it a policy with the actions `requirements` lists (below, the one of [`examples/aws-ha.yaml`](../examples/aws-ha.yaml)), and create an access key for it ("Application running outside AWS"). Never the key of the root user: `check` refuses it.

Enter both values with `credentials` (the local page): `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. `check` asks AWS who the key is (`GetCallerIdentity`) and tries some calls with `DryRun`, which answers whether the key may make them without doing anything.

<details>
<summary>The policy of the deploy key, for a cluster with load balancers</summary>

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

The second statement lets the first load balancer of the account create the role AWS uses for them; once it exists it is not needed. Without load balancers (one control plane node, no pool with `loadBalancer`), leave out every `elasticloadbalancing` action and that statement.

</details>

With autoscaling, the autoscaler has a key of its own, of another IAM user: [tokens.md](tokens.md#aws).

## 2. Deploy

```bash
stardust plan examples/aws-ha.yaml
stardust apply examples/aws-ha.yaml
```

Or `plan` and `apply` from the agent. The first `plan` downloads the AWS provider of OpenTofu. Nothing else is different from the other clouds.

## What is not there yet

| Piece | State |
|---|---|
| Volumes (`platform.storage`) and with them PostgreSQL, MySQL, Redis and Convex | The spec refuses them on AWS: the EBS disk driver is the next step |
| Node guard (marks a node whose machine is off) | Not on AWS: it needs a new agent image |
| Inventory (`inventory`) | Does not read AWS accounts yet |
| Witness on AWS | A witness goes on Hetzner, Vultr, DigitalOcean or Google Cloud; it can watch a cluster on AWS |
| Cache (`cache`) | Only on DigitalOcean, as before |
| Deploy from a workflow (`ci`) | Only on DigitalOcean, as before |

## Tested

Nothing on a real AWS account yet. What was checked, on 2026-12-11:

- The configuration of `examples/aws-ha.yaml` passes `tofu validate` with the AWS provider 6, and `tofu plan` (with AWS's credential check skipped, so nothing was asked of AWS) creates 75 resources and picks `ami-0bceced1945c81880`, the official image of Talos v1.14.7 in `us-east-1`.
- In a region without an official image (`mx-central-1`), `plan` stops with "Talos v1.14.7 has no official image in mx-central-1: choose another region, or give providers.aws.ami."
- The SigV4 signature of stardust's own calls (`check`, `power_on`, the machine sizes) matches AWS's test suite.

### What a first real test must confirm

1. Talos boots from the official image on `c6a.large` and takes its configuration over the Elastic IP once it is associated.
2. The control plane reaches the API through its balancer with `preserve_client_ip` off, and the nodes accept the balancer's health checks through the rule that names its security group.
3. A resize with `rollout` keeps the address and the disk.
4. The autoscaler creates and deletes nodes with its key, and the actions it needs. Then the permissions of both keys are measured, as the repository asks, and this page and `requirements` are corrected.
5. `destroy` leaves nothing billing: no instance, Elastic IP, load balancer or VPC with the tag `stardust-cluster`.

## The most uncertain

- **The exact IAM actions.** The AWS provider makes calls that are only known by running it; a missing action shows up as `UnauthorizedOperation` in the middle of an `apply`, with its name. `ec2:Describe*` covers every read.
- **The install disk.** The official image is already installed, so Talos does not install it again; `/dev/xvda` is the disk the Talos guide for AWS names. An upgrade may need another name on Nitro machines, where the disk is `/dev/nvme0n1`.
- **The machine prices** are list prices from memory of the public price list, not read from AWS's price API.
