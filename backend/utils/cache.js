import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { getRedisClient, reportRedisError } from "../config/redis.js";

const CACHE_VERSION_TTL_SECONDS = 86400;
const DEFAULT_MAX_BYTES = 96 * 1024;
const namespace = () => process.env.REDIS_NAMESPACE || "placement-nexus:v1";

export const CACHE_TTL_SECONDS = Object.freeze({
  companies: 300,
  companyProfile: 600,
  companyDrives: 120,
  eligibility: 300,
  applications: 120,
});

const READ_SCRIPT = `
  for i = 2, #KEYS do
    local current = redis.call('GET', KEYS[i]) or ''
    if current ~= ARGV[i - 1] then return false end
  end
  return redis.call('GET', KEYS[1])
`;

const WRITE_SCRIPT = `
  local scopeCount = (#KEYS - 1) / 2
  for i = 1, scopeCount do
    local current = redis.call('GET', KEYS[i]) or ''
    if current ~= ARGV[i] then return 0 end
  end
  local dataKeyIndex = scopeCount + 1
  redis.call('SET', KEYS[dataKeyIndex], ARGV[scopeCount + 1], 'EX', ARGV[scopeCount + 2])
  for i = 1, scopeCount do
    local indexKey = KEYS[dataKeyIndex + i]
    redis.call('SADD', indexKey, ARGV[scopeCount + 4])
    redis.call('EXPIRE', indexKey, ARGV[scopeCount + 3])
  end
  return 1
`;

const cacheKey = (key) => `${namespace()}:cache:${key}`;
const versionKey = (scope) => `${namespace()}:version:${scope}`;
const indexKey = (scope) => `${namespace()}:index:${scope}`;

const logMetric = (kind, key, elapsedMs, sourceMs) => {
  if (process.env.NODE_ENV === "production") return;
  const source = sourceMs === undefined ? "" : ` loadMs=${sourceMs.toFixed(1)}`;
  console.info(`[cache] ${kind} key=${key} totalMs=${elapsedMs.toFixed(1)}${source}`);
};

const readScopedValue = async (client, fullKey, versions, scopes) => {
  const keys = [fullKey, ...scopes.map(versionKey)];
  return client.eval(READ_SCRIPT, keys.length, ...keys, ...versions.map((value) => value || ""));
};

export const cacheAside = async ({
  key,
  ttlSeconds,
  load,
  scopes = [],
  maxBytes = DEFAULT_MAX_BYTES,
}) => {
  const startedAt = performance.now();
  const normalizedScopes = [...new Set(scopes)];
  const fullKey = cacheKey(key);
  let client;
  let versions = [];

  try {
    client = getRedisClient();
    if (client) {
      versions = normalizedScopes.length
        ? await client.mget(...normalizedScopes.map(versionKey))
        : [];
      const cached = await readScopedValue(client, fullKey, versions, normalizedScopes);
      if (cached !== null && cached !== undefined) {
        try {
          const value = JSON.parse(cached);
          logMetric("hit", key, performance.now() - startedAt);
          return value;
        } catch (error) {
          reportRedisError("invalid cached JSON", error);
          client.del(fullKey).catch((deleteError) => reportRedisError("invalid cache cleanup failed", deleteError));
        }
      }
    }
  } catch (error) {
    reportRedisError("cache read failed", error);
    client = null;
  }

  const sourceStartedAt = performance.now();
  const value = await load();
  const sourceMs = performance.now() - sourceStartedAt;

  if (!client || value === null || value === undefined) {
    logMetric(client ? "miss-not-cacheable" : "bypass", key, performance.now() - startedAt, sourceMs);
    return value;
  }

  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > maxBytes) {
      logMetric("miss-too-large", key, performance.now() - startedAt, sourceMs);
      return value;
    }

    const writeKeys = [
      ...normalizedScopes.map(versionKey),
      fullKey,
      ...normalizedScopes.map(indexKey),
    ];
    const indexTtl = Math.max(ttlSeconds * 2, 900);
    const writeArgs = [
      ...versions.map((version) => version || ""),
      serialized,
      String(ttlSeconds),
      String(indexTtl),
      fullKey,
    ];
    await client.eval(WRITE_SCRIPT, writeKeys.length, ...writeKeys, ...writeArgs);
    logMetric("miss", key, performance.now() - startedAt, sourceMs);
    return value;
  } catch (error) {
    reportRedisError("cache write failed", error);
    logMetric("miss-write-failed", key, performance.now() - startedAt, sourceMs);
    return value;
  }
};

export const invalidateCacheScopes = async (...scopes) => {
  const uniqueScopes = [...new Set(scopes.filter(Boolean))];
  if (uniqueScopes.length === 0) return;

  let client;
  try {
    client = getRedisClient();
    if (!client) return;

    const versionUpdates = client.multi();
    for (const scope of uniqueScopes) {
      versionUpdates.set(versionKey(scope), randomUUID(), "EX", CACHE_VERSION_TTL_SECONDS);
    }
    await versionUpdates.exec();

    await Promise.all(uniqueScopes.map(async (scope) => {
      const index = indexKey(scope);
      const cachedKeys = await client.smembers(index);
      const removals = client.multi();
      if (cachedKeys.length) removals.del(...cachedKeys);
      removals.del(index);
      await removals.exec();
    }));
  } catch (error) {
    reportRedisError("cache invalidation failed", error);
  }
};