import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { createWorker } from "../worker.ts";
import { createHandler } from "../fc/handler.ts";
import { createNativeHandler } from "../fc/native-handler.ts";
import { documentOssStore } from "../fc/document-oss-store.ts";
import { sha256, documentModel } from "../src/document-model.mjs";
import {
  sweepDocuments,
  createDocumentService,
} from "../src/document-service.mjs";
import { memoryStore } from "./helpers/document-store.mjs";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { fileURLToPath } from "node:url";

test("Web Agent export runs inside workerd without unsupported redirect options", async () => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      contents: `
        import { documentAgentResponse } from './src/document-read.mjs';
        import { DOCUMENT_RENDERER, ANCHOR_VERSION, sha256 } from './src/document-model.mjs';
        export default { async fetch(request) {
          const markdown = '# Workerd review';
          const revision = await sha256(markdown);
          return documentAgentResponse(request, async (inner) => {
            if (new URL(inner.url).pathname.endsWith('/comments')) {
              return Response.json({format:'threadshare-document-comments@v1', revision,
                comments:[], hasMore:false, nextCursor:null});
            }
            return Response.json({format:'threadshare-document@v1',
              id:new URL(request.url).searchParams.get('id'), title:'Workerd review', revision,
              createdAt:'2026-09-16T00:00:00.000Z', expiresAt:null, revocable:false,
              renderer:DOCUMENT_RENDERER, textVersion:ANCHOR_VERSION, assets:[], markdown});
          });
        }};
      `,
    },
    bundle: true, write: false, format: "esm", platform: "browser",
  });
  const runtime = new Miniflare({modules:true, script:bundle.outputFiles[0].text, compatibilityDate:"2026-07-29"});
  try {
    const response = await runtime.dispatchFetch("https://test.local/document?id=00000000-0000-4000-8000-000000000000&format=agent");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/markdown/);
    assert.match(await response.text(), /Workerd review/);
  } finally {
    await runtime.dispose();
  }
});

