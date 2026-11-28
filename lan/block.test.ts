import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

const here = import.meta.dir;
const image = process.env.PI_SANDBOX_IMAGE ?? "pi-sandbox";
const net = `pi-sandbox-net-test-${process.pid}`;
const rootless = `${process.env.XDG_RUNTIME_DIR ?? ""}/docker.sock`;
const env = { ...process.env, ...(!process.env.DOCKER_HOST && existsSync(rootless) ? { DOCKER_HOST: `unix://${rootless}` } : {}) };

// Not spawnSync: the target server below answers from this process.
async function docker(...args: string[]) {
  const run = Bun.spawn(["docker", ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { code, out: out.trim(), err: err.trim() };
}

const hardened = ["--cap-drop=ALL", "--security-opt=no-new-privileges"];
const inBlockedNetwork = (...command: string[]) => docker("run", "--rm", "--network", `container:${net}`, ...hardened, ...command);
const ready = async () => (await docker("exec", net, "test", "-f", "/tmp/lan-block-ready")).code === 0;

let lanAddress: string;
let target: ReturnType<typeof Bun.serve>;
const fetchTarget = () => ["--entrypoint", "curl", image, "-s", "-m", "5", `http://${lanAddress}:${target.port}/`];

beforeAll(async () => {
  const addresses = Object.values(networkInterfaces()).flatMap((list) => list ?? []);
  const lan = addresses.find((a) => a.family === "IPv4" && !a.internal);
  if (!lan) throw new Error("this test needs a non-loopback IPv4 address on the host");
  lanAddress = lan.address;
  target = Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: () => new Response("LAN-TARGET") });
  const started = await docker(
    "run", "-d", "--rm", "--name", net, "--user", "0:0", "--cap-drop=ALL", "--cap-add=NET_ADMIN", "--security-opt=no-new-privileges",
    "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=1m", "-v", `${join(here, "block.sh")}:/opt/pi-lan/block.sh:ro`,
    "--dns", "1.1.1.1", "--dns", "2606:4700:4700::1111", "-e", "PI_LAN_PREFIXES6=2a00:db9:1::/64 2a00:db9:2::/56;reboot nonsense",
    "--entrypoint", "/bin/sh", image, "/opt/pi-lan/block.sh",
  );
  if (started.code !== 0) throw new Error(`the firewall container did not start: ${started.err}`);
  for (let i = 0; i < 100 && !(await ready()); i++) await Bun.sleep(100);
}, 60_000);

afterAll(async () => {
  await docker("rm", "-f", net);
  target?.stop(true);
});

describe("lan/block.sh", () => {
  test("a container on the default network reaches this machine's LAN address", async () => {
    expect((await docker("run", "--rm", ...hardened, ...fetchTarget())).out).toBe("LAN-TARGET");
  }, 60_000);

  test("a container sharing the firewall's network is refused there", async () => {
    expect(await ready()).toBe(true);
    const blocked = await inBlockedNetwork(...fetchTarget());
    expect(blocked.out).toBe("");
    expect(blocked.code).toBe(7);
  }, 60_000);

  test("that container cannot change the rules, as root either", async () => {
    expect((await inBlockedNetwork("--user", "0:0", "--entrypoint", "iptables", image, "-F", "OUTPUT")).code).not.toBe(0);
    expect((await inBlockedNetwork("--user", "0:0", ...fetchTarget())).code).toBe(7);
  }, 60_000);

  test("the configured resolvers stay reachable for names only, ahead of the refusals", async () => {
    const rules = (await docker("exec", net, "iptables", "-S", "OUTPUT")).out.split("\n");
    const resolvers = (await docker("exec", net, "cat", "/etc/resolv.conf")).out.split("\n").flatMap((line) => {
      const [key, value] = line.trim().split(/\s+/);
      return key === "nameserver" && /^\d+\.\d+\.\d+\.\d+$/.test(value ?? "") ? [value!] : [];
    });
    expect(resolvers.length).toBeGreaterThan(0);
    const firstRefusal = rules.findIndex((rule) => rule.includes("-j REJECT"));
    for (const resolver of resolvers) {
      for (const protocol of ["udp", "tcp"]) {
        const at = rules.findIndex((rule) => rule.includes(`-d ${resolver}/32`) && rule.includes(`-p ${protocol}`) && rule.includes("--dport 53") && rule.includes("-j ACCEPT"));
        expect(at, `${protocol} 53 to ${resolver}`).toBeGreaterThan(-1);
        expect(at).toBeLessThan(firstRefusal);
      }
    }
    expect(rules.filter((rule) => rule.includes("-j ACCEPT") && !rule.includes("--dport 53") && !rule.includes("-o lo"))).toEqual([]);
    for (const range of ["10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16"]) {
      expect(rules.some((rule) => rule.includes(`-d ${range}`) && rule.includes("-j REJECT")), range).toBe(true);
    }
  }, 60_000);

  test("IPv6 passes to public addresses only: the host's own prefixes and the reserved ranges are refused", async () => {
    const rules = (await docker("exec", net, "ip6tables", "-S", "OUTPUT")).out.split("\n");
    const at = (text: string) => rules.findIndex((rule) => rule.includes(text));
    const everythingElse = at("! -d 2000::/3 -j REJECT");
    expect(everythingElse).toBe(rules.length - 1);
    for (const refused of ["-d 2a00:db9:1::/64 -j REJECT", "-d 2001:db8::/32 -j REJECT", "-d 2002::/16 -j REJECT", "-d 2001::/32 -j REJECT"]) {
      expect(at(refused), refused).toBeGreaterThan(-1);
    }
    expect(rules.some((rule) => /reboot|nonsense|db9:2/.test(rule))).toBe(false);
    for (const protocol of ["udp", "tcp"]) {
      const names = rules.findIndex((rule) => rule.includes("-d 2606:4700:4700::1111/128") && rule.includes(`-p ${protocol}`) && rule.includes("--dport 53") && rule.includes("-j ACCEPT"));
      expect(names, `${protocol} 53 to the IPv6 resolver`).toBeGreaterThan(-1);
      expect(names).toBeLessThan(rules.findIndex((rule) => rule.includes("-j REJECT")));
    }
    expect(rules.filter((rule) => rule.includes("-j ACCEPT") && !rule.includes("--dport 53") && !rule.includes("-o lo"))).toEqual([]);
  }, 60_000);

  test("the script is the one pi-docker mounts", () => {
    expect(readFileSync(join(here, "..", "pi-docker"), "utf8").includes("lan/block.sh:/opt/pi-lan/block.sh:ro")).toBe(true);
  });
});
