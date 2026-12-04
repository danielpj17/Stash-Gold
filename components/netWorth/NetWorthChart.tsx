"use client";

import { useMemo, useState } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  chartPoints,
  monthTicks,
  rangeStart,
  RANGES,
  thinPoints,
  type ChartMode,
  type ChartPoint,
  type RangeKey,
} from "@/lib/netWorth/chart";
import type { NetWorthHistory } from "@/lib/netWorth/history";
import GlassDropdown, { type GlassDropdownOption } from "@/components/GlassDropdown";
import { BUCKET_LABELS, NET_WORTH_BUCKETS, type NetWorthBucket, type NetWorthItem } from "@/lib/netWorth/items";
import { BUCKET_COLORS, fmtWhole, shortDate } from "@/components/netWorth/format";

const ACCENT = "#50C878";

type DrawPoint = ChartPoint & { rec?: number; est?: number };

/**
 * One series split in two so recorded days draw bold and rebuilt ones
 * lighter: a stretch between two recorded days is recorded, any other is an
 * estimate. A point belongs to each kind of stretch it ends.
 */
function splitRecorded(points: ChartPoint[]): DrawPoint[] {
  const n = points.length;
  const recSeg = (i: number) => i >= 0 && i < n - 1 && points[i].recorded && points[i + 1].recorded;
  const estSeg = (i: number) => i >= 0 && i < n - 1 && !(points[i].recorded && points[i + 1].recorded);
  return points.map((p, i) => ({
    ...p,
    rec: n === 1 || recSeg(i - 1) || recSeg(i) ? p.value : undefined,
    est: estSeg(i - 1) || estSeg(i) ? p.value : undefined,
  }));
}

function axisLabel(date: string, spanDays: number): string {
  const d = new Date(`${date}T00:00:00`);
  if (Number.isNaN(d.getTime())) return date;
  if (spanDays <= 62) return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  if (spanDays <= 400) return d.toLocaleDateString("en-US", { month: "short" });
  return d.toLocaleDateString("en-US", { month: "short", year: "2-digit" });
}

const SERIES_LABEL: Record<NetWorthBucket, string> = { ...BUCKET_LABELS, liabilities: "Liabilities (owed)" };

function ChartTooltip({
  active,
  payload,
  mode,
}: {
  active?: boolean;
  payload?: Array<{ payload: DrawPoint }>;
  mode: ChartMode;
}) {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  return (
    <div className="rounded-lg border border-[#474747] bg-[#2F2F2F] px-3 py-2 text-xs text-gray-200 shadow-lg">
      <p className="text-gray-400">{shortDate(p.date, true)}</p>
      {mode === "all" ? (
        NET_WORTH_BUCKETS.filter((b) => p[b] !== undefined).map((b) => (
          <p key={b} className="tabular-nums">
            <span style={{ color: BUCKET_COLORS[b] }}>●</span> {SERIES_LABEL[b]}: {fmtWhole(p[b] as number)}
          </p>
        ))
      ) : (
        <p className="text-sm font-semibold text-white tabular-nums">{fmtWhole(p.value ?? 0)}</p>
      )}
      {!p.recorded && <p className="mt-0.5 text-gray-500">Estimated</p>}
    </div>
  );
}

