import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { autoscalerCredentials } from "../src/autoscaler.js";
import { awsQuery, parseAwsKey, parseInstances, signV4 } from "../src/aws.js";
import { checkCredentials } from "../src/check.js";
import { compile } from "../src/compile.js";
import { estimate } from "../src/cost.js";
import { requirements } from "../src/requirements.js";
import { parseSpec } from "../src/spec.js";

const example = () => parseSpec(readFileSync("examples/aws-ha.yaml", "utf8"));
type Tf = { resource: Record<string, Record<string, Record<string, unknown>>>; data?: Record<string, Record<string, unknown>>; provider: Record<string, unknown>; output: Record<string, { value: unknown }> };
const tf = (extra = "") => compile(parseSpec(readFileSync("examples/aws-ha.yaml", "utf8") + extra)) as unknown as Tf;

test("SigV4 signs as AWS's own test suite (post-x-www-form-urlencoded)", () => {
  const h = signV4({ id: "AKIDEXAMPLE", secret: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" }, {
    service: "service", region: "us-east-1", host: "example.amazonaws.com", body: "Param1=value1",
    now: new Date("2015-08-30T12:36:00Z"), contentType: "application/x-www-form-urlencoded",
  });
  assert.match(h.authorization!, /Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a$/);
});

test("a key kept in the cluster is <id>:<secret>, and the autoscaler gets it as the two AWS variables", () => {
  assert.equal(typeof parseAwsKey("nope"), "string");
  // Made up, and built here so that no line looks like a real key to a secret scanner.
  const id = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
  assert.deepEqual(parseAwsKey(`${id}:${"abcd".repeat(10)}`), { id, secret: "abcd".repeat(10) });
  const own = `${["AKIA", "OWNKEYOWNKEYOWNK"].join("")}:${"o".repeat(40)}`;
  const env = { STARDUST_AUTOSCALER_TOKEN: own, AWS_ACCESS_KEY_ID: "AKIADEPLOYDEPLOYDEPL", AWS_SECRET_ACCESS_KEY: "deploysecret" };
  assert.deepEqual(autoscalerCredentials(example(), ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"], env), { AWS_ACCESS_KEY_ID: own.split(":")[0], AWS_SECRET_ACCESS_KEY: "o".repeat(40) });
  assert.throws(() => autoscalerCredentials(example(), [], { ...env, STARDUST_AUTOSCALER_TOKEN: `AKIADEPLOYDEPLOYDEPL:${"x".repeat(40)}` }), /key of its own/);
});

test("DescribeInstances answers are read machine by machine, with state and tags", () => {
  const xml = `<DescribeInstancesResponse><reservationSet><item><instancesSet>
    <item><instanceId>i-0aaa</instanceId><instanceState><code>80</code><name>stopped</name></instanceState><instanceType>c6a.large</instanceType>
      <placement><availabilityZone>us-east-1a</availabilityZone></placement>
      <tagSet><item><key>Name</key><value>orbit-aws-cp-1</value></item><item><key>stardust-cluster</key><value>orbit-aws</value></item></tagSet></item>
    <item><instanceId>i-0bbb</instanceId><instanceState><code>16</code><name>running</name></instanceState><instanceType>c6a.large</instanceType>
      <tagSet><item><key>Name</key><value>orbit-aws-web-1</value></item></tagSet></item>
  </instancesSet></item></reservationSet></DescribeInstancesResponse>`;
  const found = parseInstances(xml);
  assert.deepEqual(found.map((i) => [i.id, i.name, i.state]), [["i-0aaa", "orbit-aws-cp-1", "stopped"], ["i-0bbb", "orbit-aws-web-1", "running"]]);
  assert.equal(found[0]!.zone, "us-east-1a");
  assert.equal(found[0]!.tags["stardust-cluster"], "orbit-aws");
});

test("AWS: a network of its own, an Elastic IP per node, and the official Talos image of the region", () => {
  const c = tf();
  assert.equal(c.resource.aws_subnet!.cluster!.availability_zone, "us-east-1a");
  assert.deepEqual(Object.keys(c.resource.aws_instance!), ["cp_1", "cp_2", "cp_3", "web_1", "web_2"]);
  assert.match(String(c.resource.aws_instance!.cp_1!.ami), /data\.http\.talos_images.*"us-east-1"/);
  assert.match(String(c.data!.http!.talos_images && (c.data!.http!.talos_images as { url: string }).url), /releases\/download\/v1\.\d+\.\d+\/cloud-images\.json$/);
  assert.equal(c.resource.aws_instance!.cp_1!.associate_public_ip_address, false);
  assert.deepEqual(c.resource.aws_instance!.cp_1!.lifecycle, { ignore_changes: ["ami"] }, "a new Talos version upgrades in place");
  assert.deepEqual(c.provider, { aws: { region: "us-east-1", default_tags: [{ tags: { "stardust-cluster": "orbit-aws" } }] } });
  assert.equal(c.output.nodes!.value && (c.output.nodes!.value as Record<string, string>)["orbit-aws-cp-1"], "${aws_eip.cp_1.public_ip}");
  // A given image replaces the lookup, and the http provider is then not needed.
  const own = tf("providers: { aws: { ami: ami-0123456789abcdef0, zone: us-east-1b } }\n");
  assert.equal(own.resource.aws_instance!.cp_1!.ami, "ami-0123456789abcdef0");
  assert.equal(own.data?.http, undefined);
  assert.equal(own.resource.aws_subnet!.cluster!.availability_zone, "us-east-1b");
});

test("AWS: the API balancer is a Network Load Balancer with a security group, a fixed address and no client address kept", () => {
  const c = tf();
  const api = c.resource.aws_lb!.lb_api!;
  assert.equal(api.load_balancer_type, "network");
  assert.deepEqual(api.security_groups, ["${aws_security_group.lb_api.id}"], "a balancer made without a group can never get one");
  assert.equal(c.resource.aws_lb_target_group!.lb_api_6443!.preserve_client_ip, "false", "the control plane reaches the API through it");
  // Only the administrators and the nodes reach the API through the balancer; the nodes take only what it sends.
  const lbRules = Object.entries(c.resource.aws_vpc_security_group_ingress_rule!).filter(([k]) => k.startsWith("lb_api_6443_"));
  assert.deepEqual(lbRules.map(([, r]) => r.cidr_ipv4).slice(0, 2), ["203.0.113.7/32", "${aws_eip.cp_1.public_ip}/32"]);
  assert.equal(c.resource.aws_vpc_security_group_ingress_rule!.kube_api_lb_api!.referenced_security_group_id, "${aws_security_group.lb_api.id}");
  assert.equal(c.output.api_endpoint!.value, "https://${aws_eip.lb_api.public_ip}:6443");
  assert.equal(c.output.load_balancers!.value && (c.output.load_balancers!.value as Record<string, string>).web, "${aws_eip.lb_web.public_ip}");
  // Names of balancers and target groups fit AWS's 32 characters.
  const long = compile(parseSpec(readFileSync("examples/aws-ha.yaml", "utf8").replace("name: orbit-aws", "name: a-very-long-cluster-name-here"))) as unknown as Tf;
  for (const r of [...Object.values(long.resource.aws_lb!), ...Object.values(long.resource.aws_lb_target_group!)]) assert.ok(String(r.name).length <= 32, String(r.name));
});

test("AWS: Talos is told its public address and AWS's time server, and is configured once its address is associated", () => {
  const apply = tf().resource.talos_machine_configuration_apply!.cp_1!;
  assert.deepEqual(apply.depends_on, ["aws_eip_association.cp_1"]);
  const patch = JSON.parse((apply.config_patches as string[])[0]!);
  assert.deepEqual(patch.machine.certSANs, ["${aws_eip.cp_1.public_ip}"]);
  assert.deepEqual(patch.machine.time, { servers: ["169.254.169.123"] });
});

test("AWS: the spec refuses volumes for now, and an availability zone or AMI that is not one", () => {
  const base = readFileSync("examples/aws-ha.yaml", "utf8");
  assert.throws(() => parseSpec(`${base}platform: { storage: true }\n`), /storage is only available/);
  assert.throws(() => parseSpec(`${base}providers: { aws: { zone: us-east-1 } }\n`), /availability zone/);
  assert.throws(() => parseSpec(`${base}providers: { aws: { ami: talos } }\n`), /AMI id/);
});

test("AWS: the cost counts machines, an address and a disk per node, and the balancers", () => {
  const e = estimate(example());
  assert.deepEqual(Object.keys(e.totals), ["USD"]);
  assert.ok(e.lines.some((l) => /public IPv4 address/.test(l.item) && l.quantity === 5));
  assert.ok(e.lines.some((l) => /gp3 disk/.test(l.item)));
  assert.equal(e.lines.filter((l) => /load balancer/.test(l.item)).length, 2);
});

test("AWS: the deploy key may create what the spec creates; the autoscaler's cannot create networks or balancers", () => {
  const list = requirements(example());
  const deploy = list.find((r) => r.name === "AWS_ACCESS_KEY_ID")!;
  assert.equal(deploy.kept, "local");
  for (const a of ["ec2:RunInstances", "ec2:CreateVpc", "elasticloadbalancing:CreateLoadBalancer", "ec2:Describe*"]) assert.match(deploy.permissions.join(";"), new RegExp(a.replace("*", "\\*")));
  const auto = list.find((r) => r.name === "STARDUST_AUTOSCALER_TOKEN")!.permissions.join(";");
  assert.match(auto, /ec2:RunInstances/);
  assert.doesNotMatch(auto, /CreateVpc|CreateSecurityGroup|CreateLoadBalancer|CreateTargetGroup/);
});

/** Answers each AWS call as an IAM user that may do everything but create networks. */
const fakeAws = (deny: string[] = []) => async (_url: string, init?: RequestInit): Promise<Response> => {
  const body = new URLSearchParams(String(init?.body));
  const action = body.get("Action")!;
  if (action === "GetCallerIdentity") return new Response("<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::123456789012:user/stardust</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>");
  const code = deny.includes(action) ? "UnauthorizedOperation" : "DryRunOperation";
  return new Response(`<Response><Errors><Error><Code>${code}</Code><Message>x</Message></Error></Errors></Response>`, { status: code === "DryRunOperation" ? 412 : 403 });
};

test("check tries the AWS keys with DryRun, creating nothing", async () => {
  const env = { AWS_ACCESS_KEY_ID: "AKIADEPLOYDEPLOYDEPL", AWS_SECRET_ACCESS_KEY: "s".repeat(40), STARDUST_AUTOSCALER_TOKEN: `AKIAOWNKEYOWNKEYOWNK:${"o".repeat(40)}` };
  const ok = await checkCredentials(example(), env, fakeAws(["CreateVpc"]));
  assert.equal(ok.find((r) => r.name === "AWS_ACCESS_KEY_ID")!.status, "failed", "the deploy key must create networks");
  assert.equal(ok.find((r) => r.name === "STARDUST_AUTOSCALER_TOKEN")!.status, "ok");
  const wide = await checkCredentials(example(), env, fakeAws());
  assert.equal(wide.find((r) => r.name === "AWS_ACCESS_KEY_ID")!.status, "ok");
  assert.equal(wide.find((r) => r.name === "STARDUST_AUTOSCALER_TOKEN")!.status, "warning", "an autoscaler key that can create networks has too much");
  const sent: string[] = [];
  await awsQuery({ id: "AKIAX", secret: "y" }, { service: "ec2", region: "us-east-1", params: { Action: "DescribeInstances" } }, async (url, init) => {
    sent.push(url, String(init?.body));
    return new Response("<x/>");
  });
  assert.deepEqual(sent, ["https://ec2.us-east-1.amazonaws.com/", "Action=DescribeInstances&Version=2016-11-15"]);
});
