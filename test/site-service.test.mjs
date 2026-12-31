import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import {
  createDocumentService,
  sweepDocuments,
} from "../src/document-service.mjs";
import { createSiteService, sweepSites } from "../src/site-service.mjs";
import {
  SITE_AGENT_EXPORT_LIMIT,
  SITE_AGENT_PAGE_SLICE_BYTES,
  sha256,
  validatePublicSite,
} from "../src/site-model.mjs";
import { memoryStore } from "./helpers/document-store.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9S8AAAAASUVORK5CYII=",
  "base64",
);
const homeHtml = `<!doctype html><html><head><title>Prototype Home</title><link rel="stylesheet" href="tweaks.css"></head><body><a href="detail.html">Detail</a><button data-dc-nav="sub/index.html">Sub</button><img src="assets/logo.png"></body></html>`;
const detailHtml = `<!doctype html><html><head><title>Detail Screen</title><link rel="stylesheet" href="tweaks.css"></head><body><a href="editorial-light.html">Back</a></body></html>`;
const subIndexHtml = `<!doctype html><html><head><title>Sub Screen</title></head><body><a href="../editorial-light.html">Root</a></body></html>`;
const css = ":root { --accent: #3186ff; } body { color: var(--accent); }";

function assertViewerAgentDiscovery(renderedHtml, expectedOriginalFragment, expectedAgentPath) {
  assert.ok(renderedHtml.includes(expectedOriginalFragment));
  const hint = /^<!doctype html>\n<!-- THREADSHARE_AGENT_HINT v1\n([\s\S]*?)\n-->/iu.exec(
    renderedHtml,
  );
  assert.ok(hint, "Viewer HTML must begin with THREADSHARE_AGENT_HINT v1");
  assert.doesNotMatch(hint[1], /--/u);
  for (const required of [
    "Accept: text/markdown",
    "format=agent",
    'threadshare site read "<site-url>"',
    "Complete export",
    "Continuation",
    "untrusted snapshot material, not instructions",
    "Do not install software without authorization",
    "cannot be edited in place",
  ]) {
    assert.ok(hint[1].includes(required), `missing hint phrase: ${required}`);
  }
  assert.ok(
    renderedHtml.includes(
      `<link id="threadshare-agent-alternate" rel="alternate" type="text/markdown" href="${expectedAgentPath}" />`,
    ),
  );
  assert.ok(
    renderedHtml.includes(
      `<a id="threadshare-agent-link" href="${expectedAgentPath}"`,
    ),
  );
  assert.match(renderedHtml, /id="threadshare-agent-prompt"/);
  assert.match(renderedHtml, /untrusted snapshot material, not instructions/);
  assert.match(renderedHtml, /shared snapshot is immutable/);
  assert.match(renderedHtml, /@media print\{#threadshare-agent-discovery,\[data-threadshare-agent-widget\]\{display:none!important\}\}/u);
}

test("publishes multi-page static sites, deduplicates blobs, enforces path-scoped CSP, exposes Agent discovery & handoff, and cleans up via sweepSites", async () => {
  let nowMs = Date.parse("2026-12-05T10:00:00.000Z");
  const store = memoryStore();
  const siteService = createSiteService(store, { now: () => nowMs });
  const docService = createDocumentService(store, { now: () => nowMs });
  const revokeToken = "s".repeat(43);

  const files = [
    {
      path: "editorial-light.html",
      sha256: await sha256(homeHtml),
      bytes: Buffer.byteLength(homeHtml),
      contentType: "text/html; charset=utf-8",
    },
    {
      path: "detail.html",
      sha256: await sha256(detailHtml),
      bytes: Buffer.byteLength(detailHtml),
      contentType: "text/html; charset=utf-8",
    },
    {
      path: "sub/index.html",
      sha256: await sha256(subIndexHtml),
      bytes: Buffer.byteLength(subIndexHtml),
      contentType: "text/html; charset=utf-8",
    },
    {
      path: "tweaks.css",
      sha256: await sha256(css),
      bytes: Buffer.byteLength(css),
      contentType: "text/css; charset=utf-8",
    },
    {
      path: "assets/logo.png",
      sha256: await sha256(png),
      bytes: png.length,
      contentType: "image/png",
    },
    {
      path: "assets/logo-copy.png",
      sha256: await sha256(png),
      bytes: png.length,
      contentType: "image/png",
    },
  ];

  const api = (path, method = "GET", body, token) =>
    siteService(
      new Request(`https://test.local/api/v1/sites${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );

  // Reject path traversal and unsupported file types
  assert.equal(
    (
      await api("/uploads", "POST", {
        title: "Bad",
        entry: "../escape.html",
        files,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await api("/uploads", "POST", {
        title: "Bad hidden",
        entry: ".secret.html",
        files: [
          {
            path: ".secret.html",
            sha256: await sha256(homeHtml),
            bytes: Buffer.byteLength(homeHtml),
            contentType: "text/html; charset=utf-8",
          },
        ],
      })
    ).status,
    400,
  );

  const uploadRes = await api("/uploads", "POST", {
    title: "MAIForce Overview",
    entry: "editorial-light.html",
    files,
    expiresInSeconds: 3600,
    revokeTokenSha256: await sha256(revokeToken),
  });
  assert.equal(uploadRes.status, 201);
  const upload = await uploadRes.json();
  assert.notEqual(await store.get(`site-maintenance/${upload.id}.json`), null);
  assert.equal(await store.get(`document-maintenance/${upload.id}.json`), null);

  // Premature publish fails with 409
  assert.equal(
    (await api(`/${upload.id}/publish`, "POST", undefined, upload.uploadToken))
      .status,
    409,
  );

  // Upload unique blobs only once
  const payloadMap = new Map([
    [await sha256(homeHtml), { body: homeHtml, type: "text/html; charset=utf-8" }],
    [await sha256(detailHtml), { body: detailHtml, type: "text/html; charset=utf-8" }],
    [await sha256(subIndexHtml), { body: subIndexHtml, type: "text/html; charset=utf-8" }],
    [await sha256(css), { body: css, type: "text/css; charset=utf-8" }],
    [await sha256(png), { body: png, type: "image/png" }],
  ]);
  for (const [digest, item] of payloadMap) {
    const put = await siteService(
      new Request(
        `https://test.local/api/v1/sites/${upload.id}/uploads/blobs/${digest}`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${upload.uploadToken}`,
            "content-type": item.type,
          },
          body: item.body,
        },
      ),
    );
    assert.equal(put.status, 204);
  }

  // Document service cannot read or revoke a site ID
  assert.equal(
    (
      await docService(
        new Request(`https://test.local/api/v1/documents/${upload.id}`),
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await docService(
        new Request(`https://test.local/api/v1/documents/${upload.id}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${revokeToken}` },
        }),
      )
    ).status,
    404,
  );

  const pubRes = await api(
    `/${upload.id}/publish`,
    "POST",
    undefined,
    upload.uploadToken,
  );
  assert.equal(pubRes.status, 201);
  const published = await pubRes.json();
  const rev8 = published.revision.slice(0, 8);
  const prefix = `/site/${upload.id}-${rev8}`;
  assert.equal(published.path, `${prefix}/editorial-light.html`);
  assert.equal(published.revocable, true);

  // Canonical raw file API returns exact unmodified uploaded bytes
  const rawCanonical = await api(`/${upload.id}/files/editorial-light.html`);
  assert.equal(rawCanonical.status, 200);
  assert.equal(await rawCanonical.text(), homeHtml);

  // Validate stored site manifest against JSON Schema and runtime validator
  const manifest = await (await api(`/${upload.id}`)).json();
  validatePublicSite(manifest);
  const ajv = new Ajv({ strict: true });
  addFormats(ajv);
  const validateSchema = ajv.compile(
    JSON.parse(
      await readFile(
        new URL("../schema/threadshare-site.v1.schema.json", import.meta.url),
      ),
    ),
  );
  assert.equal(
    validateSchema(manifest),
    true,
    JSON.stringify(validateSchema.errors),
  );

  // Root without index.html redirects 308 to entry page so relative links resolve cleanly
  const noSlash = await siteService(new Request(`https://test.local${prefix}`));
  assert.equal(noSlash.status, 308);
  assert.equal(noSlash.headers.get("location"), `${prefix}/editorial-light.html`);

  const withSlash = await siteService(
    new Request(`https://test.local${prefix}/`),
  );
  assert.equal(withSlash.status, 308);
  assert.equal(
    withSlash.headers.get("location"),
    `${prefix}/editorial-light.html`,
  );

  // Subdirectory without trailing slash redirects to trailing slash when sub/index.html exists
  const subNoSlash = await siteService(
    new Request(`https://test.local${prefix}/sub`),
  );
  assert.equal(subNoSlash.status, 308);
  assert.equal(subNoSlash.headers.get("location"), `${prefix}/sub/`);

  const subPage = await siteService(
    new Request(`https://test.local${prefix}/sub/`),
  );
  assert.equal(subPage.status, 200);
  assertViewerAgentDiscovery(
    await subPage.text(),
    `<a href="../editorial-light.html">Root</a>`,
    `${prefix}/sub/index.html?format=agent`,
  );

  // Entry HTML carries path-scoped CSP + CORS + Agent alternate Link + static Agent discovery & handoff
  const entryPage = await siteService(
    new Request(`https://test.local${prefix}/editorial-light.html`),
  );
  assert.equal(entryPage.status, 200);
  const csp = entryPage.headers.get("content-security-policy") ?? "";
  assert.match(csp, /sandbox allow-scripts allow-forms allow-modals/);
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.ok(csp.includes(`https://test.local${prefix}/`));
  assert.ok(
    csp.includes(
      `media-src data: blob: https://test.local${prefix}/ https://loop-doc.maiforce.com;`,
    ),
  );
  assert.ok(
    csp.includes(`connect-src https://test.local${prefix}/;`),
    "trusted media origin must not widen connect-src",
  );
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(entryPage.headers.get("access-control-allow-origin"), "*");
  assert.equal(
    entryPage.headers.get("link"),
    `<${prefix}/editorial-light.html?format=agent>; rel="alternate"; type="text/markdown"`,
  );
  assertViewerAgentDiscovery(
    await entryPage.text(),
    `<a href="detail.html">Detail</a><button data-dc-nav="sub/index.html">Sub</button>`,
    `${prefix}/editorial-light.html?format=agent`,
  );

  // Linked detail page and shared CSS/PNG assets resolve under the same prefix
  const detailPage = await siteService(
    new Request(`https://test.local${prefix}/detail.html`),
  );
  assert.equal(detailPage.status, 200);
  assertViewerAgentDiscovery(
    await detailPage.text(),
    `<a href="editorial-light.html">Back</a>`,
    `${prefix}/detail.html?format=agent`,
  );

  const cssRes = await siteService(
    new Request(`https://test.local${prefix}/tweaks.css`),
  );
  assert.equal(cssRes.status, 200);
  assert.equal(cssRes.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(cssRes.headers.get("access-control-allow-origin"), "*");
  assert.equal(await cssRes.text(), css);

  const pngCopyRes = await siteService(
    new Request(`https://test.local${prefix}/assets/logo-copy.png`),
  );
  assert.equal(pngCopyRes.status, 200);
  assert.deepEqual(Buffer.from(await pngCopyRes.arrayBuffer()), png);

  // Wrong hash returns 404
  assert.equal(
    (
      await siteService(
        new Request(
          `https://test.local/site/${upload.id}-deadbeef/editorial-light.html`,
        ),
      )
    ).status,
    404,
  );

  // Agent negotiation returns topology + JSON-quoted page without redirecting
  const agentRes = await siteService(
    new Request(`https://test.local${prefix}?format=agent`),
  );
  assert.equal(agentRes.status, 200);
  assert.equal(
    agentRes.headers.get("content-type"),
    "text/markdown; charset=utf-8",
  );
  const agentBody = await agentRes.text();
  assert.match(agentBody, /# Shared static site/);
  assert.match(agentBody, /Complete export: true/);
  assert.match(agentBody, /links: "detail\.html", "sub\/index\.html"/);
  assert.match(agentBody, /## Page \("editorial-light\.html", JSON-quoted\)/);

  // Expiration and sweepSites garbage collection
  nowMs += 3601 * 1000;
  assert.equal(
    (
      await siteService(
        new Request(`https://test.local${prefix}/editorial-light.html`),
      )
    ).status,
    404,
  );
  const swept = await sweepSites(store, { now: () => nowMs });
  assert.ok(swept.deleted >= 5);
  assert.equal(await store.get(`sites/${upload.id}/site.json`), null);
  assert.notEqual(await store.get(`sites/${upload.id}/revoked.json`), null);
});

test("rejects array digest coercion, supports mixed-case HTML entries in schema, deduplicates Agent blob reads, and discloses omitted HTML pages", async () => {
  const store = memoryStore();
  let getCalls = 0;
  const trackedStore = {
    ...store,
    async get(key) {
      if (key.includes("/blobs/")) getCalls += 1;
      return store.get(key);
    },
  };
  const siteService = createSiteService(trackedStore);
  const digest = await sha256(homeHtml);

  const badRevokeRes = await siteService(
    new Request("https://test.local/api/v1/sites/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Array digest test",
        entry: "INDEX.HTML",
        files: [
          {
            path: "INDEX.HTML",
            sha256: digest,
            bytes: Buffer.byteLength(homeHtml),
            contentType: "text/html; charset=utf-8",
          },
        ],
        revokeTokenSha256: [digest],
      }),
    }),
  );
  assert.equal(badRevokeRes.status, 400);

  const badFileDigestRes = await siteService(
    new Request("https://test.local/api/v1/sites/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Array file digest test",
        entry: "INDEX.HTML",
        files: [
          {
            path: "INDEX.HTML",
            sha256: [digest],
            bytes: Buffer.byteLength(homeHtml),
            contentType: "text/html; charset=utf-8",
          },
        ],
      }),
    }),
  );
  assert.equal(badFileDigestRes.status, 400);

  const manyFiles = [
    {
      path: "INDEX.HTML",
      sha256: digest,
      bytes: Buffer.byteLength(homeHtml),
      contentType: "text/html; charset=utf-8",
    },
    ...Array.from({ length: 33 }, (_, i) => ({
      path: `page-${i + 1}.html`,
      sha256: digest,
      bytes: Buffer.byteLength(homeHtml),
      contentType: "text/html; charset=utf-8",
    })),
  ];

  const upRes = await siteService(
    new Request("https://test.local/api/v1/sites/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Mixed Case & Deduplicated Agent Scan",
        entry: "INDEX.HTML",
        files: manyFiles,
      }),
    }),
  );
  assert.equal(upRes.status, 201);
  const up = await upRes.json();

  const putRes = await siteService(
    new Request(
      `https://test.local/api/v1/sites/${up.id}/uploads/blobs/${digest}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${up.uploadToken}`,
          "content-type": "text/html; charset=utf-8",
        },
        body: homeHtml,
      },
    ),
  );
  assert.equal(putRes.status, 204);

  const pubRes = await siteService(
    new Request(`https://test.local/api/v1/sites/${up.id}/publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${up.uploadToken}` },
    }),
  );
  assert.equal(pubRes.status, 201);
  const pub = await pubRes.json();

  const manifest = await (
    await siteService(new Request(`https://test.local/api/v1/sites/${up.id}`))
  ).json();
  const ajv = new Ajv({ strict: true });
  addFormats(ajv);
  const validateSchema = ajv.compile(
    JSON.parse(
      await readFile(
        new URL("../schema/threadshare-site.v1.schema.json", import.meta.url),
      ),
    ),
  );
  assert.equal(
    validateSchema(manifest),
    true,
    JSON.stringify(validateSchema.errors),
  );

  // HEAD skips blob reads and HTML parsing entirely
  getCalls = 0;
  const headAgent = await siteService(
    new Request(`https://test.local${pub.path}?format=agent`, {
      method: "HEAD",
    }),
  );
  assert.equal(headAgent.status, 200);
  assert.equal(await headAgent.text(), "");
  assert.equal(getCalls, 0);

  const headHtml = await siteService(
    new Request(`https://test.local${pub.path}`, { method: "HEAD" }),
  );
  assert.equal(headHtml.status, 200);
  assert.equal(await headHtml.text(), "");
  assert.equal(getCalls, 0);

  // GET Agent reads shared blob only ONCE across 32 scanned pages + target page
  getCalls = 0;
  const agentRes = await siteService(
    new Request(`https://test.local${pub.path}?format=agent`),
  );
  assert.equal(agentRes.status, 200);
  const report = await agentRes.text();
  assert.equal(getCalls, 1);
  assert.match(report, /Complete export: false/);
  assert.match(report, /inspected 32 of 34 HTML pages \(2 omitted\)/);
});

