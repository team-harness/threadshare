import { createHmac, randomUUID } from "node:crypto";
import {
  declaredBodyIsTooLarge,
  EXPIRES_IN_HEADER,
  historyResponseHeaders,
  isJsonContentType,
  JSON_CONTENT_TYPE,
  parseShareBody,
  parseShareCreationOptions,
  REVOKE_TOKEN_SHA256_HEADER,
  SHARE_CORS_HEADERS,
} from "../src/share-api";
import { CHAT_SHARE_MAX_BYTES, isShareId, shareKey } from "../src/share-schema";
import {
  createStoredShare,
  decodeStoredShare,
  isShareExpired,
  parseRevokeAuthorization,
  revokeTokenMatches,
} from "../src/stored-share";
import {
  agentAlternateLink,
  agentProblemBody,
  agentTranscriptHeaders,
  formatAgentTranscript,
  mergeVary,
  selectAgentTranscript,
} from "../src/agent-transcript.mjs";
import staticAssets from "./static-assets";
import {
  documentOssStore,
  OSS_READ_TIMEOUT_MS,
  OSS_WRITE_TIMEOUT_MS,
  resolveOssBucketOrigin,
} from './document-oss-store';
import { createDocumentService, sweepDocuments } from '../src/document-service.mjs';
import { createSiteService, sweepSites } from '../src/site-service.mjs';
import { documentAgentResponse } from '../src/document-read.mjs';
import { FLOWCHART_FRAME_CSP, FLOWCHART_FRAME_HTML } from '../document-viewer/frame-html.mjs';

const DOCUMENT_DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const DOCUMENT_HTML_UPLOAD_MAX_BYTES = 32 * 1024 * 1024;

type Environment = Record<string, string | undefined>;
type StaticAssets = Record<
  string,
  { body: string; contentType: string; headers?: Record<string, string> }
>;

interface FcEvent {
  triggerName?: string;
  body?: string;
  headers?: Record<string, string | string[] | undefined>;
  httpMethod?: string;
  isBase64Encoded?: boolean;
  path?: string;
  queries?: Record<string, unknown>;
  queryParameters?: Record<string, unknown>;
  rawPath?: string;
  rawQueryString?: string;
  requestContext?: { http?: { method?: string; path?: string } };
}

interface FcResponse {
  body?: Buffer | string;
  headers: Record<string, string>;
  statusCode: number;
}

interface HandlerOptions {
  assets?: StaticAssets;
  environment?: Environment;
  fetchImpl?: typeof fetch;
  logger?: Pick<Console, "error">;
  now?: () => number;
  timeoutSignal?: (milliseconds: number) => AbortSignal;
}

function json(statusCode: number, payload: object, cors = true): FcResponse {
  return {
    statusCode,
    headers: {
      ...(cors ? SHARE_CORS_HEADERS : { "cache-control": "no-store" }),
      "content-type": JSON_CONTENT_TYPE,
    },
    body: JSON.stringify(payload),
  };
}

function header(event: FcEvent, name: string): string | undefined {
  const headers = event.headers ?? {};
  const matchingKey = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  const value = matchingKey ? headers[matchingKey] : undefined;
  return Array.isArray(value) ? value[0] : value;
}

function acceptHeader(event: FcEvent): string | undefined {
  const values = [];
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (name.toLowerCase() !== "accept") continue;
    if (typeof value === "string") values.push(value);
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string") values.push(item);
    }
  }
  return values.length === 0 ? undefined : values.join(",");
}

function eventMethod(event: FcEvent): string {
  return event.httpMethod ?? event.requestContext?.http?.method ?? "GET";
}

function queryFromMap(value: Record<string, unknown>): URLSearchParams {
  const search = new URLSearchParams();
  for (const [name, raw] of Object.entries(value)) {
    const selected =
      typeof raw === "string"
        ? raw
        : Array.isArray(raw)
          ? raw.find((item) => typeof item === "string")
          : undefined;
    if (typeof selected === "string") search.append(name, selected);
  }
  return search;
}

