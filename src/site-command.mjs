import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_THREADSHARE_URL, cliDiagnostic } from "./cli-contract.mjs";
import { readDocumentJson } from "./document-read.mjs";
import {
  CASE_INSENSITIVE_UUID,
  DIGEST,
  SITE_AGENT_EXPORT_LIMIT,
  SITE_AGENT_PAGE_SLICE_BYTES,
  SITE_BUNDLE_CLIENT_TARGET_BYTES,
  SITE_BUNDLE_CONTENT_TYPE,
  SITE_BUNDLE_GZIP_CONTENT_TYPE,
  SITE_LIMITS,
  SITE_MAX_REUSE_SITES,
  SITE_RENDERER,
  SITE_REUSE_HEADER,
  UUID,
  check,
  collectSiteAgentMetadata,
  compressGzipBytes,
  encodeSiteBlobBundle,
  extractHtmlMetadata,
  findDirectoryIndex,
  formatSiteAgentReport,
  isHtmlSitePath,
  isTextSiteContentType,
  isValidSitePath,
  normalizeSitePath,
  parseSiteRequestPath,
  partitionSiteBlobsForBundles,
  resolveSiteTargetFile,
  sha256,
  siteContentTypeForPath,
  siteEntryPath,
  sliceUtf8TargetBytes,
  validatePublicSite,
  validateSiteFilesDeclaration,
  verifySitePayloadBytes,
} from "./site-model.mjs";

const SITE_JSON_LIMIT = 4 * 1024 * 1024;

async function verifyDirectoryChainIntact(rootDir, relPath, dirInodes) {
  const rootStat = await lstat(rootDir, { bigint: true });
  const expectedRoot = dirInodes.get("");
  check(
    !rootStat.isSymbolicLink() && rootStat.isDirectory() && expectedRoot && rootStat.dev === expectedRoot.dev && rootStat.ino === expectedRoot.ino,
    "Static site root directory changed during preparation; retry sharing",
  );
  const parts = relPath.split("/");
  parts.pop();
  let curRel = "";
  let curAbs = rootDir;
  for (const part of parts) {
    curRel = curRel ? `${curRel}/${part}` : part;
    curAbs = path.join(curAbs, part);
    const st = await lstat(curAbs, { bigint: true });
    const expected = dirInodes.get(curRel);
    check(
      !st.isSymbolicLink() && st.isDirectory() && expected && st.dev === expected.dev && st.ino === expected.ino,
      "Directory changed or became a symlink while reading site files; retry sharing",
    );
  }
}

async function readSnapshot(rootDir, item, dirInodes, limit) {
  const handle = await open(item.fullPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    check(
      before.isFile() && before.dev === item.dev && before.ino === item.ino && before.size > 0 && before.size <= BigInt(limit),
      "Site file is empty, unsupported, replaced, or exceeds 32 MiB",
    );
    await verifyDirectoryChainIntact(rootDir, item.relPath, dirInodes);
    const data = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      check(bytesRead > 0, "File changed while reading");
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    check(
      before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs,
      "File changed while reading; retry sharing",
    );
    return data;
  } finally {
    await handle.close();
  }
}