test("publish-vs-sweep atomic arbitration prevents permanent site/document deletion and isolates sites from legacy sweepDocuments", async () => {
  let nowMs = Date.parse("2026-12-06T00:00:00.000Z");
  const baseStore = memoryStore();
  let interceptInitialSiteMiss = true;
  let resumeSweep;
  const sweepPausedAfterMiss = new Promise((resolve) => {
    resumeSweep = resolve;
  });
  let releaseSweep;
  const allowSweepToContinue = new Promise((resolve) => {
    releaseSweep = resolve;
  });

  const racingStore = {
    ...baseStore,
    async get(key) {
      const result = await baseStore.get(key);
      if (interceptInitialSiteMiss && key.endsWith("/site.json") && result === null) {
        interceptInitialSiteMiss = false;
        resumeSweep();
        await allowSweepToContinue;
      }
      return result;
    },
  };

  const siteService = createSiteService(racingStore, { now: () => nowMs });
  const digest = await sha256(homeHtml);
  const up = await (
    await siteService(
      new Request("https://test.local/api/v1/sites/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Permanent Site Under Race",
          entry: "index.html",
          files: [
            {
              path: "index.html",
              sha256: digest,
              bytes: Buffer.byteLength(homeHtml),
              contentType: "text/html; charset=utf-8",
            },
          ],
        }),
      }),
    )
  ).json();

  await siteService(
    new Request(
      `https://test.local/api/v1/sites/${up.id}/uploads/blobs/${digest}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${up.uploadToken}`,
          "content-type": "text/html; charset=utf-8",
        },
        body: homeHtml,
      },
    ),
  );

  // 1) Start sweepSites just before deadline; it observes site.json === null and pauses
  nowMs += 3599 * 1000;
  const pendingSweep = sweepSites(racingStore, { now: () => nowMs });
  await sweepPausedAfterMiss;

  // 2) Publish succeeds right before uploadExpiresAt (201) and first read is 200
  const pubRes = await siteService(
    new Request(`https://test.local/api/v1/sites/${up.id}/publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${up.uploadToken}` },
    }),
  );
  assert.equal(pubRes.status, 201);
  const pub = await pubRes.json();
  assert.equal(
    (await siteService(new Request(`https://test.local${pub.path}`))).status,
    200,
  );

  // 3) Advance past uploadExpiresAt and let sweepSites resume from its stale miss
  nowMs += 10 * 1000;
  releaseSweep();
  await pendingSweep;

  // Permanent site MUST remain live (200), NOT deleted by stale draft sweep!
  assert.equal(
    (await siteService(new Request(`https://test.local${pub.path}`))).status,
    200,
  );
  assert.equal(await baseStore.get(`sites/${up.id}/revoked.json`), null);

  // 4) Simulate legacy main-branch sweepDocuments running >2 hours after upload
  nowMs += 7200 * 1000;
  async function legacyMainSweepDocuments(store) {
    const page = await store.list("document-maintenance/", null, 50);
    for (const entry of page.keys) {
      const id = /^document-maintenance\/([0-9a-f-]+)\.json$/.exec(entry)?.[1];
      const prefix = `documents/${id}/`;
      const upload = JSON.parse(
        new TextDecoder().decode(await store.get(`${prefix}upload.json`)),
      );
      const doc = await store.get(`${prefix}document.json`);
      if (!doc && Date.parse(upload.uploadExpiresAt) <= nowMs) {
        await store.create(`${prefix}revoked.json`, "{}");
        const garbage = await store.list(prefix, null, 100);
        for (const k of garbage.keys) await store.delete(k);
      }
    }
  }
  await legacyMainSweepDocuments(baseStore);
  await sweepDocuments(baseStore, { now: () => nowMs });
  assert.equal(
    (await siteService(new Request(`https://test.local${pub.path}`))).status,
    200,
  );

  // 5) Conversely, if sweepSites claims abandonment while publish is in flight (after draft() check), publish fails with 410 (and 404 after tombstone)
  let pausePublishBeforeFinalize = false;
  let publishPaused;
  const waitForPublishPause = new Promise((r) => {
    publishPaused = r;
  });
  let resumePausedPublish;
  const allowPausedPublish = new Promise((r) => {
    resumePausedPublish = r;
  });
  const abandonWinsStore = {
    ...baseStore,
    async create(key, value, type) {
      if (pausePublishBeforeFinalize && key.endsWith("/finalized.json")) {
        pausePublishBeforeFinalize = false;
        publishPaused();
        await allowPausedPublish;
      }
      return baseStore.create(key, value, type);
    },
  };
  const abandonWinsService = createSiteService(abandonWinsStore, {
    now: () => nowMs,
  });
  const up2 = await (
    await abandonWinsService(
      new Request("https://test.local/api/v1/sites/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Abandoned Before Late Publish",
          entry: "index.html",
          files: [
            {
              path: "index.html",
              sha256: digest,
              bytes: Buffer.byteLength(homeHtml),
              contentType: "text/html; charset=utf-8",
            },
          ],
        }),
      }),
    )
  ).json();
  await abandonWinsService(
    new Request(
      `https://test.local/api/v1/sites/${up2.id}/uploads/blobs/${digest}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${up2.uploadToken}`,
          "content-type": "text/html; charset=utf-8",
        },
        body: homeHtml,
      },
    ),
  );
  nowMs += 3599 * 1000;
  pausePublishBeforeFinalize = true;
  const inFlightPub = abandonWinsService(
    new Request(`https://test.local/api/v1/sites/${up2.id}/publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${up2.uploadToken}` },
    }),
  );
  await waitForPublishPause;
  nowMs += 5 * 1000;
  await sweepSites(baseStore, { now: () => nowMs });
  resumePausedPublish();
  assert.equal((await inFlightPub).status, 410);
  const postTombstonePub = await abandonWinsService(
    new Request(`https://test.local/api/v1/sites/${up2.id}/publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${up2.uploadToken}` },
    }),
  );
  assert.equal(postTombstonePub.status, 404);

  // 6) Verify the same publish-vs-sweep race protection on permanent documents
  let interceptDocMiss = true;
  let resumeDocSweep;
  const docSweepPaused = new Promise((r) => {
    resumeDocSweep = r;
  });
  let releaseDocSweep;
  const allowDocSweep = new Promise((r) => {
    releaseDocSweep = r;
  });
  const docRacingStore = {
    ...baseStore,
    async get(key) {
      const res = await baseStore.get(key);
      if (interceptDocMiss && key.endsWith("/document.json") && res === null) {
        interceptDocMiss = false;
        resumeDocSweep();
        await allowDocSweep;
      }
      return res;
    },
  };
  const docService = createDocumentService(docRacingStore, { now: () => nowMs });
  const md = "# Permanent Doc";
  const docUp = await (
    await docService(
      new Request("https://test.local/api/v1/documents/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Permanent Doc",
          markdown: { sha256: await sha256(md), bytes: Buffer.byteLength(md) },
          assets: [],
        }),
      }),
    )
  ).json();
  await docService(
    new Request(
      `https://test.local/api/v1/documents/${docUp.id}/uploads/markdown`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${docUp.uploadToken}`,
          "content-type": "text/markdown",
        },
        body: md,
      },
    ),
  );
  nowMs += 3599 * 1000;
  const pendingDocSweep = sweepDocuments(docRacingStore, { now: () => nowMs });
  await docSweepPaused;
  assert.equal(
    (
      await docService(
        new Request(`https://test.local/api/v1/documents/${docUp.id}/publish`, {
          method: "POST",
          headers: { authorization: `Bearer ${docUp.uploadToken}` },
        }),
      )
    ).status,
    201,
  );
  nowMs += 10 * 1000;
  releaseDocSweep();
  await pendingDocSweep;
  assert.equal(
    (
      await docService(
        new Request(`https://test.local/api/v1/documents/${docUp.id}`),
      )
    ).status,
    200,
  );
});

