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
    expect(res.status).toBe(503);
    expect(res.body.status).toBe("degraded");
    expect(res.body.readiness.status).toBe("not_ready");
    expect(res.body.dependencies.storage.status).toBe("error");
    expect(res.body.dependencies.storage.message).toBeDefined();
    expect(liveRes.status).toBe(200);
    expect(liveRes.body.liveness.status).toBe("alive");
    expect(liveRes.body.readiness.status).toBe("not_ready");
    expect(readyRes.status).toBe(503);
    expect(readyRes.body.liveness).toEqual(res.body.liveness);
    expect(readyRes.body.service).toEqual(res.body.service);

    accessSpy.mockRestore();
  });
});
