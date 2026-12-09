export function memoryStore() {
  const data = new Map();
  return {
    data,
    async get(key) {
      return data.get(key) ?? null;
    },
    async head(key) {
      return data.has(key);
    },
    async create(key, value) {
      const resolved =
        typeof value === "string"
          ? new TextEncoder().encode(value)
          : value && typeof value.getReader === "function"
            ? new Uint8Array(await new Response(value).arrayBuffer())
            : value;
      if (data.has(key)) return false;
      data.set(key, resolved);
      return true;
    },
    async copy(sourceKey, targetKey) {
      const source = data.get(sourceKey);
      if (!source || data.has(targetKey)) return false;
      data.set(targetKey, new Uint8Array(source));
      return true;
    },
    async delete(key) {
      data.delete(key);
    },
    async list(prefix, cursor, limit) {
      const keys = [...data.keys()]
        .filter((k) => k.startsWith(prefix) && (!cursor || k > cursor))
        .sort();
      return {
        keys: keys.slice(0, limit),
        cursor: keys.length > limit ? keys[limit - 1] : null,
      };
    },
  };
}
