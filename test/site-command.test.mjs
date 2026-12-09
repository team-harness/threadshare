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
import { SITE_AGENT_PAGE_SLICE_BYTES } from "../src/site-model.mjs";
import { memoryStore } from "./helpers/document-store.mjs";

const rawExec = promisify(execFile);
const exec = (file, args, opts = {}) =>
  rawExec(file, args, { maxBuffer: 8 * 1024 * 1024, ...opts });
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
  await writeFile(
    path.join(dir, "sub/index.htm"),
    "<!doctype html><title>Sub Guide</title><h1>Sub</h1>",
  );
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
  const manyStylesheets = Array.from(
    { length: 70 },
    (_, i) => `<link rel="stylesheet" href="tweaks.css?v=${i}">`,
  ).join("");
  await writeFile(
    path.join(dir, "desktop.html"),
    `<!doctype html><html><head><title>Desktop Flow</title>${manyStylesheets}</head><body><script>const decoy = '<a href="script-only.html">x</a>';</script><a href="mobile.html">Switch Mobile</a><a href="missing.html">Draft</a><img src="assets/hero.png"></body></html>`,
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

  // 70 <link rel="stylesheet"> tags and <script> decoy strings must neither mask missing.html nor report script-only.html
  const dry = await cliJson("share", dir, "--dry-run", "--json", "--url", base);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.valid, true);
  assert.equal(dry.entry, "desktop.html");
  assert.equal(dry.fileCount, 6);
  assert.equal(dry.htmlCount, 3);
  assert.equal(dry.brokenLinkCount, 1);
  assert.deepEqual(dry.brokenLinks, [{ from: "desktop.html", target: "missing.html" }]);
  assert.equal(dry.truncatedLinkPageCount, 0);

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
  const prefix = `${base}/site/${shared.id}-${shared.revision.slice(0, 8)}`;
  const expectedUrl = `${prefix}/desktop.html`;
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

  // URL ?page= parameter is honored by CLI, and explicit --page takes precedence over URL ?page=
  const queryPageOut = (
    await exec(process.execPath, [
      "bin/threadshare.mjs",
      "site",
      "read",
      `${prefix}/?format=agent&page=mobile.html`,
    ])
  ).stdout;
  assert.match(queryPageOut, /## Page \("mobile\.html", JSON-quoted\)/);

  const overridePageOut = (
    await exec(process.execPath, [
      "bin/threadshare.mjs",
      "site",
      "read",
      `${prefix}/?format=agent&page=mobile.html`,
      "--page",
      "desktop.html",
    ])
  ).stdout;
  assert.match(overridePageOut, /## Page \("desktop\.html", JSON-quoted\)/);

  // Directory URLs with index.htm work identically in CLI read (with and without trailing slash)
  const subSlashUrl = new URL("sub/", shared.url).href;
  const subNoSlashUrl = new URL("sub", shared.url).href;
  const subSlashOut = (
    await exec(process.execPath, [
      "bin/threadshare.mjs",
      "site",
      "read",
      subSlashUrl,
    ])
  ).stdout;
  const subNoSlashOut = (
    await exec(process.execPath, [
      "bin/threadshare.mjs",
      "site",
      "read",
      subNoSlashUrl,
    ])
  ).stdout;
  assert.match(subSlashOut, /## Page \("sub\/index\.htm", JSON-quoted\)/);
  assert.match(subNoSlashOut, /## Page \("sub\/index\.htm", JSON-quoted\)/);

  // Security: explicit --url mismatch on revoke MUST fail closed BEFORE sending Bearer token to untrusted host
  let untrustedRequests = 0;
  const untrustedServer = createServer((_req, res) => {
    untrustedRequests += 1;
    res.writeHead(204);
    res.end();
  });
  await new Promise((resolve) =>
    untrustedServer.listen(0, "127.0.0.1", resolve),
  );
  t.after(() => {
    untrustedServer.closeAllConnections();
    untrustedServer.close();
  });
  const untrustedUrl = `http://127.0.0.1:${untrustedServer.address().port}/site/${shared.id}-${shared.revision.slice(0, 8)}/desktop.html`;

  await assert.rejects(
    exec(process.execPath, [
      "bin/threadshare.mjs",
      "site",
      "revoke",
      untrustedUrl,
      "--token",
      shared.revokeToken,
      "--url",
      base,
      "--json",
    ]),
    (err) => {
      assert.match(err.stderr, /TS_SHARE_URL_INVALID/);
      return true;
    },
  );
  assert.equal(untrustedRequests, 0, "must never send revoke token to mismatched origin");

  // Bare UUID with explicit --url works cleanly; first verify site is still alive, then revoke via bare UUID + --url
  assert.equal((await fetch(shared.url)).status, 200);
  const revoked = await cliJson(
    "revoke",
    shared.id,
    "--token",
    shared.revokeToken,
    "--url",
    base,
    "--json",
  );
  assert.equal(revoked.revoked, true);
  assert.equal((await fetch(shared.url)).status, 404);
  assert.equal((await fetch(mobileUrl)).status, 404);
});

test("CLI root URL resolution matches HTTP Human & Agent views when both index.html and explicit --entry exist, and supports --offset continuation", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "site-root-parity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    path.join(dir, "index.html"),
    "<!doctype html><title>Directory Root</title><h1>Index</h1>",
  );
  const largeStart = `<!doctype html><title>Custom Start</title><p>${"x".repeat(SITE_AGENT_PAGE_SLICE_BYTES + 2048)}</p>`;
  await writeFile(path.join(dir, "start.html"), largeStart);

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

  const shared = JSON.parse(
    (
      await exec(process.execPath, [
        "bin/threadshare.mjs",
        "site",
        "share",
        dir,
        "--entry",
        "start.html",
        "--json",
        "--url",
        base,
      ])
    ).stdout,
  );
  const prefix = `${base}/site/${shared.id}-${shared.revision.slice(0, 8)}`;
  assert.equal(shared.url, `${prefix}/start.html`);

  // Root URLs (/site/<id>-<rev8> and /site/<id>-<rev8>/) resolve to index.html in CLI, matching HTTP
  const cliBareRoot = (
    await exec(process.execPath, ["bin/threadshare.mjs", "site", "read", prefix])
  ).stdout;
  const cliSlashRoot = (
    await exec(process.execPath, [
      "bin/threadshare.mjs",
      "site",
      "read",
      `${prefix}/`,
    ])
  ).stdout;
  assert.match(cliBareRoot, /## Page \("index\.html", JSON-quoted\)/);
  assert.match(cliSlashRoot, /## Page \("index\.html", JSON-quoted\)/);

  // Bare UUID without URL path resolves to declared entry (start.html) and emits continuation offset
  const cliByUuid = (
    await exec(process.execPath, [
      "bin/threadshare.mjs",
      "site",
      "read",
      shared.id,
      "--url",
      base,
    ])
  ).stdout;
  assert.match(
    cliByUuid,
    /## Page \("start\.html", JSON-quoted, bytes 0\.\.1048576 of \d+; incomplete\)/,
  );
  const contUrl = /^Continuation: (http:\/\/127\.0\.0\.1:\d+\/site\/[^\s]+)$/m.exec(
    cliByUuid,
  )?.[1];
  assert.ok(contUrl);

  // Passing the Continuation URL directly to `threadshare site read` reads the remaining slice
  const cliContinued = (
    await exec(process.execPath, [
      "bin/threadshare.mjs",
      "site",
      "read",
      contUrl,
    ])
  ).stdout;
  assert.match(cliContinued, /; complete\)/);

  // Switching to a shorter page via --page on a continuation URL resets offset to 0 unless --offset is explicit
  const switchedPageOut = (
    await exec(process.execPath, [
      "bin/threadshare.mjs",
      "site",
      "read",
      contUrl,
      "--page",
      "index.html",
    ])
  ).stdout;
  assert.match(switchedPageOut, /## Page \("index\.html", JSON-quoted\)/);
  assert.ok(switchedPageOut.includes("Directory Root"));

  const switchedPageWithOffset = JSON.parse(
    (
      await exec(process.execPath, [
        "bin/threadshare.mjs",
        "site",
        "read",
        contUrl,
        "--page",
        "index.html",
        "--offset",
        "4",
        "--format",
        "json",
      ])
    ).stdout,
  );
  assert.equal(switchedPageWithOffset.page, "index.html");
  assert.equal(switchedPageWithOffset.startByte, 4);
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

test("CLI batches blobs via PUT /uploads/bundle, skips unchanged blobs with --reuse-from, and falls back to per-blob PUT on legacy servers", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "site-cli-bundle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "assets"));
  await writeFile(
    path.join(dir, "index.html"),
    '<!doctype html><title>Slides V1</title><img src="assets/a.png"><img src="assets/b.png">',
  );
  await writeFile(path.join(dir, "assets/a.png"), Buffer.concat([png, Buffer.from("A")]));
  await writeFile(path.join(dir, "assets/b.png"), Buffer.concat([png, Buffer.from("B")]));

  const requests = [];
  let simulateLegacy = false;
  let simulateSmallCap = false;
  const service = createSiteService(memoryStore());
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    requests.push({ method: req.method, url: req.url, bytes: rawBody.length });
    const response = await service(
      new Request(`http://127.0.0.1:${server.address().port}${req.url}`, {
        method: req.method,
        headers: req.headers,
        ...(!["GET", "HEAD"].includes(req.method) ? { body: rawBody } : {}),
      }),
    );
    let outBuf = Buffer.from(await response.arrayBuffer());
    if (simulateSmallCap && req.method === "POST" && req.url === "/api/v1/sites/uploads" && response.status === 201) {
      const parsed = JSON.parse(outBuf.toString("utf8"));
      parsed.bundleMaxBytes = 32 * 1024;
      parsed.bundleMaxEntries = 1;
      outBuf = Buffer.from(JSON.stringify(parsed), "utf8");
    }
    if (simulateLegacy && req.method === "POST" && req.url === "/api/v1/sites/uploads" && response.status === 201) {
      const parsed = JSON.parse(outBuf.toString("utf8"));
      delete parsed.missingSha256s;
      delete parsed.bundleMaxBytes;
      delete parsed.bundleMaxEntries;
      outBuf = Buffer.from(JSON.stringify(parsed), "utf8");
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(outBuf);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1) V1 share collapses 3 files into 1 PUT /uploads/bundle
  const v1 = JSON.parse(
    (
      await exec(process.execPath, [
        "bin/threadshare.mjs",
        "site",
        "share",
        dir,
        "--json",
        "--url",
        base,
      ])
    ).stdout,
  );
  assert.equal(requests.filter((r) => r.url.endsWith("/uploads/bundle")).length, 1);
  assert.equal(requests.filter((r) => r.url.includes("/uploads/blobs/")).length, 0);

  // 2) Edit index.html and re-share with --reuse-from -> only 1 tiny HTML blob uploaded in 1 bundle PUT
  requests.length = 0;
  await writeFile(
    path.join(dir, "index.html"),
    '<!doctype html><title>Slides V2</title><img src="assets/a.png"><img src="assets/b.png"><p>Updated</p>',
  );
  const v2 = JSON.parse(
    (
      await exec(process.execPath, [
        "bin/threadshare.mjs",
        "site",
        "share",
        dir,
        "--reuse-from",
        v1.url,
        "--json",
        "--url",
        base,
      ])
    ).stdout,
  );
  const v2Bundles = requests.filter((r) => r.url.endsWith("/uploads/bundle"));
  assert.equal(v2Bundles.length, 1);
  assert.equal(requests.filter((r) => r.url.includes("/uploads/blobs/")).length, 0);
  assert.equal((await fetch(new URL("assets/b.png", v2.url))).status, 200);

  // 3) Legacy server omitting bundleMaxBytes & missingSha256s falls back to 3 per-blob PUTs
  requests.length = 0;
  simulateLegacy = true;
  const v3 = JSON.parse(
    (
      await exec(process.execPath, [
        "bin/threadshare.mjs",
        "site",
        "share",
        dir,
        "--json",
        "--url",
        base,
      ])
    ).stdout,
  );
  assert.equal(requests.filter((r) => r.url.endsWith("/uploads/bundle")).length, 0);
  assert.equal(requests.filter((r) => r.url.includes("/uploads/blobs/")).length, 3);
  assert.equal((await fetch(v3.url)).status, 200);

  // 4) Server advertising 32 KiB bundleMaxBytes and bundleMaxEntries=1 routes 40 KiB asset to single PUT and splits 2 small files into 2 bundles
  simulateLegacy = false;
  simulateSmallCap = true;
  await writeFile(path.join(dir, "assets/a.png"), Buffer.concat([png, Buffer.alloc(40 * 1024, 0x41)]));
  requests.length = 0;
  const v4 = JSON.parse((await exec(process.execPath, ["bin/threadshare.mjs", "site", "share", dir, "--json", "--url", base])).stdout);
  assert.equal(requests.filter((r) => r.url.endsWith("/uploads/bundle")).length, 2);
  assert.equal(requests.filter((r) => r.url.includes("/uploads/blobs/")).length, 1);
  assert.equal((await fetch(v4.url)).status, 200);
});

test("CLI sends raw TSB1 bundle when incompressible assets would inflate under gzip, rejects blank --reuse-from, and normalizes uppercase --reuse-from UUIDs", async (t) => {
  const { randomBytes } = await import("node:crypto");
  const { SITE_BUNDLE_CONTENT_TYPE, SITE_REUSE_HEADER } = await import("../src/site-model.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "site-cli-raw-tsb1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const html = Buffer.from('<!doctype html><title>High Entropy</title><img src="noise.png">', "utf8");
  const noisePng = Buffer.concat([png, randomBytes(16 * 1024)]);
  await writeFile(path.join(dir, "index.html"), html);
  await writeFile(path.join(dir, "noise.png"), noisePng);

  // Exact raw TSB1 frame size for 2 entries: 8 + (36 + html.length) + (36 + noisePng.length)
  const exactRawBundleBytes = 8 + 36 + html.length + 36 + noisePng.length;
  const bundleRequests = [];
  const reuseHeaders = [];
  const service = createSiteService(memoryStore());
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    if (req.url === "/api/v1/sites/uploads" && req.headers[SITE_REUSE_HEADER]) {
      reuseHeaders.push(req.headers[SITE_REUSE_HEADER]);
    }
    if (req.url.endsWith("/uploads/bundle")) {
      bundleRequests.push({
        contentType: req.headers["content-type"],
        bytes: rawBody.length,
      });
      if (rawBody.length > exactRawBundleBytes) {
        res.writeHead(413, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Request is too large" }));
        return;
      }
    }
    const response = await service(
      new Request(`http://127.0.0.1:${server.address().port}${req.url}`, {
        method: req.method,
        headers: req.headers,
        ...(!["GET", "HEAD"].includes(req.method) ? { body: rawBody } : {}),
      }),
    );
    let outBuf = Buffer.from(await response.arrayBuffer());
    if (req.method === "POST" && req.url === "/api/v1/sites/uploads" && response.status === 201) {
      const parsed = JSON.parse(outBuf.toString("utf8"));
      parsed.bundleMaxBytes = exactRawBundleBytes;
      outBuf = Buffer.from(JSON.stringify(parsed), "utf8");
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(outBuf);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1) Incompressible bundle falls back to raw SITE_BUNDLE_CONTENT_TYPE with exactRawBundleBytes (no 413!)
  const v1 = JSON.parse(
    (
      await exec(process.execPath, [
        "bin/threadshare.mjs",
        "site",
        "share",
        dir,
        "--json",
        "--url",
        base,
      ])
    ).stdout,
  );
  assert.equal(bundleRequests.length, 1);
  assert.equal(bundleRequests[0].contentType, SITE_BUNDLE_CONTENT_TYPE);
  assert.equal(bundleRequests[0].bytes, exactRawBundleBytes);

  // 2) Blank / comma-only --reuse-from fails fast with TS_USAGE_INVALID_VALUE
  await assert.rejects(
    exec(process.execPath, [
      "bin/threadshare.mjs",
      "site",
      "share",
      dir,
      "--reuse-from",
      " , ",
      "--url",
      base,
      "--json",
    ]),
    (err) => {
      assert.match(err.stderr, /TS_USAGE_INVALID_VALUE/);
      assert.match(err.stderr, /Provide at least one --reuse-from site reference/);
      return true;
    },
  );

  // 3) Uppercase bare UUID and uppercase /api/v1/sites/<UUID> URL are accepted and normalized to lowercase
  const upperId = v1.id.toUpperCase();
  const v2 = JSON.parse(
    (
      await exec(process.execPath, [
        "bin/threadshare.mjs",
        "site",
        "share",
        dir,
        "--reuse-from",
        `${upperId}, ${base}/api/v1/sites/${upperId}`,
        "--json",
        "--url",
        base,
      ])
    ).stdout,
  );
  assert.deepEqual(reuseHeaders, [v1.id]);
  assert.equal((await fetch(v2.url)).status, 200);
});
