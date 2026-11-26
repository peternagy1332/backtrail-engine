import { describe, expect, test } from "bun:test";
import type { BacktestRequest, Candle } from "./protocol";
import { backtest, compile } from "./run";

const DAY = 86_400_000;
const START = Date.UTC(2024, 0, 1);

/** Bars from closes: each opens at the previous close. */
function barsFromCloses(closes: number[]): Candle[] {
  return closes.map((close, i) => {
    const open = closes[i - 1] ?? close;
    return {
      time: START + i * DAY,
      open,
      high: Math.max(open, close) + 0.5,
      low: Math.min(open, close) - 0.5,
      close,
      volume: 1000,
    };
  });
}

/** A seeded random walk, rounded to cents like a real feed. */
function randomWalk(count: number, seed: number): Candle[] {
  let state = seed;
  const random = (): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const bars: Candle[] = [];
  let price = 100;
  for (let i = 0; i < count; i += 1) {
    const open = price;
    const close = Number((open * (1 + (random() - 0.5) * 0.04)).toFixed(2));
    bars.push({
      time: START + i * DAY,
      open,
      high: Number((Math.max(open, close) * (1 + random() * 0.01)).toFixed(2)),
      low: Number((Math.min(open, close) * (1 - random() * 0.01)).toFixed(2)),
      close,
      volume: 1000,
    });
    price = close;
  }
  return bars;
}

const SMA_CROSS = `// SMA crossover, long only
//@version=5
strategy("SMA cross", overlay=true, default_qty_type=strategy.fixed, default_qty_value=1)
fastLen = input.int(10, "Fast length", minval=1)
slowLen = input.int(30, "Slow length", minval=2)
fast = ta.sma(close, fastLen)
slow = ta.sma(close, slowLen)
if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long)
if ta.crossunder(fast, slow)
    strategy.close("Long")
`;

/**
 * A second implementation of the same strategy, written from the Pine
 * semantics: crossover on a bar's close, market order filled at the next
 * bar's open, fixed size 1, commission a percent of each fill.
 */
function referenceSmaCross(
  bars: Candle[],
  fastLen: number,
  slowLen: number,
  commissionPercent: number,
): { entryBar: number; exitBar: number; profit: number }[] {
  const closes = bars.map((b) => b.close);
  const sma = (length: number, i: number): number => {
    if (i < length - 1) {
      return Number.NaN;
    }
    let sum = 0;
    for (let k = i - length + 1; k <= i; k += 1) {
      sum += closes[k] ?? Number.NaN;
    }
    return sum / length;
  };
  const trades: { entryBar: number; exitBar: number; profit: number }[] = [];
  let entry: { bar: number; price: number } | null = null;
  for (let i = 1; i < bars.length - 1; i += 1) {
    const f0 = sma(fastLen, i - 1);
    const s0 = sma(slowLen, i - 1);
    const f1 = sma(fastLen, i);
    const s1 = sma(slowLen, i);
    const next = bars[i + 1];
    if (!next) {
      break;
    }
    if (!entry && f1 > s1 && f0 <= s0) {
      entry = { bar: i + 1, price: next.open };
    } else if (entry && f1 < s1 && f0 >= s0) {
      const fees = ((entry.price + next.open) * commissionPercent) / 100;
      trades.push({
        entryBar: entry.bar,
        exitBar: i + 1,
        profit: next.open - entry.price - fees,
      });
      entry = null;
    }
  }
  return trades;
}

function request(
  candles: Candle[],
  inputSets: BacktestRequest["inputSets"],
  commissionPercent = 0.1,
): BacktestRequest {
  return {
    source: SMA_CROSS,
    candles,
    settings: { initialCapital: 10_000, commissionPercent },
    inputSets,
  };
}

