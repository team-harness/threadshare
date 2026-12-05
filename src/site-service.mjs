import { selectAgentTranscript } from "./agent-transcript.mjs";
import {
  DIGEST,
  SITE_LIMITS,
  SITE_RENDERER,
  UUID,
  bytes,
  check,
  collectSiteAgentMetadata,
  exactKeys,
  findDirectoryIndex,
  formatSiteAgentReport,
  isValidSitePath,
  normalizeSitePath,
  parseSiteRequestPath,
  resolveSiteTargetFile,
  sha256,
  siteEntryPath,
  siteHtmlCsp,
  sitePrefix,
  validateSiteFilesDeclaration,
  verifySitePayloadBytes,
} from "./site-model.mjs";

const JSON_TYPE = "application/json; charset=utf-8";
const AGENT_EXPORT_LIMIT = 2 * SITE_LIMITS.total;
const BASE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};
const ASSET_SANDBOX_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'";

const reply = (status, value) =>
  new Response(value === undefined ? null : JSON.stringify(value), {
    status,
    headers: { ...BASE_HEADERS, "content-type": JSON_TYPE },
  });

const decode = (raw) =>
  raw === null
    ? null
    : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));

const keyFor = (id, suffix) => `documents/${id}/${suffix}`;
const missing = () => check(false, "Site was not found", 404);

async function boundedBody(request, limit) {
  const length = request.headers.get("content-length");
  check(
    !length || (/^\d+$/.test(length) && Number(length) <= limit),
    "Request is too large",
    413,
  );
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        check(false, "Request is too large", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

async function jsonBody(request, limit = 262144) {
  check(
    /^application\/json(?:\s*;|$)/i.test(
      request.headers.get("content-type") ?? "",
    ),
    "Use application/json",
    415,
  );
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        await boundedBody(request, limit),
      ),
    );
  } catch (error) {
    if (error.status) throw error;
    check(false, "Invalid JSON");
  }
}

function validateSiteDeclaration(value) {
  exactKeys(
    value,
    ["title", "entry", "files", "expiresInSeconds", "revokeTokenSha256"],
    ["title", "entry", "files"],
  );
  check(
    typeof value.title === "string" &&
      value.title.trim().length > 0 &&
      value.title.length <= 200,
    "Title must contain 1–200 characters",
  );
  validateSiteFilesDeclaration(value.files, value.entry);
  if (value.expiresInSeconds !== undefined) {
    check(
      Number.isSafeInteger(value.expiresInSeconds) &&
        value.expiresInSeconds >= 60 &&
        value.expiresInSeconds <= 31536000,
      "Expiration must be 1 minute through 365 days",
    );
  }
  if (value.revokeTokenSha256 !== undefined) {
    check(
      typeof value.revokeTokenSha256 === "string" &&
        DIGEST.test(value.revokeTokenSha256),
      "Invalid revoke digest",
    );
  }
  return value;
}

async function authorize(request, digest) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (!token || typeof digest !== "string" || !DIGEST.test(digest)) return false;
  const observed = await sha256(token);
  let difference = 0;
  for (let i = 0; i < 64; i++) {
    difference |= observed.charCodeAt(i) ^ digest.charCodeAt(i);
  }
  return difference === 0;
}

