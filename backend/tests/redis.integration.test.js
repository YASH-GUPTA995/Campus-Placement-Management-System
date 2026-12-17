import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import test from "node:test";
import { closeRedis, getRedisClient } from "../config/redis.js";
import { createLimiter } from "../middlewares/rateLimiter.js";
import { cacheAside, invalidateCacheScopes } from "../utils/cache.js";

test(
  "Redis connection, cache hit/miss, scope invalidation, and TTL",
  { skip: !process.env.REDIS_URL && "Set REDIS_URL to run Redis integration checks." },
  async () => {
    const client = getRedisClient();
    assert.ok(client);

    const testId = randomUUID();
    const scope = `test:${testId}`;
    let loads = 0;

    try {
      assert.equal(await client.ping(), "PONG");
      await invalidateCacheScopes(scope);
      const options = {
        key: `test:cache:${testId}`,
        ttlSeconds: 1,
        scopes: [scope],
        load: async () => ({ value: ++loads }),
      };

      assert.deepEqual(await cacheAside(options), { value: 1 });
      assert.deepEqual(await cacheAside(options), { value: 1 });
      assert.equal(loads, 1, "the second read should use Redis");

      await invalidateCacheScopes(scope);
      assert.deepEqual(await cacheAside(options), { value: 2 });
      assert.equal(loads, 2, "invalidation should force a new load");

      await new Promise((resolve) => setTimeout(resolve, 1100));
      assert.deepEqual(await cacheAside(options), { value: 3 });
      assert.equal(loads, 3, "the entry should expire after its TTL");
    } finally {
      await invalidateCacheScopes(scope);
      await closeRedis();
    }
  }
);

test("sensitive endpoint limiter returns HTTP 429", async () => {
  const app = express();
  app.set("trust proxy", 1);
  app.post(
    "/login",
    createLimiter(`test:${randomUUID()}`, 60000, 2, "Too many test attempts."),
    (_req, res) => res.sendStatus(204)
  );

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(`http://127.0.0.1:${address.port}/login`, { method: "POST" });
      assert.equal(response.status, 204);
    }
    const limited = await fetch(`http://127.0.0.1:${address.port}/login`, { method: "POST" });
    assert.equal(limited.status, 429);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test(
  "Redis client reconnects after a dropped connection",
  { skip: !process.env.REDIS_URL && "Set REDIS_URL to run Redis recovery checks." },
  async () => {
    const client = getRedisClient();
    assert.ok(client);
    try {
      assert.equal(await client.ping(), "PONG");
      client.disconnect();
      await client.connect();
      assert.equal(await client.ping(), "PONG");
    } finally {
      await closeRedis();
    }
  }
);