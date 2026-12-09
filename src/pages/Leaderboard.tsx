import { useEffect, useMemo, useState } from "react";
import DeskNav from "@/components/DeskNav";
import CalibrationPanel from "@/components/CalibrationPanel";
import StakingPlanPanel from "@/components/StakingPlanPanel";
import SegmentBreakdown from "@/components/SegmentBreakdown";
import SignificancePanel from "@/components/SignificancePanel";
import MarketBlendPanel from "@/components/MarketBlendPanel";
import EdgeDecayPanel from "@/components/EdgeDecayPanel";
import { useDocumentMeta } from "@/lib/useDocumentMeta";
import { routeMeta } from "@/lib/routeSeo";
import { Link } from "react-router-dom";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { analyzeGame, formatEdge, formatOdds, americanToDecimal, type Sport } from "@/lib/predictions";
import { createExecutionBoardEntry, type ExecutionBoardEntry } from "@/lib/executionBoard";
import { fetchLiveGamesForSports, type LiveMarketGame } from "@/lib/liveSports";
import {
  listExecutionLedgerArchive,
  listExecutionLedgerEntries,
  syncExecutionLedgerEntries,
  upsertExecutionLedgerEntries,
  type HistoricalExecutionLedgerEntry,
} from "@/lib/executionLedgerStore";
import { getAccessChangeEventName, getAccessState, hasFeatureAccess, redirectToCheckout } from "@/lib/stripe";
import {
  Activity,
  AlertCircle,
  ChevronLeft,
  Clock3,
  Crown,
  Database,
  Download,
  RefreshCw,
  ShieldCheck,
  Target,
  Trophy,
} from "lucide-react";
import { downloadCsv, ledgerRowsFromEntries, toCsv } from "@/lib/exportDesk";
import { useToast } from "@/components/ui/use-toast";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as ChartTooltip,
  XAxis,
  YAxis,
} from "recharts";

const SPORTS: Array<Sport> = ["nba", "nfl", "mlb"];
const BANKROLL = 1000;
const MIN_EDGE = 3;
const KELLY_FRACTION = 0.25;

type SportFilter = "ALL" | "NBA" | "NFL" | "MLB";

const monthLabel = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "long", timeZone: "UTC" });

function gameMonth(entry: HistoricalExecutionLedgerEntry): string {
  const start = Date.parse(entry.commenceTime);
  return Number.isFinite(start) ? new Date(start).toISOString().slice(0, 7) : "";
}

function getOutcomeClasses(outcome: ExecutionBoardEntry["ledgerOutcome"]) {
  switch (outcome) {
    case "won":
      return "border-emerald-400/30 bg-emerald-400/10 text-emerald-300";
    case "lost":
      return "border-red-400/30 bg-red-400/10 text-red-300";
    case "push":
      return "border-zinc-500/30 bg-zinc-500/10 text-zinc-300";
    default:
      return "border-sky-400/30 bg-sky-400/10 text-sky-300";
  }
}

function formatClv(value?: number) {
  if (value === undefined) return "Pending";
  return `${value > 0 ? "+" : ""}${value.toFixed(2)} pts`;
}

function formatStake(value: number) {
  return `$${value.toFixed(0)}`;
}

