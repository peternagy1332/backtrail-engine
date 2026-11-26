import { z } from "zod";

/**
 * The engine's HTTP contract. Callers send a Pine Script® v5 or v6 source
 * and, for a backtest, the price bars to run it on; the engine sends back
 * what the script's strategy did. It keeps nothing between requests.
 */

/** Longest script accepted, in characters. */
export const MAX_SOURCE_CHARS = 100_000;
/** Most bars one request may carry. */
export const MAX_CANDLES = 50_000;
/** Most parameter sets one backtest request may run. */
export const MAX_INPUT_SETS = 100;
/**
 * The work one request may ask for: bars times parameter sets. At about
 * 40 microseconds a bar this is some twelve seconds of work.
 */
export const MAX_BAR_RUNS = 300_000;

export const SourceSchema = z.string().min(1).max(MAX_SOURCE_CHARS);

export const CompileRequestSchema = z.object({ source: SourceSchema });
export type CompileRequest = z.infer<typeof CompileRequestSchema>;

export const CandleSchema = z.object({
  /** The bar's open time, epoch milliseconds. */
  time: z.number().int(),
  open: z.number().finite(),
  high: z.number().finite(),
  low: z.number().finite(),
  close: z.number().finite(),
  volume: z.number().finite().nonnegative(),
});
export type Candle = z.infer<typeof CandleSchema>;

const InputValueSchema = z.union([
  z.number().finite(),
  z.boolean(),
  z.string(),
]);

export const BacktestRequestSchema = z
  .object({
    source: SourceSchema,
    candles: z.array(CandleSchema).min(2).max(MAX_CANDLES),
    settings: z.object({
      /** Overrides the script's strategy(initial_capital=...). */
      initialCapital: z.number().positive().max(1e12).optional(),
      /** Overrides the script's commission, as percent of each fill. */
      commissionPercent: z.number().min(0).max(10).optional(),
    }),
    /** Each set is one run; keys are input titles. [{}] runs the defaults. */
    inputSets: z
      .array(z.record(z.string().min(1).max(200), InputValueSchema))
      .min(1)
      .max(MAX_INPUT_SETS),
  })
  .refine(
    (request) =>
      request.candles.length * request.inputSets.length <= MAX_BAR_RUNS,
    { message: `bars times parameter sets is over ${MAX_BAR_RUNS}` },
  );
export type BacktestRequest = z.infer<typeof BacktestRequestSchema>;

export const ScriptErrorSchema = z.object({
  /** 1-based line of the source, when the transpiler knows it. */
  line: z.number().int().positive().nullable(),
  column: z.number().int().positive().nullable(),
  message: z.string(),
});
export type ScriptError = z.infer<typeof ScriptErrorSchema>;

export const ScriptInputSchema = z.object({
  title: z.string(),
  type: z.string(),
  defval: z.union([z.number(), z.boolean(), z.string()]).nullable(),
  minval: z.number().nullable(),
  maxval: z.number().nullable(),
  step: z.number().nullable(),
  options: z.array(z.union([z.number(), z.string()])).nullable(),
});
export type ScriptInput = z.infer<typeof ScriptInputSchema>;

export const CompileResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    declaration: z.enum(["strategy", "indicator"]),
    title: z.string().nullable(),
    inputs: z.array(ScriptInputSchema),
  }),
  z.object({ ok: z.literal(false), errors: z.array(ScriptErrorSchema) }),
]);
export type CompileResponse = z.infer<typeof CompileResponseSchema>;

export const ClosedTradeSchema = z.object({
  entryId: z.string(),
  exitId: z.string(),
  entryBar: z.number().int(),
  exitBar: z.number().int(),
  entryTime: z.number(),
  exitTime: z.number(),
  entryPrice: z.number(),
  exitPrice: z.number(),
  /** Signed: positive long, negative short. */
  size: z.number(),
  /** After commission. */
  profit: z.number(),
  commission: z.number(),
});
export type ClosedTrade = z.infer<typeof ClosedTradeSchema>;

export const OpenTradeSchema = z.object({
  entryId: z.string(),
  entryBar: z.number().int(),
  entryTime: z.number(),
  entryPrice: z.number(),
  size: z.number(),
});
export type OpenTrade = z.infer<typeof OpenTradeSchema>;

export const RunSummarySchema = z.object({
  initialCapital: z.number(),
  netProfit: z.number(),
  grossProfit: z.number(),
  grossLoss: z.number(),
  /** Largest fall of equity from a peak, in money, as the engine counts it. */
  maxDrawdown: z.number(),
  maxDrawdownPercent: z.number(),
  openProfit: z.number(),
  currency: z.string().nullable(),
});
export type RunSummary = z.infer<typeof RunSummarySchema>;

export const RunResultSchema = z.object({
  inputs: z.record(z.string(), InputValueSchema),
  summary: RunSummarySchema,
  trades: z.array(ClosedTradeSchema),
  openTrades: z.array(OpenTradeSchema),
});
export type RunResult = z.infer<typeof RunResultSchema>;

export const BacktestResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    title: z.string().nullable(),
    runs: z.array(RunResultSchema),
  }),
  z.object({ ok: z.literal(false), errors: z.array(ScriptErrorSchema) }),
]);
export type BacktestResponse = z.infer<typeof BacktestResponseSchema>;