function eventLocation(event: FcEvent): { path: string; searchParams: URLSearchParams } {
  const selectedPath = event.rawPath ?? event.path ?? event.requestContext?.http?.path ?? "/";
  const queryIndex = selectedPath.indexOf("?");
  const path = (queryIndex === -1 ? selectedPath : selectedPath.slice(0, queryIndex)) || "/";
  const pathQuery = queryIndex === -1 ? "" : selectedPath.slice(queryIndex + 1);
  let searchParams;
  if (typeof event.rawQueryString === "string") {
    searchParams = new URLSearchParams(event.rawQueryString);
  } else if (
    event.queryParameters !== null &&
    typeof event.queryParameters === "object" &&
    !Array.isArray(event.queryParameters)
  ) {
    searchParams = queryFromMap(event.queryParameters);
  } else if (
    event.queries !== null &&
    typeof event.queries === "object" &&
    !Array.isArray(event.queries)
  ) {
    searchParams = queryFromMap(event.queries);
  } else {
    searchParams = new URLSearchParams(pathQuery);
  }
  return { path, searchParams };
}

function eventBody(event: FcEvent): string {
  if (!event.body) return "";
  return event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
}

function environmentValue(environment: Environment, name: string, legacyName?: string): string {
  const value = environment[name]?.trim() ?? environment[legacyName ?? ""]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function encodeObjectKey(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

function ossRequest(
  environment: Environment,
  method: "DELETE" | "GET" | "PUT",
  key: string,
  contentType = "",
): { headers: Record<string, string>; url: string } {
  const bucket = environmentValue(environment, "THREADSHARE_OSS_BUCKET", "CHAT_SHARE_OSS_BUCKET");
  const hasCustomEndpoint = Boolean(
    (environment.THREADSHARE_OSS_ENDPOINT ?? environment.CHAT_SHARE_OSS_ENDPOINT)?.trim(),
  );
  const region = hasCustomEndpoint
    ? ""
    : environmentValue(environment, "THREADSHARE_OSS_REGION", "CHAT_SHARE_OSS_REGION");
  const accessKeyId = environmentValue(
    environment,
    "THREADSHARE_OSS_ACCESS_KEY_ID",
    "CHAT_SHARE_OSS_ACCESS_KEY_ID",
  );
  const accessKeySecret = environmentValue(
    environment,
    "THREADSHARE_OSS_ACCESS_KEY_SECRET",
    "CHAT_SHARE_OSS_ACCESS_KEY_SECRET",
  );
  const date = new Date().toUTCString();
  const resource = `/${bucket}/${key}`;
  const stringToSign = [method, "", contentType, date, resource].join("\n");
  const signature = createHmac("sha1", accessKeySecret).update(stringToSign).digest("base64");
  const headers: Record<string, string> = {
    authorization: `OSS ${accessKeyId}:${signature}`,
    date,
  };
  if (contentType) headers["content-type"] = contentType;
  const ossOrigin = resolveOssBucketOrigin(environment, bucket, region);
  return {
    headers,
    url: `${ossOrigin}/${encodeObjectKey(key)}`,
  };
}

async function saveHistory(
  raw: string,
  id: string,
  environment: Environment,
  fetchImpl: typeof fetch,
  timeoutSignal: (milliseconds: number) => AbortSignal = AbortSignal.timeout,
): Promise<void> {
  const request = ossRequest(environment, "PUT", shareKey(id), JSON_CONTENT_TYPE);
  const response = await fetchImpl(request.url, {
    method: "PUT",
    headers: request.headers,
    body: raw,
    redirect: "error",
    signal: timeoutSignal(OSS_WRITE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`OSS write failed with ${response.status}`);
}

async function loadHistory(
  id: string,
  environment: Environment,
  fetchImpl: typeof fetch,
  now: () => number,
  logger: Pick<Console, "error">,
  timeoutSignal: (milliseconds: number) => AbortSignal = AbortSignal.timeout,
): Promise<FcResponse> {
  const stored = await loadAvailableShare(id, environment, fetchImpl, now, logger, timeoutSignal);
  if (!stored) return json(404, { error: "Shared history was not found" });
  return {
    statusCode: 200,
    headers: historyResponseHeaders(stored.expiresAt),
    body: Buffer.from(JSON.stringify(stored.history)),
  };
}

async function loadAvailableShare(
  id: string,
  environment: Environment,
  fetchImpl: typeof fetch,
  now: () => number,
  logger: Pick<Console, "error">,
  timeoutSignal: (milliseconds: number) => AbortSignal = AbortSignal.timeout,
) {
  if (!isShareId(id)) return undefined;
  const stored = await loadStoredShare(id, environment, fetchImpl, timeoutSignal);
  if (!stored) return undefined;
  if (isShareExpired(stored.expiresAt, now())) {
    try {
      await deleteHistory(id, environment, fetchImpl, timeoutSignal);
    } catch (error) {
      logger.error("Threadshare expired share deletion failed", error);
    }
    return undefined;
  }
  return stored;
}

async function loadStoredShare(
  id: string,
  environment: Environment,
  fetchImpl: typeof fetch,
  timeoutSignal: (milliseconds: number) => AbortSignal = AbortSignal.timeout,
): Promise<ReturnType<typeof decodeStoredShare> | undefined> {
  const request = ossRequest(environment, "GET", shareKey(id));
  const response = await fetchImpl(request.url, {
    headers: request.headers,
    redirect: "error",
    signal: timeoutSignal(OSS_READ_TIMEOUT_MS),
  });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`OSS read failed with ${response.status}`);
  return decodeStoredShare(await response.text());
}

async function deleteHistory(
  id: string,
  environment: Environment,
  fetchImpl: typeof fetch,
  timeoutSignal: (milliseconds: number) => AbortSignal = AbortSignal.timeout,
): Promise<void> {
  const request = ossRequest(environment, "DELETE", shareKey(id));
  const response = await fetchImpl(request.url, {
    method: "DELETE",
    headers: request.headers,
    redirect: "error",
    signal: timeoutSignal(OSS_READ_TIMEOUT_MS),
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(`OSS delete failed with ${response.status}`);
  }
}

async function revokeHistory(
  id: string,
  authorization: string | undefined,
  environment: Environment,
  fetchImpl: typeof fetch,
  timeoutSignal: (milliseconds: number) => AbortSignal = AbortSignal.timeout,
): Promise<FcResponse> {
  if (!isShareId(id)) return json(404, { error: "Shared history was not found" }, false);
  const stored = await loadStoredShare(id, environment, fetchImpl, timeoutSignal);
  if (!stored) return json(404, { error: "Shared history was not found" }, false);
  const token = parseRevokeAuthorization(authorization);
  if (!(await revokeTokenMatches(stored.revokeTokenSha256, token))) {
    return json(404, { error: "Shared history was not found" }, false);
  }
  await deleteHistory(id, environment, fetchImpl, timeoutSignal);
  return { statusCode: 204, headers: {} };
}

function agentResponse(
  method: string,
  status: 200 | 404 | 405 | 500,
  { history, expiresAt }: { history?: unknown; expiresAt?: string } = {},
): FcResponse {
  const headers = Object.fromEntries(agentTranscriptHeaders({ expiresAt }).entries());
  headers["content-disposition"] = "inline";
  if (status === 405) headers.allow = "GET, HEAD";
  const body = status === 200 ? formatAgentTranscript(history) : agentProblemBody(status);
  return { statusCode: status, headers, ...(method === "HEAD" ? {} : { body }) };
}

async function readAgentShare(
  method: string,
  searchParams: URLSearchParams,
  environment: Environment,
  fetchImpl: typeof fetch,
  now: () => number,
  logger: Pick<Console, "error">,
  timeoutSignal: (milliseconds: number) => AbortSignal = AbortSignal.timeout,
): Promise<FcResponse> {
  const id = searchParams.get("id");
  if (!id || !isShareId(id)) return agentResponse(method, 404);
  const stored = await loadAvailableShare(id, environment, fetchImpl, now, logger, timeoutSignal);
  return stored ? agentResponse(method, 200, stored) : agentResponse(method, 404);
}

function viewerMethodNotAllowed(): FcResponse {
  return {
    statusCode: 405,
    headers: {
      allow: "GET, HEAD",
      "cache-control": "no-store",
      "content-type": JSON_CONTENT_TYPE,
      vary: "Accept",
    },
    body: JSON.stringify({ error: "Method not allowed" }),
  };
}

function normalizedAssetHeaders(source: Record<string, string> | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(source ?? {})) {
    const normalizedName = name.toLowerCase();
    headers[normalizedName] = headers[normalizedName]
      ? `${headers[normalizedName]}, ${value}`
      : value;
  }
  return headers;
}

function staticResponse(
  path: string,
  method: string,
  assets: StaticAssets,
  searchParams = new URLSearchParams(),
): FcResponse {
  if (method !== "GET" && method !== "HEAD")
    return json(405, { error: "Method not allowed" }, false);
  const asset = assets[path === "/" ? "/index.html" : path];
  if (!asset) return json(404, { error: "Not found" }, false);
  const viewerDocument = path === "/" || path === "/index.html";
  const headers = normalizedAssetHeaders(asset.headers);
  headers["cache-control"] = viewerDocument || path === "/flowchart-frame.js"
    ? "no-store"
    : "public, max-age=31536000, immutable";
  headers["content-type"] = asset.contentType;
  headers["content-disposition"] = "inline";
  if (viewerDocument) {
    headers.vary = mergeVary(headers.vary);
    const id = searchParams.get("id");
    if (id && isShareId(id)) {
      const alternate = agentAlternateLink(id.toLowerCase());
      headers.link = headers.link ? `${headers.link}, ${alternate}` : alternate;
    }
  }
  return {
    statusCode: 200,
    headers,
    body: method === "HEAD" ? undefined : Buffer.from(asset.body, "base64"),
  };
}

export function createHandler({
  assets = staticAssets,
  environment = process.env,
  fetchImpl = fetch,
  logger = console,
  now = Date.now,
  timeoutSignal = AbortSignal.timeout,
}: HandlerOptions = {}) {
  return async function handler(event: FcEvent): Promise<FcResponse> {
    const method = eventMethod(event);
    const { path, searchParams } = eventLocation(event);
    const viewerDocument = path === "/" || path === "/index.html";
    const agentSelected =
      viewerDocument && selectAgentTranscript(searchParams, acceptHeader(event));
    try {
      if (event.triggerName === 'threadshare-document-cleanup') {
        // FC timer is an invocation event, never an unauthenticated HTTP route.
        if (event.httpMethod || event.requestContext?.http || event.path || event.rawPath) return json(400, { error: 'Invalid timer event' }, false);
        const store = documentOssStore(environment, fetchImpl, timeoutSignal);
        const runDocSweep = async () => {
          const saved = await store.get('document-maintenance-cursor.json');
          const cursor = saved ? JSON.parse(new TextDecoder().decode(saved)).cursor : null;
          return sweepDocuments(store, {
            now,
            cursor,
            batchSize: Number(environment.THREADSHARE_DOCUMENT_CLEANUP_BATCH_SIZE ?? 50),
            onProgress: (nextCursor) => store.saveMaintenanceCursor(nextCursor, 'document-maintenance-cursor.json'),
            logger,
          });
        };
        const runSiteSweep = async () => {
          const saved = await store.get('site-maintenance-cursor.json');
          const cursor = saved ? JSON.parse(new TextDecoder().decode(saved)).cursor : null;
          return sweepSites(store, {
            now,
            cursor,
            batchSize: Number(environment.THREADSHARE_SITE_CLEANUP_BATCH_SIZE ?? 25),
            onProgress: (nextCursor) => store.saveMaintenanceCursor(nextCursor, 'site-maintenance-cursor.json'),
            logger,
          });
        };
        const outcomes = await Promise.allSettled([runDocSweep(), runSiteSweep()]);
        const errors = outcomes
          .filter((item): item is PromiseRejectedResult => item.status === 'rejected')
          .map((item) => item.reason);
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, 'Scheduled maintenance failed');
        const docResult = (outcomes[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof sweepDocuments>>>).value;
        const siteResult = (outcomes[1] as PromiseFulfilledResult<Awaited<ReturnType<typeof sweepSites>>>).value;
        return json(
          200,
          {
            cursor: docResult.cursor,
            siteCursor: siteResult.cursor,
            deleted: docResult.deleted + siteResult.deleted,
            failed: docResult.failed + siteResult.failed,
          },
          false,
        );
      }
      if (path.startsWith('/api/v1/sites') || path.startsWith('/site/')) {
        const maxSiteBytes =
          method === 'PUT' && /^\/api\/v1\/sites\/[^/]+\/uploads\/(?:blobs\/[0-9a-f]{64}|bundle)$/.test(path)
            ? DOCUMENT_HTML_UPLOAD_MAX_BYTES
            : DOCUMENT_DEFAULT_MAX_BYTES;
        if (event.body && Buffer.byteLength(event.body, event.isBase64Encoded ? 'base64' : 'utf8') > maxSiteBytes) {
          return json(413, { error: 'Site request is too large' }, false);
        }
        const configuredOrigin = environment.THREADSHARE_PUBLIC_ORIGIN;
        const publicUrl = new URL(configuredOrigin ?? `https://${header(event, 'host') ?? 'localhost'}`);
        if (!['http:', 'https:'].includes(publicUrl.protocol) || publicUrl.username || publicUrl.password || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
          return json(500, { error: 'Invalid public origin configuration' }, false);
        }
        const origin = publicUrl.origin;
        const requestHeaders = new Headers();
        for (const name of ['content-type', 'content-length', 'content-encoding', 'authorization', 'origin', 'x-threadshare-reuse-sites']) {
          const value = header(event, name); if (value) requestHeaders.set(name, value);
        }
        const mergedAccept = acceptHeader(event);
        if (mergedAccept) requestHeaders.set('accept', mergedAccept);
        const body = event.body === undefined || ['GET', 'HEAD'].includes(method) ? undefined : Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8');
        const request = new Request(`${origin}${path}${searchParams.size ? `?${searchParams}` : ''}`, { method, headers: requestHeaders, body });
        const service = createSiteService(documentOssStore(environment, fetchImpl, timeoutSignal), { now, logger });
        const response = (await service(request)) ?? (path.startsWith('/api/')
          ? new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'cache-control': 'no-store', 'content-type': JSON_CONTENT_TYPE } })
          : new Response(method === 'HEAD' ? null : 'Site was not found', { status: 404, headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' } }));
        const hasBody = method !== 'HEAD' && response.status !== 204 && response.status !== 308;
        return {
          statusCode: response.status,
          headers: Object.fromEntries(response.headers),
          body: hasBody ? Buffer.from(await response.arrayBuffer()) : undefined,
        };
      }
      if (path.startsWith('/api/v1/documents') || ['/document.html', '/document'].includes(path) || path.startsWith('/html/')) {
        if (path === '/document.html' && searchParams.get('frame') === 'flowchart') {
          if (!['GET', 'HEAD'].includes(method)) return viewerMethodNotAllowed();
          return { statusCode: 200, headers: {
            'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8',
            'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
            'content-security-policy': FLOWCHART_FRAME_CSP,
          }, body: method === 'HEAD' ? undefined : FLOWCHART_FRAME_HTML };
        }
        const maxDocumentBytes =
          method === 'PUT' && /^\/api\/v1\/documents\/[^/]+\/uploads\/html$/.test(path)
            ? DOCUMENT_HTML_UPLOAD_MAX_BYTES
            : DOCUMENT_DEFAULT_MAX_BYTES;
        if (event.body && Buffer.byteLength(event.body, event.isBase64Encoded ? 'base64' : 'utf8') > maxDocumentBytes) {
          return json(413, { error: 'Document request is too large' }, false);
        }
        // Explicit public origin also supports gateways that rewrite Host.
        // Never derive the trusted origin from the browser's Origin header.
        const configuredOrigin = environment.THREADSHARE_PUBLIC_ORIGIN;
        const publicUrl = new URL(configuredOrigin ?? `https://${header(event, 'host') ?? 'localhost'}`);
        if (!['http:', 'https:'].includes(publicUrl.protocol) || publicUrl.username || publicUrl.password || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
          return json(500, { error: 'Invalid public origin configuration' }, false);
        }
        const origin = publicUrl.origin;
        const requestHeaders = new Headers();
        for (const name of ['content-type', 'content-length', 'authorization', 'origin']) {
          const value = header(event, name); if (value) requestHeaders.set(name, value);
        }
        const docAccept = acceptHeader(event);
        if (docAccept) requestHeaders.set('accept', docAccept);
        const body = event.body === undefined || ['GET', 'HEAD'].includes(method) ? undefined : Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8');
        const request = new Request(`${origin}${path}${searchParams.size ? `?${searchParams}` : ''}`, { method, headers: requestHeaders, body });
        const service = createDocumentService(documentOssStore(environment, fetchImpl, timeoutSignal), { now, logger });
        let response: Response;
        if (path.startsWith('/api/')) response = await service(request) ?? new Response(null, { status: 404 });
        else if (!['GET', 'HEAD'].includes(method)) return viewerMethodNotAllowed();
        else if (selectAgentTranscript(searchParams, acceptHeader(event))) response = await documentAgentResponse(request, service);
        else if (path.startsWith('/html/')) {
          response = (await service(request)) ?? new Response(method === 'HEAD' ? null : 'Document was not found', {
            status: 404,
            headers: {
              'cache-control': 'no-store',
              'content-type': 'text/plain; charset=utf-8',
              'x-content-type-options': 'nosniff',
              'referrer-policy': 'no-referrer',
            },
          });
        } else {
          const result = staticResponse('/document.html', method, assets, searchParams);
          result.headers['cache-control'] = 'no-store'; result.headers.vary = 'Accept';
          result.headers['referrer-policy'] = 'no-referrer';
          result.headers['content-security-policy'] = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: http:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
          return result;
        }
        return {
          statusCode: response.status,
          headers: Object.fromEntries(response.headers),
          body: method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()),
        };
      }
      if (path === "/api/v1/shares") {
        if (method === "OPTIONS") {
          return { statusCode: 204, headers: SHARE_CORS_HEADERS };
        }
        if (method !== "POST") {
          return json(405, { error: "Method not allowed" }, method !== "DELETE");
        }

        const contentType = header(event, "content-type");
        if (!isJsonContentType(contentType)) {
          return json(415, { error: "Content-Type must be application/json" });
        }
        const contentLength = header(event, "content-length");
        if (declaredBodyIsTooLarge(contentLength ?? null)) {
          return json(413, { error: "Shared history is too large" });
        }
        const creationOptions = parseShareCreationOptions({
          expiresIn: header(event, EXPIRES_IN_HEADER),
          revokeTokenSha256: header(event, REVOKE_TOKEN_SHA256_HEADER),
        });
        if (!creationOptions.ok) {
          return json(creationOptions.status, { error: creationOptions.error });
        }
        if (
          event.isBase64Encoded &&
          event.body &&
          Buffer.byteLength(event.body, "base64") > CHAT_SHARE_MAX_BYTES
        ) {
          return json(413, { error: "Shared history is too large" });
        }
        const parsed = parseShareBody(contentType, eventBody(event));
        if (!parsed.ok) return json(parsed.status, { error: parsed.error });
        const id = randomUUID();
        const stored = createStoredShare(parsed.history, now(), {
          expiresInSeconds: creationOptions.expiresInSeconds,
          revokeTokenSha256: creationOptions.revokeTokenSha256,
        });
        await saveHistory(JSON.stringify(stored), id, environment, fetchImpl, timeoutSignal);
        return json(201, {
          id,
          ...(stored.expiresAt ? { expiresAt: stored.expiresAt } : {}),
          ...(stored.revokeTokenSha256 ? { revocable: true } : {}),
        });
      }

      const match = /^\/api\/v1\/shares\/([^/]+)$/.exec(path);
      if (match) {
        if (method === "GET") {
          if (!isShareId(match[1])) return json(404, { error: "Shared history was not found" });
          return await loadHistory(match[1], environment, fetchImpl, now, logger, timeoutSignal);
        }
        if (method === "DELETE") {
          return await revokeHistory(
            match[1],
            header(event, "authorization"),
            environment,
            fetchImpl,
            timeoutSignal,
          );
        }
        return json(405, { error: "Method not allowed" }, method !== "DELETE");
      }

      if (path.startsWith("/api/")) {
        return json(404, { error: "Not found" }, method !== "DELETE");
      }
      if (viewerDocument) {
        if (method !== "GET" && method !== "HEAD") {
          return agentSelected ? agentResponse(method, 405) : viewerMethodNotAllowed();
        }
        if (agentSelected) {
          return await readAgentShare(
            method,
            searchParams,
            environment,
            fetchImpl,
            now,
            logger,
            timeoutSignal,
          );
        }
      }
      return staticResponse(path, method, assets, searchParams);
    } catch (error) {
      logger.error("Threadshare API request failed", error);
      if (['/document.html', '/document'].includes(path) || path.startsWith('/html/')) return { statusCode: error.status ?? 500, headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' }, body: method === 'HEAD' ? undefined : 'Document unavailable' };
      if (path.startsWith('/site/')) return { statusCode: error.status ?? 500, headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' }, body: method === 'HEAD' ? undefined : 'Site unavailable' };
      if (agentSelected) return agentResponse(method, 500);
      return json(500, { error: "Unable to process shared history" }, method !== "DELETE");
    }
  };
}

export const handler = createHandler();