export default function NetWorthChart({
  history,
  items,
  loading,
  error,
}: {
  history: NetWorthHistory | null;
  /** Today's items, for the picker's names. */
  items: NetWorthItem[];
  loading: boolean;
  error: string | null;
}) {
  const [range, setRange] = useState<RangeKey>("YTD");
  const [mode, setMode] = useState<ChartMode>("netWorth");
  const [excludePhysical, setExcludePhysical] = useState(false);

  // The picker lists what both today and the history know, grouped by bucket.
  const pickable = useMemo(() => {
    const known = new Set(history?.items.map((s) => s.key) ?? []);
    return items.filter((i) => known.has(i.key));
  }, [history, items]);
  // Net Worth, All Accounts, then each group that has something in it —
  // itself selectable (its total) — with its accounts listed under it.
  const options = useMemo<GlassDropdownOption[]>(() => {
    const out: GlassDropdownOption[] = [
      { value: "netWorth", label: "Net Worth" },
      { value: "all", label: "All Accounts" },
    ];
    for (const bucket of NET_WORTH_BUCKETS) {
      const list = pickable.filter((i) => i.bucket === bucket);
      if (list.length === 0) continue;
      out.push({ value: `bucket:${bucket}`, label: BUCKET_LABELS[bucket] });
      for (const i of list) out.push({ value: `item:${i.key}`, label: i.name, indent: true });
    }
    return out;
  }, [pickable]);
  // A choice that's no longer listed (its account went away) falls back to net worth.
  const effectiveMode: ChartMode = options.some((o) => o.value === mode) ? mode : "netWorth";
  const physicalApplies = effectiveMode === "netWorth" || effectiveMode === "all";

  const points = useMemo(() => {
    if (!history) return [] as DrawPoint[];
    const raw = chartPoints(history, effectiveMode, {
      start: rangeStart(range, history.today),
      excludePhysical: physicalApplies && excludePhysical,
    });
    return splitRecorded(thinPoints(raw, 220));
  }, [history, effectiveMode, range, excludePhysical, physicalApplies]);

  const spanDays =
    points.length > 1
      ? Math.round((Date.parse(points[points.length - 1].date) - Date.parse(points[0].date)) / 86_400_000)
      : 0;
  const anyEstimated = points.some((p) => !p.recorded);
  const ticks = monthTicks(points.map((p) => p.date));
  const color = effectiveMode.startsWith("item:")
    ? BUCKET_COLORS[pickable.find((i) => `item:${i.key}` === effectiveMode)?.bucket ?? "cash"]
    : effectiveMode.startsWith("bucket:")
      ? BUCKET_COLORS[effectiveMode.slice("bucket:".length) as NetWorthBucket] ?? ACCENT
      : ACCENT;
  const firstDate = history?.dates[0];
  const rangeStartDate = history ? rangeStart(range, history.today) : null;
  const shortHistory = !!firstDate && !!rangeStartDate && firstDate > rangeStartDate;

  const xAxis = (
    <XAxis
      dataKey="date"
      ticks={ticks}
      tickFormatter={(d: string) => axisLabel(d, spanDays)}
      stroke="#6b7280"
      tick={{ fill: "#9ca3af", fontSize: 11 }}
      tickLine={false}
      axisLine={false}
      minTickGap={28}
      interval="preserveStartEnd"
    />
  );
  const yAxis = (
    <YAxis
      domain={["auto", "auto"]}
      width={58}
      tickFormatter={(v: number) => {
        const a = Math.abs(v);
        const s = a >= 1_000_000 ? `${(a / 1_000_000).toFixed(1)}M` : a >= 1000 ? `${Math.round(a / 1000)}k` : `${Math.round(a)}`;
        return `${v < 0 ? "-" : ""}$${s}`;
      }}
      tick={{ fill: "#9ca3af", fontSize: 11 }}
      tickLine={false}
      axisLine={false}
    />
  );
  const grid = <CartesianGrid stroke="rgba(255,255,255,0.06)" vertical={false} />;
  const tooltip = <Tooltip content={<ChartTooltip mode={effectiveMode} />} cursor={{ stroke: "#6b7280", strokeDasharray: "3 3" }} />;

  return (
    <section className="h-full rounded-xl bg-[#252525] border border-charcoal-dark p-4 sm:p-5 flex flex-col min-h-[340px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-white font-semibold text-lg">Net Worth Over Time</h2>
        <GlassDropdown
          value={effectiveMode}
          onChange={(v) => setMode(v as ChartMode)}
          options={options}
          className="w-52 max-w-full"
          aria-label="What to chart"
        />
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg bg-[#1f1f1f] p-0.5" role="group" aria-label="Range">
          {RANGES.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setRange(r)}
              aria-pressed={range === r}
              className={`px-2.5 py-1 rounded-md text-xs font-medium ${
                range === r ? "bg-[#50C878]/20 text-[#50C878]" : "text-gray-400 hover:text-gray-200"
              }`}
            >
              {r}
            </button>
          ))}
        </div>
        {physicalApplies && (
          <button
            type="button"
            role="switch"
            aria-checked={excludePhysical}
            onClick={() => setExcludePhysical((v) => !v)}
            className="inline-flex items-center gap-2 text-xs text-gray-400 hover:text-gray-200"
          >
            Exclude physical assets
            <span
              className={`relative inline-block h-4 w-7 rounded-full transition-colors ${
                excludePhysical ? "bg-[#50C878]" : "bg-[#3a3a3a]"
              }`}
            >
              <span
                className={`absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all ${excludePhysical ? "left-3.5" : "left-0.5"}`}
              />
            </span>
          </button>
        )}
      </div>

      <div className="mt-3 flex-1 min-h-[230px]">
        {error && !history ? (
          <p className="text-sm text-red-400">{error}</p>
        ) : !history ? (
          <p className="text-sm text-gray-400">{loading ? "Loading history…" : "No history yet."}</p>
        ) : points.length < 2 ? (
          <p className="text-sm text-gray-400">
            Not enough history to draw yet. Stash records your net worth every day from now on.
          </p>
        ) : effectiveMode === "all" ? (
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
              {grid}
              {xAxis}
              {yAxis}
              {tooltip}
              {NET_WORTH_BUCKETS.filter((b) => b !== "physical" || !excludePhysical).map((b) => (
                <Line key={b} type="monotone" dataKey={b} stroke={BUCKET_COLORS[b]} strokeWidth={2} dot={false} isAnimationActive={false} />
              ))}
            </LineChart>
          </ResponsiveContainer>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
              <defs>
                <linearGradient id="nw-fill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={color} stopOpacity={0.35} />
                  <stop offset="100%" stopColor={color} stopOpacity={0.02} />
                </linearGradient>
                <linearGradient id="nw-fill-est" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={color} stopOpacity={0.16} />
                  <stop offset="100%" stopColor={color} stopOpacity={0.01} />
                </linearGradient>
              </defs>
              {grid}
              {xAxis}
              {yAxis}
              {tooltip}
              <Area
                type="monotone"
                dataKey="est"
                stroke={color}
                strokeOpacity={0.55}
                strokeWidth={1.75}
                fill="url(#nw-fill-est)"
                baseValue="dataMin"
                connectNulls={false}
                dot={false}
                activeDot={false}
                isAnimationActive={false}
              />
              <Area
                type="monotone"
                dataKey="rec"
                stroke={color}
                strokeWidth={2.5}
                fill="url(#nw-fill)"
                baseValue="dataMin"
                connectNulls={false}
                dot={false}
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
        )}
      </div>

      {history && points.length >= 2 && (
        <p className="mt-2 text-[11px] text-gray-500">
          {effectiveMode === "all"
            ? anyEstimated
              ? "Days before Stash started recording are estimated."
              : "Recorded daily."
            : anyEstimated
              ? "Lighter: estimated from your statements, bank lines and entries. Bold: recorded daily."
              : "Recorded daily."}
          {shortHistory && firstDate ? ` History starts ${shortDate(firstDate, true)}.` : ""}
        </p>
      )}
    </section>
  );
}
