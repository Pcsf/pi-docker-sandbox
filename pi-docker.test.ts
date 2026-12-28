// pi-docker is run here against a stand-in for the docker command that records its calls,
// in a home folder of its own, so no container starts.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "pi-docker-test-"));
let home = "";
const cli = () => join(home, "src/solidcraft-cli");
const plugins = () => join(home, ".local/share/solidcraft/plugins");

function put(path: string, text: string, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

function launch(...args: string[]) {
  return launchFrom(join(import.meta.dir, "pi-docker"), {}, ...args);
}

function launchFrom(script: string, extra: Record<string, string>, ...args: string[]) {
  const log = join(home, "docker.log");
  const work = join(home, "work");
  mkdirSync(work, { recursive: true });
  const done = Bun.spawnSync([script, ...args], {
    cwd: work,
    env: { PATH: `${join(home, "bin")}:${process.env.PATH}`, HOME: home, FAKE_DOCKER_LOG: log, DOCKER_HOST: "unix:///nowhere", ...extra },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => line.split("\x1f").slice(0, -1)) : [];
  return { code: done.exitCode, out: done.stdout.toString(), err: done.stderr.toString(), calls, run: calls.filter((call) => call[0] === "run").at(-1) };
}

beforeEach(() => {
  home = mkdtempSync(join(root, "home-"));
  put(join(home, "bin/docker"), `#!/usr/bin/env bash
printf '%s\\x1f' "$@" >> "$FAKE_DOCKER_LOG"; printf '\\n' >> "$FAKE_DOCKER_LOG"
if [ "$1" = info ]; then echo name=rootless; fi
if [ "$1" = build ] && [ -n "\${FAKE_BUILD_FAILS:-}" ]; then exit 1; fi
if [ "$1" = run ]; then case " $* " in
    *" --entrypoint pi pi-sandbox:candidate "*) echo "\${FAKE_NEW:-}" ;;
    *" --entrypoint pi "*) echo "\${FAKE_OLD:-}" ;;
    *" -p "*) echo "\${FAKE_TURN:-}"; exit "\${FAKE_TURN_EXIT:-0}" ;;
esac; fi
`, 0o755);
  put(join(home, "bin/curl"), `#!/usr/bin/env bash
[ -n "\${FAKE_LATEST:-}" ] || exit 22
printf '{"version":"%s"}' "$FAKE_LATEST"
`, 0o755);
  put(cli(), "#!/bin/sh\n", 0o755);
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  Bun.spawnSync(["ln", "-s", cli(), join(home, ".local/bin/solidcraft-cli")]);
  mkdirSync(join(home, "tiles and bins"));
  mkdirSync(join(home, "prints"));
  put(join(plugins(), ".grants/a.json"), JSON.stringify({ folders: [{ name: "templates", folder: join(home, "tiles and bins"), read: true, write: false }] }));
  put(join(plugins(), ".grants/b.json"), JSON.stringify({ folders: [
    { name: "prints", folder: join(home, "prints"), read: true, write: true },
    { name: "gone", folder: join(home, "gone"), read: true, write: true },
  ] }));
  put(join(plugins(), ".grants/c.json"), JSON.stringify({ command_groups: [] }));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("--solidcraft mounts the program, the plugins and the folders they were approved for", () => {
  const { code, err, run } = launch("--local", "--host-apps", "--solidcraft");
  expect(err).toBe("");
  expect(code).toBe(0);
  expect(run).toContain(`${cli()}:/usr/local/bin/solidcraft-cli:ro`);
  expect(run).toContain(`${plugins()}:/opt/solidcraft/plugins:ro`);
  expect(run).toContain(`${home}/tiles and bins:${home}/tiles and bins:ro`);
  expect(run).toContain(`${home}/prints:${home}/prints`);
  expect(run!.join(" ")).not.toContain("/gone");
});

test("without the flag nothing of SolidCraft is mounted", () => {
  const { code, run } = launch("--local", "--host-apps");
  expect(code).toBe(0);
  expect(run!.join(" ")).not.toContain("solidcraft");
});

test("--solidcraft needs --host-apps, and a machine without SolidCraft gets a session without it", () => {
  const bare = launch("--local", "--solidcraft");
  expect(bare.code).toBe(1);
  expect(bare.err).toContain("--host-apps");
  rmSync(cli());
  const gone = launch("--local", "--host-apps", "--solidcraft");
  expect(gone.code).toBe(0);
  expect(gone.err).toContain("solidcraft-cli");
  expect(gone.run!.join(" ")).not.toContain("/opt/solidcraft");
});

// A copy of the script in a folder of its own, so the my-skills clone of this machine is not next to it.
function scriptIn(repos: string) {
  const script = join(home, repos, "pi-sandbox/pi-docker");
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(join(import.meta.dir, "pi-docker"), script);
  return script;
}
const skillMounts = (run?: string[]) => run!.filter((arg) => arg.includes(":/home/pi/.pi/agent/skills"));

test("the my-skills clone next to pi-sandbox is mounted, not the folder of links in ~/.pi/agent", () => {
  const script = scriptIn("repos");
  const skills = join(home, "repos/my-skills/skills");
  mkdirSync(join(skills, "demo"), { recursive: true });
  mkdirSync(join(home, ".pi/agent/skills"), { recursive: true });
  expect(skillMounts(launchFrom(script, {}, "--local").run)).toEqual([`${skills}:/home/pi/.pi/agent/skills:ro`]);
  expect(skillMounts(launchFrom(script, {}, "--local", "--skills-write").run)).toEqual([`${skills}:/home/pi/.pi/agent/skills`]);
  const link = join(home, "bin/pi-docker");
  Bun.spawnSync(["ln", "-s", script, link]);
  expect(skillMounts(launchFrom(link, {}, "--local").run)).toEqual([`${skills}:/home/pi/.pi/agent/skills:ro`]);
});

test("PI_SKILLS_DIR wins, and without a my-skills clone Pi's own skills folder is mounted", () => {
  const script = scriptIn("repos");
  const own = join(home, ".pi/agent/skills");
  mkdirSync(own, { recursive: true });
  expect(skillMounts(launchFrom(script, {}, "--local").run)).toEqual([`${own}:/home/pi/.pi/agent/skills:ro`]);
  mkdirSync(join(home, "repos/my-skills/skills"), { recursive: true });
  const other = join(home, "other");
  mkdirSync(other);
  expect(skillMounts(launchFrom(script, { PI_SKILLS_DIR: other }, "--local").run)).toEqual([`${other}:/home/pi/.pi/agent/skills:ro`]);
});

// --update runs in a copy of the repository, whose Dockerfile it may edit.
const pins = "ARG PI_VERSION=1.8.0\nARG BUN_VERSION=1.5.0\n";
const good = { FAKE_OLD: "1.8.0", FAKE_LATEST: "1.12.0", FAKE_NEW: "1.12.0", FAKE_TURN: "pi-update-42" };
function update(extra: Record<string, string>, ...args: string[]) {
  const script = scriptIn("repos");
  const dockerfile = join(dirname(script), "Dockerfile");
  writeFileSync(dockerfile, pins);
  const result = launchFrom(script, { ...good, ...extra }, "--update", ...args);
  const tags = result.calls.filter((call) => call[0] === "tag").map((call) => call.slice(1).join(" "));
  return { ...result, tags, dockerfile: readFileSync(dockerfile, "utf8") };
}

test("--update builds the newest Pi, checks it, then switches the image and the Pi pin, and leaves bun alone", () => {
  const { code, err, calls, tags, dockerfile, run } = update({});
  expect(err).toBe("");
  expect(code).toBe(0);
  expect(dockerfile).toBe(pins.replace("1.8.0", "1.12.0"));
  const build = calls.find((call) => call[0] === "build")!;
  expect(build).toContain("PI_VERSION=1.12.0");
  expect(build[build.indexOf("-t") + 1]).toBe("pi-sandbox:candidate");
  expect(tags).toEqual(["pi-sandbox pi-sandbox:previous", "pi-sandbox:candidate pi-sandbox"]);
  expect(run).toContain("-p");
  expect(run).toContain("pi-sandbox:candidate");
  expect(run).toContain("--no-session");
  expect(run).toContain("host");
  expect(run).not.toContain("-it");
});

test("--update runs its test turn with the other options it was given", () => {
  const { code, run } = update({}, "--host-apps", "--", "--no-extensions");
  expect(code).toBe(0);
  expect(run!.join(" ")).toContain("/usr/bin:/usr/bin:ro");
  expect(run!.join(" ")).not.toContain("--network host");
  expect(run!.indexOf("--no-extensions")).toBeGreaterThan(run!.indexOf("pi-sandbox:candidate"));
});

for (const [name, extra, says] of [
  ["the build fails", { FAKE_BUILD_FAILS: "1" }, "build"],
  ["the image reports another version", { FAKE_NEW: "1.8.0" }, "1.8.0"],
  ["the test turn gives no answer", { FAKE_TURN: "" }, "test turn"],
  ["the test turn answers and then crashes", { FAKE_TURN_EXIT: "1" }, "test turn"],
  ["npm does not answer", { FAKE_LATEST: "" }, "npm"],
  ["npm answers with something that is not a version", { FAKE_LATEST: "1.2.3/&evil" }, "npm"],
] as const) test(`--update changes nothing when ${name}`, () => {
  const { code, err, tags, dockerfile } = update(extra);
  expect(code).toBe(1);
  expect(err).toContain(says);
  expect(tags).toEqual([]);
  expect(dockerfile).toBe(pins);
});

test("--update builds nothing when the pin and the image already hold the newest Pi, or a newer one", () => {
  for (const FAKE_LATEST of ["1.8.0", "1.7.9"]) {
    rmSync(join(home, "docker.log"), { force: true });
    const { code, out, calls, dockerfile } = update({ FAKE_LATEST });
    expect(code).toBe(0);
    expect(out).toContain("1.8.0");
    expect(calls.some((call) => call[0] === "build")).toBe(false);
    expect(dockerfile).toBe(pins);
  }
});

test("--update builds when the pin is right but the image is older", () => {
  const { code, tags } = update({ FAKE_LATEST: "1.8.0", FAKE_OLD: "1.6.0", FAKE_NEW: "1.8.0" });
  expect(code).toBe(0);
  expect(tags).toContain("pi-sandbox:candidate pi-sandbox");
});

test("PI_UPDATE_TURN=false updates without a test turn, and --update refuses --login", () => {
  const { code, calls } = update({ PI_UPDATE_TURN: "false", FAKE_TURN: "" });
  expect(code).toBe(0);
  expect(calls.some((call) => call.includes("-p"))).toBe(false);
  const login = update({}, "--login");
  expect(login.code).toBe(1);
  expect(login.err).toContain("--login");
});