function newToken() {
  return btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function createSiteService(
  store,
  { now = Date.now, logger = console } = {},
) {
  const readJson = async (key) => decode(await store.get(key));

  async function rejectLateWrite(id, key) {
    if (!(await store.get(keyFor(id, "revoked.json")))) return;
    await store.create(`document-maintenance/${id}.json`, "{}", JSON_TYPE);
    await store.delete(key);
    return missing();
  }

  async function available(id) {
    if (await store.get(keyFor(id, "revoked.json"))) return missing();
    const site = await readJson(keyFor(id, "site.json"));
    if (!site || (site.expiresAt && Date.parse(site.expiresAt) <= now())) {
      return missing();
    }
    return site;
  }

  async function draft(id, request) {
    if (await store.get(keyFor(id, "revoked.json"))) return missing();
    const upload = await readJson(keyFor(id, "upload.json"));
    if (
      !upload ||
      upload.kind !== "site" ||
      !(await authorize(request, upload.uploadTokenSha256))
    ) {
      return missing();
    }
    check(
      now() < Date.parse(upload.uploadExpiresAt),
      "Upload expired; create a new upload",
      410,
    );
    return upload;
  }

  async function readBlob(id, digest) {
    const raw = await store.get(keyFor(id, `blobs/${digest}`));
    check(raw !== null, "Site file is not uploaded", 404);
    return raw;
  }

  async function buildAgentSiteResponse(request, url, site, parsed) {
    const requestedPageParam = url.searchParams.get("page");
    let targetFile = null;
    if (requestedPageParam !== null) {
      const normalized = normalizeSitePath(requestedPageParam);
      check(isValidSitePath(normalized), "Invalid page parameter");
      targetFile = resolveSiteTargetFile(
        site,
        normalized,
        requestedPageParam.trim().endsWith("/"),
      );
      if (!targetFile) return missing();
    } else if (parsed.subpath && parsed.subpath !== "") {
      targetFile = resolveSiteTargetFile(site, parsed.subpath, parsed.trailingSlash);
      if (!targetFile) return missing();
    } else {
      targetFile = site.files.find((item) => item.path === site.entry) ?? null;
    }

    const { pageMetadata, targetText, omittedHtmlCount } =
      await collectSiteAgentMetadata(site, targetFile, async (fileEntry) => {
        const raw = await readBlob(site.id, fileEntry.sha256);
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
      });

    const body = formatSiteAgentReport({
      origin: url.origin,
      site,
      pageMetadata,
      targetFile,
      targetText: request.method === "HEAD" ? null : targetText,
      omittedHtmlCount,
      maxBytes: AGENT_EXPORT_LIMIT,
    });
    return new Response(request.method === "HEAD" ? null : body, {
      headers: {
        ...BASE_HEADERS,
        "content-type": "text/markdown; charset=utf-8",
        vary: "Accept",
      },
    });
  }

  return async function handleSite(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/site/")) {
      if (!["GET", "HEAD"].includes(request.method)) {
        return new Response(
          request.method === "HEAD" ? null : "Method not allowed",
          {
            status: 405,
            headers: {
              ...BASE_HEADERS,
              allow: "GET, HEAD",
              "content-type": "text/plain; charset=utf-8",
              vary: "Accept",
            },
          },
        );
      }
      try {
        const parsed = parseSiteRequestPath(url.pathname);
        if (!parsed) return missing();
        const site = await available(parsed.id);
        if (
          site.format !== "threadshare-site@v1" ||
          !site.revision.startsWith(parsed.hash)
        ) {
          return missing();
        }
        if (
          selectAgentTranscript(
            url.searchParams,
            request.headers.get("accept") ?? undefined,
          )
        ) {
          return await buildAgentSiteResponse(request, url, site, parsed);
        }

        const prefix = sitePrefix(site);
        const rootIndex = findDirectoryIndex(site.files, "");
        if (parsed.subpath === null) {
          const dest = rootIndex ? `${prefix}/` : `${prefix}/${site.entry}`;
          return new Response(null, {
            status: 308,
            headers: {
              ...BASE_HEADERS,
              location: `${dest}${url.search}`,
              vary: "Accept",
            },
          });
        }

        let targetFile = null;
        if (parsed.subpath === "") {
          if (!rootIndex) {
            return new Response(null, {
              status: 308,
              headers: {
                ...BASE_HEADERS,
                location: `${prefix}/${site.entry}${url.search}`,
                vary: "Accept",
              },
            });
          }
          targetFile = rootIndex;
        } else if (parsed.trailingSlash) {
          targetFile = findDirectoryIndex(site.files, parsed.subpath);
        } else {
          targetFile = site.files.find((item) => item.path === parsed.subpath) ?? null;
          if (!targetFile && findDirectoryIndex(site.files, parsed.subpath)) {
            return new Response(null, {
              status: 308,
              headers: {
                ...BASE_HEADERS,
                location: `${prefix}/${parsed.subpath}/${url.search}`,
                vary: "Accept",
              },
            });
          }
        }
        if (!targetFile) return missing();

        const raw = await readBlob(site.id, targetFile.sha256);
        const isHtml = targetFile.contentType.startsWith("text/html");
        return new Response(request.method === "HEAD" ? null : raw, {
          headers: {
            ...BASE_HEADERS,
            "access-control-allow-origin": "*",
            "content-type": targetFile.contentType,
            "content-security-policy": isHtml
              ? siteHtmlCsp(url.origin, prefix)
              : ASSET_SANDBOX_CSP,
            ...(isHtml
              ? {
                  link: `<${prefix}/${targetFile.path}?format=agent>; rel="alternate"; type="text/markdown"`,
                  vary: "Accept",
                }
              : {}),
          },
        });
      } catch (error) {
        if (!error.status) logger.error("Site operation failed", error);
        const status = error.status ?? 500;
        const text = error.status ? error.message : "Unable to process site";
        return new Response(request.method === "HEAD" ? null : text, {
          status,
          headers: {
            ...BASE_HEADERS,
            "content-type": "text/plain; charset=utf-8",
            vary: "Accept",
          },
        });
      }
    }

    const route = /^\/api\/v1\/sites(?:\/([^/]+))?(.*)$/.exec(url.pathname);
    if (!route) return null;
    try {
      const origin = request.headers.get("origin");
      if (!["GET", "HEAD"].includes(request.method) && origin !== null) {
        check(
          origin === url.origin,
          "Cross-origin site writes are not allowed",
          403,
        );
      }
      const id = route[1];
      const tail = route[2];

      if (id === "uploads" && tail === "" && request.method === "POST") {
        const declaration = validateSiteDeclaration(await jsonBody(request));
        const newId = crypto.randomUUID();
        const token = newToken();
        const at = now();
        const upload = {
          kind: "site",
          ...declaration,
          id: newId,
          createdAt: new Date(at).toISOString(),
          uploadExpiresAt: new Date(at + 3600000).toISOString(),
          uploadTokenSha256: await sha256(token),
          expiresAt: declaration.expiresInSeconds
            ? new Date(at + declaration.expiresInSeconds * 1000).toISOString()
            : null,
        };
        check(
          await store.create(
            keyFor(newId, "upload.json"),
            JSON.stringify(upload),
            JSON_TYPE,
          ),
          "Upload collision",
          409,
        );
        await store.create(
          `document-maintenance/${newId}.json`,
          "{}",
          JSON_TYPE,
        );
        return reply(201, {
          id: newId,
          uploadToken: token,
          uploadExpiresAt: upload.uploadExpiresAt,
        });
      }

      if (!UUID.test(id ?? "")) return missing();

      if (
        request.method === "PUT" &&
        /^\/uploads\/blobs\/[0-9a-f]{64}$/.test(tail)
      ) {
        const upload = await draft(id, request);
        const digest = tail.split("/").at(-1);
        const matches = upload.files.filter((item) => item.sha256 === digest);
        check(matches.length > 0, "Site file blob was not declared");
        const expectedBytes = matches[0].bytes;
        const data = await boundedBody(request, expectedBytes);
        check(
          data.length === expectedBytes && (await sha256(data)) === digest,
          "Uploaded bytes do not match declaration",
        );
        const seenTypes = new Set();
        for (const item of matches) {
          if (seenTypes.has(item.contentType)) continue;
          seenTypes.add(item.contentType);
          verifySitePayloadBytes(data, item.contentType);
        }
        const key = keyFor(id, `blobs/${digest}`);
        if (!(await store.create(key, data, matches[0].contentType))) {
          const existing = await store.get(key);
          check(
            existing !== null && (await sha256(existing)) === digest,
            "Uploaded object conflicts",
            409,
          );
        }
        await rejectLateWrite(id, key);
        return reply(204);
      }

      if (request.method === "POST" && tail === "/publish") {
        const upload = await draft(id, request);
        check(
          !upload.expiresAt || Date.parse(upload.expiresAt) > now(),
          "Site already expired",
          410,
        );
        const uniqueDigests = [...new Set(upload.files.map((item) => item.sha256))];
        for (let offset = 0; offset < uniqueDigests.length; offset += 6) {
          const batch = uniqueDigests.slice(offset, offset + 6);
          const present = await Promise.all(
            batch.map((digest) => store.get(keyFor(id, `blobs/${digest}`))),
          );
          check(
            present.every((item) => item !== null),
            "Site files are not fully uploaded",
            409,
          );
        }
        const revision = await sha256(
          JSON.stringify({
            entry: upload.entry,
            files: upload.files,
            renderer: SITE_RENDERER,
          }),
        );
        const site = {
          format: "threadshare-site@v1",
          id,
          title: upload.title,
          entry: upload.entry,
          revision,
          createdAt: upload.createdAt,
          expiresAt: upload.expiresAt,
          revocable: !!upload.revokeTokenSha256,
          renderer: SITE_RENDERER,
          files: upload.files,
        };
        await store.create(
          keyFor(id, "site.json"),
          JSON.stringify(site),
          JSON_TYPE,
        );
        await rejectLateWrite(id, keyFor(id, "site.json"));
        await available(id);
        return reply(201, {
          id,
          revision,
          entry: site.entry,
          expiresAt: site.expiresAt,
          revocable: site.revocable,
          path: siteEntryPath(site),
        });
      }

      if (request.method === "DELETE" && tail === "") {
        const upload = await readJson(keyFor(id, "upload.json"));
        if (
          !upload ||
          upload.kind !== "site" ||
          !(await authorize(request, upload.revokeTokenSha256))
        ) {
          return missing();
        }
        await store.create(
          keyFor(id, "revoked.json"),
          JSON.stringify({ revokedAt: new Date(now()).toISOString() }),
          JSON_TYPE,
        );
        await store.create(`document-maintenance/${id}.json`, "{}", JSON_TYPE);
        return reply(204);
      }

      const site = await available(id);
      if (request.method === "GET" && tail === "") {
        return reply(200, site);
      }
      if (
        ["GET", "HEAD"].includes(request.method) &&
        tail.startsWith("/files/")
      ) {
        const filePath = tail.slice("/files/".length);
        if (!isValidSitePath(filePath)) return missing();
        const target = site.files.find((item) => item.path === filePath);
        if (!target) return missing();
        const raw = await readBlob(id, target.sha256);
        return new Response(request.method === "HEAD" ? null : raw, {
          headers: {
            ...BASE_HEADERS,
            "content-type": target.contentType,
            "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
          },
        });
      }
      return reply(405, { error: "Method not allowed" });
    } catch (error) {
      if (!error.status) logger.error("Site operation failed", error);
      return reply(error.status ?? 500, {
        error: error.status ? error.message : "Unable to process site",
      });
    }
  };
}