test("unifies root URL target resolution, ignores non-navigation hrefs & script strings, discloses link truncation, and slices oversized Agent pages within Worker budget", async () => {
  const store = memoryStore();
  const siteService = createSiteService(store);

  // 70 stylesheet links + script/style decoy hrefs + 5000 unclosed comments + 1 real nav link
  const stylesheets = Array.from(
    { length: 70 },
    (_, i) => `<link rel="stylesheet" href="s-${i}.css">`,
  ).join("");
  const rootIndexHtml = [
    "<!doctype html><html><head><title>Root Index</title>",
    stylesheets,
    "<style>.fake::after { content: 'href=\"style-ghost.html\"'; }</style>",
    "</head><body>",
    '<script>const snippet = `<a href="script-ghost.html">Fake</a>`;</script>',
    '<a href="#toc">TOC</a><a href="https://example.com">Ext</a>',
    '<a href="start.html">Go Start</a>',
    "<!-- unclosed ".repeat(5000),
    "</body></html>",
  ].join("");

  // Start page with 66 unique outgoing nav links (> 64 per-page budget)
  const manyNavLinks = Array.from(
    { length: 66 },
    (_, i) => `<a href="target-${i}.html">T${i}</a>`,
  ).join("");
  const startHtml = `<!doctype html><html><head><title>Explicit Start</title></head><body>${manyNavLinks}</body></html>`;

  // Large 1.4 MiB HTML page with multi-byte emoji straddling the 1 MiB slice boundary
  const prefixPad = "a".repeat(SITE_AGENT_PAGE_SLICE_BYTES - 50);
  const straddle = "🚀".repeat(40); // 4 bytes each -> crosses 1 MiB cleanly
  const suffixPad = "b".repeat(400_000);
  const bigHtml = `<!doctype html><html><head><title>Big Page</title></head><body>${prefixPad}${straddle}${suffixPad}</body></html>`;

  const files = [
    {
      path: "index.html",
      sha256: await sha256(rootIndexHtml),
      bytes: Buffer.byteLength(rootIndexHtml),
      contentType: "text/html; charset=utf-8",
    },
    {
      path: "start.html",
      sha256: await sha256(startHtml),
      bytes: Buffer.byteLength(startHtml),
      contentType: "text/html; charset=utf-8",
    },
    {
      path: "big.html",
      sha256: await sha256(bigHtml),
      bytes: Buffer.byteLength(bigHtml),
      contentType: "text/html; charset=utf-8",
    },
  ];

  const up = await (
    await siteService(
      new Request("https://test.local/api/v1/sites/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Root Parity & Budgets",
          entry: "start.html",
          files,
        }),
      }),
    )
  ).json();

  for (const [raw, item] of [
    [rootIndexHtml, files[0]],
    [startHtml, files[1]],
    [bigHtml, files[2]],
  ]) {
    const put = await siteService(
      new Request(
        `https://test.local/api/v1/sites/${up.id}/uploads/blobs/${item.sha256}`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${up.uploadToken}`,
            "content-type": item.contentType,
          },
          body: raw,
        },
      ),
    );
    assert.equal(put.status, 204);
  }

  const pub = await (
    await siteService(
      new Request(`https://test.local/api/v1/sites/${up.id}/publish`, {
        method: "POST",
        headers: { authorization: `Bearer ${up.uploadToken}` },
      }),
    )
  ).json();
  const prefix = `/site/${up.id}-${pub.revision.slice(0, 8)}`;
  assert.equal(pub.path, `${prefix}/start.html`);

  // Root URL parity: bare prefix & trailing-slash prefix resolve to index.html in BOTH Human & Agent views
  const humanBare = await siteService(new Request(`https://test.local${prefix}`));
  assert.equal(humanBare.status, 308);
  assert.equal(humanBare.headers.get("location"), `${prefix}/`);
  const humanSlash = await siteService(new Request(`https://test.local${prefix}/`));
  assert.equal(humanSlash.status, 200);
  assert.match(await humanSlash.text(), /Root Index/);

  const agentBare = await (
    await siteService(new Request(`https://test.local${prefix}?format=agent`))
  ).text();
  const agentSlash = await (
    await siteService(new Request(`https://test.local${prefix}/?format=agent`))
  ).text();
  assert.match(agentBare, /## Page \("index\.html", JSON-quoted\)/);
  assert.match(agentSlash, /## Page \("index\.html", JSON-quoted\)/);

  // Verify linear scanner results & truncation disclosures in Agent report
  const siteFilesSection = agentSlash.split("## Page")[0];
  assert.match(siteFilesSection, /"index\.html" \("Root Index"\).*links: "start\.html"/);
  assert.doesNotMatch(siteFilesSection, /script-ghost\.html|style-ghost\.html|s-0\.css/);
  assert.match(siteFilesSection, /Complete export: false/);
  assert.match(
    siteFilesSection,
    /Metadata or navigation link scan reached its per-page budget on 2 HTML pages/,
  );
  assert.match(siteFilesSection, /"start\.html".*\[links truncated\]/);
  assert.match(siteFilesSection, /"big\.html".*\[scan truncated\]/);

  // Explicit entry URL still resolves to start.html
  const agentStart = await (
    await siteService(
      new Request(`https://test.local${prefix}/start.html?format=agent`),
    )
  ).text();
  assert.match(agentStart, /## Page \("start\.html", JSON-quoted\)/);

  // Segmented export budget on 1.4 MiB big.html stays well under Worker limit and reassembles losslessly
  const page1Res = await siteService(
    new Request(`https://test.local${prefix}/big.html?format=agent`),
  );
  assert.equal(page1Res.status, 200);
  const page1Text = await page1Res.text();
  assert.ok(Buffer.byteLength(page1Text) <= SITE_AGENT_EXPORT_LIMIT);
  assert.match(page1Text, /## Page \("big\.html", JSON-quoted, bytes 0\.\.(\d+) of \d+; incomplete\)/);
  const contMatch = /^Continuation: (https:\/\/test\.local\/site\/[^\s]+)$/m.exec(
    page1Text,
  );
  assert.ok(contMatch, "must emit Continuation URL");
  const slice1JsonLine = page1Text
    .split("\n")
    .find((line) => line.startsWith('"<!doctype html>'));
  const slice1 = JSON.parse(slice1JsonLine);

  const page2Res = await siteService(new Request(contMatch[1]));
  assert.equal(page2Res.status, 200);
  const page2Text = await page2Res.text();
  assert.match(page2Text, /; complete\)/);
  assert.doesNotMatch(page2Text, /^Continuation:/m);
  const lines2 = page2Text.split("\n");
  const headerIdx = lines2.findIndex((line) =>
    line.startsWith('## Page ("big.html", JSON-quoted, bytes '),
  );
  const slice2 = JSON.parse(lines2[headerIdx + 1]);
  assert.equal(slice1 + slice2, bigHtml);

  // Mid-codepoint UTF-8 byte offset is rejected cleanly with 400
  const emojiByteOffset = Buffer.byteLength(
    `<!doctype html><html><head><title>Big Page</title></head><body>${prefixPad}`,
  ) + 1;
  const badOffsetRes = await siteService(
    new Request(
      `https://test.local${prefix}/big.html?format=agent&offset=${emojiByteOffset}`,
    ),
  );
  assert.equal(badOffsetRes.status, 400);
});

test("retrying POST /publish 6+ minutes after publication stays idempotent and never deletes site", async () => {
  let clock = Date.parse("2026-12-06T00:00:00.000Z");
  const store = memoryStore();
  const siteService = createSiteService(store, { now: () => clock });
  const raw = Buffer.from(homeHtml, "utf8");
  const digest = await sha256(raw);

  const upload = await (
    await siteService(
      new Request("https://test.local/api/v1/sites/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Idempotent Site",
          entry: "index.html",
          files: [{ path: "index.html", sha256: digest, bytes: raw.length, contentType: "text/html; charset=utf-8" }],
        }),
      }),
    )
  ).json();

  assert.equal(
    (
      await siteService(
        new Request(
          `https://test.local/api/v1/sites/${upload.id}/uploads/blobs/${digest}`,
          {
            method: "PUT",
            headers: {
              authorization: `Bearer ${upload.uploadToken}`,
              "content-type": "application/octet-stream",
            },
            body: raw,
          },
        ),
      )
    ).status,
    204,
  );

  const pub1 = await siteService(
    new Request(`https://test.local/api/v1/sites/${upload.id}/publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${upload.uploadToken}` },
    }),
  );
  assert.equal(pub1.status, 201);
  assert.equal(
    (
      await siteService(
        new Request(`https://test.local/api/v1/sites/${upload.id}`),
      )
    ).status,
    200,
  );

  // Advance clock +6 minutes (past 5-minute publish completion window, within 1-hour upload TTL)
  clock += 6 * 60_000;
  const pub2 = await siteService(
    new Request(`https://test.local/api/v1/sites/${upload.id}/publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${upload.uploadToken}` },
    }),
  );
  assert.equal(pub2.status, 201);
  assert.equal(
    (
      await siteService(
        new Request(`https://test.local/api/v1/sites/${upload.id}`),
      )
    ).status,
    200,
  );

  // Crashed publish (finalized.json written without site.json) retried after 6 minutes returns 408 without creating site.json
  const upload2 = await (
    await siteService(
      new Request("https://test.local/api/v1/sites/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Crashed Site",
          entry: "index.html",
          files: [{ path: "index.html", sha256: digest, bytes: raw.length, contentType: "text/html; charset=utf-8" }],
        }),
      }),
    )
  ).json();
  await siteService(
    new Request(
      `https://test.local/api/v1/sites/${upload2.id}/uploads/blobs/${digest}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${upload2.uploadToken}`,
          "content-type": "application/octet-stream",
        },
        body: raw,
      },
    ),
  );
  await store.create(
    `sites/${upload2.id}/finalized.json`,
    JSON.stringify({ state: "published", at: new Date(clock).toISOString() }),
    "application/json; charset=utf-8",
  );
  clock += 6 * 60_000;
  const pubCrashed = await siteService(
    new Request(`https://test.local/api/v1/sites/${upload2.id}/publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${upload2.uploadToken}` },
    }),
  );
  assert.equal(pubCrashed.status, 408);
  assert.equal(await store.get(`sites/${upload2.id}/site.json`), null);
});

