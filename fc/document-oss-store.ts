import { createHmac } from "node:crypto";

export const OSS_READ_TIMEOUT_MS = 5_000;
export const OSS_WRITE_TIMEOUT_MS = 30_000;

function isDirectHostEndpoint(
  hostname: string,
  bucket: string,
  environment: Record<string, string | undefined>,
): boolean {
  const lower = hostname.toLowerCase();
  if (lower.startsWith(`${bucket.toLowerCase()}.`)) return true;
  const rawCname = (
    environment.THREADSHARE_OSS_CNAME ?? environment.CHAT_SHARE_OSS_CNAME
  )
    ?.trim()
    .toLowerCase();
  if (rawCname === "1" || rawCname === "true") return true;
  if (lower === "localhost" || lower.endsWith(".localhost")) return true;
  if (lower.startsWith("[") && lower.endsWith("]")) return true;
  if (
    /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(
      lower,
    )
  ) {
    return true;
  }
  return false;
}

export function resolveOssBucketOrigin(
  environment: Record<string, string | undefined>,
  bucket: string,
  region = "",
): string {
  const rawEndpoint = (
    environment.THREADSHARE_OSS_ENDPOINT ?? environment.CHAT_SHARE_OSS_ENDPOINT
  )?.trim();
  if (rawEndpoint) {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawEndpoint)
      ? rawEndpoint
      : `https://${rawEndpoint}`;
    let parsed: URL;
    try {
      parsed = new URL(withScheme);
    } catch {
      throw new Error("Invalid OSS endpoint configuration");
    }
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      (parsed.pathname !== "/" && parsed.pathname !== "") ||
      parsed.search ||
      parsed.hash ||
      !parsed.host
    ) {
      throw new Error("Invalid OSS endpoint configuration");
    }
    const host = isDirectHostEndpoint(parsed.hostname, bucket, environment)
      ? parsed.host
      : `${bucket}.${parsed.host}`;
    return `${parsed.protocol}//${host}`;
  }

  if (!region) {
    throw new Error("Document object storage is not configured");
  }
  const rawInternal = (
    environment.THREADSHARE_OSS_INTERNAL ?? environment.CHAT_SHARE_OSS_INTERNAL
  )
    ?.trim()
    .toLowerCase();
  if (rawInternal === "1" || rawInternal === "true") {
    return `https://${bucket}.oss-${region}-internal.aliyuncs.com`;
  }
  return `https://${bucket}.oss-${region}.aliyuncs.com`;
}

