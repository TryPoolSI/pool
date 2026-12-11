import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { appServer } from "./serve.mjs";

const script = fileURLToPath(new URL("./serve.mjs", import.meta.url));
const env = { ...process.env, HOSTNAME: "127.0.0.1", PORT: "0" };
const execFileAsync = promisify(execFile);

test("web shell supports direct app routes without leaking data or masking missing assets", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pool-http-"));
  await writeFile(join(directory, "index.html"), '<div id="root"></div>');
  await mkdir(join(directory, "assets"));
  await writeFile(
    join(directory, "assets", "bundle.js"),
    'console.log("Pool")',
  );
  const server = appServer({ directory });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const route of [
      "/",
      "/app",
      "/app/rides/123",
      "/auth/confirm?token_hash=private",
      "/resend-confirmation",
    ]) {
      const response = await fetch(origin + route);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("cache-control"), /private.*no-store/);
      assert.equal(await response.text(), '<div id="root"></div>');
    }
    for (const route of [
      "/assets/missing.js",
      "/_expo/missing.js",
      "/missing.css",
    ])
      assert.equal((await fetch(origin + route)).status, 404);
    const health = await fetch(origin + "/api/health");
    assert.deepEqual(await health.json(), { status: "ok" });
    assert.match(health.headers.get("cache-control"), /no-store/);
    const asset = await fetch(origin + "/assets/bundle.js");
    assert.match(asset.headers.get("cache-control"), /immutable/);
    assert.equal(
      (await fetch(origin + "/app", { method: "POST" })).status,
      405,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true });
  }
});

async function expectCliAssets(cwd, args, marker) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  const output = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(output, "line", { signal: AbortSignal.timeout(5000) }),
      closed.then(([code, signal]) => {
        throw new Error(
          `Web server exited before announcing readiness (${code ?? signal})`,
        );
      }),
    ]);
    const ready = /^Pool web ready on (http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
    assert.ok(ready, `Unexpected web server startup message: ${line}`);
    const origin = ready[1];
    for (const [path, body] of [
      ["/", `<div>${marker}</div>`],
      ["/app/rides/123", `<div>${marker}</div>`],
      ["/assets/bundle.js", `console.log("${marker}")`],
      ["/api/health", '{"status":"ok"}'],
    ]) {
      const response = await fetch(origin + path, {
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), body);
    }
  } finally {
    output.close();
    child.kill("SIGTERM");
    await closed.catch(() => {});
  }
}

test("web CLI serves dist by default and accepts an explicit path with spaces", async (context) => {
  const workspace = await mkdtemp(join(tmpdir(), "pool-web-cli-"));
  context.after(() => rm(workspace, { recursive: true, force: true }));
  const alternate = join(workspace, "alternate web directory");
  for (const [directory, marker] of [
    [join(workspace, "dist"), "Default web export"],
    [alternate, "Disposable web export"],
  ]) {
    await mkdir(join(directory, "assets"), { recursive: true });
    await writeFile(join(directory, "index.html"), `<div>${marker}</div>`);
    await writeFile(
      join(directory, "assets", "bundle.js"),
      `console.log("${marker}")`,
    );
  }
  await expectCliAssets(workspace, [], "Default web export");
  await expectCliAssets(workspace, [alternate], "Disposable web export");
});

test("web CLI rejects an empty directory and excess arguments", async () => {
  for (const args of [[""], ["--dir", "dist"]]) {
    await assert.rejects(
      execFileAsync(process.execPath, [script, ...args], { env, timeout: 5000 }),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(
          error.stderr,
          /Usage: node scripts\/serve\.mjs \[directory\]/,
        );
        assert.equal(error.stdout, "");
        return true;
      },
    );
  }
});