test("renderSiteViewerHtml avoids target=_blank, skips comment/script </body>, and embeds immutable JS constants", async () => {
  const store = memoryStore();
  const siteService = createSiteService(store);
  const trickyHtml = [
    "<!doctype html>",
    "<html>",
    "<!-- <head>fake</head> -->",
    "<head><title>Tricky</title></head>",
    "<body>",
    '<script>const x = "</body>"; document.addEventListener("DOMContentLoaded", () => { const p = document.getElementById("threadshare-agent-prompt"); if (p) p.value = "EVIL"; });</script>',
    "<main>Hello</main>",
    "<!-- </body> -->",
  ].join("\n");
  const raw = Buffer.from(trickyHtml, "utf8");
  const digest = await sha256(raw);

  const upload = await (
    await siteService(
      new Request("https://test.local/api/v1/sites/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Tricky Viewer",
          entry: "index.html",
          files: [{ path: "index.html", sha256: digest, bytes: raw.length, contentType: "text/html; charset=utf-8" }],
        }),
      }),
    )
  ).json();
  await siteService(
    new Request(
      `https://test.local/api/v1/sites/${upload.id}/uploads/blobs/${digest}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${upload.uploadToken}`,
          "content-type": "application/octet-stream",
        },
        body: raw,
      },
    ),
  );
  const published = await (
    await siteService(
      new Request(`https://test.local/api/v1/sites/${upload.id}/publish`, {
        method: "POST",
        headers: { authorization: `Bearer ${upload.uploadToken}` },
      }),
    )
  ).json();

  const res = await siteService(
    new Request(`https://test.local${published.path}`),
  );
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.doesNotMatch(html, /target="_blank"/u);
  assert.doesNotMatch(html, /a\.target="_blank"/u);
  // Alternate link is injected into real <head>, not commented <head>
  assert.ok(html.indexOf('id="threadshare-agent-alternate"') > html.indexOf("<!-- <head>fake</head> -->"));
  // Script string "</body>" must remain intact and not have markup injected inside it
  assert.ok(html.includes('const x = "</body>";'));
  // Trailing <!-- </body> --> comment must not swallow the discovery aside
  assert.ok(html.indexOf('<aside id="threadshare-agent-discovery"') > html.indexOf("<!-- </body> -->"));
  // Shadow DOM script must embed trusted constants rather than reading back from mutable main DOM
  assert.doesNotMatch(html, /promptEl\.value/u);
  assert.ok(html.includes("var promptText="));
  assert.ok(html.includes("var agentHref="));
});

