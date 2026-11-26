import { describe, expect, test } from "bun:test";
import { createHandler, readEnv } from "./server";

const TOKEN = "t".repeat(40);
const env = readEnv({
  ENGINE_TOKEN: TOKEN,
  ENGINE_SOURCE_URL: "https://example.com/backtrail-engine",
});
const handle = createHandler(env);

function post(path: string, body: unknown, token: string | null = TOKEN) {
  return handle(
    new Request(`http://engine${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

describe("engine server", () => {
  test("starts only with a source address (AGPL section 13)", () => {
    expect(() => readEnv({ ENGINE_TOKEN: TOKEN })).toThrow("ENGINE_SOURCE_URL");
  });

  test("every answer names the source", async () => {
    const response = await handle(new Request("http://engine/health"));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-source-code")).toBe(
      "https://example.com/backtrail-engine",
    );
  });

  test("refuses a caller without the token", async () => {
    const response = await post("/v1/compile", { source: "x" }, "wrong");
    expect(response.status).toBe(401);
    expect((await post("/v1/compile", { source: "x" }, null)).status).toBe(401);
  });

  test("refuses an invalid request", async () => {
    const response = await post("/v1/backtest", { source: "x", candles: [] });
    expect(response.status).toBe(400);
  });

  test("compiles in a worker", async () => {
    const response = await post("/v1/compile", {
      source: `//@version=6\nstrategy("Hello")\nplot(close)`,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      declaration: "strategy",
      title: "Hello",
    });
  });

  test("stops a script that runs too long", async () => {
    const slow = createHandler({ ...env, ENGINE_JOB_TIMEOUT_MS: 1000 });
    const candles = Array.from({ length: 2000 }, (_, i) => ({
      time: i * 60_000,
      open: 1,
      high: 2,
      low: 0.5,
      close: 1.5,
      volume: 1,
    }));
    const source = `//@version=5
strategy("busy")
s = 0.0
for i = 0 to 100000
    s += math.sqrt(i)
plot(s)`;
    const response = await slow(
      new Request("http://engine/v1/backtest", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({
          source,
          candles,
          settings: {},
          inputSets: [{}],
        }),
      }),
    );
    expect(response.status).toBe(504);
  });
});
