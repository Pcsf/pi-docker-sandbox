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
  return { code: done.exitCode, err: done.stderr.toString(), run: calls.filter((call) => call[0] === "run").at(-1) };
}

beforeEach(() => {
  home = mkdtempSync(join(root, "home-"));
  put(join(home, "bin/docker"), `#!/usr/bin/env bash
printf '%s\\x1f' "$@" >> "$FAKE_DOCKER_LOG"; printf '\\n' >> "$FAKE_DOCKER_LOG"
if [ "$1" = info ]; then echo name=rootless; fi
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
