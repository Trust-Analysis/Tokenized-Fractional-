const request = require("supertest");
const app = require("../index.js");
const fs = require("fs").promises;

describe("GET /health", () => {
  it("returns the documented liveness, readiness, dependency, and build fields", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.liveness.status).toBe("alive");
    expect(res.body.readiness.status).toBe("ready");
    expect(res.body.service.buildId).toBeDefined();
    expect(res.body.dependencies.storage.status).toBe("ok");
    expect(res.body.dependencies.redis.status).toBe("not_configured");
  });

  it("returns 503 degraded when storage is inaccessible", async () => {
    const accessSpy = jest.spyOn(fs, "access").mockRejectedValue(new Error("Permission denied / disk failure"));

    const res = await request(app).get("/health");
    const liveRes = await request(app).get("/livez");
    const readyRes = await request(app).get("/ready");
    const readyzRes = await request(app).get("/readyz");
    expect(res.status).toBe(503);
    expect(res.body.status).toBe("degraded");
    expect(res.body.readiness.status).toBe("not_ready");
    expect(res.body.dependencies.storage.status).toBe("error");
    expect(res.body.dependencies.storage.message).toBeDefined();
    // Liveness ignores dependency degradation so pods are not restarted for it.
    expect(liveRes.status).toBe(200);
    expect(liveRes.body.liveness.status).toBe("alive");
    expect(readyRes.status).toBe(503);
    expect(readyRes.body.liveness).toEqual(res.body.liveness);
    expect(readyRes.body.service).toEqual(res.body.service);
    expect(readyzRes.status).toBe(503);
    expect(readyzRes.body.readiness.status).toBe("not_ready");
    expect(readyzRes.body.dependencies.storage.status).toBe("error");

    accessSpy.mockRestore();
  });
});

describe("GET /livez", () => {
  it("returns 200 without running dependency checks", async () => {
    const res = await request(app).get("/livez");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.liveness.status).toBe("alive");
    expect(res.body.service.buildId).toBeDefined();
    expect(res.body.dependencies).toBeUndefined();
  });
});

describe("GET /readyz", () => {
  it("returns the dependency-aware health contract", async () => {
    const res = await request(app).get("/readyz");
    expect([200, 503]).toContain(res.status);
    expect(res.body.readiness.status).toBe(res.status === 200 ? "ready" : "not_ready");
    expect(res.body.dependencies.storage).toBeDefined();
    expect(res.body.dependencies.redis).toBeDefined();
  });
});