// OSS V1 canonical resource excludes ordinary ListObjects query parameters.
// x-oss-forbid-overwrite is signed and enforced by OSS, never emulated by GET.
export function documentOssStore(
  environment: Record<string, string | undefined>,
  fetchImpl = fetch,
  timeoutSignal: (milliseconds: number) => AbortSignal = AbortSignal.timeout,
) {
  const setting = (name: string) => {
    const value =
      environment[`THREADSHARE_OSS_${name}`] ??
      environment[`CHAT_SHARE_OSS_${name}`];
    if (!value) throw new Error("Document object storage is not configured");
    return value;
  };
  async function request(
    method: string,
    key: string,
    body?: string | Uint8Array,
    contentType = "",
    query = "",
    createOnly = true,
    extraOssHeaders: Record<string, string> = {},
    timeoutMs = method === "PUT" ? OSS_WRITE_TIMEOUT_MS : OSS_READ_TIMEOUT_MS,
  ) {
    const bucket = setting("BUCKET");
    const hasCustomEndpoint = Boolean(
      (
        environment.THREADSHARE_OSS_ENDPOINT ??
        environment.CHAT_SHARE_OSS_ENDPOINT
      )?.trim(),
    );
    const region = hasCustomEndpoint ? "" : setting("REGION");
    const date = new Date().toUTCString();
    const immutable = method === "PUT" && createOnly;
    const ossHeaders: Record<string, string> = {};
    if (immutable) {
      ossHeaders["x-oss-forbid-overwrite"] = "true";
    }
    for (const [rawName, rawValue] of Object.entries(extraOssHeaders)) {
      const normalizedName = rawName.trim().toLowerCase();
      if (!normalizedName.startsWith("x-oss-")) {
        throw new Error(`Invalid OSS header: ${rawName}`);
      }
      ossHeaders[normalizedName] = String(rawValue).trim();
    }
    const sortedOssHeaders = Object.entries(ossHeaders).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    const canonicalHeaders = sortedOssHeaders
      .map(([name, val]) => `${name}:${val}\n`)
      .join("");
    const resource = `/${bucket}/${key}`;
    const signature = createHmac("sha1", setting("ACCESS_KEY_SECRET"))
      .update(
        [method, "", contentType, date, canonicalHeaders + resource].join("\n"),
      )
      .digest("base64");
    const headers: Record<string, string> = {
      date,
      authorization: `OSS ${setting("ACCESS_KEY_ID")}:${signature}`,
      ...Object.fromEntries(sortedOssHeaders),
    };
    if (contentType) headers["content-type"] = contentType;
    const origin = resolveOssBucketOrigin(environment, bucket, region);
    const encodedKey = key ? key.split("/").map(encodeURIComponent).join("/") : "";
    const url = `${origin}/${encodedKey}${query}`;
    return fetchImpl(url, {
      method,
      headers,
      body,
      redirect: "error",
      signal: timeoutSignal(timeoutMs),
    });
  }
  const xmlText = (value: string) =>
    value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity) => {
      if (entity[0] === "#")
        return String.fromCodePoint(
          entity[1].toLowerCase() === "x"
            ? parseInt(entity.slice(2), 16)
            : Number(entity.slice(1)),
        );
      return (
        { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<
          string,
          string
        >
      )[entity.toLowerCase()];
    });
  return {
    async saveMaintenanceCursor(
      cursor: string | null,
      cursorKey = "document-maintenance-cursor.json",
    ) {
      const response = await request(
        "PUT",
        cursorKey,
        JSON.stringify({ cursor }),
        "application/json",
        "",
        false,
        {},
        OSS_READ_TIMEOUT_MS,
      );
      if (!response.ok) throw new Error("Unable to save maintenance cursor");
    },
    async get(key: string) {
      const response = await request("GET", key);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("Document storage read failed");
      return new Uint8Array(await response.arrayBuffer());
    },
    async head(key: string) {
      const response = await request("HEAD", key, undefined, "", "", false);
      if (response.status === 404) return false;
      if (!response.ok) throw new Error("Document storage head failed");
      return true;
    },
    async create(key: string, value: string | Uint8Array, type: string) {
      const response = await request(
        "PUT",
        key,
        value,
        type,
        "",
        true,
        {},
        OSS_WRITE_TIMEOUT_MS,
      );
      if (response.status === 409 || response.status === 412) {
        const error = await response.text();
        if (
          /<Code>(?:FileAlreadyExists|PreconditionFailed)<\/Code>/.test(error)
        )
          return false;
      }
      if (!response.ok) throw new Error("Document storage create failed");
      return true;
    },
    async copy(sourceKey: string, targetKey: string, type: string) {
      const bucket = setting("BUCKET");
      const copySource = `/${bucket}/${sourceKey.split("/").map(encodeURIComponent).join("/")}`;
      const response = await request(
        "PUT",
        targetKey,
        undefined,
        type,
        "",
        true,
        {
          "x-oss-copy-source": copySource,
          "x-oss-metadata-directive": "REPLACE",
        },
        OSS_WRITE_TIMEOUT_MS,
      );
      if (response.status === 404) return false;
      const body = await response.text();
      if (response.status === 409 || response.status === 412) {
        if (/<Code>(?:FileAlreadyExists|PreconditionFailed)<\/Code>/.test(body))
          return false;
      }
      if (!response.ok || /<Error[\s>]/i.test(body)) {
        if (/<Code>NoSuchKey<\/Code>/.test(body)) return false;
        throw new Error("Document storage copy failed");
      }
      if (
        !/<CopyObjectResult[\s>][\s\S]*?<ETag>\s*[^<\s][\s\S]*?<\/ETag>/i.test(
          body,
        )
      ) {
        throw new Error("Document storage copy returned invalid CopyObjectResult");
      }
      return true;
    },
    async list(prefix: string, cursor: string | null, limit: number) {
      if (cursor && !cursor.startsWith(prefix))
        throw Object.assign(new Error("Invalid cursor"), { status: 400 });
      const query = new URLSearchParams({
        prefix,
        "max-keys": String(limit),
        ...(cursor ? { marker: cursor } : {}),
      });
      const response = await request("GET", "", undefined, "", `?${query}`);
      if (!response.ok) throw new Error("Document storage listing failed");
      const xml = await response.text();
      if (xml.length > 1024 * 1024 || !xml.includes("<ListBucketResult"))
        throw new Error("Invalid storage list response");
      const keys = [
        ...xml.matchAll(
          /<Contents>\s*[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<\/Contents>/g,
        ),
      ].map((match) => xmlText(match[1]));
      if (keys.length > limit || keys.some((key) => !key.startsWith(prefix)))
        throw new Error("Storage listing escaped prefix");
      const truncated = /<IsTruncated>true<\/IsTruncated>.*/.test(xml);
      const next = xml.match(/<NextMarker>([\s\S]*?)<\/NextMarker>/)?.[1];
      if (truncated && !next) throw new Error("Missing storage continuation");
      return { keys, cursor: truncated ? xmlText(next!) : null };
    },
    async delete(key: string) {
      const response = await request("DELETE", key);
      if (!response.ok && response.status !== 404)
        throw new Error("Document storage deletion failed");
    },
  };
}
