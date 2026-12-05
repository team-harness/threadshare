import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { prepareSite } from "../src/site-command.mjs";
import { createSiteService } from "../src/site-service.mjs";
import { memoryStore } from "./helpers/document-store.mjs";

const exec = promisify(execFile);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9S8AAAAASUVORK5CYII=",
  "base64",
);

test("CLI shares, reads, navigates, and revokes a multi-page MAIForce-style prototype site", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "site-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "assets"));
  await mkdir(path.join(dir, "sub"));
  await mkdir(path.join(dir, ".history"));
  await writeFile(path.join(dir, ".history/ignored.html"), "<h1>Ignored</h1>");
  await writeFile(path.join(dir, "sub/index.htm"), "<!doctype html><title>Sub Guide</title><h1>Sub</h1>");
  await writeFile(
    path.join(dir, "design.json"),
    JSON.stringify({
      version: 1,
      title: "MAIForce Prototype",
      kind: "prototype",
      artboards: [
        { id: "desktop", title: "Desktop", file: "desktop.html", width: 1440 },
        { id: "mobile", title: "Mobile", file: "mobile.html", width: 390 },
      ],
    }),
  );
  await writeFile(path.join(dir, "tweaks.css"), ":root { --accent: #d97757; }");
  await writeFile(path.join(dir, "assets/hero.png"), png);
  await writeFile(
    path.join(dir, "desktop.html"),
    '<!doctype html><html><head><title>Desktop Flow</title><link rel="stylesheet" href="tweaks.css"></head><body><a href="mobile.html">Switch Mobile</a><a href="missing.html">Draft</a><img src="assets/hero.png"></body></html>',
  );
  await writeFile(
    path.join(dir, "mobile.html"),
    '<!doctype html><html><head><title>Mobile Flow</title><link rel="stylesheet" href="tweaks.css"></head><body><button data-dc-nav="desktop.html">Back Desktop</button></body></html>',
  );

  const service = createSiteService(memoryStore());
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const response = await service(
      new Request(`http://127.0.0.1:${server.address().port}${req.url}`, {
        method: req.method,
        headers: req.headers,
        ...(!["GET", "HEAD"].includes(req.method)
          ? { body: Buffer.concat(chunks) }
          : {}),
      }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const cliJson = async (...args) =>
    JSON.parse(
      (await exec(process.execPath, ["bin/threadshare.mjs", "site", ...args]))
        .stdout,
    );

  const dry = await cliJson("share", dir, "--dry-run", "--json", "--url", base);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.valid, true);
  assert.equal(dry.entry, "desktop.html");
  assert.equal(dry.fileCount, 6);
  assert.equal(dry.htmlCount, 3);
  assert.equal(dry.brokenLinkCount, 1);
  assert.deepEqual(dry.brokenLinks, [{ from: "desktop.html", target: "missing.html" }]);

  const shared = await cliJson(
    "share",
    dir,
    "--revoke",
    "--expires",
    "7d",
    "--json",
    "--url",
    base,
  );
  const expectedUrl = `${base}/site/${shared.id}-${shared.revision.slice(0, 8)}/desktop.html`;
  assert.equal(shared.url, expectedUrl);
  assert.equal(shared.entry, "desktop.html");
  assert.equal(shared.fileCount, 6);
  assert.equal(shared.revokeToken.length, 43);
  assert.ok(shared.expiresAt);

  // Follow relative link from desktop.html -> mobile.html
  const desktopRes = await fetch(shared.url);
  assert.equal(desktopRes.status, 200);
  const mobileUrl = new URL("mobile.html", shared.url).href;
  const mobileRes = await fetch(mobileUrl);
  assert.equal(mobileRes.status, 200);
  assert.match(await mobileRes.text(), /Back Desktop/);

  // Read manifest and specific page via CLI
  const manifest = await cliJson("read", shared.url, "--format", "json");
  assert.equal(manifest.format, "threadshare-site@v1");
  assert.equal(manifest.entry, "desktop.html");
  const mobilePage = await cliJson(
    "read",
    shared.url,
    "--page",
    "mobile.html",
    "--format",
    "json",
  );
  assert.equal(mobilePage.page, "mobile.html");
  assert.match(mobilePage.content, /Mobile Flow/);

  const agentView = (
    await exec(process.execPath, [
      "bin/threadshare.mjs",
      "site",
      "read",
      mobileUrl,
      "--format",
      "agent",
    ])
  ).stdout;
  assert.match(agentView, /# Shared static site/);
  assert.match(agentView, /## Page \("mobile\.html", JSON-quoted\)/);

  // Directory URLs with index.htm work identically in CLI read (with and without trailing slash)
  const subSlashUrl = new URL("sub/", shared.url).href;
  const subNoSlashUrl = new URL("sub", shared.url).href;
  const subSlashOut = (
    await exec(process.execPath, ["bin/threadshare.mjs", "site", "read", subSlashUrl])
  ).stdout;
  const subNoSlashOut = (
    await exec(process.execPath, ["bin/threadshare.mjs", "site", "read", subNoSlashUrl])
  ).stdout;
  assert.match(subSlashOut, /## Page \("sub\/index\.htm", JSON-quoted\)/);
  assert.match(subNoSlashOut, /## Page \("sub\/index\.htm", JSON-quoted\)/);

  // Revoke denies all pages and assets
  const revoked = await cliJson(
    "revoke",
    shared.url,
    "--token",
    shared.revokeToken,
    "--json",
  );
  assert.equal(revoked.revoked, true);
  assert.equal((await fetch(shared.url)).status, 404);
  assert.equal((await fetch(mobileUrl)).status, 404);
});

test("prepareSite rejects symlinks and unsupported file extensions", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "site-safety-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "index.html"), "<h1>Safe</h1>");
  await symlink(path.join(dir, "index.html"), path.join(dir, "alias.html"));
  await assert.rejects(prepareSite(dir), /Symlinks are not supported/);
  await rm(path.join(dir, "alias.html"));
  await writeFile(path.join(dir, "payload.exe"), "MZ");
  await assert.rejects(prepareSite(dir), /Unsupported static site file extension/);
});