describe("backtest", () => {
  test("a hand-checked crossover: in at 11, out at 10", async () => {
    // SMA(2) crosses over SMA(3) on bar 6 (10 > 9.33 after 8.5 <= 8.67),
    // so the entry fills at bar 7's open, 11. It crosses under on bar 9
    // (11 < 11.67 after 12.5 >= 12): out at bar 10's open, 10. One unit,
    // 0.1% commission on both fills: -1 - 0.011 - 0.010 = -1.021.
    const bars = barsFromCloses([10, 10, 10, 9, 8, 9, 11, 13, 12, 10, 9, 10]);
    const result = await backtest(
      request(bars, [{ "Fast length": 2, "Slow length": 3 }]),
    );
    if (!result.ok) {
      throw new Error(JSON.stringify(result.errors));
    }
    const run = result.runs[0];
    expect(result.title).toBe("SMA cross");
    expect(run?.trades).toHaveLength(1);
    const trade = run?.trades[0];
    expect(trade?.entryBar).toBe(7);
    expect(trade?.exitBar).toBe(10);
    expect(trade?.entryPrice).toBe(11);
    expect(trade?.exitPrice).toBe(10);
    expect(trade?.size).toBe(1);
    expect(trade?.profit).toBeCloseTo(-1.021, 9);
    expect(trade?.commission).toBeCloseTo(0.021, 9);
    expect(run?.summary.initialCapital).toBe(10_000);
  });

  test("matches the reference implementation trade for trade", async () => {
    const bars = randomWalk(3000, 42);
    const result = await backtest(
      request(bars, [
        { "Fast length": 5, "Slow length": 30 },
        { "Fast length": 12, "Slow length": 40 },
      ]),
    );
    if (!result.ok) {
      throw new Error(JSON.stringify(result.errors));
    }
    expect(result.runs).toHaveLength(2);
    for (const [index, [fast, slow]] of [
      [5, 30],
      [12, 40],
    ].entries()) {
      const run = result.runs[index];
      const expected = referenceSmaCross(bars, fast ?? 0, slow ?? 0, 0.1);
      expect(expected.length).toBeGreaterThan(20);
      expect(run?.trades.length).toBe(expected.length);
      expected.forEach((want, k) => {
        const got = run?.trades[k];
        expect(got?.entryBar).toBe(want.entryBar);
        expect(got?.exitBar).toBe(want.exitBar);
        expect(got?.profit).toBeCloseTo(want.profit, 9);
      });
      const closedProfit = expected.reduce((sum, t) => sum + t.profit, 0);
      // Net profit is the closed trades less the open trade's entry fee.
      expect(run?.summary.netProfit).toBeCloseTo(closedProfit, 1);
      expect(run?.summary.grossProfit).toBeCloseTo(
        expected.filter((t) => t.profit > 0).reduce((s, t) => s + t.profit, 0),
        6,
      );
    }
  });

  test("an indicator cannot be backtested", async () => {
    const result = await backtest({
      ...request(barsFromCloses([1, 2, 3, 4]), [{}]),
      source: `//@version=5\nindicator("x")\nplot(close)`,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.message).toContain("not a strategy");
    }
  });

  test("an input the script does not have is named", async () => {
    const result = await backtest(
      request(barsFromCloses([1, 2, 3, 4]), [{ Length: 3 }]),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.message).toContain('no input titled "Length"');
      expect(result.errors[0]?.message).toContain("Fast length");
    }
  });
});

describe("compile", () => {
  test("lists the declaration, the title and the inputs", async () => {
    const result = await compile(SMA_CROSS);
    expect(result).toEqual({
      ok: true,
      declaration: "strategy",
      title: "SMA cross",
      inputs: [
        {
          title: "Fast length",
          type: "int",
          defval: 10,
          minval: 1,
          maxval: null,
          step: null,
          options: null,
        },
        {
          title: "Slow length",
          type: "int",
          defval: 30,
          minval: 2,
          maxval: null,
          step: null,
          options: null,
        },
      ],
    });
  });

  test("a syntax error comes with its line", async () => {
    const result = await compile(
      `//@version=5\nstrategy("x")\nfast = ta.sma(close, 5\nplot(fast)`,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.line).toBe(4);
      expect(result.errors[0]?.message).toContain("Unexpected token");
    }
  });

  test("an unknown function is found by the dry run", async () => {
    const result = await compile(
      `//@version=5\nstrategy("x")\nfast = ta.smaa(close, 5)\nplot(fast)`,
    );
    expect(result).toEqual({
      ok: false,
      errors: [
        {
          line: null,
          column: null,
          message: "Unknown function or method ta.smaa",
        },
      ],
    });
  });

  test("source without a version marker is never run as JavaScript", async () => {
    const globals = globalThis as { backtrailProbe?: number };
    const result = await compile(
      "(() => { globalThis.backtrailProbe = 1; })()",
    );
    expect(result.ok).toBe(false);
    expect(globals.backtrailProbe).toBeUndefined();
  });

  test("v4 and library imports are refused", async () => {
    const v4 = await compile(`//@version=4\nstudy("x")\nplot(close)`);
    expect(v4.ok).toBe(false);
    const imported = await compile(
      `//@version=5\nindicator("x")\nimport TradingView/ta/7 as tvta\nplot(close)`,
    );
    expect(imported.ok).toBe(false);
  });
});
