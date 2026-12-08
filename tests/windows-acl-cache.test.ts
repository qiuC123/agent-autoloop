// Failure modes: restarts and simultaneous cold starts compile their own helpers and leave scratch directories behind.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { setup } from "./helpers.ts";
import { assertPrivate } from "./private.ts";

const scratch = setup("acl-cache");
const helperModule = new URL("../host/windows-acl.ts", import.meta.url).href;
const run = promisify(execFile);

async function start(home: string, target: string) {
  const script = `
    import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { aclHelper, runAclCommand } from ${JSON.stringify(helperModule)};
    const original = cp.execFileSync;
    let compilations = 0;
    cp.execFileSync = (program, args, options) => {
      if (program.endsWith("csc.exe")) {
        compilations++;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      }
      return original(program, args, options);
    };
    syncBuiltinESMExports();
    const executable = aclHelper();
    if (executable !== aclHelper()) throw new Error("helper path changed within one process");
    const acl = runAclCommand(executable, [process.argv[1], "directory"]).trim();
    console.log(JSON.stringify({ executable, compilations, acl }));
  `;
  const { stdout } = await run(process.execPath, ["--input-type=module", "--eval", script, target], {
    env: { ...process.env, AGENT_AUTOLOOP_HOME: home },
    timeout: 90_000,
    windowsHide: true,
  });
  return JSON.parse(stdout) as { executable: string; compilations: number; acl: string };
}

test(
  "Windows ACL helper survives exit and the next process reuses it",
  { skip: process.platform !== "win32" },
  async (t) => {
    const home = join(scratch, "restart");
    const target = join(home, "target");
    mkdirSync(target, { recursive: true });
    const cold = await start(home, target);
    const entries = readdirSync(home);
    const warm = await start(home, target);
    assert.deepEqual([cold.compilations, warm.compilations], [1, 0]);
    assert.equal(warm.executable, cold.executable);
    assert.equal(warm.acl, "unchanged");
    assert.ok(existsSync(cold.executable));
    assert.deepEqual(readdirSync(home), entries);
    assert.equal(entries.filter((name) => name.startsWith("autoloop-acl-")).length, 0);
    assertPrivate(dirname(cold.executable), true);
    assertPrivate(cold.executable);
    assertPrivate(target, true);
    t.diagnostic(
      `real csc.exe calls: ${cold.compilations} then ${warm.compilations}; legacy scratch directories: 0; cache and exe: owner-only ACL`,
    );
  },
);

test(
  "Windows ACL helper publishes one usable executable during concurrent cold starts",
  { skip: process.platform !== "win32" },
  async (t) => {
    const home = join(scratch, "concurrent");
    const targets = ["a", "b", "c"].map((name) => join(home, name));
    for (const target of targets) mkdirSync(target, { recursive: true });
    const results = await Promise.all(targets.map((target) => start(home, target)));
    assert.equal(
      results.reduce((count, result) => count + result.compilations, 0),
      1,
    );
    assert.equal(new Set(results.map((result) => result.executable)).size, 1);
    assert.ok(results.every((result) => result.acl === "applied"));
    for (const target of targets) assertPrivate(target, true);
    t.diagnostic(`${results.length} cold starts, 1 real csc.exe call, 1 shared helper`);
  },
);
