import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const image = process.argv[2];
if (!image || image.startsWith("-")) throw new Error("Pass a locally cached Node container image");
const fixture = await mkdtemp(path.join(os.tmpdir(), "hq-sandbox-"));
try {
  await writeFile(path.join(fixture, "source.txt"), "original");
  const check = `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const os = require("node:os");
    assert.equal(process.getuid(), 65534);
    assert.ok(Object.values(os.networkInterfaces()).flat().every(address => address.internal));
    assert.equal(fs.existsSync("/var/run/docker.sock"), false);
    assert.throws(() => fs.writeFileSync("/source/source.txt", "changed"));
    assert.throws(() => fs.writeFileSync("/tmp/outside-work", "changed"));
    fs.copyFileSync("/source/source.txt", "/work/source.txt");
    fs.writeFileSync("/work/source.txt", "modified");
    assert.equal(fs.readFileSync("/work/source.txt", "utf8"), "modified");
  `;
  execFileSync("docker", [
    "run", "--rm", "--pull=never", "--network=none", "--read-only",
    "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=65534:65534",
    "--pids-limit=64", "--memory=128m", "--cpus=1",
    "--tmpfs", "/work:rw,nosuid,nodev,size=16m,mode=1777", "--workdir=/work",
    "--mount", `type=bind,source=${fixture},target=/source,readonly`,
    "--entrypoint=node", image, "-e", check,
  ], { stdio: "inherit", timeout: 60_000 });
  assert.equal(await readFile(path.join(fixture, "source.txt"), "utf8"), "original");
  console.log("Isolated write workspace verified");
} finally {
  await rm(fixture, { recursive: true, force: true });
}
