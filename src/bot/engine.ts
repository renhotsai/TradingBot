import { errorText } from "@/lib/log";
import { randomUUID } from "crypto";
import {
  INSTRUMENTS,
  RISK,
  type InstrumentConfig,
} from "@/config";
import {
  directionToCloseSide,
  normalizeSymbol,
  type Broker,
  type BrokerPosition,
  type OrderResult,
} from "./broker";
import {
  checkStops,
  computeAtr,
  correlationBlocked,
  hardStopPrice,
  positionSize,
  updateTrailingStop,
} from "./riskManager";
import { meanReversionSignal } from "./strategies/meanReversion";
import { momentumBreakoutSignal } from "./strategies/momentumBreakout";
import { momentum12mSignal } from "./strategies/momentum12m";
import { trendFollowingSignal } from "./strategies/trendFollowing";
import type {
  Candle,
  Direction,
  StrategyDecision,
} from "./strategies/types";
import type { PendingOrder, Position, Store, TradeRecord } from "./store";

export interface TickReport {
  time: string;
  equity: number | null;
  marketOpen: boolean | null;
  actions: string[];
  errors: string[];
}

function decide(
  instrument: InstrumentConfig,
  candles: Candle[],
  position: Direction | null,
): StrategyDecision {
  switch (instrument.strategy) {
    case "mean_reversion":
      return meanReversionSignal(candles, position, instrument.meanReversion!);
    case "momentum_breakout":
      return momentumBreakoutSignal(candles, position, instrument.momentumBreakout!);
    case "trend_following":
      return trendFollowingSignal(candles, position, instrument.trendFollowing!);
    case "momentum_12m":
      return momentum12mSignal(candles, instrument.momentum12m!);
  }
}

/** Last-processed-bar key; daily momentum has its own so a strategy swap never inherits intraday bar times. */
function barKey(instrument: InstrumentConfig): string {
  return instrument.strategy === "momentum_12m" ? `${instrument.symbol}:1d` : instrument.symbol;
}

/** Hard stop distance in ATRs: 1 for the short-term strategies, wider for daily momentum. */
function stopAtrMult(symbol: string): number {
  return INSTRUMENTS.find((i) => i.symbol === symbol)?.momentum12m?.stopAtrMult ?? 1;
}

function trailAtrMult(instrument: InstrumentConfig): number | null {
  return (
    instrument.momentumBreakout?.trailAtrMult ??
    instrument.trendFollowing?.trailAtrMult ??
    null
  );
}

/** Keep only bars whose full period has elapsed — drops the still-forming bar. */
export function completedCandles(
  candles: Candle[],
  timeframeMinutes: number,
  now: Date,
): Candle[] {
  const cutoff = now.getTime() - timeframeMinutes * 60_000;
  return candles.filter((c) => new Date(c.time).getTime() <= cutoff);
}

/**
 * A market order that is still unfilled this long after submission is stuck
 * (e.g. partially filled with the rest never coming): cancel the remainder
 * and settle on what filled, so the symbol isn't blocked forever (#46).
 */
export const PENDING_ORDER_MAX_AGE_MS = 5 * 60_000;

/**
 * Equity snapshots feed the dashboard chart, which doesn't need minute
 * resolution: one row per tick would be ~1,440 rows/day on the free Neon plan.
 */
export const EQUITY_SNAPSHOT_INTERVAL_MS = 15 * 60_000;

/**
 * Whether this tick should write an equity snapshot: at least
 * EQUITY_SNAPSHOT_INTERVAL_MS since the last one, or the first tick of a new
 * trading day, so every day's chart starts with its own point.
 */
export function shouldSnapshotEquity(lastSnapshot: string | null, now: Date): boolean {
  if (!lastSnapshot) return true;
  const last = new Date(lastSnapshot);
  if (now.getTime() - last.getTime() >= EQUITY_SNAPSHOT_INTERVAL_MS) return true;
  return tradingDate(last) !== tradingDate(now);
}