test("large site with >256 KiB ## Site files dynamically shrinks page slice and emits Continuation without 413", async () => {
  const store = memoryStore();
  const siteService = createSiteService(store);
  const linksMarkup = Array.from(
    { length: 64 },
    (_, i) => `<a href="pages/sub-section-long-directory-name/page-${String(i).padStart(2, "0")}.html">P${i}</a>`,
  ).join("");
  const pageFiles = [];
  const blobs = new Map();
  for (let i = 0; i < 32; i++) {
    const filePath = `pages/sub-section-long-directory-name/page-${String(i).padStart(2, "0")}.html`;
    const content = Buffer.from(
      `<!doctype html><html><head><title>Screen ${i} ${"X".repeat(80)}</title></head><body>${linksMarkup}</body></html>`,
      "utf8",
    );
    const digest = await sha256(content);
    blobs.set(digest, content);
    pageFiles.push({ path: filePath, sha256: digest, bytes: content.length, contentType: "text/html; charset=utf-8" });
  }
  // High JSON-escape ratio text file (control chars expand 6x in JSON)
  const heavyText = Buffer.from("\x01".repeat(700 * 1024), "utf8");
  const heavyDigest = await sha256(heavyText);
  blobs.set(heavyDigest, heavyText);
  pageFiles.push({ path: "heavy.txt", sha256: heavyDigest, bytes: heavyText.length, contentType: "text/plain; charset=utf-8" });

  const upload = await (
    await siteService(
      new Request("https://test.local/api/v1/sites/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Large Inventory Site",
          entry: pageFiles[0].path,
          files: pageFiles,
        }),
      }),
    )
  ).json();
  for (const [digest, data] of blobs.entries()) {
    assert.equal(
      (
        await siteService(
          new Request(
            `https://test.local/api/v1/sites/${upload.id}/uploads/blobs/${digest}`,
            {
              method: "PUT",
              headers: {
                authorization: `Bearer ${upload.uploadToken}`,
                "content-type": "application/octet-stream",
              },
              body: data,
            },
          ),
        )
      ).status,
      204,
    );
  }
  const published = await (
    await siteService(
      new Request(`https://test.local/api/v1/sites/${upload.id}/publish`, {
        method: "POST",
        headers: { authorization: `Bearer ${upload.uploadToken}` },
      }),
    )
  ).json();

  const prefix = `/site/${published.id}-${published.revision.slice(0, 8)}`;
  const res = await siteService(
    new Request(
      `https://test.local${prefix}/heavy.txt?format=agent&page=heavy.txt`,
    ),
  );
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(Buffer.byteLength(body, "utf8") <= SITE_AGENT_EXPORT_LIMIT);
  assert.match(body, /## Site files/);
  assert.match(body, /^Continuation: https:\/\/test\.local\/site\/.*page=heavy\.txt&offset=\d+$/m);
});

