import { type Context, Indicator, PineTS } from "pinets";
import type {
  BacktestRequest,
  BacktestResponse,
  Candle,
  ClosedTrade,
  CompileResponse,
  OpenTrade,
  RunResult,
  ScriptError,
  ScriptInput,
} from "./protocol";

/**
 * Runs Pine Script® with PineTS (https://github.com/LuxAlgo/PineTS).
 *
 * PineTS runs a string without a `//@version=` marker as JavaScript, so a
 * source is accepted only when it carries a v5 or v6 marker: PineTS then
 * takes its Pine transpiler path and fails instead of falling back. The
 * same pattern as PineTS's own detector, so both agree on what is Pine.
 */
const VERSION_MARKER = /^\s*\/\/\s*@version\s*=\s*(\d+)\s*$/im;
const SUPPORTED_VERSIONS = new Set([5, 6]);
/** Loop guard per script loop, as TradingView's. */
const MAX_LOOP_ITERATIONS = 200_000;
/** Bars a compile check runs the script on, to catch runtime errors too. */
const CHECK_BARS = 300;

class ScriptRejected extends Error {
  constructor(readonly errors: ScriptError[]) {
    super(errors.map((e) => e.message).join("; "));
  }
}

function reject(message: string, line: number | null = null): never {
  throw new ScriptRejected([{ line, column: null, message }]);
}

function checkVersion(source: string): void {
  const match = VERSION_MARKER.exec(source);
  if (!match?.[1]) {
    reject(
      "The script has no //@version=5 or //@version=6 line. Only Pine Script v5 and v6 are supported.",
    );
  }
  const version = Number(match[1]);
  if (!SUPPORTED_VERSIONS.has(version)) {
    reject(
      `Pine Script v${version} is not supported. Convert the script to v5 or v6 first.`,
    );
  }
}

/** The transpiler's "… at 4:11" becomes a line and column. */
function errorOf(error: unknown): ScriptError {
  const raw = error instanceof Error ? error.message : String(error);
  const at = / at (\d+):(\d+)\s*$/.exec(raw);
  const message = raw
    .replace(/^Failed to transpile Pine Script version \d+: /, "")
    .replace(/ at \d+:\d+\s*$/, "")
    // JavaScriptCore's wording for a missing function, in Pine terms.
    .replace(
      /^([\w.]+) is not a function\..*$/s,
      "Unknown function or method $1",
    );
  return {
    line: at?.[1] ? Number(at[1]) : null,
    column: at?.[2] ? Number(at[2]) : null,
    message,
  };
}

function scalar(value: unknown): number | boolean | string | null {
  return typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "string"
    ? value
    : null;
}

function inputsOf(indicator: Indicator): ScriptInput[] {
  return indicator.getInputsMeta().map((input) => ({
    title: input.title ?? input.name,
    type: input.type,
    defval: scalar(input.defval),
    minval: input.minval ?? null,
    maxval: input.maxval ?? null,
    step: input.step ?? null,
    options:
      input.options?.filter(
        (o): o is number | string =>
          typeof o === "number" || typeof o === "string",
      ) ?? null,
  }));
}

/** The bar length: the most common gap between two bars. */
function barMillis(candles: Candle[]): number {
  const counts = new Map<number, number>();
  for (let i = 1; i < candles.length; i += 1) {
    const current = candles[i];
    const previous = candles[i - 1];
    if (current && previous) {
      const gap = current.time - previous.time;
      counts.set(gap, (counts.get(gap) ?? 0) + 1);
    }
  }
  let best = 86_400_000;
  let bestCount = 0;
  for (const [gap, count] of counts) {
    if (gap > 0 && count > bestCount) {
      best = gap;
      bestCount = count;
    }
  }
  return best;
}

type Kline = {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

function klinesOf(candles: Candle[]): Kline[] {
  const length = barMillis(candles);
  return candles.map((c, i) => {
    const next = candles[i + 1];
    return {
      openTime: c.time,
      closeTime:
        (next ? Math.min(next.time, c.time + length) : c.time + length) - 1,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
    };
  });
}

/** A smooth, deterministic series for the compile check's dry run. */
function sampleCandles(): Candle[] {
  const start = Date.UTC(2024, 0, 1);
  return Array.from({ length: CHECK_BARS }, (_, i) => {
    const close = 100 + 10 * Math.sin(i / 9) + i * 0.02;
    const open = 100 + 10 * Math.sin((i - 1) / 9) + (i - 1) * 0.02;
    return {
      time: start + i * 86_400_000,
      open,
      high: Math.max(open, close) + 0.5,
      low: Math.min(open, close) - 0.5,
      close,
      volume: 1000,
    };
  });
}

function prepare(source: string): Indicator {
  checkVersion(source);
  const indicator = new Indicator(source);
  try {
    indicator.prepare();
  } catch (error) {
    throw new ScriptRejected([errorOf(error)]);
  }
  return indicator;
}

async function execute(
  indicator: Indicator,
  candles: Candle[],
): Promise<Context> {
  const pine = new PineTS(klinesOf(candles));
  // No libraries from the network: a script that imports one fails.
  pine.setImportResolver(null);
  pine.setMaxLoops(MAX_LOOP_ITERATIONS);
  try {
    return await pine.run(indicator);
  } catch (error) {
    throw new ScriptRejected([errorOf(error)]);
  }
}

/** Transpiles the script and runs it once on sample bars. */
export async function compile(source: string): Promise<CompileResponse> {
  try {
    const indicator = prepare(source);
    const declaration = indicator.getDeclarationType();
    if (!declaration) {
      reject(
        "The script declares neither strategy() nor indicator(). Add a strategy(...) line after //@version.",
      );
    }
    const context = await execute(indicator, sampleCandles());
    return {
      ok: true,
      declaration,
      title: titleOf(context),
      inputs: inputsOf(indicator),
    };
  } catch (error) {
    if (error instanceof ScriptRejected) {
      return { ok: false, errors: error.errors };
    }
    throw error;
  }
}

type StrategyState = {
  config?: { title?: unknown };
  initial_capital?: unknown;
  account_currency?: unknown;
  netprofit?: unknown;
  grossprofit?: unknown;
  grossloss?: unknown;
  max_drawdown?: unknown;
  max_drawdown_percent_value?: unknown;
  openprofit?: unknown;
  closedtrades?: unknown;
  opentrades?: unknown;
};

type RawTrade = {
  entry_id?: unknown;
  exit_id?: unknown;
  entry_bar_index?: unknown;
  exit_bar_index?: unknown;
  entry_time?: unknown;
  exit_time?: unknown;
  entry_price?: unknown;
  exit_price?: unknown;
  size?: unknown;
  profit?: unknown;
  commission?: unknown;
};

function num(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`engineUnexpectedValue: ${String(value)}`);
  }
  return value;
}

