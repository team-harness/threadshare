export function documentR2Store(bucket) {
  return {
    // Bounded for Cloudflare Workers Free's 1,000-subrequest ceiling even under worst-case multi-donor fallback + full rollback (36 + 256 * 3 = 804) and full bundle retry + late-revoke cleanup (3 + 256 * 2 + 258 = 773).
    maxReuseCopies: 256,
    maxBundleEntries: 256,
    async get(key) {
      const object = await bucket.get(key);
      return object
        ? new Uint8Array(await new Response(object.body).arrayBuffer())
        : null;
    },
    async head(key) {
      if (typeof bucket.head === "function") {
        return (await bucket.head(key)) !== null;
      }
      const object = await bucket.get(key);
      if (!object) return false;
      await object.body?.cancel?.().catch(() => {});
      return true;
    },
    async create(key, value, contentType) {
      const result = await bucket.put(key, value, {
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType },
      });
      return result !== null;
    },
    async copy(sourceKey, targetKey, contentType) {
      const source = await bucket.get(sourceKey);
      if (!source) return false;
      const bytes = new Uint8Array(await new Response(source.body).arrayBuffer());
      const result = await bucket.put(targetKey, bytes, {
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType },
      });
      return result !== null;
    },
    async list(prefix, cursor, limit) {
      const page = await bucket.list({
        prefix,
        limit,
        ...(cursor ? { cursor } : {}),
      });
      return {
        keys: page.objects.map((object) => object.key),
        cursor: page.truncated ? page.cursor : null,
      };
    },
    async delete(key) {
      await bucket.delete(key);
    },
  };
}
