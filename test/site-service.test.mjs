import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { createDocumentService, sweepDocuments } from "../src/document-service.mjs";
import { createSiteService } from "../src/site-service.mjs";
import { sha256, validatePublicSite } from "../src/site-model.mjs";
import { memoryStore } from "./helpers/document-store.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9S8AAAAASUVORK5CYII=",
  "base64",
);
const homeHtml = `<!doctype html><html><head><title>Prototype Home</title><link rel="stylesheet" href="tweaks.css"></head><body><a href="detail.html">Detail</a><button data-dc-nav="sub/index.html">Sub</button><img src="assets/logo.png"></body></html>`;
const detailHtml = `<!doctype html><html><head><title>Detail Screen</title><link rel="stylesheet" href="tweaks.css"></head><body><a href="editorial-light.html">Back</a></body></html>`;
const subIndexHtml = `<!doctype html><html><head><title>Sub Screen</title></head><body><a href="../editorial-light.html">Root</a></body></html>`;
const css = ":root { --accent: #3186ff; } body { color: var(--accent); }";

test("publishes multi-page static sites, deduplicates blobs, enforces path-scoped CSP, negotiates Agent output, and cleans up via sweepDocuments", async () => {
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

  // Premature publish fails with 409
  assert.equal(
    (await api(`/${upload.id}/publish`, "POST", undefined, upload.uploadToken))
      .status,
    409,
  );

  // Upload unique blobs only once (logo.png and logo-copy.png share one digest)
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
  assert.equal(await subPage.text(), subIndexHtml);

  // Entry HTML carries path-scoped CSP + CORS + Agent alternate Link
  const entryPage = await siteService(
    new Request(`https://test.local${prefix}/editorial-light.html`),
  );
  assert.equal(entryPage.status, 200);
  const csp = entryPage.headers.get("content-security-policy") ?? "";
  assert.match(csp, /sandbox allow-scripts allow-forms/);
  assert.ok(csp.includes(`https://test.local${prefix}/`));
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(entryPage.headers.get("access-control-allow-origin"), "*");
  assert.equal(
    entryPage.headers.get("link"),
    `<${prefix}/editorial-light.html?format=agent>; rel="alternate"; type="text/markdown"`,
  );
  assert.equal(await entryPage.text(), homeHtml);

  // Linked detail page and shared CSS/PNG assets resolve under the same prefix
  const detailPage = await siteService(
    new Request(`https://test.local${prefix}/detail.html`),
  );
  assert.equal(detailPage.status, 200);
  assert.equal(await detailPage.text(), detailHtml);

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
  assert.match(agentBody, /links: "detail\.html", "sub\/index\.html"/);
  assert.match(agentBody, /## Page \("editorial-light\.html", JSON-quoted\)/);

  // Expiration and sweepDocuments garbage collection
  nowMs += 3601 * 1000;
  assert.equal(
    (
      await siteService(
        new Request(`https://test.local${prefix}/editorial-light.html`),
      )
    ).status,
    404,
  );
  const swept = await sweepDocuments(store, { now: () => nowMs });
  assert.ok(swept.deleted >= 5);
  assert.equal(await store.get(`documents/${upload.id}/site.json`), null);
  assert.notEqual(await store.get(`documents/${upload.id}/revoked.json`), null);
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

  // Array-wrapped digests must fail validation with 400 (never coerce via RegExp.prototype.test)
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

  // 34 HTML pages sharing one underlying blob + mixed-case INDEX.HTML entry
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
    new Request(`https://test.local/api/v1/sites/${up.id}/uploads/blobs/${digest}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${up.uploadToken}`,
        "content-type": "text/html; charset=utf-8",
      },
      body: homeHtml,
    }),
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

  getCalls = 0;
  const agentRes = await siteService(
    new Request(`https://test.local${pub.path}?format=agent`),
  );
  assert.equal(agentRes.status, 200);
  const report = await agentRes.text();
  // Despite 32 scanned HTML pages + target page, the shared blob is read only ONCE!
  assert.equal(getCalls, 1);
  assert.match(report, /inspected 32 of 34 HTML pages \(2 omitted\)/);
});