function strategyOf(context: { strategy?: unknown }): StrategyState | null {
  const state = context.strategy;
  return typeof state === "object" && state !== null
    ? (state as StrategyState)
    : null;
}

function titleOf(context: { strategy?: unknown }): string | null {
  const title = strategyOf(context)?.config?.title;
  return typeof title === "string" && title ? title : null;
}

function tradesOf(value: unknown): RawTrade[] {
  return Array.isArray(value) ? (value as RawTrade[]) : [];
}

function closedTrade(trade: RawTrade): ClosedTrade {
  return {
    entryId: String(trade.entry_id ?? ""),
    exitId: String(trade.exit_id ?? ""),
    entryBar: num(trade.entry_bar_index),
    exitBar: num(trade.exit_bar_index),
    entryTime: num(trade.entry_time),
    exitTime: num(trade.exit_time),
    entryPrice: num(trade.entry_price),
    exitPrice: num(trade.exit_price),
    size: num(trade.size),
    profit: num(trade.profit),
    commission: num(trade.commission ?? 0),
  };
}

function openTrade(trade: RawTrade): OpenTrade {
  return {
    entryId: String(trade.entry_id ?? ""),
    entryBar: num(trade.entry_bar_index),
    entryTime: num(trade.entry_time),
    entryPrice: num(trade.entry_price),
    size: num(trade.size),
  };
}

async function runOnce(
  source: string,
  request: BacktestRequest,
  inputs: Record<string, number | boolean | string>,
): Promise<{ title: string | null; run: RunResult }> {
  const indicator = prepare(source);
  if (indicator.getDeclarationType() !== "strategy") {
    reject(
      "This script is not a strategy. A backtest needs a strategy(...) script with strategy.entry orders.",
    );
  }
  const known = new Set(inputsOf(indicator).map((input) => input.title));
  for (const [title, value] of Object.entries(inputs)) {
    if (!known.has(title)) {
      reject(
        `The script has no input titled "${title}". Its inputs: ${[...known].join(", ") || "none"}.`,
      );
    }
    indicator.input[title] = value;
  }
  if (request.settings.initialCapital !== undefined) {
    indicator.prop.initial_capital = request.settings.initialCapital;
  }
  if (request.settings.commissionPercent !== undefined) {
    indicator.prop.commission_type = "percent";
    indicator.prop.commission_value = request.settings.commissionPercent;
  }
  const context = await execute(indicator, request.candles);
  const state = strategyOf(context);
  if (!state) {
    throw new Error("engineNoStrategyState");
  }
  return {
    title: titleOf(context),
    run: {
      inputs,
      summary: {
        initialCapital: num(state.initial_capital),
        netProfit: num(state.netprofit),
        grossProfit: num(state.grossprofit),
        grossLoss: num(state.grossloss),
        maxDrawdown: num(state.max_drawdown),
        maxDrawdownPercent: num(state.max_drawdown_percent_value),
        openProfit: num(state.openprofit ?? 0),
        currency:
          typeof state.account_currency === "string"
            ? state.account_currency
            : null,
      },
      trades: tradesOf(state.closedtrades).map(closedTrade),
      openTrades: tradesOf(state.opentrades).map(openTrade),
    },
  };
}

/** Runs the strategy once per parameter set. */
export async function backtest(
  request: BacktestRequest,
): Promise<BacktestResponse> {
  try {
    const runs: RunResult[] = [];
    let title: string | null = null;
    for (const inputs of request.inputSets) {
      const result = await runOnce(request.source, request, inputs);
      title = result.title;
      runs.push(result.run);
    }
    return { ok: true, title, runs };
  } catch (error) {
    if (error instanceof ScriptRejected) {
      return { ok: false, errors: error.errors };
    }
    throw error;
  }
}
