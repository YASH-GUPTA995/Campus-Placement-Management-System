import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import test from "node:test";
import { closeRedis, getRedisReadyClient } from "../config/redis.js";
import { createLimiter, loginLimiter } from "../middlewares/rateLimiter.js";
import { cacheAside, invalidateCacheScopes } from "../utils/cache.js";

test(
  "Redis connection, cache hit/miss, scope invalidation, and TTL",
  { skip: !process.env.REDIS_URL && "Set REDIS_URL to run Redis integration checks." },
  async () => {
    const client = await getRedisReadyClient();
    assert.ok(client);

    const testId = randomUUID();
    const scope = `test:${testId}`;
    const concurrentScope = `${scope}:concurrent`;
    const raceScope = `${scope}:race`;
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

      let releaseConcurrentLoad;
      let signalConcurrentLoad;
      const concurrentGate = new Promise((resolve) => { releaseConcurrentLoad = resolve; });
      const concurrentStarted = new Promise((resolve) => { signalConcurrentLoad = resolve; });
      let concurrentLoads = 0;
      const concurrentOptions = {
        key: `test:concurrent:${testId}`,
        ttlSeconds: 30,
        scopes: [concurrentScope],
        load: async () => {
          concurrentLoads++;
          signalConcurrentLoad();
          await concurrentGate;
          return { value: "shared" };
        },
      };
      const concurrentRequests = Array.from({ length: 8 }, () => cacheAside(concurrentOptions));
      await concurrentStarted;
      await new Promise((resolve) => setTimeout(resolve, 50));
      releaseConcurrentLoad();
      assert.deepEqual(await Promise.all(concurrentRequests), Array(8).fill({ value: "shared" }));
      assert.equal(concurrentLoads, 1, "same-generation misses should share one source load");

      let releaseOldLoad;
      let signalOldLoad;
      const oldLoadGate = new Promise((resolve) => { releaseOldLoad = resolve; });
      const oldLoadStarted = new Promise((resolve) => { signalOldLoad = resolve; });
      const raceOptions = {
        key: `test:race:${testId}`,
        ttlSeconds: 30,
        scopes: [raceScope],
      };
      const oldRead = cacheAside({
        ...raceOptions,
        load: async () => {
          signalOldLoad();
          await oldLoadGate;
          return { value: "old" };
        },
      });
      await oldLoadStarted;
      await invalidateCacheScopes(raceScope);
      assert.deepEqual(await cacheAside({ ...raceOptions, load: async () => ({ value: "new" }) }), { value: "new" });
      releaseOldLoad();
      assert.deepEqual(await oldRead, { value: "old" });
      assert.deepEqual(
        await cacheAside({ ...raceOptions, load: async () => { throw new Error("expected a cache hit"); } }),
        { value: "new" }
      );

      const namespace = process.env.REDIS_NAMESPACE || "placement-nexus:v1";
      const invalidKey = `test:invalid:${testId}`;
      await client.set(`${namespace}:cache:${invalidKey}`, "null", "EX", 30);
      assert.deepEqual(
        await cacheAside({
          key: invalidKey,
          ttlSeconds: 30,
          scopes: [scope],
          validate: (value) => typeof value.data === "string",
          load: async () => ({ data: "reloaded" }),
        }),
        { data: "reloaded" }
      );

      let oversizedLoads = 0;
      const oversizedOptions = {
        key: `test:oversized:${testId}`,
        ttlSeconds: 30,
        scopes: [scope],
        maxBytes: 1,
        load: async () => ({ data: `large-${++oversizedLoads}` }),
      };
      await cacheAside(oversizedOptions);
      await cacheAside(oversizedOptions);
      assert.equal(oversizedLoads, 2, "oversized values should not be cached");

      let unsuccessfulLoads = 0;
      const unsuccessfulOptions = {
        key: `test:unsuccessful:${testId}`,
        ttlSeconds: 30,
        scopes: [scope],
        load: async () => ({ success: false, value: ++unsuccessfulLoads }),
      };
      await cacheAside(unsuccessfulOptions);
      await cacheAside(unsuccessfulOptions);
      assert.equal(unsuccessfulLoads, 2, "unsuccessful responses should not be cached");

      const studentA = randomUUID();
      const studentB = randomUUID();
      const studentAValue = await cacheAside({
        key: `applications:student:${studentA}`,
        ttlSeconds: 30,
        scopes: [`applications:student:${studentA}`],
        load: async () => ({ studentId: studentA }),
      });
      const studentBValue = await cacheAside({
        key: `applications:student:${studentB}`,
        ttlSeconds: 30,
        scopes: [`applications:student:${studentB}`],
        load: async () => ({ studentId: studentB }),
      });
      assert.equal(studentAValue.studentId, studentA);
      assert.equal(studentBValue.studentId, studentB);
    } finally {
      await invalidateCacheScopes(scope, concurrentScope, raceScope);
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
  "configured login limiter returns HTTP 429 after ten requests",
  { skip: Boolean(process.env.REDIS_URL) && "Avoid modifying a shared Redis login counter during tests." },
  async () => {
    const app = express();
    app.set("trust proxy", 1);
    app.post("/login", loginLimiter, (_req, res) => res.sendStatus(204));

    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();

    try {
      for (let attempt = 0; attempt < 10; attempt++) {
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
  }
);

test(
  "Redis client reconnects after a dropped connection",
  { skip: !process.env.REDIS_URL && "Set REDIS_URL to run Redis recovery checks." },
  async () => {
    const client = await getRedisReadyClient();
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