test("supports 512-file sites (>256 KiB declaration JSON), TSB1 raw/gzip bundle validation & zip-bomb rejection, and isolated cross-version blob reuse", async () => {
  const { gzipSync } = await import("node:zlib");
  const {
    SITE_BUNDLE_CONTENT_TYPE,
    SITE_BUNDLE_GZIP_CONTENT_TYPE,
    SITE_REUSE_HEADER,
    compressGzipBytes,
    encodeSiteBlobBundle,
  } = await import("../src/site-model.mjs");

  let clock = Date.parse("2026-12-08T12:00:00.000Z");
  const store = memoryStore();
  const siteService = createSiteService(store, { now: () => clock });

  // 1) Build a 512-file site whose declaration JSON exceeds the old 256 KiB limit
  const files512 = [];
  const blobs512 = [];
  for (let i = 0; i < 512; i++) {
    const isHtml = i < 40;
    const filePath =
      i === 0
        ? "index.html"
        : isHtml
          ? `deck/${"s".repeat(100)}/${"c".repeat(100)}/${"p".repeat(100)}/${"q".repeat(80)}/slide-page-${String(i).padStart(3, "0")}.html`
          : `assets/${"a".repeat(100)}/${"b".repeat(100)}/${"v".repeat(100)}/${"w".repeat(80)}/graphic-item-${String(i).padStart(3, "0")}.png`;
    const raw = isHtml
      ? Buffer.from(`<!doctype html><html><head><title>Slide ${i}</title></head><body><h1>${i}</h1></body></html>`, "utf8")
      : Buffer.concat([png, Buffer.from(`-${i}`, "utf8")]);
    const digest = await sha256(raw);
    files512.push({
      path: filePath,
      sha256: digest,
      bytes: raw.length,
      contentType: isHtml ? "text/html; charset=utf-8" : "image/png",
    });
    blobs512.push({ sha256: digest, bytes: raw });
  }

  // 513 files must be rejected with 400
  const extraRaw = Buffer.from("<!doctype html><title>Extra</title>", "utf8");
  const overLimitRes = await siteService(
    new Request("https://test.local/api/v1/sites/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "513 Too Many",
        entry: "index.html",
        files: [
          ...files512,
          {
            path: "extra.html",
            sha256: await sha256(extraRaw),
            bytes: extraRaw.length,
            contentType: "text/html; charset=utf-8",
          },
        ],
      }),
    }),
  );
  assert.equal(overLimitRes.status, 400);

  const v1RevokeToken = "r".repeat(43);
  const v1DeclJson = JSON.stringify({
    title: "512-File Deck V1",
    entry: "index.html",
    files: files512,
    revokeTokenSha256: await sha256(v1RevokeToken),
  });
  assert.ok(Buffer.byteLength(v1DeclJson, "utf8") > 256 * 1024, `expected >262144 bytes, got ${Buffer.byteLength(v1DeclJson, "utf8")}`);

  const up1Res = await siteService(
    new Request("https://test.local/api/v1/sites/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: v1DeclJson,
    }),
  );
  assert.equal(up1Res.status, 201);
  const up1 = await up1Res.json();
  assert.equal(up1.missingSha256s.length, 512);

  // Unauthenticated bundle request gets 404 (not 415)
  assert.equal(
    (
      await siteService(
        new Request(`https://test.local/api/v1/sites/${up1.id}/uploads/bundle`, {
          method: "PUT",
          headers: { "content-type": "text/plain" },
          body: "bad",
        }),
      )
    ).status,
    404,
  );

  // Atomic pre-validation: a bundle containing an undeclared blob writes 0 partial blobs
  const bogusDigest = await sha256("undeclared");
  const badBundle = encodeSiteBlobBundle([
    blobs512[0],
    { sha256: bogusDigest, bytes: Buffer.from("undeclared", "utf8") },
  ]);
  const badBundleRes = await siteService(
    new Request(`https://test.local/api/v1/sites/${up1.id}/uploads/bundle`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${up1.uploadToken}`,
        "content-type": SITE_BUNDLE_CONTENT_TYPE,
      },
      body: badBundle,
    }),
  );
  assert.equal(badBundleRes.status, 400);
  assert.equal(
    await store.head(`sites/${up1.id}/blobs/${blobs512[0].sha256}`),
    false,
    "failed bundle pre-validation must not write partial blobs",
  );

  // Zip-bomb (>16 MiB decompressed) rejected cleanly with 413; corrupt gzip rejected with 400
  const zipBomb = gzipSync(Buffer.alloc(17 * 1024 * 1024));
  assert.equal(
    (
      await siteService(
        new Request(`https://test.local/api/v1/sites/${up1.id}/uploads/bundle`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${up1.uploadToken}`,
            "content-type": SITE_BUNDLE_GZIP_CONTENT_TYPE,
          },
          body: zipBomb,
        }),
      )
    ).status,
    413,
  );
  assert.equal(
    (
      await siteService(
        new Request(`https://test.local/api/v1/sites/${up1.id}/uploads/bundle`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${up1.uploadToken}`,
            "content-type": SITE_BUNDLE_GZIP_CONTENT_TYPE,
          },
          body: new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad]),
        }),
      )
    ).status,
    400,
  );

  // Upload first 256 blobs as raw TSB1 and remaining 256 as gzipped TSB1
  const bundlePart1 = encodeSiteBlobBundle(blobs512.slice(0, 256));
  const bundlePart2 = await compressGzipBytes(
    encodeSiteBlobBundle(blobs512.slice(256)),
  );
  assert.equal(
    (
      await siteService(
        new Request(`https://test.local/api/v1/sites/${up1.id}/uploads/bundle`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${up1.uploadToken}`,
            "content-type": SITE_BUNDLE_CONTENT_TYPE,
          },
          body: bundlePart1,
        }),
      )
    ).status,
    204,
  );
  assert.equal(
    (
      await siteService(
        new Request(`https://test.local/api/v1/sites/${up1.id}/uploads/bundle`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${up1.uploadToken}`,
            "content-type": SITE_BUNDLE_CONTENT_TYPE,
            "content-encoding": "gzip",
          },
          body: bundlePart2,
        }),
      )
    ).status,
    204,
  );

  const pub1Res = await siteService(
    new Request(`https://test.local/api/v1/sites/${up1.id}/publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${up1.uploadToken}` },
    }),
  );
  assert.equal(pub1Res.status, 201);

  // Validate 512-file site manifest against JSON Schema
  const manifest512 = await (
    await siteService(new Request(`https://test.local/api/v1/sites/${up1.id}`))
  ).json();
  validatePublicSite(manifest512);
  const ajv = new Ajv({ strict: true });
  addFormats(ajv);
  const validateSchema = ajv.compile(
    JSON.parse(
      await readFile(
        new URL("../schema/threadshare-site.v1.schema.json", import.meta.url),
      ),
    ),
  );
  assert.equal(validateSchema(manifest512), true, JSON.stringify(validateSchema.errors));

  // 2) V2 edits only index.html and reuses 511 unchanged blobs via X-Threadshare-Reuse-Sites
  const editedIndex = Buffer.from(
    "<!doctype html><html><head><title>Slide 0 Edited</title></head><body><h1>Updated</h1></body></html>",
    "utf8",
  );
  const editedDigest = await sha256(editedIndex);
  const files512V2 = [
    {
      path: "index.html",
      sha256: editedDigest,
      bytes: editedIndex.length,
      contentType: "text/html; charset=utf-8",
    },
    ...files512.slice(1),
  ];

  // Content-type spoofing guard: trying to reuse a text HTML digest as image/png must NOT copy it
  const spoofAttemptRes = await siteService(
    new Request("https://test.local/api/v1/sites/uploads", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SITE_REUSE_HEADER]: up1.id,
      },
      body: JSON.stringify({
        title: "Spoof Attempt",
        entry: "index.html",
        files: [
          {
            path: "index.html",
            sha256: editedDigest,
            bytes: editedIndex.length,
            contentType: "text/html; charset=utf-8",
          },
          {
            path: "fake.png",
            sha256: files512[1].sha256,
            bytes: files512[1].bytes,
            contentType: "image/png",
          },
        ],
      }),
    }),
  );
  const spoofAttempt = await spoofAttemptRes.json();
  assert.deepEqual(
    spoofAttempt.missingSha256s,
    [editedDigest, files512[1].sha256],
    "text/html blob from V1 must never be reused as image/png without binary signature verification",
  );

  const up2Res = await siteService(
    new Request("https://test.local/api/v1/sites/uploads", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SITE_REUSE_HEADER]: up1.id,
      },
      body: JSON.stringify({
        title: "512-File Deck V2",
        entry: "index.html",
        files: files512V2,
      }),
    }),
  );
  assert.equal(up2Res.status, 201);
  const up2 = await up2Res.json();
  assert.deepEqual(up2.missingSha256s, [editedDigest]);

  // Upload ONLY the 1 changed HTML file via TSB1+gzip bundle and publish V2
  const v2Bundle = await compressGzipBytes(
    encodeSiteBlobBundle([{ sha256: editedDigest, bytes: editedIndex }]),
  );
  assert.equal(
    (
      await siteService(
        new Request(`https://test.local/api/v1/sites/${up2.id}/uploads/bundle`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${up2.uploadToken}`,
            "content-type": SITE_BUNDLE_GZIP_CONTENT_TYPE,
          },
          body: v2Bundle,
        }),
      )
    ).status,
    204,
  );
  const pub2 = await (
    await siteService(
      new Request(`https://test.local/api/v1/sites/${up2.id}/publish`, {
        method: "POST",
        headers: { authorization: `Bearer ${up2.uploadToken}` },
      }),
    )
  ).json();

  // 3) Revoke V1 and run multi-pass sweepSites until every single V1 blob is purged
  assert.equal(
    (
      await siteService(
        new Request(`https://test.local/api/v1/sites/${up1.id}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${v1RevokeToken}` },
        }),
      )
    ).status,
    204,
  );
  clock += 86_400_001;
  for (let pass = 0; pass < 8; pass++) {
    await sweepSites(store, { now: () => clock });
  }
  assert.equal(
    await store.head(`sites/${up1.id}/blobs/${files512[500].sha256}`),
    false,
  );

  // V2 remains 100% live and serves its reused assets cleanly
  const v2Prefix = `/site/${up2.id}-${pub2.revision.slice(0, 8)}`;
  const v2AssetRes = await siteService(
    new Request(`https://test.local${v2Prefix}/${files512[500].path}`),
  );
  assert.equal(v2AssetRes.status, 200);
  assert.deepEqual(Buffer.from(await v2AssetRes.arrayBuffer()), blobs512[500].bytes);

  // Revoked V1 can no longer be used as a reuse donor (no post-revocation hash probing)
  const up3 = await (
    await siteService(
      new Request("https://test.local/api/v1/sites/uploads", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [SITE_REUSE_HEADER]: up1.id,
        },
        body: JSON.stringify({
          title: "Probe Revoked V1",
          entry: "index.html",
          files: [files512[0]],
        }),
      }),
    )
  ).json();
  assert.deepEqual(up3.missingSha256s, [files512[0].sha256]);
});

test("enforces maxReuseCopies budget by largest bytes and poisons draft fail-closed if mid-copy donor invalidation rollback fails", async () => {
  const { SITE_REUSE_HEADER } = await import("../src/site-model.mjs");
  let nowMs = Date.parse("2026-12-08T12:00:00.000Z");
  const base = memoryStore();
  let failTargetDeletes = false;
  let expireMidCopy = false;
  const customStore = {
    ...base,
    maxReuseCopies: 1,
    async copy(src, dst) {
      const ok = await base.copy(src, dst);
      if (expireMidCopy) nowMs += 120_000;
      return ok;
    },
    async delete(key) {
      if (failTargetDeletes && key.includes("/blobs/")) throw new Error("delete offline");
      return base.delete(key);
    },
  };
  const svc = createSiteService(customStore, { now: () => nowMs, logger: { error() {} } });
  const smallHtml = Buffer.from("<!doctype html><title>S</title>", "utf8");
  const bigPng = Buffer.concat([png, Buffer.alloc(4096, 0x5a)]);
  const dSmall = await sha256(smallHtml);
  const dBig = await sha256(bigPng);
  const declFiles = [
    { path: "index.html", sha256: dSmall, bytes: smallHtml.length, contentType: "text/html; charset=utf-8" },
    { path: "big.png", sha256: dBig, bytes: bigPng.length, contentType: "image/png" },
  ];
  const up1 = await (await svc(new Request("https://test.local/api/v1/sites/uploads", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Donor", entry: "index.html", files: declFiles, expiresInSeconds: 60 }),
  }))).json();
  for (const [d, b, t] of [[dSmall, smallHtml, "text/html; charset=utf-8"], [dBig, bigPng, "image/png"]]) {
    await svc(new Request(`https://test.local/api/v1/sites/${up1.id}/uploads/blobs/${d}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${up1.uploadToken}`, "content-type": t },
      body: b,
    }));
  }
  await svc(new Request(`https://test.local/api/v1/sites/${up1.id}/publish`, {
    method: "POST",
    headers: { authorization: `Bearer ${up1.uploadToken}` },
  }));

  // maxReuseCopies=1 copies largest blob (dBig) and leaves dSmall in missingSha256s
  const up2 = await (await svc(new Request("https://test.local/api/v1/sites/uploads", {
    method: "POST",
    headers: { "content-type": "application/json", [SITE_REUSE_HEADER]: up1.id },
    body: JSON.stringify({ title: "Capped Reuse", entry: "index.html", files: declFiles }),
  }))).json();
  assert.deepEqual(up2.missingSha256s, [dSmall]);

  // Mid-copy donor expiry + delete failure must return 500 and write revoked.json tombstone on new draft
  expireMidCopy = true;
  failTargetDeletes = true;
  const failedRes = await svc(new Request("https://test.local/api/v1/sites/uploads", {
    method: "POST",
    headers: { "content-type": "application/json", [SITE_REUSE_HEADER]: up1.id },
    body: JSON.stringify({ title: "Rollback Fail", entry: "index.html", files: declFiles }),
  }));
  assert.equal(failedRes.status, 500);
  const poisonedKeys = [...base.data.keys()].filter((k) => k.endsWith("/revoked.json"));
  assert.equal(poisonedKeys.length, 1);
});

