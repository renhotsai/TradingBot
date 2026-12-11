"use client";

import { useEffect, useState } from "react";
import type { TradesPage } from "@/lib/types";
import StrategyStats from "./StrategyStats";
import TradesTable from "./TradesTable";

const REFRESH_MS = 15_000;

type Scope = "since" | "all";

export default function TradesPanel({
  hasBaseline,
  baselineTime,
}: {
  hasBaseline: boolean;
  baselineTime: string | null;
}) {
  const [scope, setScope] = useState<Scope>("since");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<TradesPage | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(`/api/trades?page=${page}&scope=${scope}`, { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as TradesPage;
        if (alive) {
          // Data shrank under us (e.g. new baseline): jump to the last real page.
          if (json.page > 1 && json.trades.length === 0) {
            setPage(Math.max(1, Math.ceil(json.total / json.pageSize)));
            return;
          }
          setData(json);
          setError(null);
        }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
    };
    load();
    const id = setInterval(load, REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [page, scope]);

  if (!data) {
    return (
      <p className="text-sm" style={{ color: "var(--text-muted)" }}>
        {error ? `Failed to load trades: ${error}` : "Loading trades…"}
      </p>
    );
  }

  const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
  const pick = (s: Scope) => {
    setScope(s);
    setPage(1);
  };
  const btn = "rounded border px-2 py-0.5 text-xs disabled:opacity-40";

  return (
    <>
      <StrategyStats stats={data.stats} />
      <TradesTable
        trades={data.trades}
        baselineTime={baselineTime}
        footer={
          <div
            className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs"
            style={{ color: "var(--text-secondary)" }}
          >
            <div className="flex gap-2">
              {hasBaseline && (
                <button className={btn} disabled={scope === "since"} onClick={() => pick("since")}>
                  Since restart
                </button>
              )}
              <button className={btn} disabled={scope === "all" || !hasBaseline} onClick={() => pick("all")}>
                All
              </button>
            </div>
            <div className="flex items-center gap-2">
              <button className={btn} disabled={page <= 1} onClick={() => setPage(page - 1)}>
                Prev
              </button>
              <span className="tabular">
                Page {data.page} of {pages} · {data.total} trades
              </span>
              <button className={btn} disabled={page >= pages} onClick={() => setPage(page + 1)}>
                Next
              </button>
            </div>
          </div>
        }
      />
    </>
  );
}
