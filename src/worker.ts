import type { BacktestRequest, CompileRequest } from "./protocol";
import { backtest, compile } from "./run";

/**
 * One job in its own thread, so the server can stop a script that runs too
 * long (terminate) without stopping itself.
 */

declare const self: Worker;

export type Job =
  | { kind: "compile"; request: CompileRequest }
  | { kind: "backtest"; request: BacktestRequest };

export type JobReply =
  | { ok: true; body: unknown }
  | { ok: false; message: string };

self.onmessage = async (event: MessageEvent<Job>) => {
  const job = event.data;
  try {
    const body =
      job.kind === "compile"
        ? await compile(job.request.source)
        : await backtest(job.request);
    self.postMessage({ ok: true, body } satisfies JobReply);
  } catch (error) {
    self.postMessage({
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    } satisfies JobReply);
  }
};
