import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { BacktestRequestSchema, CompileRequestSchema } from "./protocol";
import type { Job, JobReply } from "./worker";

/**
 * The engine's HTTP server. It answers only callers that send the shared
 * token, runs each job in a worker thread with a time limit, and keeps
 * nothing between requests.
 *
 * AGPL-3.0 section 13: people who use this engine over a network must be
 * offered its source. ENGINE_SOURCE_URL (the public repository of exactly
 * the code that runs) is therefore required, and every answer names it.
 */

const EnvSchema = z.object({
  ENGINE_TOKEN: z.string().min(32),
  ENGINE_SOURCE_URL: z.string().url(),
  PORT: z.coerce.number().int().positive().default(8080),
  /** Jobs that run at once; the rest wait. */
  ENGINE_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  /** A job that runs longer is stopped. */
  ENGINE_JOB_TIMEOUT_MS: z.coerce.number().int().min(1000).default(60_000),
});
export type EngineEnv = z.infer<typeof EnvSchema>;

const MAX_BODY_BYTES = 12 * 1024 * 1024;

function json(status: number, body: unknown, env: EngineEnv): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "x-source-code": env.ENGINE_SOURCE_URL,
    },
  });
}

function authorized(request: Request, token: string): boolean {
  const header = request.headers.get("authorization") ?? "";
  const given = Buffer.from(header.replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** At most `limit` jobs at once, in arrival order. */
function semaphore(limit: number): <T>(work: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (work) => {
    if (running >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    running += 1;
    try {
      return await work();
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };
}

class JobTimeout extends Error {}

function runJob(job: Job, timeoutMs: number): Promise<JobReply> {
  const worker = new Worker(new URL("./worker.ts", import.meta.url).href);
  return new Promise<JobReply>((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new JobTimeout());
    }, timeoutMs);
    worker.onmessage = (event: MessageEvent<JobReply>) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(event.data);
    };
    worker.onerror = (event) => {
      clearTimeout(timer);
      worker.terminate();
      reject(new Error(event.message));
    };
    worker.postMessage(job);
  });
}

export function createHandler(
  env: EngineEnv,
): (request: Request) => Promise<Response> {
  const limit = semaphore(env.ENGINE_CONCURRENCY);
  return async (request) => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json(200, { ok: true }, env);
    }
    if (request.method === "GET" && url.pathname === "/source") {
      return json(200, { source: env.ENGINE_SOURCE_URL }, env);
    }
    const kind =
      url.pathname === "/v1/compile"
        ? "compile"
        : url.pathname === "/v1/backtest"
          ? "backtest"
          : null;
    if (request.method !== "POST" || !kind) {
      return json(404, { error: "not_found" }, env);
    }
    if (!authorized(request, env.ENGINE_TOKEN)) {
      return json(401, { error: "unauthorized" }, env);
    }
    const length = Number(request.headers.get("content-length") ?? "0");
    if (length > MAX_BODY_BYTES) {
      return json(413, { error: "too_large" }, env);
    }
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return json(400, { error: "invalid_json" }, env);
    }
    const parsed =
      kind === "compile"
        ? CompileRequestSchema.safeParse(raw)
        : BacktestRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return json(
        400,
        { error: "invalid_request", detail: z.prettifyError(parsed.error) },
        env,
      );
    }
    const job = { kind, request: parsed.data } as Job;
    try {
      const reply = await limit(() => runJob(job, env.ENGINE_JOB_TIMEOUT_MS));
      if (!reply.ok) {
        console.error(`engine ${kind} failed: ${reply.message}`);
        return json(500, { error: "engine_failed" }, env);
      }
      return json(200, reply.body, env);
    } catch (error) {
      if (error instanceof JobTimeout) {
        return json(504, { error: "timeout" }, env);
      }
      console.error(`engine ${kind} crashed:`, error);
      return json(500, { error: "engine_failed" }, env);
    }
  };
}

export function readEnv(source: Record<string, string | undefined>): EngineEnv {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    throw new Error(
      `Invalid engine environment: ${z.prettifyError(parsed.error)}`,
    );
  }
  return parsed.data;
}

if (import.meta.main) {
  const env = readEnv(process.env);
  const server = Bun.serve({
    port: env.PORT,
    maxRequestBodySize: MAX_BODY_BYTES,
    fetch: createHandler(env),
  });
  console.log(
    `backtrail engine on :${server.port}, source ${env.ENGINE_SOURCE_URL}`,
  );
}
