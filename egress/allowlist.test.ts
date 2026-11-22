import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decide,
  entryKey,
  isPublicAddress,
  ListError,
  loadAllowList,
  localPorts,
  parseAllowList,
  parseAuthority,
  type Lookup,
} from "./allowlist";

const here = import.meta.dir;

const SAMPLE = `# comment line
local:8094
Git.Example.com:443   # trailing comment
github.com:22

[npm]
registry.npmjs.org:443

[pypi]
pypi.org:443
files.pythonhosted.org:443

[default]
[2001:db8::1]:443
`;

const keys = (text: string, add: string[] = []) => parseAllowList(text, add).map(entryKey);

function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ListError);
    return (e as Error).message;
  }
  throw new Error("expected a ListError");
}

describe("list parsing", () => {
  test("default entries apply without --egress-add, comments and blank lines are ignored", () => {
    expect(keys(SAMPLE)).toEqual(["local:8094", "git.example.com:443", "github.com:22", "[2001:db8::1]:443"]);
  });

  test("a named group applies only when asked for", () => {
    expect(keys(SAMPLE, ["npm"])).toContain("registry.npmjs.org:443");
    expect(keys(SAMPLE, ["npm"])).not.toContain("pypi.org:443");
    expect(keys(SAMPLE, ["npm", "pypi"])).toEqual(expect.arrayContaining(["pypi.org:443", "files.pythonhosted.org:443"]));
  });

  test("asking for default is accepted and changes nothing", () => {
    expect(keys(SAMPLE, ["default"])).toEqual(keys(SAMPLE));
  });

  test("a repeated entry is kept once", () => {
    expect(keys("github.com:22\nGITHUB.COM:22\n")).toEqual(["github.com:22"]);
  });

  test("an unknown group is rejected and the known ones are named", () => {
    const msg = errorOf(() => parseAllowList(SAMPLE, ["cargo"]));
    expect(msg).toContain("cargo");
    expect(msg).toContain("npm");
    expect(msg).toContain("pypi");
  });

  const malformed: [string, string, number][] = [
    ["missing port", "github.com:22\ngithub.com\n", 2],
    ["port out of range", "a.test:65536\n", 1],
    ["port zero", "a.test:0\n", 1],
    ["non-numeric port", "a.test:ssh\n", 1],
    ["wildcard", "\n\n*.github.com:443\n", 3],
    ["URL instead of host:port", "https://github.com:443\n", 1],
    ["two entries on one line", "a.test:1 b.test:2\n", 1],
    ["userinfo", "git@github.com:22\n", 1],
    ["bad group header", "[npm\n", 1],
    ["empty group name", "[]\n", 1],
    ["unbracketed IPv6", "::1:8094\n", 1],
    ["local with a name", "local:http\n", 1],
  ];
  for (const [name, text, line] of malformed) {
    test(`rejects ${name} and names line ${line}`, () => {
      const msg = errorOf(() => parseAllowList(text, []));
      expect(msg).toContain(`line ${line}`);
    });
  }

  test("collects the local ports for the relay", () => {
    expect(localPorts(parseAllowList("local:8094\nlocal:8092\ngithub.com:22\n", []))).toEqual([8092, 8094]);
  });
});

