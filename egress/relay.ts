#!/usr/bin/env bun
// Container side of pi-docker --egress-allowlist. The container has no network
// interface besides loopback, and the host proxy's unix socket is its only way
// out; the proxy decides what is reachable. `serve` listens on loopback: the
// proxy port is passed through as is, and each loopback forward port opens a
// CONNECT local:PORT tunnel. `connect HOST PORT` is an ssh ProxyCommand that
// tunnels stdin and stdout.
import { writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";

const SOCK = process.env.PI_EGRESS_SOCK || "/run/pi-egress/egress.sock";
const MAX_HEAD = 16 * 1024;
// Covers the proxy's DNS lookup (5 s) and upstream connect (10 s) timeouts.
const HANDSHAKE_TIMEOUT_MS = 20_000;
const LOOPBACKS = ["127.0.0.1", "::1"];

// process.stderr rather than console.error: Bun colours console output on a
// terminal, and ssh shows a ProxyCommand's stderr to the user as is.
function fail(msg: string): never {
  process.stderr.write(`egress-relay: ${msg}\n`);
  process.exit(1);
}

function log(msg: string) {
  process.stderr.write(`${new Date().toISOString()} egress-relay: ${msg}\n`);
}

function parsePort(text: string, what: string): number {
  const n = Number(text);
  if (!/^\d+$/.test(text) || n < 1 || n > 65535) fail(`${what} is not a port number: ${text}`);
  return n;
}

// Opens a CONNECT tunnel through the host proxy. Resolves with the socket and
// any bytes that arrived after the response head; rejects with the proxy's
// status line and message when it refuses.
function tunnel(target: string): Promise<{ sock: Socket; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    const sock = connect({ path: SOCK, allowHalfOpen: true });
    let buf = Buffer.alloc(0);
    let settled = false;
    const settle = (err: Error | null, rest?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeListener("data", onData);
      if (err) {
        sock.destroy();
        reject(err);
      } else resolve({ sock, rest: rest! });
    };
    const timer = setTimeout(() => settle(new Error(`no answer from the egress proxy within ${HANDSHAKE_TIMEOUT_MS} ms`)), HANDSHAKE_TIMEOUT_MS);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buf.length > MAX_HEAD) settle(new Error("the egress proxy sent an oversized response head"));
        return;
      }
      const head = buf.subarray(0, end).toString("latin1");
      const statusLine = head.split("\r\n")[0];
      if (/^HTTP\/1\.[01] 200 /.test(statusLine)) return settle(null, buf.subarray(end + 4));
      const message = buf.subarray(end + 4).toString("utf8").trim();
      settle(new Error(`${statusLine}${message ? `: ${message}` : ""}`));
    };
    sock.on("data", onData);
    sock.on("error", (e) => settle(new Error(`cannot reach the egress proxy at ${SOCK}: ${e.message}`)));
    sock.on("close", () => settle(new Error("the egress proxy closed the connection")));
    sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  });
}

function splice(a: Socket, b: Socket) {
  a.pipe(b);
  b.pipe(a);
  a.on("error", () => b.destroy());
  b.on("error", () => a.destroy());
  a.on("close", () => b.destroy());
  b.on("close", () => a.destroy());
}

function passThrough(client: Socket) {
  splice(client, connect({ path: SOCK, allowHalfOpen: true }));
}

function forwardLocal(port: number) {
  return (client: Socket) => {
    client.pause();
    client.on("error", () => client.destroy());
    tunnel(`local:${port}`).then(
      ({ sock, rest }) => {
        if (client.destroyed) return sock.destroy();
        if (rest.length) client.write(rest);
        splice(client, sock);
      },
      (e: Error) => {
        log(`local:${port}: ${e.message}`);
        client.destroy();
      },
    );
  };
}

// Resolves false when this address family is missing in the container, so a
// forward still works over the other one.
function listenOn(port: number, host: string, handler: (c: Socket) => void): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer({ allowHalfOpen: true }, handler);
    server.once("error", (e: NodeJS.ErrnoException) => {
      if (host !== "127.0.0.1" && (e.code === "EADDRNOTAVAIL" || e.code === "EAFNOSUPPORT")) {
        log(`no ${host} in this container; ${host}:${port} not served`);
        return resolve(false);
      }
      fail(`cannot listen on ${host}:${port}: ${e.message}`);
    });
    server.listen({ port, host, ipv6Only: host.includes(":") }, () => resolve(true));
  });
}

async function serve() {
  const proxyPort = parsePort(process.env.PI_EGRESS_PROXY_PORT || "3128", "PI_EGRESS_PROXY_PORT");
  const locals = (process.env.PI_EGRESS_LOCAL_PORTS || "")
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((p) => parsePort(p, "PI_EGRESS_LOCAL_PORTS entry"));
  if (locals.includes(proxyPort))
    fail(`the loopback forward local:${proxyPort} collides with the proxy port ${proxyPort}; set PI_EGRESS_PROXY_PORT on the host to a free port`);
  for (const host of LOOPBACKS) {
    await listenOn(proxyPort, host, passThrough);
    for (const port of locals) await listenOn(port, host, forwardLocal(port));
  }
  log(`proxy on 127.0.0.1:${proxyPort}; loopback forwards: ${locals.join(" ") || "none"}; via ${SOCK}`);
  if (process.env.PI_EGRESS_READY) writeFileSync(process.env.PI_EGRESS_READY, "");
}

async function connectStdio(host: string, portText: string) {
  if (!/^[\x21-\x7e]+$/.test(host)) fail("the host name contains spaces or control characters");
  const port = parsePort(portText, "the port");
  const target = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
  let t: { sock: Socket; rest: Buffer };
  try {
    t = await tunnel(target);
  } catch (e) {
    fail(`${target}: ${(e as Error).message}`);
  }
  if (t.rest.length) process.stdout.write(t.rest);
  process.stdin.pipe(t.sock);
  t.sock.pipe(process.stdout);
  t.sock.on("error", (e) => fail(`${target}: ${e.message}`));
  t.sock.on("close", () => process.exit(0));
}

const [mode, ...args] = process.argv.slice(2);
if (mode === "serve" && args.length === 0) await serve();
else if (mode === "connect" && args.length === 2) await connectStdio(args[0], args[1]);
else fail("usage: relay.ts serve | relay.ts connect HOST PORT");
