// Egress allow-list: the list file format, target parsing, and the allow or
// deny decision. Shared by the host proxy and its tests; nothing here touches
// the network except through the lookup function a caller passes in.
import { existsSync, readFileSync } from "node:fs";
import { isIP, isIPv4, isIPv6 } from "node:net";

export type Entry = { kind: "host"; host: string; port: number } | { kind: "local"; port: number };
export type Authority = { host: string; port: number };
export type Decision = { allow: true; address: string; port: number } | { allow: false; reason: string };
export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;

export class ListError extends Error {}

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);
const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const GROUP = /^\[([a-z0-9_-]+)\]$/;
const DEFAULT_GROUP = "default";
export const LOCAL_HOST = "local";

// "host:port" or "[v6]:port" -> lower-case host without brackets, or null.
// Only a strict dotted quad counts as an IPv4 literal; any other all-digit or
// hex form is treated as a name, so it can only match a name entry verbatim.
export function parseAuthority(text: string): Authority | null {
  let host: string;
  let portText: string;
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close < 0 || text[close + 1] !== ":") return null;
    host = text.slice(1, close).toLowerCase();
    portText = text.slice(close + 2);
    if (!isIPv6(host)) return null;
  } else {
    const colon = text.lastIndexOf(":");
    if (colon <= 0) return null;
    host = text.slice(0, colon).toLowerCase();
    portText = text.slice(colon + 1);
    if (!IPV4.test(host) && !HOSTNAME.test(host)) return null;
  }
  if (!/^[1-9]\d{0,4}$/.test(portText)) return null;
  const port = Number(portText);
  if (port > 65535) return null;
  return { host, port };
}

export function formatAuthority(a: Authority): string {
  return a.host.includes(":") ? `[${a.host}]:${a.port}` : `${a.host}:${a.port}`;
}

export function entryKey(e: Entry): string {
  return e.kind === "local" ? `${LOCAL_HOST}:${e.port}` : formatAuthority(e);
}

// Entries before any group header, and under [default], always apply; a named
// group applies only when listed in `add`.
export function parseAllowList(text: string, add: string[], source = "allow-list"): Entry[] {
  const groups = new Map<string, Entry[]>([[DEFAULT_GROUP, []]]);
  let current = DEFAULT_GROUP;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const hash = lines[i].indexOf("#");
    const line = (hash < 0 ? lines[i] : lines[i].slice(0, hash)).trim();
    if (!line) continue;
    const where = `${source}: line ${i + 1}`;
    if (line.startsWith("[") && !line.includes(":")) {
      const m = GROUP.exec(line.toLowerCase());
      if (!m) throw new ListError(`${where}: a group header is [name], with letters, digits, - or _: ${line}`);
      current = m[1];
      if (!groups.has(current)) groups.set(current, []);
      continue;
    }
    const a = parseAuthority(line);
    if (!a) throw new ListError(`${where}: expected host:port, [ipv6]:port or local:port, got: ${line}`);
    groups.get(current)!.push(a.host === LOCAL_HOST ? { kind: "local", port: a.port } : { kind: "host", ...a });
  }

  const wanted = [DEFAULT_GROUP];
  for (const name of add) {
    const g = name.trim().toLowerCase();
    if (!g) throw new ListError(`${source}: an empty group name was asked for`);
    if (!groups.has(g)) {
      const known = [...groups.keys()].filter((k) => k !== DEFAULT_GROUP);
      throw new ListError(`${source}: no group [${g}]; groups in the list: ${known.join(", ") || "none"}`);
    }
    if (!wanted.includes(g)) wanted.push(g);
  }
  const seen = new Set<string>();
  const out: Entry[] = [];
  for (const g of wanted)
    for (const e of groups.get(g)!) {
      const k = entryKey(e);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(e);
    }
  return out;
}

export function loadAllowList(file: string, add: string[], example: string): Entry[] {
  if (!existsSync(file))
    throw new ListError(`the egress allow-list ${file} does not exist. Copy the example and edit it: cp ${example} ${file}`);
  return parseAllowList(readFileSync(file, "utf8"), add, file);
}

export function localPorts(entries: Entry[]): number[] {
  return entries.filter((e) => e.kind === "local").map((e) => e.port).sort((a, b) => a - b);
}

function v4Octets(ip: string): number[] {
  return ip.split(".").map(Number);
}

function isPublicV4(ip: string): boolean {
  const [a, b, c] = v4Octets(ip);
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // shared address space (CGNAT, Tailscale)
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

// Expands a validated IPv6 literal into its eight 16-bit groups.
function v6Groups(ip: string): number[] {
  let text = ip;
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (!isIPv4(tail)) return [];
    const [a, b, c, d] = v4Octets(tail);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return [];
  const parse = (s: string) => (s === "" ? [] : s.split(":").map((g) => parseInt(g, 16)));
  const left = parse(halves[0]);
  if (halves.length === 1) return left;
  const right = parse(halves[1]);
  return [...left, ...new Array(Math.max(8 - left.length - right.length, 0)).fill(0), ...right];
}

function isPublicV6(ip: string): boolean {
  const g = v6Groups(ip.toLowerCase());
  if (g.length !== 8) return false;
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff)
    return isPublicV4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`); // IPv4-mapped
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0))
    return isPublicV4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`); // NAT64
  if ((g[0] & 0xfe00) === 0xfc00) return false; // unique local
  if ((g[0] & 0xffc0) === 0xfe80) return false; // link-local
  if ((g[0] & 0xff00) === 0xff00) return false; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  return true;
}

export function isPublicAddress(ip: string): boolean {
  if (isIPv4(ip)) return isPublicV4(ip);
  if (isIPv6(ip)) return isPublicV6(ip);
  return false;
}

// Exact match on host and port, never a lookup for an unlisted name: resolving
// a name the sandbox chose would itself carry data out through DNS. A listed
// name must resolve to a public address, so DNS cannot point it at a service
// on this host or the LAN; such a service is reached by listing its address
// literally, `localhost:port`, or `local:port`.
export async function decide(target: Authority, entries: Entry[], lookup: Lookup): Promise<Decision> {
  if (target.host === LOCAL_HOST) {
    const listed = entries.some((e) => e.kind === "local" && e.port === target.port);
    return listed ? { allow: true, address: "127.0.0.1", port: target.port } : { allow: false, reason: "not in the allow-list" };
  }
  const listed = entries.some((e) => e.kind === "host" && e.host === target.host && e.port === target.port);
  if (!listed) return { allow: false, reason: "not in the allow-list" };
  if (isIP(target.host)) return { allow: true, address: target.host, port: target.port };
  if (target.host === "localhost") return { allow: true, address: "127.0.0.1", port: target.port };

  let addresses: { address: string; family: number }[];
  try {
    addresses = await lookup(target.host);
  } catch (e) {
    return { allow: false, reason: `the name does not resolve (${(e as Error).message})` };
  }
  if (!Array.isArray(addresses) || addresses.length === 0) return { allow: false, reason: "the name does not resolve" };
  const usable = addresses.filter((a) => typeof a?.address === "string" && isPublicAddress(a.address));
  const pick = usable.find((a) => isIPv4(a.address)) ?? usable[0];
  if (!pick)
    return {
      allow: false,
      reason: `the name resolves only to non-public addresses (${addresses.map((a) => a.address).join(", ")}); list the address itself to reach it`,
    };
  return { allow: true, address: pick.address, port: target.port };
}
