import Redis from "ioredis";

let redisClient;
let readyPromise;
const lastErrorLogs = new Map();
const REDIS_READY_TIMEOUT_MS = 2000;

const sanitizeMessage = (message) =>
  String(message).replace(/rediss?:\/\/[^\s@]+@/gi, "redis://[credentials-redacted]@");

const reportRedisError = (context, error) => {
  const message = sanitizeMessage(error?.message || String(error));
  const key = message;
  const now = Date.now();
  if (now - (lastErrorLogs.get(key) || 0) < 30000) return;
  lastErrorLogs.set(key, now);
  console.error(`[redis] ${context}: ${message}`);
};

const reportRedisEvent = (event) => {
  if (process.env.NODE_ENV !== "development") return;
  const now = Date.now();
  if (now - (lastErrorLogs.get(event) || 0) < 30000) return;
  lastErrorLogs.set(event, now);
  console.info(`[redis] ${event}`);
};

export const getRedisClient = () => {
  if (!process.env.REDIS_URL) return null;
  if (redisClient) return redisClient;

  redisClient = new Redis(process.env.REDIS_URL, {
    lazyConnect: true,
    connectTimeout: 3000,
    commandTimeout: 2000,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    retryStrategy: (attempt) => Math.min(250 * 2 ** Math.min(attempt - 1, 6), 10000),
  });

  redisClient.on("connect", () => reportRedisEvent("CONNECTED"));
  redisClient.on("ready", () => reportRedisEvent("READY"));
  redisClient.on("close", () => reportRedisEvent("DISCONNECTED"));
  redisClient.on("reconnecting", () => reportRedisError("reconnecting", "automatic retry"));
  redisClient.on("error", (error) => reportRedisError("connection error", error));

  redisClient.connect().catch((error) => reportRedisError("initial connection failed", error));
  return redisClient;
};

export const getRedisReadyClient = async () => {
  const client = getRedisClient();
  if (!client || client.status === "ready") return client;

  if (!readyPromise) {
    let pending;
    pending = new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        client.removeListener("ready", onReady);
        client.removeListener("error", onError);
        client.removeListener("close", onClose);
      };
      const finish = (callback, value) => {
        cleanup();
        callback(value);
      };
      const onReady = () => finish(resolve, client);
      const onError = (error) => finish(reject, error);
      const onClose = () => finish(reject, new Error("Redis connection closed before becoming ready."));
      const timeout = setTimeout(
        () => finish(reject, new Error("Redis connection readiness timed out.")),
        REDIS_READY_TIMEOUT_MS
      );

      client.once("ready", onReady);
      client.once("error", onError);
      client.once("close", onClose);
      if (client.status === "ready") onReady();
    }).finally(() => {
      if (readyPromise === pending) readyPromise = undefined;
    });
    readyPromise = pending;
  }

  return readyPromise;
};

export { reportRedisError };

export const closeRedis = async () => {
  if (!redisClient) return;
  const client = redisClient;
  redisClient = undefined;
  readyPromise = undefined;

  if (client.status === "ready") {
    try {
      await client.quit();
    } catch (error) {
      reportRedisError("shutdown failed", error);
      client.disconnect();
    }
    return;
  }

  client.disconnect();
};