function formatSeenAt(value: string) {
  return new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function formatMarketAudit(game: LiveMarketGame) {
  const audit = game.marketAudit;
  if (!audit) return game.bookmaker ?? "Market feed";
  if (audit.source === "odds-api") {
    const age = audit.cacheAgeSeconds !== undefined ? ` · ${Math.round(audit.cacheAgeSeconds / 60)}m cache` : "";
    return `${audit.stale ? "Stale" : "Confirmed"} · ${audit.bookmaker ?? game.bookmaker ?? "Odds API"}${age}`;
  }
  if (audit.source === "espn-fallback") {
    return `vs ESPN PickCenter · ${audit.bookmaker ?? game.bookmaker ?? "public line"}`;
  }
  return "No verified line";
}

function HistoryTable({ rows }: { rows: HistoricalExecutionLedgerEntry[] }) {
  return (
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Settled ledger history">
      <table className="min-w-full text-sm">
        <thead>
          <tr className="border-b border-white/10 bg-black/20 text-left text-[11px] uppercase tracking-[0.24em] text-zinc-500">
            <th className="px-4 py-4">Seen</th>
            <th className="px-4 py-4">Game</th>
            <th className="px-4 py-4">Side</th>
            <th className="px-4 py-4">Entry</th>
            <th className="px-4 py-4">Exec</th>
            <th className="px-4 py-4">Outcome</th>
            <th className="px-4 py-4">Snapshots</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((entry) => (
            <tr key={`${entry.id}-${entry.lastSeenAt}`} className="border-b border-white/8 align-top transition-colors hover:bg-white/[0.03]">
              <td className="px-4 py-4 text-zinc-400">{formatSeenAt(entry.lastSeenAt)}</td>
              <td className="px-4 py-4">
                <div className="font-semibold text-white">{entry.eventLabel}</div>
                <div className="mt-1 text-xs text-zinc-500">{entry.sportLabel} · {entry.bookmaker ?? "Market feed"}</div>
              </td>
              <td className="px-4 py-4">
                <div className="font-semibold text-brand-300">{entry.recommendedSide}</div>
                <div className="mt-1 text-xs text-zinc-500">{entry.executionWindow}</div>
              </td>
              <td className="px-4 py-4 font-mono text-white">{formatOdds(entry.entryOdds)}</td>
              <td className="px-4 py-4 font-semibold text-brand-300">{formatEdge(entry.executionAdjustedEdge)}</td>
              <td className="px-4 py-4">
                <Badge variant="outline" className={getOutcomeClasses(entry.ledgerOutcome)}>
                  {entry.ledgerOutcome}
                </Badge>
              </td>
              <td className="px-4 py-4 text-zinc-400">{entry.snapshotCount}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function Leaderboard() {
  useDocumentMeta(routeMeta("/leaderboard"));

  const [access, setAccess] = useState(getAccessState());
  const [games, setGames] = useState<LiveMarketGame[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [sportFilter, setSportFilter] = useState<SportFilter>("ALL");
  const [monthFilter, setMonthFilter] = useState("");
  const [historicalEntries, setHistoricalEntries] = useState<HistoricalExecutionLedgerEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const { toast } = useToast();

  useEffect(() => {
    const sync = () => setAccess(getAccessState());
    sync();
    window.addEventListener(getAccessChangeEventName(), sync);
    return () => window.removeEventListener(getAccessChangeEventName(), sync);
  }, []);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const slate = await fetchLiveGamesForSports(SPORTS);
        if (cancelled) return;
        setGames(slate);
        setUpdatedAt(new Date());
        setHasError(false);
      } catch {
        if (cancelled) return;
        setHasError(true);
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    };

    void load();
    const intervalId = window.setInterval(load, 60_000);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    const loadHistory = async () => {
      try {
        const rows = await listExecutionLedgerArchive(250, { full: hasFeatureAccess("historical_ledger", access) });
        if (!cancelled) {
          setHistoricalEntries(rows);
        }
      } finally {
        if (!cancelled) {
          setHistoryLoading(false);
        }
      }
    };

    void loadHistory();
    return () => {
      cancelled = true;
    };
  }, [access]);

  const entries = useMemo(() => {
    return games
      .filter((game) => game.odds)
      .map((game) => {
        const prediction = analyzeGame(
          game.homeTeam,
          game.awayTeam,
          game.sport,
          BANKROLL,
          MIN_EDGE,
          KELLY_FRACTION,
          {
            id: game.id,
            bookmaker: game.bookmaker,
            commenceTime: game.date,
            homeOdds: game.odds!.homeMoneyline,
            awayOdds: game.odds!.awayMoneyline,
            homeOpenOdds: game.odds!.homeMoneylineOpen,
            awayOpenOdds: game.odds!.awayMoneylineOpen,
            isLive: game.status.state === "in",
          },
        );

        return createExecutionBoardEntry(game, prediction);
      })
      .filter((entry): entry is ExecutionBoardEntry => Boolean(entry))
      .sort((a, b) => b.score - a.score);
  }, [games]);

  useEffect(() => {
    let cancelled = false;

    const persist = async () => {
      if (entries.length === 0) return;
      await upsertExecutionLedgerEntries(entries, access.tier);
      try {
        const remoteRows = await syncExecutionLedgerEntries(entries, access.tier, {
          full: hasFeatureAccess("historical_ledger", access),
        });
        if (!cancelled && remoteRows.length > 0) {
          setHistoricalEntries(remoteRows);
          return;
        }
      } catch {
        // Shared storage is optional in local and unconfigured preview environments.
      }

      const rows = await listExecutionLedgerEntries(250);
      if (!cancelled) {
        setHistoricalEntries(rows);
      }
    };

    void persist();
    return () => {
      cancelled = true;
    };
  }, [access, entries]);

  const filteredEntries = useMemo(() => {
    if (sportFilter === "ALL") return entries;
    return entries.filter((entry) => entry.sportLabel === sportFilter);
  }, [entries, sportFilter]);

  const months = useMemo(
    () => [...new Set(historicalEntries.map(gameMonth).filter(Boolean))].sort().reverse(),
    [historicalEntries],
  );
  const activeMonth = months.includes(monthFilter) ? monthFilter : "";
  const sportHistory = useMemo(() => {
    return sportFilter === "ALL"
      ? historicalEntries
      : historicalEntries.filter((entry) => entry.sportLabel === sportFilter);
  }, [historicalEntries, sportFilter]);
  const analyticsRows = useMemo(
    () => activeMonth ? sportHistory.filter((entry) => gameMonth(entry) === activeMonth) : sportHistory,
    [sportHistory, activeMonth],
  );

  const hasHistoricalLedger = hasFeatureAccess("historical_ledger", access);
  const historicalPreview = useMemo(() => {
    if (hasHistoricalLedger) return analyticsRows.slice(0, 40);
    // Narrow the existing five-row preview without revealing additional tickets.
    const preview = sportHistory.slice(0, 5);
    return activeMonth ? preview.filter((entry) => gameMonth(entry) === activeMonth) : preview;
  }, [hasHistoricalLedger, analyticsRows, sportHistory, activeMonth]);

  const stats = useMemo(() => {
    const settled = filteredEntries.filter((entry) => entry.ledgerOutcome !== "pending");
    const clvEntries = filteredEntries.filter((entry) => entry.closeLineValue !== undefined);
    const avgExecEdge = filteredEntries.length
      ? filteredEntries.reduce((sum, entry) => sum + entry.executionAdjustedEdge, 0) / filteredEntries.length
      : 0;
    const avgScore = filteredEntries.length
      ? filteredEntries.reduce((sum, entry) => sum + entry.score, 0) / filteredEntries.length
      : 0;
    const avgClv = clvEntries.length
      ? clvEntries.reduce((sum, entry) => sum + (entry.closeLineValue ?? 0), 0) / clvEntries.length
      : undefined;
    const beatClose = clvEntries.filter((entry) => (entry.closeLineValue ?? 0) > 0).length;
    const clvHitRate = clvEntries.length ? (beatClose / clvEntries.length) * 100 : undefined;
    const totalSuggestedStake = filteredEntries.reduce((sum, entry) => sum + entry.suggestedStake, 0);
    const wins = settled.filter((entry) => entry.ledgerOutcome === "won").length;

    return {
      tracked: filteredEntries.length,
      settled: settled.length,
      wins,
      avgExecEdge,
      avgScore,
      avgClv,
      clvHitRate,
      clvSample: clvEntries.length,
      totalSuggestedStake,
    };
  }, [filteredEntries]);

  const historicalStats = useMemo(() => {
    const settled = analyticsRows.filter((entry) => entry.ledgerOutcome !== "pending");
    const wins = settled.filter((entry) => entry.ledgerOutcome === "won").length;
    return {
      rows: analyticsRows.length,
      settled: settled.length,
      wins,
    };
  }, [analyticsRows]);

  const chartData = useMemo(() => {
    // Sort oldest first to compute cumulative profit timeline correctly
    const sorted = analyticsRows.filter((entry) => entry.ledgerOutcome !== "pending")
      .sort((a, b) => new Date(a.lastSeenAt).getTime() - new Date(b.lastSeenAt).getTime());

    const result = [];
    let runningTotal = 0;

    for (let i = 0; i < sorted.length; i++) {
      const entry = sorted[i];
      let profit = 0;
      if (entry.ledgerOutcome === "won") {
        profit = entry.suggestedStake * (americanToDecimal(entry.entryOdds) - 1);
      } else if (entry.ledgerOutcome === "lost") {
        profit = -entry.suggestedStake;
      }
      runningTotal += profit;
      result.push({
        index: i + 1,
        date: new Date(entry.lastSeenAt).toLocaleDateString([], { month: "short", day: "numeric" }),
        game: entry.eventLabel,
        side: entry.recommendedSide,
        odds: entry.entryOdds,
        profit: Number(profit.toFixed(2)),
        cumulative: Number(runningTotal.toFixed(2)),
      });
    }

    return result;
  }, [analyticsRows]);

  return (
    <div className="min-h-screen bg-[radial-gradient(circle_at_top,_rgba(56,189,248,0.14),_transparent_30%),linear-gradient(180deg,#030611,#070d1a_45%,#030611)] text-white">
      <div className="mx-auto max-w-7xl px-4 py-4 sm:px-6">
        <div className="flex items-center justify-between border-b border-white/10 pb-4">
          <Button variant="ghost" size="sm" className="text-zinc-400 hover:text-white" asChild>
            <Link to="/">
              <ChevronLeft className="mr-1 h-4 w-4" />
              Back
            </Link>
          </Button>
          <DeskNav current="/leaderboard" />
          <Button
            size="sm"
            variant="outline"
            className="border-white/10 text-zinc-300 hover:bg-white/[0.06]"
            onClick={() => {
              const canExportHistory = hasFeatureAccess("exports", access);
              const merged = canExportHistory
                ? [...filteredEntries, ...historicalPreview]
                : filteredEntries;
              const byId = new Map(merged.map((row) => [row.id, row]));
              const rows = Array.from(byId.values());
              const csv = toCsv(ledgerRowsFromEntries(rows));
              if (!csv) {
                toast({
                  title: "Nothing to export",
                  description: "No ledger rows on the current filter.",
                  variant: "destructive",
                });
                return;
              }
              downloadCsv(`ai-advantage-ledger-${new Date().toISOString().slice(0, 10)}.csv`, csv);
              toast({
                title: "Ledger exported",
                description: canExportHistory
                  ? `${rows.length} rows (current + history). Reference: ESPN PickCenter.`
                  : `${rows.length} current-board rows. Pro unlocks historical export.`,
              });
            }}
          >
            <Download className="mr-1.5 h-3.5 w-3.5" />
            CSV
          </Button>
        </div>

        <div className="grid gap-8 py-8 lg:grid-cols-[1.15fr_0.85fr] lg:items-end">
          <div>
            <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
              <span className="inline-flex items-center gap-2 rounded-full border border-brand-400/20 bg-brand-400/10 px-3 py-1 text-brand-300">
                <ShieldCheck className="h-3.5 w-3.5" />
                Execution Board ledger
              </span>
              {updatedAt ? (
                <span className="inline-flex items-center gap-2 rounded-full border border-white/10 px-3 py-1">
                  <RefreshCw className="h-3.5 w-3.5" />
                  Updated {updatedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                </span>
              ) : null}
              <span className="inline-flex items-center gap-2 rounded-full border border-white/10 px-3 py-1">
                <Clock3 className="h-3.5 w-3.5" />
                Current board plus browser-side historical archive
              </span>
            </div>

            <h1 className="max-w-4xl text-4xl font-black tracking-tight sm:text-5xl">
              The fake leaderboard is gone. This is the real execution ledger.
            </h1>
            <p className="mt-4 max-w-3xl text-base leading-7 text-zinc-400 sm:text-lg">
              Every row here cleared the execution-adjusted threshold, carries a real market price, and now gets persisted in a local browser database so the desk remembers what it saw.
            </p>
          </div>

          <div className="rounded-[28px] border border-white/10 bg-white/[0.03] p-5 shadow-[0_24px_80px_rgba(0,0,0,0.28)]">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Target className="h-4 w-4 text-yellow-300" />
              Board scoring logic
            </div>
            <p className="mt-3 text-sm leading-6 text-zinc-400">
              Score ranks opportunities by execution-adjusted edge first, then confidence, Kelly stake, market movement, timing, and close-line proof.
            </p>
            <div className="mt-4 rounded-2xl border border-white/8 bg-black/20 p-4 font-mono text-xs text-zinc-300">
              score = exec edge x 4.8 + raw edge x 1.7 + confidence + Kelly + timing + market move + CLV - penalties
            </div>
            <p className="mt-3 text-xs leading-5 text-zinc-500">
              Positive CLV means the tracked number beat the close. No invented lifetime units. No anonymous avatars pretending to print money.
            </p>
          </div>
        </div>

        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-[24px] border border-white/10 bg-white/[0.03] p-5 transition-all duration-300 hover:-translate-y-1 hover:border-white/20 hover:bg-white/[0.05] hover:shadow-lg">
            <div className="text-xs uppercase tracking-[0.24em] text-zinc-500">Tracked entries</div>
            <div className="mt-2 text-3xl font-black text-white">{stats.tracked}</div>
            <div className="mt-1 text-sm text-zinc-400">Current board rows with real prices and model support.</div>
          </div>
          <div className="rounded-[24px] border border-white/10 bg-white/[0.03] p-5 transition-all duration-300 hover:-translate-y-1 hover:border-white/20 hover:bg-white/[0.05] hover:shadow-lg">
            <div className="text-xs uppercase tracking-[0.24em] text-zinc-500">Average exec edge</div>
            <div className="mt-2 text-3xl font-black text-brand-300">{formatEdge(stats.avgExecEdge)}</div>
            <div className="mt-1 text-sm text-zinc-400">Adjusted for timing, price movement, and execution quality.</div>
          </div>
          <div className="rounded-[24px] border border-white/10 bg-white/[0.03] p-5 transition-all duration-300 hover:-translate-y-1 hover:border-white/20 hover:bg-white/[0.05] hover:shadow-lg">
            <div className="text-xs uppercase tracking-[0.24em] text-zinc-500">Average board score</div>
            <div className="mt-2 text-3xl font-black text-yellow-300">{stats.avgScore.toFixed(1)}</div>
            <div className="mt-1 text-sm text-zinc-400">A higher score means stronger execution context, not louder marketing.</div>
          </div>
          <div className="rounded-[24px] border border-white/10 bg-white/[0.03] p-5 transition-all duration-300 hover:-translate-y-1 hover:border-white/20 hover:bg-white/[0.05] hover:shadow-lg">
            <div className="text-xs uppercase tracking-[0.24em] text-zinc-500">Beat-close rate</div>
            <div className="mt-2 text-3xl font-black text-emerald-300">
              {stats.clvHitRate !== undefined ? `${stats.clvHitRate.toFixed(0)}%` : "Pending"}
            </div>
            <div className="mt-1 text-sm text-zinc-400">
              Avg CLV {stats.avgClv !== undefined ? formatClv(stats.avgClv) : "—"}. Sample {stats.clvSample}. Wins {stats.wins}/{stats.settled}.
            </div>
          </div>
        </div>

        <div className="mt-8">
          {months.length > 0 && (
            <label className="mb-4 flex flex-wrap items-center gap-3 text-sm font-semibold text-zinc-300">
              Archive game month (UTC)
              <select
                className="rounded-md border border-white/15 bg-slate-950 px-3 py-2 text-white"
                value={activeMonth}
                onChange={(event) => setMonthFilter(event.target.value)}
              >
                <option value="">All months</option>
                {months.map((month) => (
                  <option key={month} value={month}>{monthLabel.format(new Date(`${month}-01T00:00:00Z`))}</option>
                ))}
              </select>
            </label>
          )}
          <CalibrationPanel entries={analyticsRows} />
        </div>

        <div className="mt-8">
          <SignificancePanel entries={analyticsRows} />
        </div>

        <div className="mt-8">
          <EdgeDecayPanel entries={analyticsRows} />
        </div>

        <div className="mt-8">
          <MarketBlendPanel entries={analyticsRows} />
        </div>

        {/*
          grid-cols-1 is load-bearing, not decoration. Without an explicit base
          track this is a single `auto` column, and an auto track floors at its
          item's min-content width. StakingPlanPanel's table wrapper scrolls
          itself, but the automatic-minimum-size rule applies to the grid item
          (this card, overflow:visible), not to the wrapper inside it — so the
          table's 441px min-content inflated the track to 491px inside a 358px
          container and the whole page scrolled sideways on a phone. Tailwind's
          grid-cols-1 is repeat(1, minmax(0, 1fr)), whose 0 floor lets the card
          shrink and hands the overflow back to the wrapper that handles it.
        */}
        <div className="mt-8 grid grid-cols-1 gap-6 xl:grid-cols-2">
          <StakingPlanPanel entries={analyticsRows} bankroll={BANKROLL} />
          <SegmentBreakdown entries={analyticsRows} />
        </div>

        {chartData.length > 0 ? (
          <div className="mt-8 rounded-[28px] border border-white/10 bg-white/[0.02] p-6 shadow-xl backdrop-blur-md transition-all duration-300 hover:border-white/20">
            <h2 className="text-lg font-bold text-white flex items-center gap-2 mb-4">
              <Activity className="h-5 w-5 text-cyan-400" />
              Cumulative Profit Performance Curve
            </h2>
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                  <defs>
                    <linearGradient id="profitGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#10b981" stopOpacity={0.3}/>
                      <stop offset="95%" stopColor="#10b981" stopOpacity={0}/>
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(255, 255, 255, 0.05)" />
                  <XAxis dataKey="date" stroke="#64748b" fontSize={11} tickLine={false} />
                  <YAxis stroke="#64748b" fontSize={11} tickLine={false} tickFormatter={(v) => `$${v}`} />
                  <ChartTooltip
                    content={({ active, payload }) => {
                      if (!active || !payload || !payload.length) return null;
                      const data = payload[0].payload;
                      return (
                        <div className="rounded-xl border border-white/10 bg-slate-950/90 p-3 shadow-2xl backdrop-blur-md text-xs space-y-1 text-slate-200">
                          <p className="font-semibold text-white">{data.game}</p>
                          <p className="text-zinc-400">Recommendation: <span className="text-cyan-300 font-semibold">{data.side}</span> ({formatOdds(data.odds)})</p>
                          <p className="text-zinc-400">Bet Profit: <span className={data.profit >= 0 ? "text-emerald-400 font-bold" : "text-red-400 font-bold"}>
                            {data.profit >= 0 ? `+$${data.profit.toFixed(2)}` : `-$${Math.abs(data.profit).toFixed(2)}`}
                          </span></p>
                          <p className="text-zinc-300 font-medium border-t border-white/10 pt-1 mt-1">Cumulative Balance: <span className="text-white font-bold">${data.cumulative.toFixed(2)}</span></p>
                        </div>
                      );
                    }}
                  />
                  <Area type="monotone" dataKey="cumulative" stroke="#10b981" strokeWidth={2} fillOpacity={1} fill="url(#profitGrad)" />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </div>
        ) : null}

        <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-2">
            {(["ALL", "NBA", "NFL", "MLB"] as SportFilter[]).map((sport) => (
              <Button
                key={sport}
                size="sm"
                variant={sportFilter === sport ? "default" : "outline"}
                className={sportFilter === sport ? "bg-brand-700 text-white" : "border-white/10 text-zinc-400"}
                onClick={() => setSportFilter(sport)}
              >
                {sport}
              </Button>
            ))}
          </div>
          <div className="rounded-full border border-white/10 px-3 py-1 text-xs text-zinc-500">
            Ledger only lists entries that clear the current execution threshold.
          </div>
        </div>

        <div className="mt-6 overflow-hidden rounded-[28px] border border-white/10 bg-[linear-gradient(180deg,rgba(255,255,255,0.03),rgba(255,255,255,0.01))]">
          {isLoading ? (
            <div className="flex min-h-[18rem] items-center justify-center text-sm text-zinc-400">
              <RefreshCw className="mr-2 h-4 w-4 animate-spin" />
              Loading live execution ledger...
            </div>
          ) : hasError ? (
            <div className="flex min-h-[18rem] flex-col items-center justify-center gap-3 px-6 text-center">
              <AlertCircle className="h-8 w-8 text-red-300" />
              <p className="max-w-lg text-sm leading-6 text-zinc-400">
                The live market feed is unavailable right now, so the ledger is staying honest and showing nothing instead of inventing a board.
              </p>
            </div>
          ) : filteredEntries.length === 0 ? (
            <div className="flex min-h-[18rem] flex-col items-center justify-center gap-3 px-6 text-center">
              <Activity className="h-8 w-8 text-brand-300" />
              <p className="max-w-lg text-sm leading-6 text-zinc-400">
                No games currently clear the execution-adjusted threshold for this filter. That is a pass signal, not a content problem.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Ledger results by month">
              <table className="min-w-full text-sm">
                <thead>
                  <tr className="border-b border-white/10 bg-black/20 text-left text-[11px] uppercase tracking-[0.24em] text-zinc-500">
                    <th className="px-4 py-4">Game</th>
                    <th className="px-4 py-4">Side</th>
                    <th className="px-4 py-4">Entry</th>
                    <th className="px-4 py-4">Model</th>
                    <th className="px-4 py-4">Raw</th>
                    <th className="px-4 py-4">Exec</th>
                    <th className="px-4 py-4">Score</th>
                    <th className="px-4 py-4">Window</th>
                    <th className="px-4 py-4">Proof</th>
                    <th className="px-4 py-4">Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredEntries.map((entry) => (
                    <tr key={entry.id} className="border-b border-white/8 align-top transition-colors hover:bg-white/[0.03]">
                      <td className="px-4 py-4">
                        <div className="font-semibold text-white">{entry.eventLabel}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                          <span>{entry.displayTime}</span>
                          <span>·</span>
                          <span>{entry.sportLabel}</span>
                          {entry.bookmaker ? (
                            <>
                              <span>·</span>
                              <span>{entry.bookmaker}</span>
                            </>
                          ) : null}
                          {games.find((game) => game.id === entry.gameId) ? (
                            <>
                              <span>·</span>
                              <span>{formatMarketAudit(games.find((game) => game.id === entry.gameId)!)}</span>
                            </>
                          ) : null}
                        </div>
                      </td>
                      <td className="px-4 py-4">
                        <div className="font-semibold text-brand-300">{entry.recommendedSide}</div>
                        <div className="mt-1 text-xs text-zinc-500">{entry.sideLocation} side vs {entry.opposingSide}</div>
                      </td>
                      <td className="px-4 py-4 font-mono text-sm text-white">
                        <div>{formatOdds(entry.entryOdds)}</div>
                        <div className="mt-1 text-xs text-zinc-500">Open {entry.openOdds !== undefined ? formatOdds(entry.openOdds) : "Pending"}</div>
                        <div className="text-xs text-zinc-500">Close {entry.closeOdds !== undefined ? formatOdds(entry.closeOdds) : "Pending"}</div>
                      </td>
                      <td className="px-4 py-4">
                        <div className="font-mono text-white">{(entry.modelProb * 100).toFixed(1)}%</div>
                        <div className="mt-1 text-xs text-zinc-500">Implied {(entry.impliedProb * 100).toFixed(1)}%</div>
                      </td>
                      <td className="px-4 py-4 font-semibold text-emerald-300">{formatEdge(entry.rawEdge)}</td>
                      <td className="px-4 py-4">
                        <div className="font-semibold text-brand-300">{formatEdge(entry.executionAdjustedEdge)}</div>
                        <div className="mt-1 text-xs text-zinc-500">Stake {formatStake(entry.suggestedStake)}</div>
                      </td>
                      <td className="px-4 py-4">
                        <div className="font-mono text-yellow-300">{entry.score.toFixed(1)}</div>
                        <div className="mt-1 text-xs text-zinc-500">Kelly {(entry.kellyPct * 100).toFixed(1)}%</div>
                      </td>
                      <td className="px-4 py-4 text-zinc-300">{entry.executionWindow}</td>
                      <td className="px-4 py-4">
                        <div className={`font-mono ${entry.closeLineValue !== undefined && entry.closeLineValue > 0 ? "text-emerald-300" : "text-zinc-300"}`}>
                          {formatClv(entry.closeLineValue)}
                        </div>
                        <div className="mt-1 text-xs text-zinc-500">Open move {entry.openToCurrentDelta > 0 ? "+" : ""}{entry.openToCurrentDelta.toFixed(3)}</div>
                      </td>
                      <td className="px-4 py-4">
                        <Badge variant="outline" className={getOutcomeClasses(entry.ledgerOutcome)}>
                          {entry.ledgerOutcome}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="mt-8 rounded-[28px] border border-white/10 bg-white/[0.03] p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <Database className="h-4 w-4 text-brand-300" />
                Historical archive
              </div>
              <p className="mt-2 max-w-2xl text-sm leading-6 text-zinc-400">
                This archive now persists locally in the browser and syncs to the shared proof store when the hosted ledger is configured, so the terminal can remember tracked rows instead of rebuilding everything from only the current slate.
              </p>
            </div>
            <div className="rounded-2xl border border-white/10 bg-black/20 px-4 py-3 text-sm text-zinc-400">
              {historicalStats.rows} stored {historicalStats.rows === 1 ? "row" : "rows"} · {historicalStats.settled} settled · {historicalStats.wins} {historicalStats.wins === 1 ? "win" : "wins"}
            </div>
          </div>

          <div className="mt-5">
            {historyLoading ? (
              <div className="rounded-2xl border border-white/8 bg-black/20 p-6 text-sm text-zinc-400">Loading historical archive...</div>
            ) : historicalEntries.length === 0 ? (
              <div className="rounded-2xl border border-white/8 bg-black/20 p-6 text-sm text-zinc-400">No archived rows yet. Once the live board tracks entries, they will start accumulating here.</div>
            ) : analyticsRows.length === 0 ? (
              <p className="rounded-2xl border border-white/8 bg-black/20 p-6 text-sm text-zinc-400">No archived games match these filters.</p>
            ) : hasHistoricalLedger ? (
              <HistoryTable rows={historicalPreview} />
            ) : (
              <div className="relative overflow-hidden rounded-2xl border border-white/8 bg-black/20">
                <div className="pointer-events-none absolute inset-0 z-10 bg-gradient-to-t from-[#030611] via-[#030611]/75 to-transparent" />
                <div className="px-1 py-1 opacity-70 blur-[1px]">
                  <HistoryTable rows={historicalPreview} />
                </div>
                <div className="absolute inset-x-0 bottom-0 z-20 flex flex-col items-center gap-3 px-6 pb-6 text-center">
                  <div className="rounded-full border border-yellow-400/30 bg-yellow-400/10 px-3 py-1 text-xs text-yellow-300">
                    Pro Monthly required
                  </div>
                  <p className="max-w-xl text-sm leading-6 text-zinc-300">
                    The live board stays public, but the historical execution archive, snapshot counts, and full proof trail are part of the monthly terminal.
                  </p>
                  <Button className="bg-brand-700 text-white hover:bg-brand-800" onClick={() => void redirectToCheckout("premium")}>
                    <Crown className="mr-2 h-4 w-4 text-yellow-300" />
                    Unlock historical ledger
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="mt-8 grid gap-4 lg:grid-cols-[1.1fr_0.9fr]">
          <div className="rounded-[24px] border border-white/10 bg-white/[0.03] p-5">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Trophy className="h-4 w-4 text-yellow-300" />
              What counts as proof here
            </div>
            <p className="mt-3 text-sm leading-6 text-zinc-400">
              A ledger row exists only when a live game has a real market price, the model clears the execution threshold, and the entry can be tied to an explicit side, line, and timing window. That is the standard. Everything else stays off the board.
            </p>
          </div>
          <div className="rounded-[24px] border border-white/10 bg-white/[0.03] p-5">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Activity className="h-4 w-4 text-brand-300" />
              Next proof layer
            </div>
            <p className="mt-3 text-sm leading-6 text-zinc-400">
              The next step is pushing this archive from the browser database into a shared hosted store so every device and every subscriber sees the same proof history.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
