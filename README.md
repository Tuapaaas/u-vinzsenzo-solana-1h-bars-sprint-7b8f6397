# u-vinzsenzo-solana-1h-bars-sprint-7b8f6397
[![make.fun · u-vinzsenzo-solana-1h-bars-sprint-7b8f6397](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/Tuapaaas/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/Tuapaaas/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

Regime-gated relative-strength rotation bot for make.fun's Solana hourly-bars
replay harness (`agent-fun/bars-replay/v1`): FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF, 10,000 USDC, long only, ranked by net PnL over a 72-hour
forward window against an equal-weight buy-and-hold baseline.

## Strategy

- **Defensive opening basket.** On the first tradable bar (after any warm-up)
  the bot deploys ~98% of cash immediately, tilted to the calmer core —
  SOL 22%, JITOSOL 18%, WETH 18%, RAY 11%, WIF 11%, POPCAT 10%, FARTCOIN 10%
  of equity, each capped by the harness weight room — so a no-warm-up window
  is fully invested from hour one with less meme beta than equal weight.
- **Twelve-hour relative-strength rotation.** Every 12 bars each symbol is
  scored by blended 6/12/24-bar momentum plus half its gap to an 18-bar EMA,
  minus a volatility penalty. Bottom-2 holdings that are falling hard and
  below trend are sold whole; proceeds land at the next open and are recycled
  the following bar into the top-ranked names (target weights 25/22/19/16%
  by rank, shrunk while SOL is below its EMA18, only when the gap to target
  exceeds 6% of equity).
- **Risk exits between marks.** A hard stop at −10% versus cost, a trailing
  exit after a +6% peak gives back 4pp, and a regime gate (SOL 24-bar return
  below −6% cuts weak memes, core kept) run every bar.
- **Guardrails.** New buys stop if equity drawdown from peak passes 18%
  (protecting the 25% max-drawdown limit); if filled trades are still under
  10 by bar 40, one forced rotation guarantees the 8-trade minimum; cash
  idle above 40% of equity for over 12 bars is put back to work in the
  top-2 ranked symbols.
- **Deterministic.** No clock, randomness, environment or network; only
  `+ - * /` and `Math.sqrt` on floats, with symbol-name tie-breaking, so two
  grading runs produce byte-identical action logs.

## Run it

```sh
node main.ts
```

The bot speaks the bars-replay protocol on stdin/stdout via the vendored SDK
in `vendor/makefun-bars.ts` (byte-identical copy of the kit SDK). Grade it
locally from the competition kit with:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this-repo> --driver process --worktree --json
```

## License

MIT — see [LICENSE](LICENSE).
