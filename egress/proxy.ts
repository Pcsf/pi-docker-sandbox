#!/usr/bin/env bun
// Per-session egress proxy for pi-docker --egress-allowlist. Runs on the host
// and listens on a unix socket mounted into a container that has no network.
// Each connection is one HTTP proxy request, CONNECT host:port or an absolute
// http:// request; the target is checked against the allow-list here, and the
// proxy connects to the address it checked, never to a name.
import { lookup as dnsLookup } from "node:dns/promises";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import {
  decide,
  entryKey,
  formatAuthority,
  ListError,
  loadAllowList,
  LOCAL_HOST,
  localPorts,
  parseAuthority,
  type Authority,
  type Entry,
  type Lookup,
} from "./allowlist";

const MAX_HEAD = 16 * 1024;
const LOOKUP_TIMEOUT_MS = 5000;
const EXAMPLE = join(import.meta.dir, "egress-allow.example.txt");
const USAGE =
  "usage: proxy.ts --list FILE [--add GROUP[,GROUP]] (--print-local-ports | --socket PATH [--session NAME] [--parent PID] [--header-timeout-ms N] [--connect-timeout-ms N])";
// Hop-by-hop and proxy-only headers that must not reach the origin server;
// Host and Connection are rewritten.
const DROPPED_HEADERS = new Set(["host", "connection", "proxy-connection", "proxy-authorization", "keep-alive"]);
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function usage(msg: string): never {
  process.stderr.write(`egress-proxy: ${msg}\n`);
  process.stderr.write(`${USAGE}\n`);
  process.exit(64);
}

function positiveInt(v: string | undefined, flag: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) usage(`${flag} needs a positive integer`);
  return n;
}

function parseArgs(argv: string[]) {
  const o = {
    socket: "",
    list: "",
    add: [] as string[],
    session: "session",
    parent: 0,
    headerTimeoutMs: 10_000,
    connectTimeoutMs: 10_000,
    printLocalPorts: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i + 1];
    switch (argv[i]) {
      case "--socket":
        o.socket = v ?? usage("--socket needs a value");
        i++;
        break;
      case "--list":
        o.list = v ?? usage("--list needs a value");
        i++;
        break;
      case "--add":
        o.add = (v ?? usage("--add needs a value")).split(",");
        i++;
        break;
      case "--session":
        o.session = v ?? usage("--session needs a value");
        i++;
        break;
      case "--parent":
        o.parent = positiveInt(v, "--parent");
        i++;
        break;
      case "--header-timeout-ms":
        o.headerTimeoutMs = positiveInt(v, "--header-timeout-ms");
        i++;
        break;
      case "--connect-timeout-ms":
        o.connectTimeoutMs = positiveInt(v, "--connect-timeout-ms");
        i++;
        break;
      case "--print-local-ports":
        o.printLocalPorts = true;
        break;
      default:
        usage(`unknown argument ${argv[i]}`);
    }
  }
  if (!o.list) usage("--list is required");
  if (!o.printLocalPorts && !o.socket) usage("--socket is required");
  return o;
}

const opts = parseArgs(process.argv.slice(2));
let entries: Entry[];
try {
  entries = loadAllowList(opts.list, opts.add, EXAMPLE);
} catch (e) {
  if (!(e instanceof ListError)) throw e;
  process.stderr.write(`egress-proxy: ${e.message}\n`);
  process.exit(1);
}
if (opts.printLocalPorts) {
  process.stdout.write(`${localPorts(entries).join(" ")}\n`);
  process.exit(0);
}

function log(line: string) {
  process.stderr.write(`${new Date().toISOString()} egress ${opts.session}: ${line}\n`);
}

// Request text comes from the sandbox; keep it from forging log lines.
function printable(s: string): string {
  const clean = s.replace(/[^\x20-\x7e]/g, "?");
  return clean.length > 200 ? clean.slice(0, 200) + "..." : clean;
}

const lookup: Lookup = (host) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`lookup timed out after ${LOOKUP_TIMEOUT_MS} ms`)), LOOKUP_TIMEOUT_MS);
    dnsLookup(host, { all: true, verbatim: true }).then(
      (a) => {
        clearTimeout(t);
        resolve(a);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });

const REASONS: Record<number, string> = {
  400: "Bad Request",
  403: "Forbidden",
  408: "Request Timeout",
  431: "Request Header Fields Too Large",
  502: "Bad Gateway",
  504: "Gateway Timeout",
};