function r2(store) {
  return {
    async get(key) {
      const value = await store.get(key);
      return value ? { body: new Response(value).body } : null;
    },
    async put(key, value, options) {
      assert.equal(options.onlyIf?.etagDoesNotMatch, "*");
      return (await store.create(key, value)) ? { key } : null;
    },
    async list({ prefix, cursor, limit }) {
      const page = await store.list(prefix, cursor, limit);
      return {
        objects: page.keys.map((key) => ({ key })),
        truncated: !!page.cursor,
        cursor: page.cursor,
      };
    },
    async delete(key) {
      await store.delete(key);
    },
  };
}
const env = {
  THREADSHARE_OSS_BUCKET: "test",
  THREADSHARE_OSS_REGION: "test",
  THREADSHARE_OSS_ACCESS_KEY_ID: "id",
  THREADSHARE_OSS_ACCESS_KEY_SECRET: "secret",
};
function ossFetch(store) {
  return async (url, options) => {
    const target = new URL(url);
    const key = decodeURIComponent(target.pathname.slice(1));
    const headers = options.headers;
    const immutable = headers["x-oss-forbid-overwrite"] === "true";
    const canonicalOssHeaders = Object.entries(headers)
      .filter(([name]) => name.toLowerCase().startsWith("x-oss-"))
      .sort(([left], [right]) => {
        const a = left.toLowerCase();
        const b = right.toLowerCase();
        return a < b ? -1 : a > b ? 1 : 0;
      })
      .map(([name, val]) => `${name.toLowerCase()}:${val}\n`)
      .join("");
    const signed = [
      options.method,
      "",
      headers["content-type"] ?? "",
      headers.date,
      `${canonicalOssHeaders}/test/${key}`,
    ].join("\n");
    assert.equal(
      headers.authorization,
      `OSS id:${createHmac("sha1", "secret").update(signed).digest("base64")}`,
    );
    if (!key) {
      const page = await store.list(
        target.searchParams.get("prefix"),
        target.searchParams.get("marker"),
        Number(target.searchParams.get("max-keys")),
      );
      return new Response(
        `<ListBucketResult>${page.keys.map((key) => `<Contents><Key>${key}</Key></Contents>`).join("")}<IsTruncated>${!!page.cursor}</IsTruncated>${page.cursor ? `<NextMarker>${page.cursor}</NextMarker>` : ""}</ListBucketResult>`,
      );
    }
    if (options.method === "HEAD") {
      const exists = await store.head(key);
      return new Response(null, { status: exists ? 200 : 404 });
    }
    if (options.method === "GET") {
      const data = await store.get(key);
      return new Response(data, { status: data ? 200 : 404 });
    }
    if (options.method === "PUT") {
      assert.equal(immutable, true);
      const copySource = headers["x-oss-copy-source"];
      if (copySource) {
        assert.equal(headers["x-oss-metadata-directive"], "REPLACE");
        assert.ok(copySource.startsWith("/test/"));
        const sourceKey = copySource
          .slice("/test/".length)
          .split("/")
          .map(decodeURIComponent)
          .join("/");
        const sourceData = await store.get(sourceKey);
        if (!sourceData) {
          return new Response("<Error><Code>NoSuchKey</Code></Error>", {
            status: 404,
          });
        }
        return (await store.copy(sourceKey, key))
          ? new Response('<CopyObjectResult><ETag>"copied-etag"</ETag></CopyObjectResult>', { status: 200 })
          : new Response("<Error><Code>FileAlreadyExists</Code></Error>", {
              status: 409,
            });
      }
      return (await store.create(key, options.body))
        ? new Response(null, { status: 200 })
        : new Response("<Error><Code>FileAlreadyExists</Code></Error>", {
            status: 409,
          });
    }
    if (options.method === "DELETE") {
      await store.delete(key);
      return new Response(null, { status: 204 });
    }
    throw new Error("unexpected storage request");
  };
}
for (const adapter of ["r2", "oss", "oss-native"])
  test(`${adapter}: binary upload, JSON/Agent reads, concurrent reviews and expiry`, async () => {
    const store = memoryStore();
    let time = Date.now();
    let fetchAdapter;
    if (adapter === "r2") {
      const worker = createWorker({ now: () => time });
      fetchAdapter = (request) =>
        worker.fetch(request, {
          THREADSHARE_BUCKET: r2(store),
          ASSETS: { fetch: async () => new Response("<html>viewer</html>") },
        });
    } else {
      const handler = (adapter === "oss-native" ? createNativeHandler : createHandler)({
        environment: env,
        fetchImpl: ossFetch(store),
        now: () => time,
      });
      fetchAdapter = async (request) => {
        const url = new URL(request.url);
        const event = {
          httpMethod: request.method,
          path: url.pathname,
          rawQueryString: url.search.slice(1),
          headers: { host: url.host, ...Object.fromEntries(request.headers) },
          body: Buffer.from(await request.arrayBuffer()).toString("base64"),
          isBase64Encoded: true,
        };
        const response = await handler(adapter === "oss-native" ? Buffer.from(JSON.stringify(event)) : event);
        return new Response(
          response.statusCode === 204 ? null : response.isBase64Encoded ? Buffer.from(response.body, "base64") : response.body,
          { status: response.statusCode, headers: response.headers },
        );
      };
    }
    const call = (path, method = "GET", body, token) =>
      fetchAdapter(
        new Request(`https://test.local${path}`, {
          method,
          headers: {
            "content-type":
              typeof body === "string" ? "text/markdown" : "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body:
            body === undefined
              ? undefined
              : typeof body === "string"
                ? body
                : JSON.stringify(body),
        }),
      );
    const content = "# Adapter\n\n![diagram](diagram.png)\n\nHello **world**.";
    const image = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9S8AAAAASUVORK5CYII=",
      "base64",
    );
    const imageDigest = await sha256(image);
    const root = "/api/v1/documents";
    const upload = await (
      await call(`${root}/uploads`, "POST", {
        title: "Adapter",
        markdown: {
          sha256: await sha256(content),
          bytes: Buffer.byteLength(content),
        },
        assets: [
          {
            source: "diagram.png",
            sha256: imageDigest,
            bytes: image.length,
            contentType: "image/png",
          },
        ],
        expiresInSeconds: 60,
      })
    ).json();
    assert.ok(upload.id);
    assert.equal(
      (
        await call(
          `${root}/${upload.id}/uploads/markdown`,
          "PUT",
          content,
          upload.uploadToken,
        )
      ).status,
      204,
    );
    assert.equal(
      (
        await fetchAdapter(
          new Request(
            `https://test.local${root}/${upload.id}/uploads/assets/${imageDigest}`,
            {
              method: "PUT",
              headers: {
                authorization: `Bearer ${upload.uploadToken}`,
                "content-type": "image/png",
              },
              body: image,
            },
          ),
        )
      ).status,
      204,
    );
    assert.equal(
      (
        await call(
          `${root}/${upload.id}/publish`,
          "POST",
          undefined,
          upload.uploadToken,
        )
      ).status,
      201,
    );
    const doc = await (await call(`${root}/${upload.id}`)).json();
    assert.deepEqual(
      Buffer.from(
        await (
          await call(`${root}/${upload.id}/assets/${imageDigest}`)
        ).arrayBuffer(),
      ),
      image,
    );
    const text = documentModel(content).text;
    const start = text.indexOf("world");
    const input = {
      revision: doc.revision,
      authorName: "<script>x</script>",
      body: "Review it",
      anchor: {
        textVersion: "document-anchor-text@1",
        start,
        end: start + 5,
        exact: "world",
        prefix: text.slice(0, start),
        suffix: ".",
      },
    };
    const ids = Array.from({ length: 20 }, () => crypto.randomUUID());
    const results = await Promise.all(
      ids.map((id) =>
        call(`${root}/${upload.id}/comments/${id}`, "PUT", input),
      ),
    );
    assert.ok(results.every((response) => response.status === 201));
    const page = await (
      await call(`${root}/${upload.id}/comments?limit=5`)
    ).json();
    assert.equal(page.comments.length, 5);
    assert.ok(page.nextCursor);
    assert.equal(
      (
        await (
          await call(
            `${root}/${upload.id}/comments?limit=100&cursor=${encodeURIComponent(page.nextCursor)}`,
          )
        ).json()
      ).comments.length,
      15,
    );
    const agent = await call(`/document.html?id=${upload.id}&format=agent`);
    assert.equal(agent.status, 200);
    assert.match(agent.headers.get("content-type"), /text\/markdown/);
    assert.match(await agent.text(), /Review it/);
    assert.equal(
      (await call(`${root}/${upload.id}/comments/${ids[0]}`, "PUT", input))
        .status,
      200,
    );
    const html = "<!doctype html><html><head><title>Adapter HTML</title></head><body><h1>Snapshot</h1></body></html>";
    const htmlRevokeToken = "A".repeat(43);
    const htmlUpload = await (
      await call(`${root}/uploads`, "POST", {
        title: "Adapter HTML",
        html: {
          sha256: await sha256(html),
          bytes: Buffer.byteLength(html),
          filename: "share.html",
        },
        assets: [],
        expiresInSeconds: 60,
        revokeTokenSha256: await sha256(htmlRevokeToken),
      })
    ).json();
    const htmlPut = await fetchAdapter(
      new Request(
        `https://test.local${root}/${htmlUpload.id}/uploads/html`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${htmlUpload.uploadToken}`,
            "content-type": "text/html",
          },
          body: html,
        },
      ),
    );
    assert.equal(htmlPut.status, 204);
    const htmlPublishResponse = await call(
      `${root}/${htmlUpload.id}/publish`,
      "POST",
      undefined,
      htmlUpload.uploadToken,
    );
    assert.equal(htmlPublishResponse.status, 201);
    const htmlPublished = await htmlPublishResponse.json();
    const htmlPath = `/html/${htmlUpload.id}-${htmlPublished.revision.slice(0, 8)}/share.html`;
    assert.equal(htmlPublished.filename, "share.html");
    assert.equal(htmlPublished.path, htmlPath);
    const htmlDoc = await (await call(`${root}/${htmlUpload.id}`)).json();
    assert.equal(htmlDoc.format, "threadshare-document@v2");
    assert.equal(htmlDoc.filename, "share.html");
    assert.equal(htmlDoc.html, html);
    const htmlPreview = await call(`${root}/${htmlUpload.id}/html`);
    assert.equal(htmlPreview.status, 200);
    assert.match(
      htmlPreview.headers.get("content-security-policy") ?? "",
      /sandbox allow-scripts/,
    );
    assert.match(
      htmlPreview.headers.get("content-security-policy") ?? "",
      /frame-ancestors 'none'/,
    );
    assert.equal(await htmlPreview.text(), html);
    const nativeHtml = await call(htmlPath);
    assert.equal(nativeHtml.status, 200);
    assert.match(nativeHtml.headers.get("content-type") ?? "", /^text\/html\b/);
    assert.match(
      nativeHtml.headers.get("content-security-policy") ?? "",
      /sandbox allow-scripts/,
    );
    assert.match(
      nativeHtml.headers.get("content-security-policy") ?? "",
      /frame-ancestors 'none'/,
    );
    assert.equal(nativeHtml.headers.get("vary"), "Accept");
    assert.equal(
      nativeHtml.headers.get("link"),
      `<${htmlPath}?format=agent>; rel="alternate"; type="text/markdown"`,
    );
    assert.equal(await nativeHtml.text(), html);
    const nativeHead = await call(htmlPath, "HEAD");
    assert.equal(nativeHead.status, 200);
    assert.equal(await nativeHead.text(), "");
    assert.equal(
      (await call(`/html/${htmlUpload.id}-00000000/share.html`)).status,
      404,
    );
    assert.equal(
      (
        await call(
          `/html/${htmlUpload.id}-${htmlPublished.revision.slice(0, 8)}/other.html`,
        )
      ).status,
      404,
    );
    const htmlAgent = await call(`${htmlPath}?format=agent`);
    assert.equal(htmlAgent.status, 200);
    assert.match(htmlAgent.headers.get("content-type") ?? "", /text\/markdown/);
    const htmlAgentText = await htmlAgent.text();
    assert.match(htmlAgentText, /JSON-quoted HTML/);
    assert.match(htmlAgentText, new RegExp(htmlPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(
      (await call(`/html/${htmlUpload.id}-00000000/share.html?format=agent`))
        .status,
      404,
    );
    const markdownViewer = await call(`/document.html?id=${upload.id}`);
    assert.equal(markdownViewer.status, 200);
    assert.match(await markdownViewer.text(), /viewer/);
    const missingMarkdownViewer = await call(
      `/document.html?id=${crypto.randomUUID()}`,
    );
    assert.equal(missingMarkdownViewer.status, 200);
    assert.match(await missingMarkdownViewer.text(), /viewer/);
    assert.deepEqual(
      (await (await call(`${root}/${htmlUpload.id}/comments`)).json()).comments,
      [],
    );
    time += 60000;
    assert.equal((await call(htmlPath)).status, 404);
    assert.equal(
      (
        await call(
          `${root}/${htmlUpload.id}`,
          "DELETE",
          undefined,
          htmlRevokeToken,
        )
      ).status,
      204,
    );
    assert.equal((await call(htmlPath)).status, 404);
    assert.equal((await call(`${root}/${upload.id}`)).status, 404);
    await sweepDocuments(store, { now: () => time });
    assert.equal(await store.get(`documents/${upload.id}/markdown.txt`), null);
    assert.ok(await store.get(`documents/${upload.id}/revoked.json`));
  });

test("OSS does not misclassify an unrelated 409 as an idempotent create", async () => {
  const store = documentOssStore(
    env,
    async () =>
      new Response("<Error><Code>FileImmutable</Code></Error>", {
        status: 409,
      }),
  );
  await assert.rejects(
    store.create("documents/test/a", "x", "text/plain"),
    /create failed/,
  );
});
test("bounded maintenance eventually visits later uploads and never revives expired drafts", async () => {
  const store = memoryStore();
  let time = 100000;
  const service = createDocumentService(store, { now: () => time });
  for (let i = 0; i < 8; i++) {
    const upload = await (
      await service(
        new Request("https://test.local/api/v1/documents/uploads", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "Draft",
            markdown: { sha256: await sha256("a"), bytes: 1 },
            assets: [],
          }),
        }),
      )
    ).json();
    await store.create(`documents/${upload.id}/markdown.txt`, "a");
  }
  time += 3600001;
  const first = await sweepDocuments(store, { now: () => time, batchSize: 5 });
  assert.ok(first.cursor);
  const last = await sweepDocuments(store, {
    now: () => time,
    cursor: first.cursor,
  });
  assert.equal(last.cursor, null);
  assert.equal(
    [...store.data.keys()].filter((key) => key.endsWith("/markdown.txt"))
      .length,
    0,
  );
  time += 86400001;
  await sweepDocuments(store, { now: () => time });
  assert.equal(
    [...store.data.keys()].filter((key) =>
      key.startsWith("document-maintenance/"),
    ).length,
    0,
  );
  assert.equal(
    [...store.data.keys()].filter((key) => key.endsWith("/revoked.json"))
      .length,
    8,
  );
});

test("FC public origin configuration supports HTTP gateways without trusting browser Origin", async () => {
  const handler = createHandler({
    environment: { ...env, THREADSHARE_PUBLIC_ORIGIN: "http://public.test" },
    fetchImpl: ossFetch(memoryStore()),
  });
  const event = {
    httpMethod: "POST",
    rawPath: "/api/v1/documents/uploads",
    headers: {
      host: "internal.test",
      origin: "http://public.test",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      title: "Doc",
      markdown: { sha256: await sha256("x"), bytes: 1 },
      assets: [],
    }),
  };
  assert.equal((await handler(event)).statusCode, 201);
  assert.equal(
    (
      await handler({
        ...event,
        headers: { ...event.headers, origin: "http://attacker.test" },
      })
    ).statusCode,
    403,
  );
});

test("cleanup checkpoints each entry and skips corrupt metadata without starving later entries", async () => {
  const store = memoryStore();
  const first = "00000000-0000-4000-8000-000000000001",
    second = "00000000-0000-4000-8000-000000000002";
  for (const id of [first, second])
    await store.create(`document-maintenance/${id}.json`, "{}");
  await store.create(`documents/${first}/upload.json`, "broken json");
  await store.create(
    `documents/${second}/upload.json`,
    JSON.stringify({ uploadExpiresAt: new Date(0).toISOString() }),
  );
  await store.create(`documents/${second}/markdown.txt`, "expired");
  const checkpoints = [];
  const result = await sweepDocuments(store, {
    onProgress: async (cursor) => checkpoints.push(cursor),
    logger: { error() {} },
  });
  assert.equal(result.failed, 1);
  assert.equal(checkpoints.length, 2);
  assert.equal(checkpoints[0], `document-maintenance/${first}.json`);
  assert.equal(checkpoints[1], null);
  assert.equal(await store.get(`documents/${second}/markdown.txt`), null);

  const list = store.list.bind(store);
  let saved = null,
    calls = 0;
  store.list = async (...args) => {
    if (args[0] === "document-maintenance/" && ++calls === 2)
      throw new Error("Storage offline");
    return list(...args);
  };
  await assert.rejects(
    sweepDocuments(store, {
      onProgress: async (cursor) => {
        saved = cursor;
      },
      logger: { error() {} },
    }),
    /Storage offline/,
  );
  assert.equal(saved, `document-maintenance/${first}.json`);
  store.list = list;
  const resumed = await sweepDocuments(store, {
    cursor: saved,
    logger: { error() {} },
  });
  assert.equal(resumed.cursor, null);
  assert.equal(resumed.failed, 0);
});

test("Worker and FC negotiate multi-valued Accept headers identically on /site/* and sweep both document and site queues on schedule", async () => {
  const html = "<!doctype html><html><head><title>Parity</title></head><body><h1>Site</h1></body></html>";
  const digest = await sha256(html);

  // 1) Cloudflare Worker multi-Accept + scheduled dual-queue cleanup
  {
    let time = Date.parse("2026-12-06T00:00:00.000Z");
    const store = memoryStore();
    const bucket = {
      ...r2(store),
      async put(key, value, options) {
        if (options?.onlyIf?.etagDoesNotMatch === "*") {
          return (await store.create(key, value)) ? { key } : null;
        }
        store.data.set(
          key,
          typeof value === "string" ? new TextEncoder().encode(value) : value,
        );
        return { key };
      },
    };
    const worker = createWorker({ now: () => time });
    const workerEnv = {
      THREADSHARE_BUCKET: bucket,
      ASSETS: { fetch: async () => new Response("<html>viewer</html>") },
    };
    const up = await (
      await worker.fetch(
        new Request("https://test.local/api/v1/sites/uploads", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "Worker Site",
            entry: "index.html",
            files: [
              {
                path: "index.html",
                sha256: digest,
                bytes: Buffer.byteLength(html),
                contentType: "text/html; charset=utf-8",
              },
            ],
            expiresInSeconds: 60,
          }),
        }),
        workerEnv,
      )
    ).json();
    await worker.fetch(
      new Request(
        `https://test.local/api/v1/sites/${up.id}/uploads/blobs/${digest}`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${up.uploadToken}`,
            "content-type": "text/html; charset=utf-8",
          },
          body: html,
        },
      ),
      workerEnv,
    );
    const pub = await (
      await worker.fetch(
        new Request(`https://test.local/api/v1/sites/${up.id}/publish`, {
          method: "POST",
          headers: { authorization: `Bearer ${up.uploadToken}` },
        }),
        workerEnv,
      )
    ).json();

    const headers = new Headers();
    headers.append("Accept", "text/html;q=0.7");
    headers.append("Accept", "text/markdown;q=0.8");
    const negotiated = await worker.fetch(
      new Request(`https://test.local${pub.path}`, { headers }),
      workerEnv,
    );
    assert.equal(negotiated.status, 200);
    assert.equal(
      negotiated.headers.get("content-type"),
      "text/markdown; charset=utf-8",
    );
    assert.match(await negotiated.text(), /# Shared static site/);

    time += 61_000;
    await worker.scheduled({}, workerEnv);
    assert.equal(await store.get(`sites/${up.id}/site.json`), null);
    assert.notEqual(await store.get(`sites/${up.id}/revoked.json`), null);
  }

  // 2) Alibaba Cloud FC multi-valued / split-case Accept + timer dual-queue cleanup
  {
    let time = Date.parse("2026-12-06T00:00:00.000Z");
    const store = memoryStore();
    const baseOss = ossFetch(store);
    const fcFetch = async (url, options) => {
      const target = new URL(url);
      const key = decodeURIComponent(target.pathname.slice(1));
      if (
        options.method === "PUT" &&
        options.headers["x-oss-forbid-overwrite"] !== "true"
      ) {
        store.data.set(
          key,
          typeof options.body === "string"
            ? new TextEncoder().encode(options.body)
            : options.body,
        );
        return new Response(null, { status: 200 });
      }
      return baseOss(url, options);
    };
    const handler = createHandler({
      environment: env,
      fetchImpl: fcFetch,
      now: () => time,
    });

    const upRes = await handler({
      httpMethod: "POST",
      rawPath: "/api/v1/sites/uploads",
      headers: { host: "test.local", "content-type": "application/json" },
      body: JSON.stringify({
        title: "FC Site",
        entry: "index.html",
        files: [
          {
            path: "index.html",
            sha256: digest,
            bytes: Buffer.byteLength(html),
            contentType: "text/html; charset=utf-8",
          },
        ],
        expiresInSeconds: 60,
      }),
    });
    assert.equal(upRes.statusCode, 201);
    const up = JSON.parse(upRes.body);
    await handler({
      httpMethod: "PUT",
      rawPath: `/api/v1/sites/${up.id}/uploads/blobs/${digest}`,
      headers: {
        host: "test.local",
        authorization: `Bearer ${up.uploadToken}`,
        "content-type": "text/html; charset=utf-8",
      },
      body: Buffer.from(html).toString("base64"),
      isBase64Encoded: true,
    });
    const pubRes = await handler({
      httpMethod: "POST",
      rawPath: `/api/v1/sites/${up.id}/publish`,
      headers: {
        host: "test.local",
        authorization: `Bearer ${up.uploadToken}`,
      },
    });
    assert.equal(pubRes.statusCode, 201);
    const pub = JSON.parse(pubRes.body);

    // Split-case / array Accept headers where markdown preference is in the second header
    const negotiated = await handler({
      httpMethod: "GET",
      rawPath: pub.path,
      headers: {
        host: "test.local",
        Accept: ["text/html;q=0.7"],
        accept: ["text/markdown;q=0.8"],
      },
    });
    assert.equal(negotiated.statusCode, 200);
    assert.equal(
      negotiated.headers["content-type"],
      "text/markdown; charset=utf-8",
    );
    assert.match(negotiated.body.toString("utf8"), /# Shared static site/);

    time += 61_000;
    const cleanupRes = await handler({
      triggerName: "threadshare-document-cleanup",
    });
    assert.equal(cleanupRes.statusCode, 200);
    assert.equal(await store.get(`sites/${up.id}/site.json`), null);
    assert.notEqual(await store.get(`sites/${up.id}/revoked.json`), null);
  }
});