async function collectDirectoryFiles(rootDir, state, currentDir = rootDir, relPrefix = "", depth = 1) {
  check(depth <= SITE_LIMITS.depth, `Site directory nesting exceeds ${SITE_LIMITS.depth} levels`);
  const entries = (await readdir(currentDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = path.join(currentDir, entry.name);
    const info = await lstat(fullPath, { bigint: true });
    check(!info.isSymbolicLink(), "Symlinks are not supported in static site directories");
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (info.isDirectory()) {
      state.dirInodes.set(relPath, { dev: info.dev, ino: info.ino });
      await collectDirectoryFiles(rootDir, state, fullPath, relPath, depth + 1);
      continue;
    }
    if (!info.isFile()) continue;
    check(state.files.length < SITE_LIMITS.files, `At most ${SITE_LIMITS.files} files are supported per static site`);
    check(isValidSitePath(relPath), `Invalid site file name: ${relPath}`);
    const contentType = siteContentTypeForPath(relPath);
    check(contentType !== null, `Unsupported static site file extension: ${path.extname(entry.name) || entry.name}`);
    state.files.push({ fullPath, relPath, contentType, dev: info.dev, ino: info.ino });
  }
}

function resolveDefaultEntry(files, designMeta) {
  const rootIdx = findDirectoryIndex(files, "");
  if (rootIdx) return rootIdx.path;
  const byPath = new Set(files.map((item) => item.path));
  if (Array.isArray(designMeta?.artboards)) {
    for (const artboard of designMeta.artboards) {
      if (typeof artboard?.file === "string" && byPath.has(artboard.file) && isHtmlSitePath(artboard.file)) {
        return artboard.file;
      }
    }
  }
  return (
    files.find((item) => !item.path.includes("/") && isHtmlSitePath(item.path))?.path ??
    files.find((item) => isHtmlSitePath(item.path))?.path ??
    null
  );
}

export async function prepareSite(directory, { entry: explicitEntry } = {}) {
  const root = await realpath(directory);
  const rootStat = await lstat(root, { bigint: true });
  check(!rootStat.isSymbolicLink() && rootStat.isDirectory(), "Provide a directory containing static site files");

  const scanState = { files: [], dirInodes: new Map([["", { dev: rootStat.dev, ino: rootStat.ino }]]) };
  await collectDirectoryFiles(root, scanState);
  check(scanState.files.length > 0, "Static site directory is empty");

  const files = [];
  const blobs = new Map();
  const htmlMetadataByPath = new Map();
  let runningUniqueBytes = 0;
  let designMeta = null;

  for (const item of scanState.files) {
    const data = await readSnapshot(root, item, scanState.dirInodes, SITE_LIMITS.file);
    verifySitePayloadBytes(data, item.contentType);
    const digest = await sha256(data);
    if (!blobs.has(digest)) {
      check(runningUniqueBytes + data.length <= SITE_LIMITS.total, "Site exceeds 64 MiB deduplicated limit", 413);
      runningUniqueBytes += data.length;
      blobs.set(digest, data);
    }
    files.push({ path: item.relPath, sha256: digest, bytes: data.length, contentType: item.contentType });
    if (isHtmlSitePath(item.relPath)) {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
      htmlMetadataByPath.set(item.relPath, extractHtmlMetadata(text, item.relPath, { maxScanChars: text.length, maxNavRefs: SITE_LIMITS.files }));
    } else if (item.relPath === "design.json") {
      try {
        designMeta = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data));
      } catch {
        designMeta = null;
      }
    }
  }

  const entry = explicitEntry !== undefined ? normalizeSitePath(explicitEntry) : resolveDefaultEntry(files, designMeta);
  check(entry !== null && isValidSitePath(entry) && isHtmlSitePath(entry), "Static site must contain an HTML entry file");
  const { uniqueBytes, uniqueBlobCount } = validateSiteFilesDeclaration(files, entry);

  const pathSet = new Set(files.map((item) => item.path));
  const brokenLinks = [];
  const truncatedLinkPages = [];
  const entryTitle = htmlMetadataByPath.get(entry)?.title ?? null;
  for (const item of files) {
    if (!isHtmlSitePath(item.path)) continue;
    const meta = htmlMetadataByPath.get(item.path);
    if (!meta) continue;
    if (meta.linksTruncated) truncatedLinkPages.push(item.path);
    for (const target of meta.links) {
      if (target === "__ESCAPE__" || (!pathSet.has(target) && findDirectoryIndex(files, target) === null)) {
        brokenLinks.push({ from: item.path, target });
      }
    }
  }

  const fallbackTitle = (typeof designMeta?.title === "string" && designMeta.title.trim()) || path.basename(root).trim() || "Static site";
  const title = (entryTitle || fallbackTitle).slice(0, 200).replace(/[\uD800-\uDBFF]$/, "");

  return {
    declaration: { title, entry, files },
    blobs,
    uniqueBytes,
    uniqueBlobCount,
    totalBytes: files.reduce((sum, item) => sum + item.bytes, 0),
    htmlCount: files.filter((item) => isHtmlSitePath(item.path)).length,
    brokenLinks,
    truncatedLinkPages,
  };
}