function reply(client: Socket, code: number, message: string) {
  if (client.destroyed) return;
  const body = `${message}\n`;
  client.end(
    `HTTP/1.1 ${code} ${REASONS[code]}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
}

type Head = { method: string; target: string; headers: [string, string][] };

function parseHead(text: string): Head | string {
  const lines = text.split("\r\n");
  const m = /^([A-Z]+) ([\x21-\x7e]+) HTTP\/1\.[01]$/.exec(lines[0]);
  if (!m) return "the request line is not METHOD TARGET HTTP/1.x";
  const headers: [string, string][] = [];
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    const name = colon > 0 ? line.slice(0, colon) : "";
    const value = line.slice(colon + 1).trim();
    if (!TOKEN.test(name)) return "a header line is not NAME: VALUE";
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(value)) return "a header value contains control characters";
    headers.push([name, value]);
  }
  return { method: m[1], target: m[2], headers };
}

// Absolute http:// URL -> authority (port 80 when absent), Host value, path.
function parseHttpTarget(target: string): { authority: Authority; host: string; path: string } | string {
  if (!target.startsWith("http://"))
    return "this proxy takes CONNECT host:port, or an absolute http:// URL; an https:// URL must be sent with CONNECT";
  const rest = target.slice("http://".length);
  const end = rest.search(/[/?#]/);
  const hostPart = (end < 0 ? rest : rest.slice(0, end)).toLowerCase();
  let path = end < 0 ? "/" : rest.slice(end);
  const hash = path.indexOf("#");
  if (hash >= 0) path = path.slice(0, hash);
  if (path.startsWith("?")) path = "/" + path;
  if (!path) path = "/";
  if (hostPart.includes("@")) return "user information in the URL is not accepted";
  const bracketed = hostPart.startsWith("[");
  const hasPort = bracketed ? /\]:/.test(hostPart) : hostPart.includes(":");
  const authority = parseAuthority(hasPort ? hostPart : `${hostPart}:80`);
  if (!authority) return `the URL host is not a valid host[:port]: ${hostPart}`;
  return { authority, host: hostPart, path };
}

function label(a: Authority): string {
  return a.host === LOCAL_HOST ? `${LOCAL_HOST}:${a.port}` : formatAuthority(a);
}

// Tunnels stay open as long as both ends keep them: ssh sessions and streamed
// model replies are long-lived by nature, so there is no idle timeout here.
function splice(client: Socket, upstream: Socket) {
  client.pipe(upstream);
  upstream.pipe(client);
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  client.on("close", () => upstream.destroy());
  upstream.on("close", () => client.destroy());
}

async function forward(client: Socket, verb: string, target: Authority, first: Buffer[]) {
  const name = label(target);
  const d = await decide(target, entries, lookup);
  if (client.destroyed) return;
  if (!d.allow) {
    log(`denied ${verb} ${printable(name)}: ${d.reason}`);
    reply(client, 403, `egress denied: ${name}: ${d.reason}`);
    return;
  }
  log(`allowed ${verb} ${name} -> ${d.address}`);
  const upstream = connect({ host: d.address, port: d.port, allowHalfOpen: true });
  const timer = setTimeout(() => {
    log(`failed ${verb} ${name}: no connection within ${opts.connectTimeoutMs} ms`);
    upstream.destroy();
    reply(client, 504, `egress: ${name} did not accept a connection within ${opts.connectTimeoutMs} ms`);
  }, opts.connectTimeoutMs);
  const early = (e: NodeJS.ErrnoException) => {
    clearTimeout(timer);
    log(`failed ${verb} ${name}: ${e.code ?? e.message}`);
    reply(client, 502, `egress: cannot connect to ${name} (${e.code ?? e.message})`);
  };
  upstream.once("error", early);
  client.once("close", () => {
    clearTimeout(timer);
    upstream.destroy();
  });
  upstream.once("connect", () => {
    clearTimeout(timer);
    upstream.removeListener("error", early);
    if (client.destroyed) return upstream.destroy();
    if (verb === "CONNECT") client.write("HTTP/1.1 200 Connection established\r\n\r\n");
    for (const b of first) if (b.length) upstream.write(b);
    splice(client, upstream);
  });
}

function route(client: Socket, headText: string, rest: Buffer) {
  const head = parseHead(headText);
  if (typeof head === "string") return reply(client, 400, `egress: ${head}`);
  if (head.method === "CONNECT") {
    const target = parseAuthority(head.target);
    if (!target) return reply(client, 400, `egress: CONNECT needs host:port, got ${printable(head.target)}`);
    return void forward(client, "CONNECT", target, [rest]);
  }
  const t = parseHttpTarget(head.target);
  if (typeof t === "string") return reply(client, 400, `egress: ${t}`);
  const lines = [`${head.method} ${t.path} HTTP/1.1`, `Host: ${t.host}`];
  for (const [n, v] of head.headers) if (!DROPPED_HEADERS.has(n.toLowerCase())) lines.push(`${n}: ${v}`);
  lines.push("Connection: close", "", "");
  return void forward(client, head.method, t.authority, [Buffer.from(lines.join("\r\n"), "latin1"), rest]);
}

function accept(client: Socket) {
  let buf = Buffer.alloc(0);
  let parsed = false;
  const timer = setTimeout(() => {
    if (parsed) return;
    parsed = true;
    reply(client, 408, `egress: no complete request within ${opts.headerTimeoutMs} ms`);
  }, opts.headerTimeoutMs);
  const onData = (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0 ? buf.length > MAX_HEAD : end + 4 > MAX_HEAD) {
      parsed = true;
      clearTimeout(timer);
      client.removeListener("data", onData);
      return reply(client, 431, `egress: the request head exceeds ${MAX_HEAD} bytes`);
    }
    if (end < 0) return;
    parsed = true;
    clearTimeout(timer);
    client.removeListener("data", onData);
    client.pause();
    route(client, buf.subarray(0, end).toString("latin1"), buf.subarray(end + 4));
  };
  client.on("data", onData);
  client.on("error", () => client.destroy());
  client.on("end", () => {
    if (!parsed) client.destroy();
  });
  client.on("close", () => clearTimeout(timer));
}

if (existsSync(opts.socket)) unlinkSync(opts.socket);
const server = createServer({ allowHalfOpen: true }, accept);
server.on("error", (e) => {
  process.stderr.write(`egress-proxy: cannot listen on ${opts.socket}: ${e.message}\n`);
  process.exit(1);
});
server.listen(opts.socket, () => {
  chmodSync(opts.socket, 0o600);
  log(`listening on ${opts.socket}; allowed: ${entries.map(entryKey).join(" ") || "nothing"}`);
});

function stop() {
  try {
    unlinkSync(opts.socket);
  } catch {}
  process.exit(0);
}
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, stop);

// A session killed with SIGKILL never runs its EXIT trap; do not outlive it.
if (opts.parent)
  setInterval(() => {
    try {
      process.kill(opts.parent, 0);
    } catch {
      log(`parent ${opts.parent} gone, exiting`);
      stop();
    }
  }, 2000);