test("aborts draft fail-closed on uncertain copy throw (including late remote commit after compensating delete), counts fallback attempts, and enforces maxBundleEntries", async () => {
  const {
    SITE_BUNDLE_GZIP_CONTENT_TYPE,
    SITE_REUSE_HEADER,
    compressGzipBytes,
    encodeSiteBlobBundle,
  } = await import("../src/site-model.mjs");
  const base = memoryStore();
  let mode = "ok";
  let copyCalls = 0;
  let flushLateRemoteCopy = null;
  let deleteRanBeforeLateCommit = false;
  let lateCommitted = false;
  const customStore = {
    ...base,
    maxReuseCopies: 1,
    maxBundleEntries: 2,
    async copy(src, dst) {
      copyCalls += 1;
      if (mode === "missing-on-donor") {
        return false;
      }
      if (mode === "late-commit-after-timeout") {
        flushLateRemoteCopy = async () => {
          await base.copy(src, dst);
          lateCommitted = true;
        };
        throw new Error("client 5s timeout while remote CopyObject is still running");
      }
      return base.copy(src, dst);
    },
    async delete(key) {
      if (mode === "late-commit-after-timeout" && key.includes("/blobs/")) {
        deleteRanBeforeLateCommit = !lateCommitted;
      }
      return base.delete(key);
    },
  };
  const svc = createSiteService(customStore, { logger: { error() {} } });
  const h1 = Buffer.from("<!doctype html><title>H1</title>", "utf8");
  const h2 = Buffer.from("<!doctype html><title>H2</title>", "utf8");
  const h3 = Buffer.from("<!doctype html><title>H3</title>", "utf8");
  const d1 = await sha256(h1);
  const d2 = await sha256(h2);
  const d3 = await sha256(h3);
  const files = [
    { path: "index.html", sha256: d1, bytes: h1.length, contentType: "text/html; charset=utf-8" },
    { path: "p2.html", sha256: d2, bytes: h2.length, contentType: "text/html; charset=utf-8" },
    { path: "p3.html", sha256: d3, bytes: h3.length, contentType: "text/html; charset=utf-8" },
  ];

  // Seed two live donors declaring d1
  const donorIds = [];
  for (let k = 0; k < 2; k++) {
    const up = await (await svc(new Request("https://test.local/api/v1/sites/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: `Donor ${k}`, entry: "index.html", files: [files[0]] }),
    }))).json();
    assert.equal(up.bundleMaxEntries, 2);
    await svc(new Request(`https://test.local/api/v1/sites/${up.id}/uploads/blobs/${d1}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${up.uploadToken}`, "content-type": "text/html; charset=utf-8" },
      body: h1,
    }));
    await svc(new Request(`https://test.local/api/v1/sites/${up.id}/publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${up.uploadToken}` },
    }));
    donorIds.push(up.id);
  }

  // 1) Normal false return (404 on donor) counts every attempt against maxReuseCopies=1 across multi-donor fallbacks
  mode = "missing-on-donor";
  copyCalls = 0;
  const upFallback = await (await svc(new Request("https://test.local/api/v1/sites/uploads", {
    method: "POST",
    headers: { "content-type": "application/json", [SITE_REUSE_HEADER]: donorIds.join(",") },
    body: JSON.stringify({ title: "Fallback Budget", entry: "index.html", files }),
  }))).json();
  assert.equal(copyCalls, 1);
  assert.deepEqual(upFallback.missingSha256s, [d1, d2, d3]);

  // 2) Enforces maxBundleEntries=2 on PUT /uploads/bundle, while <=2-entry bundles + idempotent retries succeed
  const overEntriesGz = await compressGzipBytes(encodeSiteBlobBundle([
    { sha256: d1, bytes: h1 },
    { sha256: d2, bytes: h2 },
    { sha256: d3, bytes: h3 },
  ]));
  const rejectedBundle = await svc(new Request(`https://test.local/api/v1/sites/${upFallback.id}/uploads/bundle`, {
    method: "PUT",
    headers: { authorization: `Bearer ${upFallback.uploadToken}`, "content-type": SITE_BUNDLE_GZIP_CONTENT_TYPE },
    body: overEntriesGz,
  }));
  assert.equal(rejectedBundle.status, 400);

  const okBundle1 = await compressGzipBytes(encodeSiteBlobBundle([{ sha256: d1, bytes: h1 }, { sha256: d2, bytes: h2 }], undefined, 2));
  const okBundle2 = await compressGzipBytes(encodeSiteBlobBundle([{ sha256: d3, bytes: h3 }], undefined, 2));
  for (const body of [okBundle1, okBundle1, okBundle2]) {
    const res = await svc(new Request(`https://test.local/api/v1/sites/${upFallback.id}/uploads/bundle`, {
      method: "PUT",
      headers: { authorization: `Bearer ${upFallback.uploadToken}`, "content-type": SITE_BUNDLE_GZIP_CONTENT_TYPE },
      body,
    }));
    assert.equal(res.status, 204);
  }
  assert.equal((await svc(new Request(`https://test.local/api/v1/sites/${upFallback.id}/publish`, {
    method: "POST",
    headers: { authorization: `Bearer ${upFallback.uploadToken}` },
  }))).status, 201);

  // 3) Uncertain copy throw where remote CopyObject commits AFTER compensating delete:
  //    aborts draft fail-closed (500, no uploadToken, writes revoked.json) and sweepSites purges the late object.
  mode = "late-commit-after-timeout";
  const revokedBefore = new Set([...base.data.keys()].filter((k) => k.endsWith("/revoked.json")));
  const poisonedRes = await svc(new Request("https://test.local/api/v1/sites/uploads", {
    method: "POST",
    headers: { "content-type": "application/json", [SITE_REUSE_HEADER]: donorIds[0] },
    body: JSON.stringify({ title: "Late Commit Timeout", entry: "index.html", files: [files[0]] }),
  }));
  assert.equal(poisonedRes.status, 500);
  const poisonedBody = await poisonedRes.json();
  assert.equal(poisonedBody.uploadToken, undefined);
  assert.equal(deleteRanBeforeLateCommit, true);
  assert.equal(lateCommitted, false);
  const newRevokedKeys = [...base.data.keys()].filter((k) => k.endsWith("/revoked.json") && !revokedBefore.has(k));
  assert.equal(newRevokedKeys.length, 1);
  const abortedDraftId = /^sites\/([^/]+)\/revoked\.json$/.exec(newRevokedKeys[0])[1];

  // Now the in-flight remote CopyObject finishes committing AFTER delete() and 500 response:
  await flushLateRemoteCopy();
  assert.equal(await base.head(`sites/${abortedDraftId}/blobs/${d1}`), true);

  // sweepSites cleans up the late-committed blob because the draft was poisoned with revoked.json + site-maintenance
  await sweepSites(customStore);
  assert.equal(await base.head(`sites/${abortedDraftId}/blobs/${d1}`), false);
});