export function siteLocation(reference, base) {
  if (CASE_INSENSITIVE_UUID.test(reference)) {
    const id = reference.toLowerCase();
    const url = new URL(`/api/v1/sites/${id}`, base);
    check(["http:", "https:"].includes(url.protocol) && !url.username && !url.password, "Use an HTTP(S) site link");
    return { kind: "api", id, base: url.origin, url: `${url.origin}/api/v1/sites/${id}`, subpath: null, trailingSlash: false, page: null, pageTrailingSlash: false, offset: null };
  }
  const url = new URL(reference);
  check(["http:", "https:"].includes(url.protocol) && !url.username && !url.password, "Use an HTTP(S) site link");
  const siteRoute = parseSiteRequestPath(url.pathname);
  if (siteRoute) {
    const pageParams = url.searchParams.getAll("page");
    check(pageParams.length <= 1, "Provide at most one page query parameter");
    let page = null;
    let pageTrailingSlash = false;
    if (pageParams.length === 1) {
      const normalizedPage = normalizeSitePath(pageParams[0]);
      check(isValidSitePath(normalizedPage), "Invalid page query parameter");
      page = normalizedPage;
      pageTrailingSlash = pageParams[0].trim().endsWith("/");
    }
    const offsetParams = url.searchParams.getAll("offset");
    check(offsetParams.length <= 1, "Provide at most one offset query parameter");
    let offset = null;
    if (offsetParams.length === 1) {
      check(/^\d+$/.test(offsetParams[0]) && Number.isSafeInteger(Number(offsetParams[0])), "Invalid offset query parameter");
      offset = Number(offsetParams[0]);
    }
    return {
      kind: "site",
      id: siteRoute.id,
      base: url.origin,
      url: `${url.origin}${url.pathname}`,
      expectedHash: siteRoute.hash,
      subpath: siteRoute.subpath,
      trailingSlash: Boolean(siteRoute.trailingSlash),
      page,
      pageTrailingSlash,
      offset,
    };
  }
  const apiId = /^\/api\/v1\/sites\/([^/]+)$/.exec(url.pathname)?.[1];
  check(CASE_INSENSITIVE_UUID.test(apiId ?? "") && !url.search && !url.hash, "Use a static site share link or UUID");
  const id = apiId.toLowerCase();
  return { kind: "api", id, base: url.origin, url: `${url.origin}/api/v1/sites/${id}`, subpath: null, trailingSlash: false, page: null, pageTrailingSlash: false, offset: null };
}

async function readSiteFileBytes(response, expectedBytes, expectedSha256) {
  check(response.ok, `Site file request failed (${response.status})`, response.status);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      check(total <= expectedBytes, "Site file response exceeds declared size", 413);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const data = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  check(data.length === expectedBytes && (await sha256(data)) === expectedSha256, "Site file bytes do not match manifest digest");
  return data;
}