test("Worker R2, FC internal OSS, and FC native custom-endpoint OSS support TSB1 gzip bundle uploads, X-Threadshare-Reuse-Sites CopyObject deduplication, and HEAD-only publish", async () => {
  const {
    SITE_BUNDLE_GZIP_CONTENT_TYPE,
    SITE_REUSE_HEADER,
    compressGzipBytes,
    encodeSiteBlobBundle,
  } = await import("../src/site-model.mjs");
  const page1 = "<!doctype html><html><head><title>Deck V1</title></head><body><img src=\"hero.png\"></body></html>";
  const page1V2 = "<!doctype html><html><head><title>Deck V2</title></head><body><img src=\"hero.png\"><p>Edited</p></body></html>";
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9S8AAAAASUVORK5CYII=",
    "base64",
  );
  const d1 = await sha256(page1);
  const d1V2 = await sha256(page1V2);
  const dPng = await sha256(pngBytes);

  for (const mode of ["r2", "oss-internal", "oss-native-endpoint"]) {
    const store = memoryStore();
    const seenHosts = new Set();
    let blobGetsDuringPublish = 0;
    let inPublish = false;
    const rawGet = store.get.bind(store);
    store.get = async (key) => {
      if (inPublish && key.includes("/blobs/")) blobGetsDuringPublish += 1;
      return rawGet(key);
    };

    let invoke;
    if (mode === "r2") {
      const worker = createWorker();
      const bucket = {
        ...r2(store),
        async head(key) {
          return (await store.head(key)) ? { key } : null;
        },
      };
      invoke = (req) =>
        worker.fetch(req, {
          THREADSHARE_BUCKET: bucket,
          ASSETS: { fetch: async () => new Response("<html>viewer</html>") },
        });
    } else {
      const baseOss = ossFetch(store);
      const customEnv =
        mode === "oss-internal"
          ? { ...env, THREADSHARE_OSS_INTERNAL: "1" }
          : {
              ...env,
              THREADSHARE_OSS_ENDPOINT: "oss-cn-hangzhou-internal.aliyuncs.com",
            };
      const handler = (
        mode === "oss-native-endpoint" ? createNativeHandler : createHandler
      )({
        environment: customEnv,
        fetchImpl: async (url, opts) => {
          seenHosts.add(new URL(url).host);
          return baseOss(url, opts);
        },
      });
      invoke = async (req) => {
        const u = new URL(req.url);
        const event = {
          httpMethod: req.method,
          rawPath: u.pathname,
          rawQueryString: u.search.slice(1),
          headers: { host: u.host, ...Object.fromEntries(req.headers) },
          body: Buffer.from(await req.arrayBuffer()).toString("base64"),
          isBase64Encoded: true,
        };
        const out = await handler(
          mode === "oss-native-endpoint"
            ? Buffer.from(JSON.stringify(event))
            : event,
        );
        return new Response(
          out.statusCode === 204
            ? null
            : out.isBase64Encoded
              ? Buffer.from(out.body, "base64")
              : out.body,
          { status: out.statusCode, headers: out.headers },
        );
      };
    }

    // V1 upload via single TSB1 gzip bundle
    const up1Res = await invoke(
      new Request("https://test.local/api/v1/sites/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: `Deck ${mode}`,
          entry: "index.html",
          files: [
            {
              path: "index.html",
              sha256: d1,
              bytes: Buffer.byteLength(page1),
              contentType: "text/html; charset=utf-8",
            },
            {
              path: "hero.png",
              sha256: dPng,
              bytes: pngBytes.length,
              contentType: "image/png",
            },
          ],
        }),
      }),
    );
    assert.equal(up1Res.status, 201);
    const up1 = await up1Res.json();
    assert.deepEqual(up1.missingSha256s, [d1, dPng]);
    assert.ok(up1.bundleMaxBytes >= 16 * 1024 * 1024);

    const gz1 = await compressGzipBytes(
      encodeSiteBlobBundle([
        { sha256: d1, bytes: Buffer.from(page1, "utf8") },
        { sha256: dPng, bytes: pngBytes },
      ]),
    );
    const putBundle1 = await invoke(
      new Request(`https://test.local/api/v1/sites/${up1.id}/uploads/bundle`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${up1.uploadToken}`,
          "content-type": SITE_BUNDLE_GZIP_CONTENT_TYPE,
        },
        body: gz1,
      }),
    );
    assert.equal(putBundle1.status, 204);

    inPublish = true;
    const pub1Res = await invoke(
      new Request(`https://test.local/api/v1/sites/${up1.id}/publish`, {
        method: "POST",
        headers: { authorization: `Bearer ${up1.uploadToken}` },
      }),
    );
    inPublish = false;
    assert.equal(pub1Res.status, 201);
    assert.equal(blobGetsDuringPublish, 0, `${mode} publish must use HEAD without reading blob bodies`);

    // V2 reuses hero.png via X-Threadshare-Reuse-Sites -> 0 re-upload for hero.png!
    const up2Res = await invoke(
      new Request("https://test.local/api/v1/sites/uploads", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [SITE_REUSE_HEADER]: up1.id,
        },
        body: JSON.stringify({
          title: `Deck ${mode} V2`,
          entry: "index.html",
          files: [
            {
              path: "index.html",
              sha256: d1V2,
              bytes: Buffer.byteLength(page1V2),
              contentType: "text/html; charset=utf-8",
            },
            {
              path: "hero.png",
              sha256: dPng,
              bytes: pngBytes.length,
              contentType: "image/png",
            },
          ],
        }),
      }),
    );
    assert.equal(up2Res.status, 201);
    const up2 = await up2Res.json();
    assert.deepEqual(up2.missingSha256s, [d1V2]);

    const gz2 = await compressGzipBytes(
      encodeSiteBlobBundle([{ sha256: d1V2, bytes: Buffer.from(page1V2, "utf8") }]),
    );
    assert.equal(
      (
        await invoke(
          new Request(`https://test.local/api/v1/sites/${up2.id}/uploads/bundle`, {
            method: "PUT",
            headers: {
              authorization: `Bearer ${up2.uploadToken}`,
              "content-type": SITE_BUNDLE_GZIP_CONTENT_TYPE,
            },
            body: gz2,
          }),
        )
      ).status,
      204,
    );
    const pub2 = await (
      await invoke(
        new Request(`https://test.local/api/v1/sites/${up2.id}/publish`, {
          method: "POST",
          headers: { authorization: `Bearer ${up2.uploadToken}` },
        }),
      )
    ).json();
    const imgRes = await invoke(
      new Request(
        `https://test.local/site/${up2.id}-${pub2.revision.slice(0, 8)}/hero.png`,
      ),
    );
    assert.equal(imgRes.status, 200);
    assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), pngBytes);

    if (mode === "oss-internal") {
      assert.deepEqual([...seenHosts], ["test.oss-test-internal.aliyuncs.com"]);
    } else if (mode === "oss-native-endpoint") {
      assert.deepEqual([...seenHosts], ["test.oss-cn-hangzhou-internal.aliyuncs.com"]);
    }
  }
});

