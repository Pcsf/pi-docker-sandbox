import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = import.meta.dir;
let base: string;
let sock: string;
let list: string;
let echo: Server;
let echoPort: number;
let closedPort: number;
let http: ReturnType<typeof Bun.serve>;
let proxy: ReturnType<typeof Bun.spawn>;
let logText = "";

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

async function waitFor(cond: () => boolean, ms = 5000) {
  for (let t = 0; t < ms && !cond(); t += 50) await Bun.sleep(50);
  return cond();
}

async function collect(stream: ReadableStream<Uint8Array>, sink: (s: string) => void) {
  const dec = new TextDecoder();
  for await (const chunk of stream) sink(dec.decode(chunk, { stream: true }));
}

type Conn = { sock: Socket; head: string; rest: Buffer; closed: Promise<void> };

// Sends raw bytes to the proxy and resolves once a full response head or the
// connection end has arrived.
function send(data: string | Buffer, path = sock): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const s = connect({ path });
    let buf = Buffer.alloc(0);
    let done = false;
    const closed = new Promise<void>((r) => s.on("close", () => r()));
    const finish = () => {
      if (done) return;
      done = true;
      s.removeListener("data", onData);
      const i = buf.indexOf("\r\n\r\n");
      const head = i < 0 ? buf.toString("latin1") : buf.subarray(0, i).toString("latin1");
      resolve({ sock: s, head, rest: i < 0 ? Buffer.alloc(0) : buf.subarray(i + 4), closed });
    };
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (buf.includes("\r\n\r\n")) finish();
    };
    s.on("data", onData);
    s.on("end", finish);
    s.on("close", finish);
    s.on("error", (e) => (done ? undefined : reject(e)));
    s.write(data);
  });
}

function readUntil(s: Socket, needle: string, initial = Buffer.alloc(0)): Promise<string> {
  return new Promise((resolve) => {
    let buf = initial;
    if (buf.includes(needle)) return resolve(buf.toString());
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (buf.includes(needle)) {
        s.removeListener("data", onData);
        resolve(buf.toString());
      }
    };
    s.on("data", onData);
    s.on("close", () => resolve(buf.toString()));
  });
}

const status = (head: string) => Number(head.split(" ")[1]);
const connectReq = (target: string) => `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`;

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "pi-egress-test-"));
  sock = join(base, "egress.sock");
  list = join(base, "egress-allow.txt");

  echo = createServer((c) => c.pipe(c));
  echoPort = await listen(echo);
  const closed = createServer();
  closedPort = await listen(closed);
  await new Promise<void>((r) => closed.close(() => r()));

  http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      return Response.json({
        path: u.pathname + u.search,
        host: req.headers.get("host"),
        proxyAuth: req.headers.get("proxy-authorization"),
        proxyConn: req.headers.get("proxy-connection"),
      });
    },
  });

  writeFileSync(
    list,
    `127.0.0.1:${echoPort}\n127.0.0.1:${http.port}\n127.0.0.1:${closedPort}\nlocal:${http.port}\ngithub.com:22\n[extra]\n127.0.0.1:1\n`,
  );
  proxy = Bun.spawn(
    ["bun", join(here, "proxy.ts"), "--socket", sock, "--list", list, "--session", "test-session", "--header-timeout-ms", "1000"],
    { stdout: "inherit", stderr: "pipe" },
  );
  collect(proxy.stderr as ReadableStream<Uint8Array>, (s) => (logText += s));
  expect(await waitFor(() => existsSync(sock))).toBe(true);
});

afterAll(() => {
  proxy?.kill();
  echo?.close();
  http?.stop(true);
  rmSync(base, { recursive: true, force: true });
});

describe("socket", () => {
  test("is private to the user", () => {
    expect(statSync(sock).mode & 0o777).toBe(0o600);
  });
});

describe("CONNECT", () => {
  test("tunnels to an allow-listed host:port", async () => {
    const c = await send(connectReq(`127.0.0.1:${echoPort}`));
    expect(status(c.head)).toBe(200);
    c.sock.write("ping-through-tunnel");
    expect(await readUntil(c.sock, "ping-through-tunnel", c.rest)).toContain("ping-through-tunnel");
    c.sock.destroy();
    expect(await waitFor(() => logText.includes(`test-session: allowed CONNECT 127.0.0.1:${echoPort}`))).toBe(true);
  });

  test("bytes sent with the CONNECT request reach the remote", async () => {
    const c = await send(connectReq(`127.0.0.1:${echoPort}`) + "early-bytes");
    expect(status(c.head)).toBe(200);
    expect(await readUntil(c.sock, "early-bytes", c.rest)).toContain("early-bytes");
    c.sock.destroy();
  });

  for (const target of ["evilgithub.com:22", "github.com.evil.test:22", "github.com:443", "GITHUB.COM:443", "example.com:443"]) {
    test(`denies ${target} with 403 and a log line`, async () => {
      const c = await send(connectReq(target));
      expect(status(c.head)).toBe(403);
      await c.closed;
      expect(await waitFor(() => logText.includes(`test-session: denied CONNECT ${target.toLowerCase()}`))).toBe(true);
    });
  }

  test("an entry in a group that was not asked for is denied", async () => {
    const c = await send(connectReq("127.0.0.1:1"));
    expect(status(c.head)).toBe(403);
  });

  test("an allowed target that refuses the connection gets 502", async () => {
    const c = await send(connectReq(`127.0.0.1:${closedPort}`));
    expect(status(c.head)).toBe(502);
  });
});

