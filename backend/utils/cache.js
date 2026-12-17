import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { getRedisReadyClient, reportRedisError } from "../config/redis.js";

const CACHE_VERSION_TTL_SECONDS = 86400;
const DEFAULT_MAX_BYTES = 96 * 1024;
const namespace = () => process.env.REDIS_NAMESPACE || "placement-nexus:v1";
const inflightLoads = new Map();

export const CACHE_TTL_SECONDS = Object.freeze({
  companies: 300,
  companyProfile: 600,
  companyDrives: 120,
  activeDrives: 300,
  driveDetail: 300,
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

const INVALIDATE_SCRIPT = `
  local scopeCount = #KEYS / 2
  local removed = 0
  for i = 1, scopeCount do
    local indexKey = KEYS[i * 2]
    local cachedKeys = redis.call('SMEMBERS', indexKey)
    for _, cachedKey in ipairs(cachedKeys) do
      removed = removed + redis.call('DEL', cachedKey)
    end
    redis.call('DEL', indexKey)
    redis.call('SET', KEYS[i * 2 - 1], ARGV[i], 'EX', ARGV[scopeCount + 1])
  end
  return removed
`;

const cacheKey = (key) => `${namespace()}:cache:${key}`;
const versionKey = (scope) => `${namespace()}:version:${scope}`;
const indexKey = (scope) => `${namespace()}:index:${scope}`;
const isCachePayload = (value, validate) => {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value.success === false
  ) return false;
  try {
    return validate(value) !== false;
  } catch {
    return false;
  }
};

const keyType = (key) => String(key).split(":", 1)[0] || "unknown";

const logCacheEvent = (event, details) => {
  if (process.env.NODE_ENV !== "development") return;
  console.info(`[CACHE ${event}] ${details}`);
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
  validate = () => true,
}) => {
  const startedAt = performance.now();
  const normalizedScopes = [...new Set(scopes)];
  const fullKey = cacheKey(key);
  let client;
  let versions = [];

  if (typeof load !== "function") throw new TypeError("cacheAside requires a load function.");
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1) {
    logCacheEvent("MISS", `type=${keyType(key)} reason=invalid-ttl`);
    return load();
  }

  try {
    client = await getRedisReadyClient();
    if (client) {
      versions = normalizedScopes.length
        ? await client.mget(...normalizedScopes.map(versionKey))
        : [];
      const cached = await readScopedValue(client, fullKey, versions, normalizedScopes);
      if (cached !== null && cached !== undefined) {
        try {
          const value = JSON.parse(cached);
          if (isCachePayload(value, validate)) {
            logCacheEvent("HIT", `type=${keyType(key)} totalMs=${(performance.now() - startedAt).toFixed(1)}`);
            return value;
          }
          reportRedisError("invalid cached payload", new Error("Cached value must be a JSON object."));
          logCacheEvent("ERROR", `operation=decode type=${keyType(key)}`);
        } catch (error) {
          reportRedisError("invalid cached payload", error);
          logCacheEvent("ERROR", `operation=decode type=${keyType(key)}`);
        }
        client.del(fullKey).catch((deleteError) => {
          reportRedisError("invalid cache cleanup failed", deleteError);
          logCacheEvent("ERROR", `operation=cleanup type=${keyType(key)}`);
        });
      }
    }
  } catch (error) {
    reportRedisError("cache read failed", error);
    logCacheEvent("ERROR", `operation=read type=${keyType(key)}`);
    client = null;
  }

  const sourceStartedAt = performance.now();
  let value;
  if (client) {
    const flightKey = `${fullKey}:${JSON.stringify(versions)}`;
    let flight = inflightLoads.get(flightKey);
    let ownsFlight = false;
    if (!flight) {
      flight = Promise.resolve().then(load);
      inflightLoads.set(flightKey, flight);
      ownsFlight = true;
    }
    try {
      value = await flight;
    } finally {
      if (ownsFlight && inflightLoads.get(flightKey) === flight) inflightLoads.delete(flightKey);
    }
  } else {
    value = await load();
  }
  const sourceMs = performance.now() - sourceStartedAt;
  const elapsedMs = performance.now() - startedAt;
  logCacheEvent(
    "MISS",
    `type=${keyType(key)} totalMs=${elapsedMs.toFixed(1)} loadMs=${sourceMs.toFixed(1)}`
  );

  if (!client || !isCachePayload(value, validate)) {
    if (client && !isCachePayload(value, validate)) {
      logCacheEvent("MISS", `type=${keyType(key)} reason=invalid-result`);
    }
    return value;
  }

  try {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      logCacheEvent("MISS", `type=${keyType(key)} reason=invalid-size-limit`);
      return value;
    }
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > maxBytes) {
      logCacheEvent("MISS", `type=${keyType(key)} reason=payload-too-large`);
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
    const written = await client.eval(WRITE_SCRIPT, writeKeys.length, ...writeKeys, ...writeArgs);
    if (Number(written) === 1) {
      logCacheEvent("SET", `type=${keyType(key)} ttlSeconds=${ttlSeconds} bytes=${Buffer.byteLength(serialized, "utf8")}`);
    }
    return value;
  } catch (error) {
    reportRedisError("cache write failed", error);
    logCacheEvent("ERROR", `operation=write type=${keyType(key)}`);
    return value;
  }
};

export const invalidateCacheScopes = async (...scopes) => {
  const uniqueScopes = [...new Set(scopes.filter(Boolean))];
  if (uniqueScopes.length === 0) return;

  let client;
  try {
    client = await getRedisReadyClient();
    if (!client) return;

    const keys = uniqueScopes.flatMap((scope) => [versionKey(scope), indexKey(scope)]);
    const args = [
      ...uniqueScopes.map(() => randomUUID()),
      String(CACHE_VERSION_TTL_SECONDS),
    ];
    const removedCount = await client.eval(INVALIDATE_SCRIPT, keys.length, ...keys, ...args);
    logCacheEvent("INVALIDATED", `scopes=${uniqueScopes.length} entries=${Number(removedCount) || 0}`);
  } catch (error) {
    reportRedisError("cache invalidation failed", error);
    logCacheEvent("ERROR", "operation=invalidation");
  }
};