export async function runSiteCommand(action, reference, options = {}) {
  const { fetchImpl = fetch } = options;
  const hasExplicitUrl = options.url !== undefined || (options.suppliedOptions ?? []).includes("url");
  const endpoint = new URL(options.url ?? DEFAULT_THREADSHARE_URL);
  check(
    ["http:", "https:"].includes(endpoint.protocol) && !endpoint.username && !endpoint.password && endpoint.pathname === "/" && !endpoint.search && !endpoint.hash,
    "Use a server HTTP(S) origin",
  );
  const allowed = {
    share: ["entry", "dry-run", "expires", "revoke", "reuse-from", "json", "url"],
    read: ["format", "page", "offset", "url"],
    revoke: ["token", "json", "url"],
  };
  check(Object.hasOwn(allowed, action), "Use site share, read, or revoke");
  for (const option of options.suppliedOptions ?? []) {
    check(allowed[action].includes(option), `--${option} is not valid for site ${action}`);
  }
  const request = (url, init) => fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(60000) });

  async function rejectKnownFailure(response) {
    if (response.status < 400 || response.status >= 500 || [408, 425, 429].includes(response.status)) return;
    let detail = `Server rejected site request (${response.status})`;
    try {
      const body = await readDocumentJson(new Response(response.body, { headers: response.headers }), 32768);
      if (typeof body.error === "string") detail += `: ${body.error.slice(0, 500)}`;
    } catch {
      /* Status alone proves rejection. */
    }
    throw cliDiagnostic("TS_PUBLISH_REJECTED", detail, {
      command: "site",
      next: "Resolve the reported site or upload error, then share again. Expired upload sessions require a new share.",
    });
  }

  if (action === "share") {
    const prepared = await prepareSite(reference, { entry: options.entry });
    const { declaration, blobs } = prepared;
    if (options.expiresInSeconds !== undefined) declaration.expiresInSeconds = options.expiresInSeconds;
    const token = options.revoke ? randomBytes(32).toString("base64url") : null;
    if (token) declaration.revokeTokenSha256 = await sha256(token);

    const reuseSiteIds = [];
    const rawReuse = options.reuseFrom ?? options["reuse-from"];
    if (rawReuse !== undefined) {
      const candidates = (
        Array.isArray(rawReuse) ? rawReuse : String(rawReuse).split(",")
      )
        .map((item) => String(item).trim())
        .filter(Boolean);
      if (candidates.length === 0) {
        throw cliDiagnostic(
          "TS_USAGE_INVALID_VALUE",
          "Provide at least one --reuse-from site reference.",
          {
            command: "site",
            next: "Provide up to 8 comma-separated site URLs or UUIDs. Run `threadshare site --help`.",
          },
        );
      }
      const seenReuse = new Set();
      for (const candidate of candidates) {
        const loc = siteLocation(candidate, endpoint.origin);
        if (loc.base !== endpoint.origin) {
          throw cliDiagnostic(
            "TS_SHARE_URL_INVALID",
            "The --reuse-from site origin does not match the target Threadshare service URL.",
            {
              command: "site",
              next: "Provide reuse site links or UUIDs hosted on the same Threadshare origin.",
            },
          );
        }
        if (!seenReuse.has(loc.id)) {
          seenReuse.add(loc.id);
          reuseSiteIds.push(loc.id);
        }
      }
      check(
        reuseSiteIds.length <= SITE_MAX_REUSE_SITES,
        `Provide at most ${SITE_MAX_REUSE_SITES} --reuse-from site references`,
      );
    }

    if (options.dryRun) {
      return {
        json: true,
        value: {
          dryRun: true,
          valid: true,
          kind: "site",
          title: declaration.title,
          entry: declaration.entry,
          fileCount: declaration.files.length,
          htmlCount: prepared.htmlCount,
          uniqueBlobCount: prepared.uniqueBlobCount,
          totalBytes: prepared.totalBytes,
          uniqueBytes: prepared.uniqueBytes,
          brokenLinkCount: prepared.brokenLinks.length,
          brokenLinks: prepared.brokenLinks,
          truncatedLinkPageCount: prepared.truncatedLinkPages.length,
          truncatedLinkPages: prepared.truncatedLinkPages,
        },
      };
    }

    const base = `${endpoint.origin}/api/v1/sites`;
    const uploadResponse = await request(`${base}/uploads`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(reuseSiteIds.length > 0
          ? { [SITE_REUSE_HEADER]: reuseSiteIds.join(",") }
          : {}),
      },
      body: JSON.stringify(declaration),
    });
    await rejectKnownFailure(uploadResponse);
    const upload = await readDocumentJson(uploadResponse);
    check(UUID.test(upload.id) && /^[A-Za-z0-9_-]{43}$/.test(upload.uploadToken), "Invalid upload response");
    const authorization = `Bearer ${upload.uploadToken}`;

    let missingSet = null;
    if (Array.isArray(upload.missingSha256s)) {
      check(
        upload.missingSha256s.every((item) => typeof item === "string" && DIGEST.test(item)),
        "Invalid missingSha256s in upload response",
      );
      missingSet = new Set(upload.missingSha256s);
    }

    const pendingItems = [];
    for (const [digest, data] of blobs) {
      if (missingSet !== null && !missingSet.has(digest)) continue;
      const type = declaration.files.find((item) => item.sha256 === digest).contentType;
      pendingItems.push({ sha256: digest, bytes: data, contentType: type });
    }

    const serverBundleMaxBytes =
      Number.isSafeInteger(upload.bundleMaxBytes) && upload.bundleMaxBytes > 0
        ? upload.bundleMaxBytes
        : 0;
    const serverBundleMaxEntries =
      Number.isSafeInteger(upload.bundleMaxEntries) && upload.bundleMaxEntries > 0
        ? Math.min(SITE_LIMITS.files, upload.bundleMaxEntries)
        : SITE_LIMITS.files;
    let singlesToUpload = pendingItems;
    if (serverBundleMaxBytes > 0 && pendingItems.length > 0) {
      const partitioned = partitionSiteBlobsForBundles(
        pendingItems,
        SITE_BUNDLE_CLIENT_TARGET_BYTES,
        serverBundleMaxBytes,
        serverBundleMaxEntries,
      );
      singlesToUpload = partitioned.singles;
      for (const bundleEntries of partitioned.bundles) {
        const rawBundle = encodeSiteBlobBundle(
          bundleEntries,
          serverBundleMaxBytes,
          serverBundleMaxEntries,
        );
        const gzBundle = await compressGzipBytes(rawBundle);
        const useGzip = gzBundle.byteLength < rawBundle.byteLength;
        const response = await request(`${base}/${upload.id}/uploads/bundle`, {
          method: "PUT",
          headers: {
            authorization,
            "content-type": useGzip
              ? SITE_BUNDLE_GZIP_CONTENT_TYPE
              : SITE_BUNDLE_CONTENT_TYPE,
          },
          body: useGzip ? gzBundle : rawBundle,
        });
        await rejectKnownFailure(response);
        check(
          response.status === 204,
          `Site bundle upload failed (${response.status}); no publication was attempted`,
        );
      }
    }

    for (const item of singlesToUpload) {
      const response = await request(`${base}/${upload.id}/uploads/blobs/${item.sha256}`, {
        method: "PUT",
        headers: { authorization, "content-type": item.contentType },
        body: item.bytes,
      });
      await rejectKnownFailure(response);
      check(response.status === 204, `Site blob upload failed (${response.status}); no publication was attempted`);
    }

    const expectedRevision = await sha256(JSON.stringify({ entry: declaration.entry, files: declaration.files, renderer: SITE_RENDERER }));
    const expectedPath = siteEntryPath({ id: upload.id, revision: expectedRevision, entry: declaration.entry });
    const url = `${endpoint.origin}${expectedPath}`;
    let published;
    try {
      const response = await request(`${base}/${upload.id}/publish`, { method: "POST", headers: { authorization } });
      await rejectKnownFailure(response);
      published = await readDocumentJson(response);
      const expires = published.expiresAt === null ? null : Date.parse(published.expiresAt);
      check(
        published.id === upload.id &&
          published.revocable === !!token &&
          published.revision === expectedRevision &&
          published.entry === declaration.entry &&
          published.path === expectedPath &&
          (options.expiresInSeconds === undefined ? expires === null : Number.isFinite(expires) && expires > Date.now() && expires <= Date.now() + options.expiresInSeconds * 1000),
        "Site publication could not be verified",
      );
    } catch (error) {
      if (error.code === "TS_PUBLISH_REJECTED") throw error;
      throw cliDiagnostic(
        "TS_PUBLISH_OUTCOME_UNKNOWN",
        "Site publication was not confirmed. It may already exist; do not create a duplicate automatically.",
        {
          command: "site",
          result: url,
          next: "Read this site URL to verify it; retain the capability below if revocation was requested.",
          secretLines: token ? [`Unconfirmed revoke capability (secret, save privately): ${token}`] : [],
        },
      );
    }

    return {
      json: options.json,
      value: {
        id: upload.id,
        url,
        revision: published.revision,
        entry: declaration.entry,
        fileCount: declaration.files.length,
        ...(published.expiresAt ? { expiresAt: published.expiresAt } : {}),
        ...(token ? { revocable: true, revokeToken: token } : {}),
      },
    };
  }

  const location = siteLocation(reference, endpoint.origin);
  if (hasExplicitUrl && location.base !== endpoint.origin) {
    throw cliDiagnostic(
      "TS_SHARE_URL_INVALID",
      "The site link origin does not match the configured Threadshare service URL.",
      {
        command: "site",
        next: "Pass a matching --url, pass only the site UUID with --url, or omit --url when using a trusted self-hosted site link.",
      },
    );
  }

  if (action === "revoke") {
    check(/^[A-Za-z0-9_-]{43}$/.test(options.token ?? ""), "Provide the saved revoke token with --token");
    const response = await request(`${location.base}/api/v1/sites/${location.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${options.token}` },
    });
    check(response.status === 204, `Site revoke failed (${response.status})`);
    return { json: options.json, value: { id: location.id, revoked: true } };
  }

  const format = options.format ?? "agent";
  check(["agent", "json", "markdown"].includes(format), "Use --format agent, json, or markdown");
  let cliOffset = null;
  if (options.offset !== undefined) {
    const rawOffset = String(options.offset);
    if (!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset))) {
      throw cliDiagnostic("TS_USAGE_INVALID_VALUE", "--offset must be a non-negative safe integer.", {
        command: "site",
        next: "Provide a valid byte offset. Run `threadshare site --help`.",
      });
    }
    cliOffset = Number(rawOffset);
  }

  const site = validatePublicSite(await readDocumentJson(await request(`${location.base}/api/v1/sites/${location.id}`, {}), SITE_JSON_LIMIT));
  check(site.id === location.id, "Invalid site response");
  if (location.expectedHash !== undefined) check(site.revision.startsWith(location.expectedHash), "Site was not found", 404);

  const urlTargetFile =
    location.page !== null
      ? resolveSiteTargetFile(site, location.page, location.pageTrailingSlash)
      : location.kind === "site"
        ? resolveSiteTargetFile(site, location.subpath, location.trailingSlash)
        : site.files.find((item) => item.path === site.entry) ?? null;

  let targetFile = null;
  if (options.page !== undefined) {
    const normalized = normalizeSitePath(options.page);
    check(isValidSitePath(normalized), "Invalid --page path");
    targetFile = resolveSiteTargetFile(site, normalized, String(options.page).trim().endsWith("/"));
    check(targetFile !== null, `Site file was not found: ${normalized}`, 404);
  } else if (location.page !== null) {
    targetFile = urlTargetFile;
    check(targetFile !== null, `Site file was not found: ${location.page}`, 404);
  } else if (location.kind === "site") {
    targetFile = urlTargetFile;
    check(targetFile !== null, `Site file was not found: ${location.subpath ?? site.entry}`, 404);
  } else {
    targetFile = urlTargetFile;
  }

  const switchedPage = options.page !== undefined && (!urlTargetFile || !targetFile || urlTargetFile.path !== targetFile.path);
  const effectiveOffset = cliOffset !== null ? cliOffset : switchedPage ? 0 : (location.offset ?? 0);
  const useSlice = cliOffset !== null || (location.offset !== null && !switchedPage);

  const fetchFileBytes = async (fileEntry) =>
    readSiteFileBytes(await request(`${location.base}/api/v1/sites/${site.id}/files/${fileEntry.path}`, {}), fileEntry.bytes, fileEntry.sha256);

  const pageExplicitlySelected = options.page !== undefined || location.page !== null || options.offset !== undefined || location.offset !== null;
  if (format === "json") {
    if (pageExplicitlySelected && targetFile) {
      let content = null;
      let sliceMeta = {};
      if (isTextSiteContentType(targetFile.contentType)) {
        const raw = await fetchFileBytes(targetFile);
        if (useSlice) {
          const sliced = sliceUtf8TargetBytes(raw, effectiveOffset, SITE_AGENT_PAGE_SLICE_BYTES, Infinity);
          content = sliced.text;
          sliceMeta = { startByte: sliced.startByte, endByte: sliced.endByte, totalBytes: sliced.totalBytes, hasMore: sliced.hasMore, nextOffset: sliced.nextOffset };
        } else {
          content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
        }
      } else {
        check(effectiveOffset === 0, "Byte offset is only supported for text site files");
      }
      return { json: true, value: { site, page: targetFile.path, content, ...sliceMeta } };
    }
    return { json: true, value: site };
  }

  const activeTarget = targetFile ?? site.files.find((item) => item.path === site.entry) ?? null;
  const { pageMetadata, targetSlice, omittedHtmlCount, truncatedMetadataCount } = await collectSiteAgentMetadata(site, activeTarget, fetchFileBytes, {
    origin: location.base,
    offset: effectiveOffset,
    maxSliceBytes: SITE_AGENT_PAGE_SLICE_BYTES,
    maxExportBytes: SITE_AGENT_EXPORT_LIMIT,
  });
  return {
    json: false,
    value: formatSiteAgentReport({
      origin: location.base,
      site,
      pageMetadata,
      targetFile: activeTarget,
      targetSlice,
      omittedHtmlCount,
      truncatedMetadataCount,
      maxBytes: SITE_AGENT_EXPORT_LIMIT,
    }),
  };
}