test("OSS CopyObject rejects 200 responses missing ETag", async () => {
  const store = documentOssStore(env, async () => new Response("<CopyObjectResult></CopyObjectResult>", { status: 200 }));
  await assert.rejects(store.copy("sites/a/blobs/1", "sites/b/blobs/1", "image/png"), /invalid CopyObjectResult/);
});

test("documentR2Store.copy streams source.body directly without buffering and guards null source.body", async () => {
  const { documentR2Store } = await import("../src/document-r2-store.mjs");
  const sourceStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.close();
    },
  });
  let observedPutValue = null;
  let canceledOnConflict = false;
  const conflictStream = new ReadableStream({
    cancel() {
      canceledOnConflict = true;
    },
  });
  const bucket = {
    async get(key) {
      if (key === "missing") return null;
      if (key === "bodyless") return { body: null };
      if (key === "conflict-src") return { body: conflictStream };
      return { body: sourceStream };
    },
    async put(key, value) {
      if (key === "conflict-dst") return null;
      observedPutValue = value;
      return { key };
    },
  };
  const r2Store = documentR2Store(bucket);
  assert.equal(await r2Store.copy("missing", "dst", "image/png"), false);
  assert.equal(await r2Store.copy("bodyless", "dst", "image/png"), false);
  assert.equal(await r2Store.copy("conflict-src", "conflict-dst", "image/png"), false);
  assert.equal(canceledOnConflict, true);
  assert.equal(await r2Store.copy("live-src", "dst", "image/png"), true);
  assert.equal(observedPutValue, sourceStream, "must pass ReadableStream straight to bucket.put");
});

