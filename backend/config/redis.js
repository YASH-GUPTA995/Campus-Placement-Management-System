import Redis from "ioredis";

let redisClient;
const lastErrorLogs = new Map();

const reportRedisError = (context, error) => {
  const message = error?.message || String(error);
  const key = message;
  const now = Date.now();
  if (now - (lastErrorLogs.get(key) || 0) < 30000) return;
  lastErrorLogs.set(key, now);
  console.error(`[redis] ${context}: ${message}`);
};

export const getRedisClient = () => {
  if (!process.env.REDIS_URL) return null;
  if (redisClient) return redisClient;

  redisClient = new Redis(process.env.REDIS_URL, {
    lazyConnect: true,
    connectTimeout: 5000,
    maxRetriesPerRequest: 1,
    retryStrategy: (attempt) => Math.min(attempt * 500, 5000),
  });

  redisClient.on("connect", () => console.info("[redis] Connected."));
  redisClient.on("ready", () => console.info("[redis] Ready."));
  redisClient.on("reconnecting", () => reportRedisError("reconnecting", "automatic retry"));
  redisClient.on("error", (error) => reportRedisError("connection error", error));

  redisClient.connect().catch((error) => reportRedisError("initial connection failed", error));
  return redisClient;
};

export { reportRedisError };

export const closeRedis = async () => {
  if (!redisClient) return;
  const client = redisClient;
  redisClient = undefined;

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