describe("no reach to unlisted host or LAN services", () => {
  const targets = () => [`localhost:${echoPort}`, `[::1]:${echoPort}`, `127.0.0.2:${echoPort}`, `2130706433:${echoPort}`, `0177.0.0.1:${echoPort}`, `169.254.169.254:80`, `192.168.1.1:80`];
  test("loopback aliases, other loopback addresses and private addresses are denied unless listed exactly", async () => {
    for (const target of targets()) {
      const c = await send(connectReq(target));
      expect([target, status(c.head)]).toEqual([target, 403]);
    }
  });

  test("the same rule applies to plain HTTP", async () => {
    const c = await send(`GET http://localhost:${http.port}/ HTTP/1.1\r\nHost: localhost:${http.port}\r\n\r\n`);
    expect(status(c.head)).toBe(403);
  });
});

describe("plain HTTP proxying", () => {
  test("forwards an allowed request in origin form with proxy headers removed", async () => {
    const c = await send(
      `GET http://127.0.0.1:${http.port}/hello?x=1 HTTP/1.1\r\nHost: wrong.example\r\nProxy-Authorization: Basic eDp5\r\nProxy-Connection: keep-alive\r\n\r\n`,
    );
    expect(status(c.head)).toBe(200);
    const body = await readUntil(c.sock, "}", c.rest);
    const json = JSON.parse(body.slice(body.indexOf("{")));
    expect(json).toEqual({ path: "/hello?x=1", host: `127.0.0.1:${http.port}`, proxyAuth: null, proxyConn: null });
    c.sock.destroy();
    expect(await waitFor(() => logText.includes(`test-session: allowed GET 127.0.0.1:${http.port}`))).toBe(true);
  });

  test("forwards a request body", async () => {
    const res = await fetch(`http://127.0.0.1:${http.port}/posted`, {
      method: "POST",
      body: "payload",
      proxy: `http://127.0.0.1:${await relayLessProxyPort()}`,
    } as RequestInit);
    expect((await res.json()).path).toBe("/posted");
  });

  test("denies an unlisted host with 403 and a log line", async () => {
    const c = await send("GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n");
    expect(status(c.head)).toBe(403);
    expect(await waitFor(() => logText.includes("test-session: denied GET example.com:80"))).toBe(true);
  });

  test("an https:// URL without CONNECT is refused", async () => {
    const c = await send(`GET https://127.0.0.1:${http.port}/ HTTP/1.1\r\nHost: x\r\n\r\n`);
    expect(status(c.head)).toBe(400);
  });

  test("an origin-form request is refused", async () => {
    const c = await send("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    expect(status(c.head)).toBe(400);
  });
});

describe("loopback forwards", () => {
  test("local:port reaches that port on 127.0.0.1", async () => {
    const c = await send(connectReq(`local:${http.port}`));
    expect(status(c.head)).toBe(200);
    c.sock.write(`GET /via-local HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
    const body = await readUntil(c.sock, "}", c.rest);
    expect(body).toContain('"path":"/via-local"');
    c.sock.destroy();
  });

  test("a local port that is not listed is refused", async () => {
    const c = await send(connectReq(`local:${echoPort}`));
    expect(status(c.head)).toBe(403);
    expect(await waitFor(() => logText.includes(`test-session: denied CONNECT local:${echoPort}`))).toBe(true);
  });
});

describe("hostile clients", () => {
  test("an oversized request line is refused with 431", async () => {
    const c = await send("GET http://" + "a".repeat(20000));
    expect(status(c.head)).toBe(431);
    await c.closed;
  });

  test("an oversized header block is refused with 431", async () => {
    const headers = Array.from({ length: 400 }, (_, i) => `X-Pad-${i}: ${"v".repeat(60)}\r\n`).join("");
    const c = await send(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n${headers}\r\n`);
    expect(status(c.head)).toBe(431);
  });

  const malformed: [string, () => string][] = [
    ["garbage request line", () => "hello\r\n\r\n"],
    ["binary bytes", () => "\x00\x01\x02\xff\r\n\r\n"],
    ["header without a colon", () => `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nnot a header\r\n\r\n`],
    ["missing HTTP version", () => `CONNECT 127.0.0.1:${echoPort}\r\n\r\n`],
    ["bad port", () => "CONNECT github.com:99999 HTTP/1.1\r\n\r\n"],
    ["userinfo in the target", () => `GET http://user@127.0.0.1:${http.port}/ HTTP/1.1\r\n\r\n`],
    ["control character in the target", () => "CONNECT git\x01hub.com:22 HTTP/1.1\r\n\r\n"],
  ];
  for (const [name, req] of malformed)
    test(`refuses a ${name} with 400`, async () => {
      const c = await send(req());
      expect(status(c.head)).toBe(400);
    });

  test("a client that closes mid-header does not disturb the proxy", async () => {
    const s = connect({ path: sock });
    s.write("CONNECT 127.0.0.1:");
    s.destroy();
    const c = await send(connectReq(`127.0.0.1:${echoPort}`));
    expect(status(c.head)).toBe(200);
    c.sock.destroy();
  });

  test("a stuck client does not block others and is dropped with 408", async () => {
    const stuck = connect({ path: sock });
    let stuckData = "";
    stuck.on("data", (d) => (stuckData += d.toString()));
    const stuckClosed = new Promise<void>((r) => stuck.on("close", () => r()));
    stuck.write("CONNECT 127.0.0.1:");
    await Bun.sleep(100);
    const started = Date.now();
    const c = await send(connectReq(`127.0.0.1:${echoPort}`));
    expect(status(c.head)).toBe(200);
    expect(Date.now() - started).toBeLessThan(500);
    c.sock.destroy();
    await stuckClosed;
    expect(stuckData).toStartWith("HTTP/1.1 408");
  });

  test("the proxy is still serving after all of the above", async () => {
    expect(proxy.exitCode).toBeNull();
    const c = await send(connectReq(`127.0.0.1:${echoPort}`));
    expect(status(c.head)).toBe(200);
    c.sock.destroy();
  });
});

describe("lifetime", () => {
  test("exits and removes its socket when the parent session dies", async () => {
    const psock = join(base, "parent.sock");
    const parent = Bun.spawn(["sleep", "60"]);
    const p = Bun.spawn(
      ["bun", join(here, "proxy.ts"), "--socket", psock, "--list", list, "--session", "parent-test", "--parent", String(parent.pid)],
      { stdout: "inherit", stderr: "ignore" },
    );
    try {
      expect(await waitFor(() => existsSync(psock))).toBe(true);
      parent.kill("SIGKILL");
      const code = await Promise.race([p.exited, Bun.sleep(6000).then(() => "timeout")]);
      expect(code).toBe(0);
      expect(existsSync(psock)).toBe(false);
    } finally {
      p.kill();
    }
  }, 10000);

  test("removes its socket on SIGTERM", async () => {
    const tsock = join(base, "term.sock");
    const p = Bun.spawn(["bun", join(here, "proxy.ts"), "--socket", tsock, "--list", list], { stdout: "inherit", stderr: "ignore" });
    expect(await waitFor(() => existsSync(tsock))).toBe(true);
    p.kill("SIGTERM");
    expect(await p.exited).toBe(0);
    expect(existsSync(tsock)).toBe(false);
  });

  test("an invalid list stops the start with the line number", async () => {
    const bad = join(base, "bad.txt");
    writeFileSync(bad, "github.com:22\nnot-an-entry\n");
    const p = Bun.spawn(["bun", join(here, "proxy.ts"), "--socket", join(base, "bad.sock"), "--list", bad], { stdout: "pipe", stderr: "pipe" });
    const err = await new Response(p.stderr).text();
    expect(await p.exited).not.toBe(0);
    expect(err).toContain("line 2");
    expect(existsSync(join(base, "bad.sock"))).toBe(false);
  });

  test("--print-local-ports prints the loopback forwards and exits", async () => {
    const p = Bun.spawn(["bun", join(here, "proxy.ts"), "--list", list, "--print-local-ports"], { stdout: "pipe", stderr: "pipe" });
    expect((await new Response(p.stdout).text()).trim()).toBe(String(http.port));
    expect(await p.exited).toBe(0);
  });

  test("an unknown --add group stops the start", async () => {
    const p = Bun.spawn(["bun", join(here, "proxy.ts"), "--list", list, "--add", "extra,nope", "--print-local-ports"], { stdout: "pipe", stderr: "pipe" });
    const err = await new Response(p.stderr).text();
    expect(await p.exited).not.toBe(0);
    expect(err).toContain("nope");
  });
});

// Bun's fetch speaks to an HTTP proxy over TCP only, so a throwaway TCP front
// for the unix socket stands in for the relay in the request-body test.
let front: Server | undefined;
async function relayLessProxyPort(): Promise<number> {
  if (!front) {
    front = createServer((c) => {
      const u = connect({ path: sock });
      c.pipe(u);
      u.pipe(c);
      c.on("error", () => u.destroy());
      u.on("error", () => c.destroy());
    });
    await listen(front);
  }
  return (front.address() as { port: number }).port;
}
afterAll(() => front?.close());