test("OSS store uses 30s write/copy vs 5s read/head/delete timeouts and supports REGION-free custom endpoints, CNAMEs, and loopback hosts", async () => {
  const {
    OSS_READ_TIMEOUT_MS,
    OSS_WRITE_TIMEOUT_MS,
    resolveOssBucketOrigin,
  } = await import("../fc/document-oss-store.ts");

  assert.equal(OSS_READ_TIMEOUT_MS, 5_000);
  assert.equal(OSS_WRITE_TIMEOUT_MS, 30_000);

  // Endpoint origin resolution across standard regional endpoint, pre-prefixed host, CNAME, localhost, IPv4, and IPv6
  assert.equal(
    resolveOssBucketOrigin({ THREADSHARE_OSS_ENDPOINT: "oss-cn-hangzhou-internal.aliyuncs.com" }, "my-bucket"),
    "https://my-bucket.oss-cn-hangzhou-internal.aliyuncs.com",
  );
  assert.equal(
    resolveOssBucketOrigin({ THREADSHARE_OSS_ENDPOINT: "my-bucket.oss-cn-hangzhou.aliyuncs.com" }, "my-bucket"),
    "https://my-bucket.oss-cn-hangzhou.aliyuncs.com",
  );
  assert.equal(
    resolveOssBucketOrigin(
      { THREADSHARE_OSS_ENDPOINT: "https://oss-cname.example.com", THREADSHARE_OSS_CNAME: "1" },
      "my-bucket",
    ),
    "https://oss-cname.example.com",
  );
  assert.equal(
    resolveOssBucketOrigin({ THREADSHARE_OSS_ENDPOINT: "http://127.0.0.1:9000" }, "my-bucket"),
    "http://127.0.0.1:9000",
  );
  assert.equal(
    resolveOssBucketOrigin({ THREADSHARE_OSS_ENDPOINT: "http://localhost:9000" }, "my-bucket"),
    "http://localhost:9000",
  );
  assert.equal(
    resolveOssBucketOrigin({ THREADSHARE_OSS_ENDPOINT: "http://[::1]:9000" }, "my-bucket"),
    "http://[::1]:9000",
  );

  // REGION-free custom CNAME endpoint + timeout tiering verification across all operations
  const backing = memoryStore();
  const baseOss = ossFetch(backing);
  const observedTimeouts = [];
  const observedOrigins = new Set();
  const regionFreeEnv = {
    THREADSHARE_OSS_BUCKET: "test",
    THREADSHARE_OSS_ENDPOINT: "https://oss-cname.example.com",
    THREADSHARE_OSS_CNAME: "true",
    THREADSHARE_OSS_ACCESS_KEY_ID: "id",
    THREADSHARE_OSS_ACCESS_KEY_SECRET: "secret",
  };
  const oss = documentOssStore(
    regionFreeEnv,
    async (url, opts) => {
      observedOrigins.add(new URL(url).origin);
      const target = new URL(url);
      const key = decodeURIComponent(target.pathname.slice(1));
      if (opts.method === "PUT" && opts.headers["x-oss-forbid-overwrite"] !== "true") {
        backing.data.set(key, new TextEncoder().encode(String(opts.body)));
        return new Response(null, { status: 200 });
      }
      return baseOss(url, opts);
    },
    (ms) => {
      observedTimeouts.push(ms);
      return AbortSignal.timeout(ms);
    },
  );

  assert.equal(await oss.create("sites/s1/blobs/a", "hello", "text/plain"), true);
  assert.equal(await oss.copy("sites/s1/blobs/a", "sites/s2/blobs/a", "text/plain"), true);
  assert.equal(await oss.head("sites/s2/blobs/a"), true);
  assert.deepEqual(await oss.get("sites/s2/blobs/a"), new TextEncoder().encode("hello"));
  assert.deepEqual((await oss.list("sites/s2/", null, 10)).keys, ["sites/s2/blobs/a"]);
  await oss.saveMaintenanceCursor("sites/s2/", "site-maintenance-cursor.json");
  await oss.delete("sites/s2/blobs/a");

  assert.deepEqual([...observedOrigins], ["https://oss-cname.example.com"]);
  assert.deepEqual(observedTimeouts, [
    OSS_WRITE_TIMEOUT_MS, // create
    OSS_WRITE_TIMEOUT_MS, // copy
    OSS_READ_TIMEOUT_MS, // head
    OSS_READ_TIMEOUT_MS, // get
    OSS_READ_TIMEOUT_MS, // list
    OSS_READ_TIMEOUT_MS, // saveMaintenanceCursor
    OSS_READ_TIMEOUT_MS, // delete
  ]);

  // FC /api/v1/shares handler also operates without THREADSHARE_OSS_REGION and applies tiered 30s write / 5s read+delete timeouts
  const shareTimeouts = [];
  const shareObjects = new Map();
  const revokeToken = Buffer.alloc(32, 17).toString("base64url");
  const revokeDigest = Buffer.from(await sha256(revokeToken), "hex").toString("base64url");
  const fcHandler = createHandler({
    environment: regionFreeEnv,
    timeoutSignal: (ms) => {
      shareTimeouts.push(ms);
      return AbortSignal.timeout(ms);
    },
    fetchImpl: async (url, init = {}) => {
      const parsed = new URL(url);
      assert.equal(parsed.origin, "https://oss-cname.example.com");
      assert.equal(init.redirect, "error");
      assert.ok(init.signal instanceof AbortSignal);
      const key = parsed.pathname.slice(1);
      if (init.method === "PUT") {
        shareObjects.set(key, init.body);
        return new Response(null, { status: 200 });
      }
      if (init.method === "DELETE") {
        shareObjects.delete(key);
        return new Response(null, { status: 204 });
      }
      const saved = shareObjects.get(key);
      return saved
        ? new Response(saved, { status: 200, headers: { "content-type": "application/json" } })
        : new Response("missing", { status: 404 });
    },
  });
  const sharePost = await fcHandler({
    httpMethod: "POST",
    rawPath: "/api/v1/shares",
    headers: {
      host: "test.local",
      "content-type": "application/json",
      "x-threadshare-revoke-token-sha256": revokeDigest,
    },
    body: JSON.stringify({
      format: "threadshare-history@v1",
      schemaVersion: 1,
      exportedAt: "2026-12-08T00:00:00.000Z",
      conversation: { id: "c1", title: "Timeout Parity" },
      entries: [],
    }),
  });
  assert.equal(sharePost.statusCode, 201);
  const { id: createdShareId } = JSON.parse(sharePost.body);
  const shareGet = await fcHandler({
    httpMethod: "GET",
    rawPath: `/api/v1/shares/${createdShareId}`,
    headers: { host: "test.local" },
  });
  assert.equal(shareGet.statusCode, 200);
  const shareDelete = await fcHandler({
    httpMethod: "DELETE",
    rawPath: `/api/v1/shares/${createdShareId}`,
    headers: { host: "test.local", authorization: `Bearer ${revokeToken}` },
  });
  assert.equal(shareDelete.statusCode, 204);
  assert.deepEqual(shareTimeouts, [
    OSS_WRITE_TIMEOUT_MS, // saveHistory PUT
    OSS_READ_TIMEOUT_MS,  // loadHistory GET
    OSS_READ_TIMEOUT_MS,  // revokeHistory GET
    OSS_READ_TIMEOUT_MS,  // revokeHistory DELETE
  ]);
});