describe("list file", () => {
  test("a missing file is an error that names the example to copy", () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-list-"));
    try {
      const msg = errorOf(() => loadAllowList(join(dir, "nope.txt"), [], "/repo/egress/egress-allow.example.txt"));
      expect(msg).toContain(join(dir, "nope.txt"));
      expect(msg).toContain("/repo/egress/egress-allow.example.txt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("errors name the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-list-"));
    try {
      const file = join(dir, "list.txt");
      writeFileSync(file, "ok.test:1\nbroken\n");
      const msg = errorOf(() => loadAllowList(file, [], "x"));
      expect(msg).toContain(`${file}: line 2`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the shipped example parses to the decided defaults", () => {
    const text = readFileSync(join(here, "egress-allow.example.txt"), "utf8");
    expect(keys(text)).toEqual(["local:8094", "forge.example.org:443", "github.com:22"]);
    expect(keys(text, ["npm"])).toContain("registry.npmjs.org:443");
    expect(keys(text, ["pypi"])).toEqual(expect.arrayContaining(["pypi.org:443", "files.pythonhosted.org:443"]));
  });
});

describe("authority parsing", () => {
  test("host:port, case folded", () => {
    expect(parseAuthority("GitHub.com:22")).toEqual({ host: "github.com", port: 22 });
  });
  test("bracketed IPv6", () => {
    expect(parseAuthority("[::1]:443")).toEqual({ host: "::1", port: 443 });
  });
  for (const bad of ["github.com", "github.com:", ":22", "a b:1", "git@github.com:22", "github.com:+22", "github.com:22x", "[::1:443", "[zz]:1", "a\u0000b:1", "-a.test:1", "a..test:1"])
    test(`rejects ${JSON.stringify(bad)}`, () => expect(parseAuthority(bad)).toBeNull());
});

describe("address classes", () => {
  const nonPublic = [
    "127.0.0.1", "127.8.9.10", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.10", "169.254.169.254",
    "100.64.0.1", "100.127.255.255", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1",
    "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:192.168.0.1",
  ];
  for (const ip of nonPublic) test(`${ip} is not public`, () => expect(isPublicAddress(ip)).toBe(false));
  for (const ip of ["140.82.121.3", "188.114.96.0", "172.32.0.1", "100.128.0.1", "2606:4700::1", "::ffff:140.82.121.3"])
    test(`${ip} is public`, () => expect(isPublicAddress(ip)).toBe(true));
});

describe("decisions", () => {
  const entries = parseAllowList("github.com:22\nlocal:8094\n10.0.0.5:443\nlocalhost:9000\nlan.test:443\n", []);
  const calls: string[] = [];
  const lookup: Lookup = async (host) => {
    calls.push(host);
    const table: Record<string, { address: string; family: number }[]> = {
      "github.com": [{ address: "2606:50c0::1", family: 6 }, { address: "140.82.121.3", family: 4 }],
      "lan.test": [{ address: "192.168.1.20", family: 4 }],
    };
    if (!table[host]) throw new Error("ENOTFOUND");
    return table[host];
  };

  test("a listed name connects to the address resolved once, IPv4 first", async () => {
    calls.length = 0;
    expect(await decide({ host: "github.com", port: 22 }, entries, lookup)).toEqual({ allow: true, address: "140.82.121.3", port: 22 });
    expect(calls).toEqual(["github.com"]);
  });

  test("an unlisted name is denied without a DNS lookup", async () => {
    calls.length = 0;
    for (const host of ["evilgithub.com", "github.com.evil.test", "example.com"])
      expect((await decide({ host, port: 22 }, entries, lookup)).allow).toBe(false);
    expect((await decide({ host: "github.com", port: 443 }, entries, lookup)).allow).toBe(false);
    expect(calls).toEqual([]);
  });

  test("IP literals and localhost are denied unless that exact entry is listed", async () => {
    for (const [host, port] of [["127.0.0.1", 8094], ["::1", 8094], ["localhost", 8094], ["10.0.0.5", 80], ["192.168.1.20", 443]] as const)
      expect((await decide({ host, port }, entries, lookup)).allow).toBe(false);
    expect(await decide({ host: "10.0.0.5", port: 443 }, entries, lookup)).toEqual({ allow: true, address: "10.0.0.5", port: 443 });
    expect(await decide({ host: "localhost", port: 9000 }, entries, lookup)).toEqual({ allow: true, address: "127.0.0.1", port: 9000 });
  });

  test("a listed name that resolves to a private address is denied", async () => {
    const d = await decide({ host: "lan.test", port: 443 }, entries, lookup);
    expect(d.allow).toBe(false);
    if (!d.allow) expect(d.reason).toContain("192.168.1.20");
  });

  test("a listed name that does not resolve is denied", async () => {
    const d = await decide({ host: "gone.test", port: 1 }, parseAllowList("gone.test:1\n", []), lookup);
    expect(d.allow).toBe(false);
  });

  test("local:port reaches only that port on 127.0.0.1", async () => {
    expect(await decide({ host: "local", port: 8094 }, entries, lookup)).toEqual({ allow: true, address: "127.0.0.1", port: 8094 });
    expect((await decide({ host: "local", port: 8095 }, entries, lookup)).allow).toBe(false);
  });
});