/** Calendar date in the exchange's timezone, for daily P&L bucketing. */
export function tradingDate(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export class TradingEngine {
  constructor(
    private readonly broker: Broker,
    private readonly store: Store,
  ) {}

  /**
   * One complete bot cycle. Designed for a serverless runtime: reads all state
   * from the store, acts, writes everything back. Safe to call every minute.
   */
  async runTick(now: Date = new Date()): Promise<TickReport> {
    const report: TickReport = {
      time: now.toISOString(),
      equity: null,
      marketOpen: null,
      actions: [],
      errors: [],
    };

    const state = await this.store.getBotState();

    // Account + clock are prerequisites for everything; failure aborts the tick
    // (the caller records the error and the next scheduled tick retries).
    let account = await this.broker.getAccount();
    const marketOpen = await this.broker.isMarketOpen();
    report.equity = account.equity;
    report.marketOpen = marketOpen;

    // ---- Phase 0: finish orders a previous tick submitted but never saw
    // through to a filled/rejected outcome. Symbols with an order still
    // in flight after this are skipped below so we never submit a second
    // order for the same symbol while the first is unresolved. Orders this
    // tick submits that don't fill right away are added to the same set
    // (by openPosition/closePosition), so a later phase can't double up on
    // them either: e.g. a Phase 1 stop close followed by a Phase 2 exit
    // signal, which would otherwise flip a long into a short. ----
    const { blocked: blockedSymbols, live: liveOrderSymbols } = await this.reconcilePendingOrders(now, report);

    // ---- Phase 0.5: catch any broker position the DB has no record of at
    // all (manual trade, or a position opened before this reconciliation
    // logic existed). Nothing else here ever looks past the DB's own
    // position list, so an untracked position would otherwise sit with no
    // stop-loss protection indefinitely instead of just until the next
    // trade on that symbol. ----
    await this.adoptUntrackedPositions(now, report, liveOrderSymbols);

    // ---- Phase 1: manage stops on open positions (every tick) ----
    for (const position of await this.store.getPositions()) {
      if (blockedSymbols.has(position.symbol)) continue;
      const instrument = INSTRUMENTS.find((i) => i.symbol === position.symbol);
      if (!instrument) continue;
      if (instrument.assetClass === "equity" && !marketOpen) continue;
      try {
        const price = await this.broker.getLatestPrice(instrument);
        const { position: updated } = updateTrailingStop(position, price);
        const breach = checkStops(updated, price);
        if (breach) {
          await this.closePosition(instrument, updated, breach, now, report, blockedSymbols);
        } else {
          await this.store.upsertPosition({ ...updated, lastPrice: price });
        }
      } catch (e) {
        report.errors.push(`stop-check ${position.symbol}: ${message(e)}`);
      }
    }

    // ---- Phase 1.5 (#31): restart reset. Close everything through the
    // normal close path, hold off new entries until the account is flat,
    // then record the baseline "Since restart" is measured from. ----
    const resetting = state.resetRequestedAt !== null;
    let baselineEquity: number | null = null;
    if (resetting) {
      try {
        baselineEquity = await this.runReset(state.resetRequestedAt!, marketOpen, now, report, blockedSymbols);
        // Phase 3 should snapshot the post-close equity the baseline was taken from.
        if (baselineEquity !== null) account = { ...account, equity: baselineEquity };
      } catch (e) {
        report.errors.push(`reset: ${message(e)}`);
      }
    }

    // ---- Phase 2: strategy signals on newly completed bars ----
    for (const instrument of INSTRUMENTS) {
      if (resetting || blockedSymbols.has(instrument.symbol)) continue;
      try {
        if (instrument.assetClass === "equity" && !marketOpen) continue;

        const lastProcessed = state.lastBars[barKey(instrument)];
        if (lastProcessed) {
          const elapsed = now.getTime() - new Date(lastProcessed).getTime();
          // No new bar can be complete until a full period after the last one.
          if (elapsed < instrument.timeframeMinutes * 60_000 * 2) continue;
        }

        const candles = completedCandles(
          await this.broker.getBars(instrument),
          instrument.timeframeMinutes,
          now,
        );
        if (candles.length === 0) continue;
        const latest = candles[candles.length - 1];
        if (lastProcessed && latest.time <= lastProcessed) continue;

        const positions = await this.store.getPositions();
        const position = positions.find((p) => p.symbol === instrument.symbol) ?? null;
        const decision = decide(instrument, candles, position?.direction ?? null);

        await this.applyDecision(
          instrument,
          decision,
          candles,
          position,
          positions,
          account,
          now,
          report,
          blockedSymbols,
        );
        state.lastBars[barKey(instrument)] = latest.time;
      } catch (e) {
        report.errors.push(`signal ${instrument.symbol}: ${message(e)}`);
      }
    }

    await this.syncFills(now, report);

    // ---- Phase 3: accounting + heartbeat ----
    try {
      const lastSnapshot = await this.store.getLatestEquitySnapshotTime();
      if (baselineEquity !== null || shouldSnapshotEquity(lastSnapshot, now)) {
        await this.store.insertEquitySnapshot(now.toISOString(), account.equity);
      }
      await this.store.upsertDailyPnl(tradingDate(now), account.equity);
    } catch (e) {
      report.errors.push(`accounting: ${message(e)}`);
    }

    state.lastHeartbeat = now.toISOString();
    state.lastError = report.errors.length ? report.errors.join(" | ") : null;
    await this.store.saveBotState(state);
    return report;
  }

  /**
   * #47: pulls Alpaca's fills into the fills table, then flags every fill
   * (once) whose order no trade, open position or pending order knows about.
   * Fetch overlaps the newest stored fill so late or same-timestamp fills are
   * not lost; the check waits a short grace so an order reconcile is still
   * attaching its id is not flagged, and re-runs next tick if it fails.
   * First run starts a few minutes back so history before order ids were
   * recorded is not flagged (#48 backfills that).
   */
  private async syncFills(now: Date, report: TickReport): Promise<void> {
    try {
      const latest = await this.store.getLatestFillTime();
      const after = latest
        ? new Date(new Date(latest).getTime() - 2 * 60_000).toISOString()
        : new Date(now.getTime() - 5 * 60_000).toISOString();
      await this.store.insertFills(await this.broker.getFills(after));
    } catch (e) {
      report.errors.push(`fill-sync: ${message(e)}`);
    }
    try {
      const due = await this.store.getUncheckedFills(new Date(now.getTime() - 2 * 60_000).toISOString());
      const orphans = new Set(await this.store.untrackedOrderIds([...new Set(due.map((f) => f.orderId))]));
      for (const f of due.filter((x) => orphans.has(x.orderId))) {
        report.errors.push(`FILL without a trade: order ${f.orderId} ${f.side} ${f.qty} ${f.symbol} @ ${f.price} (${f.transactionTime})`);
      }
      await this.store.markFillsChecked(due.map((f) => f.id), now.toISOString());
    } catch (e) {
      report.errors.push(`fill-check: ${message(e)}`);
    }
  }

  /**
   * Resolves every pending order left over from a previous tick: fills it in
   * (writing the position/trade row) if the broker confirms a fill, drops it
   * if the broker confirms it never will (canceled/expired/rejected), or
   * leaves it for next time if the broker still shows it working. Returns
   * `blocked`: symbols with a pending record still unresolved (no new orders).
   * `live`: the subset where the broker itself confirmed a working order —
   * only those explain an untracked broker position for the adopt sweep.
   * A pending order older than PENDING_ORDER_MAX_AGE_MS is cancelled and
   * settled on what filled (#46).
   */
  private async reconcilePendingOrders(
    now: Date,
    report: TickReport,
  ): Promise<{ blocked: Set<string>; live: Set<string> }> {
    const blocked = new Set<string>();
    const live = new Set<string>();
    const pending = await this.store.getPendingOrders();

    for (const po of pending) {
      try {
        const stale = now.getTime() - new Date(po.createdAt).getTime() > PENDING_ORDER_MAX_AGE_MS;
        let status = po.brokerOrderId
          ? await this.broker.getOrderStatus(po.brokerOrderId)
          : await this.broker.getOrderByClientOrderId(po.clientOrderId);

        if (!status && stale) {
          report.errors.push(`${po.symbol}: pending ${po.purpose} order unknown to broker after ${PENDING_ORDER_MAX_AGE_MS / 60_000} min, dropped`);
          await this.store.deletePendingOrder(po.id);
          continue;
        }
        if (!status) {
          // Broker has no record yet (or the initial submit never reached
          // it). Leave it for the next tick to try again.
          blocked.add(po.symbol);
          continue;
        }
        if (!po.brokerOrderId) {
          await this.store.attachBrokerOrderId(po.id, status.orderId);
          po.brokerOrderId = status.orderId;
        }

        if (stale && !FINAL_STATUSES.includes(status.status) && status.status !== "pending_cancel") {
          report.errors.push(`${po.symbol}: pending ${po.purpose} order still ${status.status} after ${PENDING_ORDER_MAX_AGE_MS / 60_000} min (filled ${status.filledQty ?? 0}/${po.qty}), cancelling the rest`);
          await this.broker.cancelOrder(status.orderId);
          status = await this.broker.getOrderStatus(status.orderId);
        }

        // Partial fills also carry a price; wait for the final filled_qty (#32).
        if (status.status === "filled" && status.filledAvgPrice !== null) {
          await this.finalizePendingOrder(po, status.filledAvgPrice, status.filledQty ?? po.qty, now, report);
          continue;
        }
        if (["canceled", "expired", "rejected"].includes(status.status)) {
          // Ended after a partial fill: record what filled. A leftover open
          // is adopted by the sweep; a leftover close keeps its position row.
          if (status.filledAvgPrice !== null && (status.filledQty ?? 0) > 0) {
            report.errors.push(`${po.symbol}: pending ${po.purpose} order ${status.status} after partial fill of ${status.filledQty}/${po.qty}`);
            await this.finalizePendingOrder(po, status.filledAvgPrice, status.filledQty!, now, report);
            continue;
          }
          report.errors.push(`${po.symbol}: pending ${po.purpose} order ${status.status}, dropped`);
          await this.store.deletePendingOrder(po.id);
          continue;
        }
        blocked.add(po.symbol);
        live.add(po.symbol);
      } catch (e) {
        report.errors.push(`reconcile ${po.symbol}: ${message(e)}`);
        blocked.add(po.symbol);
        if (po.brokerOrderId) live.add(po.symbol); // order exists at the broker, just unreadable now
      }
    }
    return { blocked, live };
  }

  /**
   * Scans every position the broker actually holds and adopts any that have
   * no matching DB row — computing a real ATR-based stop from fresh candles
   * and the broker's own average entry price, so it comes under the same
   * stop-loss/trailing-stop management as any position the bot opened
   * itself, starting this tick rather than never.
   */
  private async adoptUntrackedPositions(
    now: Date,
    report: TickReport,
    liveOrderSymbols: Set<string>,
  ): Promise<void> {
    let brokerPositions: BrokerPosition[];
    try {
      brokerPositions = await this.broker.getOpenPositions();
    } catch (e) {
      report.errors.push(`reconcile-sweep: ${message(e)}`);
      return;
    }

    // Alpaca identifies crypto positions without the slash (BTCUSD) even
    // though orders/bars use it (BTC/USD) — compare normalized either way.
    const dbSymbols = new Set(
      (await this.store.getPositions()).map((p) => normalizeSymbol(p.symbol)),
    );

    for (const bp of brokerPositions) {
      if (dbSymbols.has(normalizeSymbol(bp.symbol))) continue;
      // An order still in flight (e.g. partially filled) explains this position.
      if ([...liveOrderSymbols].some((s) => normalizeSymbol(s) === normalizeSymbol(bp.symbol))) continue;

      const instrument = INSTRUMENTS.find((i) => normalizeSymbol(i.symbol) === normalizeSymbol(bp.symbol));
      if (!instrument) {
        report.errors.push(
          `${bp.symbol}: RECONCILE mismatch — Alpaca shows ${bp.side} ${bp.qty} but this isn't a ` +
            `configured instrument; left unmanaged`,
        );
        continue;
      }

      try {
        const candles = completedCandles(
          await this.broker.getBars(instrument),
          instrument.timeframeMinutes,
          now,
        );
        const atr = computeAtr(candles, RISK.atrPeriod);
        if (atr === null || atr <= 0) {
          report.errors.push(
            `${instrument.symbol}: RECONCILE mismatch — Alpaca shows ${bp.side} ${bp.qty} with no DB record, ` +
              `and not enough bar data to adopt it with a stop; left unmanaged`,
          );
          continue;
        }

        const tMult = trailAtrMult(instrument);
        const position: Position = {
          // Store under our own canonical symbol (e.g. "BTC/USD"), not
          // Alpaca's positions-endpoint form, so getBars/getLatestPrice/
          // submitMarketOrder — which all key off InstrumentConfig.symbol —
          // keep working for it everywhere else in the engine.
          symbol: instrument.symbol,
          strategy: instrument.strategy,
          direction: bp.side,
          qty: bp.qty,
          entryPrice: bp.avgEntryPrice,
          entryTime: now.toISOString(),
          atrAtEntry: atr,
          hardStop: hardStopPrice(bp.avgEntryPrice, bp.side, stopAtrMult(instrument.symbol) * atr),
          watermark: bp.avgEntryPrice,
          trailStop: tMult !== null ? hardStopPrice(bp.avgEntryPrice, bp.side, tMult * atr) : null,
          trailAtrMult: tMult,
          lastPrice: bp.avgEntryPrice,
          entryOrderId: null,
        };
        await this.store.upsertPosition(position);
        report.errors.push(
          `${instrument.symbol}: RECONCILE mismatch — Alpaca shows ${bp.side} ${bp.qty} @ ${bp.avgEntryPrice.toFixed(2)} with no DB record`,
        );
        report.actions.push(
          `${instrument.symbol}: adopted untracked ${bp.side} ${bp.qty} @ ${bp.avgEntryPrice.toFixed(2)} into management (stop ${position.hardStop.toFixed(2)})`,
        );
      } catch (e) {
        report.errors.push(`${instrument.symbol}: failed to adopt untracked position: ${message(e)}`);
      }
    }
  }

  /** Writes the positions/trades row for a confirmed fill, then drops the pending record. */
  private async finalizePendingOrder(
    po: PendingOrder,
    fillPrice: number,
    filledQty: number,
    now: Date,
    report: TickReport,
  ): Promise<void> {
    if (po.purpose === "open") {
      const atr = po.atrAtEntry!;
      const position: Position = {
        symbol: po.symbol,
        strategy: po.strategy,
        direction: po.direction,
        qty: filledQty,
        entryPrice: fillPrice,
        entryTime: po.createdAt,
        atrAtEntry: atr,
        hardStop: hardStopPrice(fillPrice, po.direction, stopAtrMult(po.symbol) * atr),
        watermark: fillPrice,
        trailStop:
          po.trailAtrMult !== null
            ? hardStopPrice(fillPrice, po.direction, po.trailAtrMult * atr)
            : null,
        trailAtrMult: po.trailAtrMult,
        lastPrice: fillPrice,
        entryOrderId: po.brokerOrderId,
      };
      await this.store.upsertPosition(position);
      report.actions.push(
        `${po.symbol}: opened ${po.direction} ${filledQty} @ ${fillPrice.toFixed(2)} (stop ${position.hardStop.toFixed(2)})`,
      );
    } else {
      const sign = po.direction === "long" ? 1 : -1;
      const pnl = (fillPrice - po.entryPrice!) * filledQty * sign;
      await this.store.insertTrade({
        closedAt: now.toISOString(),
        symbol: po.symbol,
        strategy: po.strategy,
        direction: po.direction,
        qty: filledQty,
        entryPrice: po.entryPrice!,
        exitPrice: fillPrice,
        pnl,
        exitReason: po.exitReason!,
        entryTime: po.entryTime!,
        entryOrderId: po.entryOrderId,
        exitOrderId: po.brokerOrderId,
      });
      // A close that ended after a partial fill leaves shares open: keep the
      // position (original stops and entry time) with the reduced qty.
      const held = (await this.store.getPositions()).find((p) => p.symbol === po.symbol);
      if (held && held.qty > filledQty && qtyMismatch(held.qty, filledQty)) {
        await this.store.upsertPosition({ ...held, qty: held.qty - filledQty });
      } else {
        await this.store.deletePosition(po.symbol);
      }
      report.actions.push(
        `${po.symbol}: closed ${po.direction} ${filledQty} @ ${fillPrice.toFixed(2)} (${po.exitReason}, pnl ${pnl.toFixed(2)})`,
      );
    }
    await this.store.deletePendingOrder(po.id);

    // Confirm the broker's own state agrees with what was just written,
    // rather than trusting the fill response alone.
    try {
      const brokerPosition = await this.broker.getOpenPosition(po.symbol);
      if (po.purpose === "open") {
        if (!brokerPosition || brokerPosition.side !== po.direction || qtyMismatch(brokerPosition.qty, filledQty)) {
          report.errors.push(
            `${po.symbol}: RECONCILE mismatch after open — bot recorded ${po.direction} ${filledQty}, Alpaca shows ` +
              (brokerPosition ? `${brokerPosition.side} ${brokerPosition.qty}` : "no position"),
          );
        }
      } else if (brokerPosition) {
        report.errors.push(
          `${po.symbol}: RECONCILE mismatch after close — bot recorded the position closed, but Alpaca still shows ` +
            `${brokerPosition.side} ${brokerPosition.qty}`,
        );
      }
    } catch (e) {
      report.errors.push(`${po.symbol}: post-fill reconcile check failed: ${message(e)}`);
    }
  }

  private async applyDecision(
    instrument: InstrumentConfig,
    decision: StrategyDecision,
    candles: Candle[],
    position: Position | null,
    allPositions: Position[],
    account: { equity: number; buyingPower: number },
    now: Date,
    report: TickReport,
    inFlight: Set<string>,
  ): Promise<void> {
    if (decision === "none") return;

    if (decision === "exit") {
      if (position) await this.closePosition(instrument, position, "signal", now, report, inFlight);
      return;
    }

    // decision is desired exposure: "long" | "short"
    if (position && position.direction === decision) return;

    if (position && position.direction !== decision) {
      await this.closePosition(instrument, position, "signal", now, report, inFlight);
      // The close is still waiting on a fill: don't open the reverse side
      // until a later tick has confirmed we're flat.
      if (inFlight.has(instrument.symbol)) return;
      allPositions = allPositions.filter((p) => p.symbol !== instrument.symbol);
    }

    if (decision === "short" && !instrument.canShort) {
      // Alpaca spot crypto is long-only: the short signal only flattens.
      return;
    }

    if (instrument.strategy !== "momentum_12m" && correlationBlocked(instrument.symbol, decision, allPositions)) {
      report.actions.push(
        `${instrument.symbol}: long blocked by correlation filter (SPY & QQQ already long)`,
      );
      return;
    }

    await this.openPosition(instrument, decision, candles, account, allPositions, now, report, inFlight);
  }

  /** Market value of open positions plus opens still awaiting fill (not yet in the positions table). */
  private async openNotional(positions: Position[]): Promise<number> {
    let total = positions.reduce((sum, p) => sum + p.qty * (p.lastPrice ?? p.entryPrice), 0);
    for (const po of await this.store.getPendingOrders()) {
      const inst = INSTRUMENTS.find((i) => i.symbol === po.symbol);
      if (po.purpose === "open" && inst) total += po.qty * (await this.broker.getLatestPrice(inst));
    }
    return total;
  }

  private async openPosition(
    instrument: InstrumentConfig,
    direction: Direction,
    candles: Candle[],
    account: { equity: number; buyingPower: number },
    allPositions: Position[],
    now: Date,
    report: TickReport,
    inFlight: Set<string>,
  ): Promise<void> {
    // Small-account guard: don't add *new* equity exposure below the
    // configured minimum (PDT / leverage reasons — see
    // RISK.equityTradingMinEquity). This only blocks new entries; Phase 1
    // still stop-manages and closePosition still closes existing equity
    // positions, and the adoption sweep still adopts untracked ones, so
    // nothing is ever left unprotected by this gate.
    if (
      instrument.assetClass === "equity" &&
      account.equity < RISK.equityTradingMinEquity
    ) {
      report.actions.push(
        `${instrument.symbol}: equity trading disabled below $${RISK.equityTradingMinEquity} ` +
          `(account equity $${account.equity.toFixed(2)}); skipping entry`,
      );
      return;
    }

    // Stop-out cooldown: right after a hard stop the same signal usually
    // fires again and gets stopped again (Dec 2026: 21 of 27 trades).
    if (instrument.strategy === "mean_reversion" || instrument.strategy === "momentum_12m") {
      const cooldownMinutes =
        instrument.strategy === "momentum_12m" ? RISK.momentumStopCooldownMinutes : RISK.stopCooldownMinutes;
      const stoppedAt = await this.store.getLastHardStopTime(instrument.symbol, instrument.strategy);
      if (stoppedAt && now.getTime() - new Date(stoppedAt).getTime() < cooldownMinutes * 60_000) {
        report.actions.push(`${instrument.symbol}: in cooldown after hard stop, skipping entry`);
        return;
      }
    }

    const atr = computeAtr(candles, RISK.atrPeriod);
    if (atr === null || atr <= 0) {
      report.errors.push(`${instrument.symbol}: not enough data for ATR`);
      return;
    }

    const referencePrice = candles[candles.length - 1].close;
    const qty = positionSize({
      equity: account.equity,
      buyingPower: account.buyingPower,
      atr,
      price: referencePrice,
      isCrypto: instrument.assetClass === "crypto",
      openNotional: await this.openNotional(allPositions),
      targetWeight: instrument.momentum12m?.targetWeight,
    });
    if (qty <= 0) {
      report.actions.push(`${instrument.symbol}: sized to 0, skipping entry`);
      return;
    }

    // Confirm with the broker that this symbol is actually flat before
    // adding exposure — the DB has no record of a position, but that's only
    // trustworthy if it agrees with Alpaca's own account state.
    const existingBrokerPosition = await this.broker.getOpenPosition(instrument.symbol);
    if (existingBrokerPosition) {
      report.errors.push(
        `${instrument.symbol}: RECONCILE mismatch — bot has no record of a position but Alpaca shows ` +
          `${existingBrokerPosition.side} ${existingBrokerPosition.qty}; skipping entry`,
      );
      return;
    }

    const side = direction === "long" ? "buy" : "sell";
    const pending = await this.store.createPendingOrder({
      clientOrderId: randomUUID(),
      brokerOrderId: null,
      symbol: instrument.symbol,
      side,
      purpose: "open",
      qty,
      strategy: instrument.strategy,
      direction,
      atrAtEntry: atr,
      trailAtrMult: trailAtrMult(instrument),
      entryPrice: null,
      entryTime: null,
      exitReason: null,
      entryOrderId: null,
      createdAt: now.toISOString(),
    });

    let order: OrderResult;
    try {
      order = await this.broker.submitMarketOrder(instrument, side, qty, pending.clientOrderId);
    } catch (e) {
      await this.store.deletePendingOrder(pending.id);
      throw e;
    }

    pending.brokerOrderId = order.orderId;
    if (order.filledAvgPrice !== null) {
      await this.finalizePendingOrder(pending, order.filledAvgPrice, order.filledQty ?? qty, now, report);
    } else {
      await this.store.attachBrokerOrderId(pending.id, order.orderId);
      inFlight.add(instrument.symbol);
      report.actions.push(`${instrument.symbol}: ${side} order submitted, awaiting fill confirmation`);
    }
  }

  private async runReset(
    requestedAt: string,
    marketOpen: boolean,
    now: Date,
    report: TickReport,
    inFlight: Set<string>,
  ): Promise<number | null> {
    for (const position of await this.store.getPositions()) {
      if (inFlight.has(position.symbol)) continue;
      const instrument = INSTRUMENTS.find((i) => i.symbol === position.symbol);
      if (!instrument) {
        report.errors.push(`reset ${position.symbol}: not in INSTRUMENTS, cannot close`);
        continue;
      }
      // Same rule as stops: equity orders wait for the regular session.
      if (instrument.assetClass === "equity" && !marketOpen) continue;
      try {
        await this.closePosition(instrument, position, "reset", now, report, inFlight);
      } catch (e) {
        report.errors.push(`reset ${position.symbol}: ${message(e)}`);
      }
    }

    // Only flat when the DB, in-flight orders and Alpaca itself all agree.
    const [positions, pending, brokerPositions] = await Promise.all([
      this.store.getPositions(),
      this.store.getPendingOrders(),
      this.broker.getOpenPositions(),
    ]);
    if (positions.length || pending.length || brokerPositions.length) {
      report.actions.push(
        `reset: waiting to be flat (${positions.length} DB positions, ${pending.length} pending orders, ` +
          `${brokerPositions.length} Alpaca positions)`,
      );
      // Alpaca positions the bot has no record of (e.g. not adoptable) never
      // close on their own; surface them so the stuck reset is visible.
      const known = new Set([...positions, ...pending].map((p) => normalizeSymbol(p.symbol)));
      const orphans = brokerPositions.filter((bp) => !known.has(normalizeSymbol(bp.symbol)));
      if (orphans.length) {
        report.errors.push(
          `reset blocked: Alpaca holds ${orphans.map((bp) => bp.symbol).join(", ")} with no bot record; ` +
            `new entries stay paused (DELETE /api/admin/reset cancels)`,
        );
      }
      return null;
    }
    // Re-read: closes filled this tick changed equity since the tick started.
    const { equity } = await this.broker.getAccount();
    if (!(await this.store.completeReset(requestedAt, now.toISOString(), equity))) {
      report.actions.push("reset: request was cancelled or replaced during this tick; no baseline recorded");
      return null;
    }
    report.actions.push(`reset: flat, baseline equity ${equity.toFixed(2)}`);
    return equity;
  }

  private async closePosition(
    instrument: InstrumentConfig,
    position: Position,
    reason: TradeRecord["exitReason"],
    now: Date,
    report: TickReport,
    inFlight: Set<string>,
  ): Promise<void> {
    // Confirm with the broker what's actually held before submitting a
    // close — this is what a stale/rounded DB quantity would otherwise
    // trip over (a close sized to the DB's qty can be rejected for
    // insufficient balance if the real fill was fractionally smaller).
    const brokerPosition = await this.broker.getOpenPosition(instrument.symbol);
    if (!brokerPosition) {
      report.errors.push(
        `${instrument.symbol}: RECONCILE mismatch — bot has an open ${position.direction} ${position.qty} ` +
          `but Alpaca shows no position; dropping the stale record`,
      );
      await this.store.deletePosition(instrument.symbol);
      return;
    }
    if (brokerPosition.side !== position.direction) {
      report.errors.push(
        `${instrument.symbol}: RECONCILE mismatch — bot has ${position.direction} but Alpaca shows ` +
          `${brokerPosition.side}; skipping close for manual review`,
      );
      return;
    }
    const closeQty = brokerPosition.qty;
    if (qtyMismatch(brokerPosition.qty, position.qty)) {
      report.actions.push(
        `${instrument.symbol}: qty mismatch — bot recorded ${position.qty}, Alpaca shows ${brokerPosition.qty}; ` +
          `closing the broker's actual quantity`,
      );
    }

    const side = directionToCloseSide(position.direction);
    const pending = await this.store.createPendingOrder({
      clientOrderId: randomUUID(),
      brokerOrderId: null,
      symbol: instrument.symbol,
      side,
      purpose: "close",
      qty: closeQty,
      strategy: position.strategy,
      direction: position.direction,
      atrAtEntry: null,
      trailAtrMult: null,
      entryPrice: position.entryPrice,
      entryTime: position.entryTime,
      exitReason: reason,
      entryOrderId: position.entryOrderId,
      createdAt: now.toISOString(),
    });

    let order: OrderResult;
    try {
      order = await this.broker.submitMarketOrder(instrument, side, closeQty, pending.clientOrderId);
    } catch (e) {
      await this.store.deletePendingOrder(pending.id);
      throw e;
    }

    pending.brokerOrderId = order.orderId;
    if (order.filledAvgPrice !== null) {
      await this.finalizePendingOrder(pending, order.filledAvgPrice, order.filledQty ?? closeQty, now, report);
    } else {
      await this.store.attachBrokerOrderId(pending.id, order.orderId);
      inFlight.add(instrument.symbol);
      report.actions.push(`${instrument.symbol}: ${side} order submitted to close position, awaiting fill confirmation`);
    }
  }
}

const FINAL_STATUSES = ["filled", "canceled", "expired", "rejected"];

function message(e: unknown): string {
  return errorText(e);
}

/** True when two quantities differ by more than a small rounding tolerance. */
function qtyMismatch(a: number, b: number): boolean {
  return Math.abs(a - b) > Math.max(1e-6, Math.abs(a) * 0.001);
}