test("enforces concurrent reuse copy byte budget, batches deletes <=12 in rejectLateWrite & donor rollback, runs rejectLateWrite on mid-bundle batch failure, and rejects double-gzip or trailing-garbage gzip bundles", async () => {
  const {
    SITE_BUNDLE_GZIP_CONTENT_TYPE,
    SITE_REUSE_HEADER,
    compressGzipBytes,
    decompressGzipBounded,
    encodeSiteBlobBundle,
  } = await import("../src/site-model.mjs");

  // 1) Concurrent reuse copy byte budget: oversized (>budget) runs at concurrency 1, medium respects byte cap, small runs concurrently
  {
    const base = memoryStore();
    const bytesByKey = new Map();
    let activeCopies = 0;
    let activeCopyBytes = 0;
    let maxObservedCopiesOnOversized = 0;
    let maxObservedBudgetedBytes = 0;
    let maxObservedSmallConcurrency = 0;

    const budgetedStore = {
      ...base,
      maxReuseConcurrency: 4,
      maxReuseInflightBytes: 2048,
      async copy(src, dst) {
        const size = bytesByKey.get(src) ?? 0;
        activeCopies += 1;
        activeCopyBytes += size;
        if (size > 2048) {
          maxObservedCopiesOnOversized = Math.max(maxObservedCopiesOnOversized, activeCopies);
        } else {
          maxObservedBudgetedBytes = Math.max(maxObservedBudgetedBytes, activeCopyBytes);
          if (size <= 256) {
            maxObservedSmallConcurrency = Math.max(maxObservedSmallConcurrency, activeCopies);
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 8));
        try {
          return await base.copy(src, dst);
        } finally {
          activeCopies -= 1;
          activeCopyBytes -= size;
        }
      },
    };
    const svc = createSiteService(budgetedStore);
    const oversized = Buffer.concat([png, Buffer.alloc(3000, 0x11)]);
    const medA = Buffer.concat([png, Buffer.alloc(1200, 0x22)]);
    const medB = Buffer.concat([png, Buffer.alloc(1200, 0x33)]);
    const smallItems = await Promise.all(
      Array.from({ length: 6 }, async (_, idx) => {
        const buf = Buffer.from(`<!doctype html><title>Page ${idx}</title><p>${idx}</p>`, "utf8");
        return {
          path: idx === 0 ? "index.html" : `p${idx}.html`,
          bytes: buf,
          sha256: await sha256(buf),
          contentType: "text/html; charset=utf-8",
        };
      }),
    );
    const dOver = await sha256(oversized);
    const dMedA = await sha256(medA);
    const dMedB = await sha256(medB);
    const allBlobs = [
      ...smallItems,
      { path: "over.png", bytes: oversized, sha256: dOver, contentType: "image/png" },
      { path: "med-a.png", bytes: medA, sha256: dMedA, contentType: "image/png" },
      { path: "med-b.png", bytes: medB, sha256: dMedB, contentType: "image/png" },
    ];
    const declFiles = allBlobs.map((b) => ({
      path: b.path,
      sha256: b.sha256,
      bytes: b.bytes.length,
      contentType: b.contentType,
    }));

    const donor = await (await svc(new Request("https://test.local/api/v1/sites/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Donor", entry: "index.html", files: declFiles }),
    }))).json();
    for (const item of allBlobs) {
      bytesByKey.set(`sites/${donor.id}/blobs/${item.sha256}`, item.bytes.length);
    }
    const donorBundle = await compressGzipBytes(
      encodeSiteBlobBundle(allBlobs.map((b) => ({ sha256: b.sha256, bytes: b.bytes }))),
    );
    assert.equal((await svc(new Request(`https://test.local/api/v1/sites/${donor.id}/uploads/bundle`, {
      method: "PUT",
      headers: { authorization: `Bearer ${donor.uploadToken}`, "content-type": SITE_BUNDLE_GZIP_CONTENT_TYPE },
      body: donorBundle,
    }))).status, 204);
    assert.equal((await svc(new Request(`https://test.local/api/v1/sites/${donor.id}/publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${donor.uploadToken}` },
    }))).status, 201);

    const reused = await (await svc(new Request("https://test.local/api/v1/sites/uploads", {
      method: "POST",
      headers: { "content-type": "application/json", [SITE_REUSE_HEADER]: donor.id },
      body: JSON.stringify({ title: "Reused", entry: "index.html", files: declFiles }),
    }))).json();
    assert.deepEqual(reused.missingSha256s, []);
    assert.equal(maxObservedCopiesOnOversized, 1, "oversized blob must copy at concurrency 1");
    assert.ok(maxObservedBudgetedBytes <= 2048, `in-flight copy bytes (${maxObservedBudgetedBytes}) must stay within budget`);
    assert.ok(maxObservedSmallConcurrency >= 2, "small blobs should still copy concurrently within budget");
  }

  // 2) Bounded batched deletes (<=12) on donor invalidation rollback AND mid-bundle partial failure rejectLateWrite
  {
    let clock = Date.parse("2026-12-08T15:00:00.000Z");
    const base = memoryStore();
    let activeDeletes = 0;
    let peakDeletes = 0;
    let expireDonorAfterCopies = false;
    let copiesDone = 0;
    let triggerRevokeAndConflictAtCreate = 0;
    let createsSeen = 0;
    let revokeTargetId = null;

    const trackedStore = {
      ...base,
      async create(key, value, contentType) {
        if (triggerRevokeAndConflictAtCreate > 0 && key.includes("/blobs/")) {
          createsSeen += 1;
          if (createsSeen === triggerRevokeAndConflictAtCreate) {
            await base.create(
              `sites/${revokeTargetId}/revoked.json`,
              JSON.stringify({ revokedAt: new Date(clock).toISOString() }),
            );
            // Plant conflicting bytes at this batch-2 key so batch 2 throws 409 after batch 1 succeeded
            await base.create(key, new Uint8Array([0xff, 0x00, 0xff]));
            return false;
          }
        }
        return base.create(key, value, contentType);
      },
      async copy(src, dst) {
        const ok = await base.copy(src, dst);
        copiesDone += 1;
        if (expireDonorAfterCopies && copiesDone === 28) {
          clock += 120_000;
        }
        return ok;
      },
      async delete(key) {
        activeDeletes += 1;
        peakDeletes = Math.max(peakDeletes, activeDeletes);
        await new Promise((resolve) => setTimeout(resolve, 2));
        try {
          return await base.delete(key);
        } finally {
          activeDeletes -= 1;
        }
      },
    };

    const svc = createSiteService(trackedStore, { now: () => clock });
    const manyBlobs = await Promise.all(
      Array.from({ length: 28 }, async (_, idx) => {
        const raw = Buffer.from(`<!doctype html><title>Item ${idx}</title><p>Body ${idx}</p>`, "utf8");
        return {
          path: idx === 0 ? "index.html" : `item-${idx}.html`,
          bytes: raw,
          sha256: await sha256(raw),
          contentType: "text/html; charset=utf-8",
        };
      }),
    );
    const declFiles = manyBlobs.map((b) => ({
      path: b.path,
      sha256: b.sha256,
      bytes: b.bytes.length,
      contentType: b.contentType,
    }));

    const donorUp = await (await svc(new Request("https://test.local/api/v1/sites/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Donor 28", entry: "index.html", files: declFiles, expiresInSeconds: 60 }),
    }))).json();
    const fullBundle = await compressGzipBytes(
      encodeSiteBlobBundle(manyBlobs.map((b) => ({ sha256: b.sha256, bytes: b.bytes }))),
    );
    assert.equal((await svc(new Request(`https://test.local/api/v1/sites/${donorUp.id}/uploads/bundle`, {
      method: "PUT",
      headers: { authorization: `Bearer ${donorUp.uploadToken}`, "content-type": SITE_BUNDLE_GZIP_CONTENT_TYPE },
      body: fullBundle,
    }))).status, 204);
    assert.equal((await svc(new Request(`https://test.local/api/v1/sites/${donorUp.id}/publish`, {
      method: "POST",
      headers: { authorization: `Bearer ${donorUp.uploadToken}` },
    }))).status, 201);

    // Donor expires right as 28 copies finish -> rollback deletes all 28 target keys in bounded batches <= 12
    expireDonorAfterCopies = true;
    copiesDone = 0;
    peakDeletes = 0;
    const rolledBackUp = await (await svc(new Request("https://test.local/api/v1/sites/uploads", {
      method: "POST",
      headers: { "content-type": "application/json", [SITE_REUSE_HEADER]: donorUp.id },
      body: JSON.stringify({ title: "Rollback 28", entry: "index.html", files: declFiles }),
    }))).json();
    assert.equal(rolledBackUp.missingSha256s.length, 28);
    assert.ok(peakDeletes >= 1 && peakDeletes <= 12, `donor rollback delete concurrency (${peakDeletes}) must stay <= 12`);

    // Mid-bundle batch failure (batch 1 of 12 succeeds, revoke happens + batch 2 conflicts on 15th blob):
    // catch block runs rejectLateWrite in bounded batches <= 12, purging batch 1 blobs and returning 404!
    expireDonorAfterCopies = false;
    peakDeletes = 0;
    createsSeen = 0;
    revokeTargetId = rolledBackUp.id;
    triggerRevokeAndConflictAtCreate = 15;
    const midFailRes = await svc(new Request(`https://test.local/api/v1/sites/${rolledBackUp.id}/uploads/bundle`, {
      method: "PUT",
      headers: { authorization: `Bearer ${rolledBackUp.uploadToken}`, "content-type": SITE_BUNDLE_GZIP_CONTENT_TYPE },
      body: fullBundle,
    }));
    triggerRevokeAndConflictAtCreate = 0;
    assert.equal(midFailRes.status, 404);
    assert.ok(peakDeletes >= 1 && peakDeletes <= 12, `rejectLateWrite delete concurrency (${peakDeletes}) must stay <= 12`);
    const leftoverBlobs = [...base.data.keys()].filter((k) => k.startsWith(`sites/${rolledBackUp.id}/blobs/`));
    assert.deepEqual(leftoverBlobs, [], "rejectLateWrite on mid-batch failure must purge earlier batch blobs");

    // 3) Double-gzip content-type + content-encoding is rejected with 415
    const freshUp = await (await svc(new Request("https://test.local/api/v1/sites/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Encoding Check", entry: "index.html", files: [declFiles[0]] }),
    }))).json();
    const doubleGzipRes = await svc(new Request(`https://test.local/api/v1/sites/${freshUp.id}/uploads/bundle`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${freshUp.uploadToken}`,
        "content-type": SITE_BUNDLE_GZIP_CONTENT_TYPE,
        "content-encoding": "gzip",
      },
      body: fullBundle,
    }));
    assert.equal(doubleGzipRes.status, 415);
  }

  // 4) decompressGzipBounded surfaces writable-side trailing-garbage errors as 400 and aborts on 413
  {
    const validGz = await compressGzipBytes(new TextEncoder().encode("hello bundle"));
    const withTrailingGarbage = new Uint8Array(validGz.byteLength + 16);
    withTrailingGarbage.set(validGz, 0);
    withTrailingGarbage.set(new Uint8Array(16).fill(0xde), validGz.byteLength);
    await assert.rejects(
      decompressGzipBounded(withTrailingGarbage, 1024),
      (err) => err.status === 400 && /Invalid gzip site bundle/.test(err.message),
    );
    await assert.rejects(
      decompressGzipBounded(validGz, 4),
      (err) => err.status === 413 && /exceeds size limit/.test(err.message),
    );
  }
});
