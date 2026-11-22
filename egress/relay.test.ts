import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = import.meta.dir;
let base: string;
let sock: string;
let echo: Server;
let echoPort: number;
let proxy: ReturnType<typeof Bun.spawn>;

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

async function freePort(): Promise<number> {
  const s = createServer();
  const port = await listen(s);
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function waitFor(cond: () => boolean, ms = 5000) {
  for (let t = 0; t < ms && !cond(); t += 50) await Bun.sleep(50);
  return cond();
}

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "pi-egress-relay-test-"));
  sock = join(base, "egress.sock");
  echo = createServer((c) => c.pipe(c));
  echoPort = await listen(echo);
  const list = join(base, "list.txt");
  writeFileSync(list, `127.0.0.1:${echoPort}\n`);
  proxy = Bun.spawn(["bun", join(here, "proxy.ts"), "--socket", sock, "--list", list, "--session", "relay-test"], {
    stdout: "inherit",
    stderr: "ignore",
  });
  expect(await waitFor(() => existsSync(sock))).toBe(true);
});

afterAll(() => {
  proxy?.kill();
  echo?.close();
  rmSync(base, { recursive: true, force: true });
});

describe("connect helper (ssh ProxyCommand)", () => {
  test("tunnels stdin and stdout to an allowed target", async () => {
    const c = Bun.spawn(["bun", join(here, "relay.ts"), "connect", "127.0.0.1", String(echoPort)], {
      env: { ...process.env, PI_EGRESS_SOCK: sock },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    c.stdin.write("over-the-helper\n");
    await c.stdin.flush();
    const reader = (c.stdout as ReadableStream<Uint8Array>).getReader();
    let out = "";
    while (!out.includes("over-the-helper")) {
      const { value, done } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    expect(out).toContain("over-the-helper");
    c.stdin.end();
    expect(await c.exited).toBe(0);
  });

  test("exits 1 and says why when the proxy denies the target", async () => {
    const c = Bun.spawn(["bun", join(here, "relay.ts"), "connect", "example.com", "22"], {
      env: { ...process.env, PI_EGRESS_SOCK: sock },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const err = await new Response(c.stderr).text();
    expect(await c.exited).toBe(1);
    expect(err).toContain("example.com:22");
    expect(err).toContain("403");
  });
});

describe("relay", () => {
  test("its proxy port carries a CONNECT to the host proxy", async () => {
    const port = await freePort();
    const ready = join(base, "ready");
    const r = Bun.spawn(["bun", join(here, "relay.ts"), "serve"], {
      env: { ...process.env, PI_EGRESS_SOCK: sock, PI_EGRESS_PROXY_PORT: String(port), PI_EGRESS_LOCAL_PORTS: "", PI_EGRESS_READY: ready },
      stdout: "inherit",
      stderr: "inherit",
    });
    try {
      expect(await waitFor(() => existsSync(ready))).toBe(true);
      const s = connect({ host: "127.0.0.1", port });
      let buf = "";
      s.on("data", (d) => (buf += d.toString()));
      s.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\n`);
      expect(await waitFor(() => buf.includes("\r\n\r\n"))).toBe(true);
      expect(buf).toStartWith("HTTP/1.1 200");
      s.write("relayed-bytes");
      expect(await waitFor(() => buf.includes("relayed-bytes"))).toBe(true);
      s.destroy();
    } finally {
      r.kill();
    }
  });

  test("refuses to start when a loopback forward collides with the proxy port", async () => {
    const r = Bun.spawn(["bun", join(here, "relay.ts"), "serve"], {
      env: { ...process.env, PI_EGRESS_SOCK: sock, PI_EGRESS_PROXY_PORT: "3128", PI_EGRESS_LOCAL_PORTS: "8094 3128" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const err = await new Response(r.stderr).text();
    expect(await r.exited).not.toBe(0);
    expect(err).toContain("3128");
  });

  test("refuses a malformed port list", async () => {
    const r = Bun.spawn(["bun", join(here, "relay.ts"), "serve"], {
      env: { ...process.env, PI_EGRESS_SOCK: sock, PI_EGRESS_PROXY_PORT: "3128", PI_EGRESS_LOCAL_PORTS: "8094 abc" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const err = await new Response(r.stderr).text();
    expect(await r.exited).not.toBe(0);
    expect(err).toContain("abc");
  });
});
