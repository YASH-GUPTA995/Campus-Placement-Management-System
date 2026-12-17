import dotenv from "dotenv";
import { MemoryStore, rateLimit } from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";
import { getRedisReadyClient, reportRedisError } from "../config/redis.js";

dotenv.config({ path: "./config/config.env" });

const redisStore = (name) => {
  if (!process.env.REDIS_URL) return undefined;
  const namespace = process.env.REDIS_NAMESPACE || "placement-nexus:v1";

  const remoteStore = new RedisStore({
    prefix: `${namespace}:rate-limit:${name}:`,
    sendCommand: async (command, ...args) => {
      const client = await getRedisReadyClient();
      if (!client) return Promise.reject(new Error("REDIS_URL is not configured."));
      return client.call(command, ...args);
    },
  });

  const localStore = new MemoryStore();
  let useLocalUntil = 0;
  const handleStoreError = (error) => {
    useLocalUntil = Date.now() + 30000;
    reportRedisError(`rate limit store '${name}' unavailable`, error);
  };
  const callStore = async (method, ...args) => {
    if (Date.now() < useLocalUntil) return localStore[method](...args);
    try {
      return await remoteStore[method](...args);
    } catch (error) {
      handleStoreError(error);
      return localStore[method](...args);
    }
  };

  return {
    init: (options) => {
      localStore.init(options);
      remoteStore.init(options).catch(handleStoreError);
    },
    increment: (key) => callStore("increment", key),
    decrement: (key) => callStore("decrement", key),
    resetKey: (key) => callStore("resetKey", key),
    get: (key) => callStore("get", key),
    resetAll: () => localStore.resetAll(),
  };
};

const rateLimitLogger = {
  warn: (error, message) => console.warn(message || "Rate limiter warning.", error),
  error: (error, message) => {
    if (message?.includes("store")) {
      reportRedisError("rate limiter store error", error);
      return;
    }
    console.error(message || "Rate limiter error.", error);
  },
};

export const createLimiter = (name, windowMs, limit, message) =>
  rateLimit({
    windowMs,
    limit,
    store: redisStore(name),
    standardHeaders: true,
    legacyHeaders: false,
    passOnStoreError: true,
    logger: rateLimitLogger,
    handler: (_req, res) =>
      res.status(429).json({ success: false, message }),
  });

export const generalApiLimiter = createLimiter(
  "api",
  15 * 60 * 1000,
  300,
  "Too many requests. Please try again later."
);

export const loginLimiter = createLimiter(
  "login",
  15 * 60 * 1000,
  10,
  "Too many login attempts. Please try again in 15 minutes."
);

export const registrationLimiter = createLimiter(
  "registration",
  60 * 60 * 1000,
  5,
  "Too many registration attempts. Please try again later."
);