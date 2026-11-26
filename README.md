# Backtrail engine

A small HTTP service that runs Pine Script® v5 and v6 strategies on price
bars the caller sends, and returns what the strategy did: its closed and
open trades and the broker emulator's summary (net profit, gross profit and
loss, maximum drawdown). It runs the scripts with
[PineTS](https://github.com/LuxAlgo/PineTS) (`pinets` 0.13.1 on npm,
AGPL-3.0-only).

The Backtrail connector (`products/backtrail/web` in the inyour.chat
monorepo) calls it over HTTP and never imports PineTS itself.

> Pine Script® and TradingView® are registered trademarks of TradingView,
> Inc. This project is not affiliated with, endorsed by or sponsored by
> TradingView, Inc. or LuxAlgo.

## Licence

**AGPL-3.0-only** ([LICENSE](./LICENSE)), because PineTS is. Section 13
applies: everyone who uses a running copy over a network must be able to
get the corresponding source. So:

- Before this service is deployed anywhere, this folder is published as a
  public repository, and that repository holds exactly the code that runs.
- `ENGINE_SOURCE_URL` (required; the server will not start without it)
  points to that repository. Every response carries it in the
  `X-Source-Code` header and `GET /source` returns it, and the product
  links it on its website.
- Changes to this folder are pushed to that repository before they are
  deployed.

A commercial PineTS licence (LuxAlgo) would lift these obligations; that is
a purchase decision, not a code change.

## API

Every `POST` needs `Authorization: Bearer <ENGINE_TOKEN>`. Bodies and
answers are JSON; `src/protocol.ts` has the exact schemas.

| Route | Body | Answer |
| --- | --- | --- |
| `GET /health` | | `{ ok: true }` |
| `GET /source` | | `{ source: ENGINE_SOURCE_URL }` |
| `POST /v1/compile` | `{ source }` | `{ ok: true, declaration, title, inputs }` or `{ ok: false, errors: [{ line, column, message }] }` |
| `POST /v1/backtest` | `{ source, candles, settings: { initialCapital?, commissionPercent? }, inputSets }` | `{ ok: true, title, runs: [{ inputs, summary, trades, openTrades }] }` or `{ ok: false, errors }` |

`candles` are `{ time (epoch ms), open, high, low, close, volume }`, oldest
first. `inputSets` is a list of `{ "<input title>": value }`; each set is
one run (`[{}]` runs the script's defaults), which is how parameters are
optimized. Limits: 100 000 characters of source, 50 000 bars, 100 sets,
and bars times sets at most 300 000.

`compile` transpiles the script and also runs it on 300 sample bars, so
errors that only show at run time (an unknown function, an array index out
of bounds) are found too; those have no line number.

## Safety

PineTS runs a string without a `//@version=` marker as JavaScript. The
engine accepts only sources with a `//@version=5` or `//@version=6` line,
which makes PineTS take its Pine transpiler path or fail. Library imports
are refused (no import resolver), loops are capped, and each job runs in
its own worker thread that is terminated after `ENGINE_JOB_TIMEOUT_MS`.
Run the container without other secrets and without outbound network.

## Run

```sh
bun install
ENGINE_TOKEN=<at least 32 characters> \
ENGINE_SOURCE_URL=https://github.com/<owner>/backtrail-engine \
bun src/server.ts          # :8080
bun test                   # the tests run PineTS for real
```

Optional: `PORT` (8080), `ENGINE_CONCURRENCY` (2 jobs at once),
`ENGINE_JOB_TIMEOUT_MS` (60000).

The tests check PineTS against a second, independent implementation of an
SMA crossover strategy (`src/run.test.ts`) trade for trade, and one small
case worked out by hand.
