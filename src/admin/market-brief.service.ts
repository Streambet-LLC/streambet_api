import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AiService } from '../integrations/ai/ai.service';
import { EmailsService } from '../emails/email.service';
import { EmailPayloadDto } from '../emails/dto/email.dto';
import { EmailType } from '../enums/email-type.enum';
import { MarketBrief } from './entities/market-brief.entity';
import {
  HeatDriver,
  HeatScale,
  MarketHeatService,
  SPIKE_LABELS,
  toHeatIndex,
  toHeatIndexDelta,
} from './market-heat.service';
import { BASELINE_MIN_AGE_HOURS, SpikeSignal } from './spike-radar';

/**
 * Market Brief: the analytics Market tab boiled down to what a busy admin
 * needs (Nick, 2026-12-14: "overall market takeaway → category-level
 * intelligence → deeper analysis").
 *
 * - One "today" headline plus a few bullets across all markets.
 * - One card per market: heat, change since yesterday, 7-day direction, a
 *   one-line takeaway, its sub-scores, the sets/characters/cards hot inside
 *   it, and data checks (thin history, stale or suspicious readings).
 * - A daily email to the admins when something notable moved.
 *
 * Everything is computed from the existing heat snapshots; Claude only writes
 * the sentences. When Claude isn't available (no key, no credits, an error)
 * the brief falls back to plain rule-based sentences, so it always renders.
 */

const TZ = 'America/Los_Angeles';
/** Claude writes the sentences; low effort keeps a daily brief to a few cents. */
const BRIEF_MODEL = 'claude-opus-5-5';
/** A market's heat move worth a mention (index points since yesterday). */
const NOTABLE_MOVE = 8;
/** One-day swings this big are often a change in what eBay returned. */
const SUSPECT_SWING_PCT = 25;
/** A rebuilt brief is reused this long before newer snapshots trigger another. */
const MIN_REBUILD_MS = 3 * 3600_000;

export interface BriefChild {
  segment: string;
  label: string;
  scope: string;
  heat: number | null;
  heatChange: number | null;
  flagged: boolean;
  reasons: string[];
}

export interface BriefFlag {
  level: 'warn' | 'info';
  text: string;
}

export interface BriefMarket {
  key: string;
  label: string;
  heat: number | null;
  heatChange: number | null;
  capturedAt: string;
  readings: number;
  trend: {
    direction: 'rising' | 'cooling' | 'flat' | null;
    projectedHeat: number | null;
    confidence: string | null;
  };
  drivers: HeatDriver[];
  stats: {
    totalActive: number | null;
    askChangePct: number | null;
    supplyChangePct: number | null;
    sellThroughPct: number | null;
    medianAskUsd: number | null;
    buzzMentions: number | null;
  };
  hotInside: BriefChild[];
  flags: BriefFlag[];
  takeaway: string;
}

export interface MarketBriefPayload {
  briefDate: string;
  asOf: string | null;
  generatedAt: string;
  source: 'claude' | 'rules';
  /** Why Claude didn't write it, when source is 'rules'. */
  aiNote: string | null;
  headline: string;
  bullets: { text: string; market: string | null }[];
  /** Whole-hobby context from the "All TCG" topic, when tracked. */
  overall: { heat: number | null; heatChange: number | null } | null;
  /** Markets, hottest first ("All TCG" excluded). */
  markets: BriefMarket[];
  /** What would trigger the daily email. */
  notable: { market: string; text: string }[];
  /** Data caveats that apply across markets. */
  dataNotes: string[];
  /** Sub-scores the takeaways ignore because they aren't telling markets apart. */
  ignoredDrivers: string[];
  emailedAt?: string | null;
}

type Row = Record<string, unknown>;

const num = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const round = (n: number) => Math.round(n);
const signed = (n: number) => `${n > 0 ? '+' : ''}${round(n)}`;

/** Today's date in Pacific time, YYYY-MM-DD. */
export const pacificDate = (d = new Date()) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);

@Injectable()
export class MarketBriefService {
  private readonly logger = new Logger(MarketBriefService.name);
  private building: Promise<MarketBriefPayload> | null = null;

  constructor(
    private readonly ds: DataSource,
    private readonly heat: MarketHeatService,
    private readonly ai: AiService,
    private readonly emails: EmailsService,
    private readonly config: ConfigService,
    @InjectRepository(MarketBrief)
    private readonly briefs: Repository<MarketBrief>,
  ) {}

  // ─────────────────────────────────────────────────────────────────────
  // Read / rebuild
  // ─────────────────────────────────────────────────────────────────────

  /**
   * Today's brief. Reuses the stored one unless a newer market snapshot has
   * landed since it was built (and it's at least a few hours old), or the
   * caller forces a rebuild.
   */
  async get(opts: { refresh?: boolean; adminId?: string | null } = {}): Promise<MarketBriefPayload> {
    const today = pacificDate();
    const [stored, latestAt] = await Promise.all([
      this.briefs.findOne({ where: { briefDate: today } }),
      this.latestMarketSnapshotAt(),
    ]);
    if (stored && !opts.refresh) {
      const builtFrom = stored.asOf ? stored.asOf.getTime() : 0;
      const newer = latestAt != null && latestAt.getTime() > builtFrom;
      // A new day's snapshot always rebuilds; same-day hourly (watch-mode)
      // snapshots only after a few hours, to keep Claude calls down.
      const newDay =
        newer && (!stored.asOf || pacificDate(stored.asOf) !== pacificDate(latestAt!));
      const oldEnough = Date.now() - stored.updatedAt.getTime() > MIN_REBUILD_MS;
      if (!newer || (!newDay && !oldEnough)) return this.withEmailed(stored);
    }
    // One rebuild at a time per process (page loads can arrive together).
    if (!this.building) {
      this.building = this.rebuild(today, opts.adminId ?? null).finally(() => {
        this.building = null;
      });
    }
    await this.building;
    const saved = await this.briefs.findOne({ where: { briefDate: today } });
    return this.withEmailed(saved!);
  }

  private withEmailed(b: MarketBrief): MarketBriefPayload {
    return {
      ...(b.payload as unknown as MarketBriefPayload),
      emailedAt: b.emailedAt ? b.emailedAt.toISOString() : null,
    };
  }

  private async rebuild(today: string, adminId: string | null): Promise<MarketBriefPayload> {
    const payload = await this.build(today, adminId);
    await this.briefs.upsert(
      {
        briefDate: today,
        asOf: payload.asOf ? new Date(payload.asOf) : null,
        source: payload.source,
        payload: payload as unknown as Record<string, unknown>,
      },
      ['briefDate'],
    );
    this.logger.log(
      `Market brief ${today} built (${payload.source}${payload.aiNote ? `: ${payload.aiNote}` : ''}), ` +
        `${payload.markets.length} markets, ${payload.notable.length} notable`,
    );
    return payload;
  }

  private async latestMarketSnapshotAt(): Promise<Date | null> {
    const [r] = await this.ds.query(
      `SELECT MAX("capturedAt") AS at FROM market_heat_points WHERE scope = 'segment'`,
    );
    return r?.at ? new Date(r.at) : null;
  }

  /** Raw heat change per topic vs. its reading at least a day earlier. */
  private async rawDeltas(): Promise<Map<string, number>> {
    const rows: { segment: string; change: number | null }[] = await this.ds.query(
      `WITH cur AS (
         SELECT DISTINCT ON (segment) segment, "heatScore", "capturedAt"
           FROM market_heat_points
          ORDER BY segment, "capturedAt" DESC
       )
       SELECT cur.segment, (cur."heatScore" - prev."heatScore") AS change
         FROM cur
         JOIN LATERAL (
           SELECT p."heatScore" FROM market_heat_points p
            WHERE p.segment = cur.segment AND p."heatScore" IS NOT NULL
              AND p."capturedAt" <= cur."capturedAt" - interval '${BASELINE_MIN_AGE_HOURS} hours'
            ORDER BY p."capturedAt" DESC LIMIT 1
         ) prev ON true
        WHERE cur."heatScore" IS NOT NULL`,
    );
    return new Map(rows.filter(r => r.change != null).map(r => [r.segment, Number(r.change)]));
  }

  // ─────────────────────────────────────────────────────────────────────
  // Facts
  // ─────────────────────────────────────────────────────────────────────

  async build(briefDate: string, adminId: string | null = null): Promise<MarketBriefPayload> {
    const [rows, scale, forecasts, deltas] = await Promise.all([
      this.heat.latest('all'),
      this.heat.scale(),
      this.heat.forecast('segment') as Promise<Row[]>,
      this.rawDeltas(),
    ]);
    const forecastBy = new Map(forecasts.map(f => [f.segment as string, f]));
    const change = (seg: string) => toHeatIndexDelta(deltas.get(seg) ?? null, scale);

    const marketRows = rows.filter(r => r.scope === 'segment' && r.segment !== 'all');
    const allRow = rows.find(r => r.segment === 'all') ?? null;
    const newest = marketRows.reduce<number>(
      (m, r) => Math.max(m, new Date(r.capturedAt as string).getTime()),
      0,
    );

    // Buzz is useless when nearly every market sits at its cap.
    const withBuzz = marketRows
      .map(r => (r.heatDrivers as HeatDriver[] | null)?.find(d => d.key === 'buzz'))
      .filter((d): d is HeatDriver => !!d);
    const buzzCapped = withBuzz.filter(d => d.score >= 90).length;
    const ignoredDrivers: string[] = [];
    const dataNotes: string[] = [];
    if (withBuzz.length >= 3 && buzzCapped / withBuzz.length >= 0.75) {
      ignoredDrivers.push('buzz');
      dataNotes.push(
        `Buzz is at or near its cap for ${buzzCapped} of ${withBuzz.length} markets, so it isn't telling markets apart right now. The takeaways leave it out.`,
      );
    }

    const markets: BriefMarket[] = marketRows.map(r =>
      this.marketFacts(
        r,
        rows,
        scale,
        forecastBy.get(r.segment as string) ?? null,
        change,
        newest,
        ignoredDrivers,
      ),
    );
    markets.sort((a, b) => (b.heat ?? -1) - (a.heat ?? -1));

    const notable: MarketBriefPayload['notable'] = [];
    for (const m of markets) {
      if (m.heatChange != null && Math.abs(m.heatChange) >= NOTABLE_MOVE)
        notable.push({
          market: m.key,
          text: `${m.label} heat ${signed(m.heatChange)} to ${m.heat}`,
        });
      for (const c of m.hotInside.filter(c => c.flagged))
        notable.push({
          market: m.key,
          text: `${c.label} (${m.label}) is spiking: ${c.reasons.join(', ') || 'several signals at once'}`,
        });
    }

    const base: MarketBriefPayload = {
      briefDate,
      asOf: newest ? new Date(newest).toISOString() : null,
      generatedAt: new Date().toISOString(),
      source: 'rules',
      aiNote: null,
      headline: '',
      bullets: [],
      overall: allRow
        ? {
            heat: toHeatIndex(num(allRow.heatScore), scale),
            heatChange: change('all'),
          }
        : null,
      markets,
      notable,
      dataNotes,
      ignoredDrivers,
    };
    this.writeRules(base);
    await this.writeWithClaude(base, adminId);
    return base;
  }

  private marketFacts(
    r: Row,
    all: Row[],
    scale: HeatScale | null,
    fc: Row | null,
    change: (seg: string) => number | null,
    newest: number,
    ignoredDrivers: string[],
  ): BriefMarket {
    const key = r.segment as string;
    const capturedAt = r.capturedAt as string;
    const extra = (r.extra ?? {}) as { social?: { mentions?: number | null } | null };

    // Sets / characters / cards in this market that are moving. Only ones
    // snapshotted in the last two days, so a long-unwatched card can't headline.
    const children: BriefChild[] = all
      .filter(
        c =>
          c.scope !== 'segment' &&
          c.rootMarket === key &&
          newest - new Date(c.capturedAt as string).getTime() < 48 * 3600_000,
      )
      .map(c => {
        const signals = (Array.isArray(c.spikeSignals) ? c.spikeSignals : []) as SpikeSignal[];
        const firing = signals.filter(s => s.firing && !ignoredDrivers.includes(s.key));
        const spike = num(c.spikeScore);
        return {
          segment: c.segment as string,
          label: ((c.label as string) ?? (c.segment as string)).trim(),
          scope: c.scope as string,
          heat: toHeatIndex(num(c.heatScore), scale),
          heatChange: change(c.segment as string),
          flagged: spike != null && (firing.length >= 2 || spike >= 60),
          reasons: firing.map(s => SPIKE_LABELS[s.key] ?? s.key),
          spike: spike ?? 0,
        };
      })
      .filter(c => c.flagged || (c.heatChange ?? 0) >= 5)
      .sort(
        (a, b) =>
          Number(b.flagged) - Number(a.flagged) ||
          b.spike - a.spike ||
          (b.heatChange ?? 0) - (a.heatChange ?? 0),
      )
      .slice(0, 3)
      .map(({ spike: _spike, ...c }) => c);

    const stats = {
      totalActive: num(r.totalActive),
      askChangePct: num(r.askChangePct),
      supplyChangePct: num(r.totalActiveChangePct),
      sellThroughPct: num(r.clearedRatePct),
      medianAskUsd: num(r.medianAskUsd),
      buzzMentions: num(extra.social?.mentions),
    };

    const flags: BriefFlag[] = [];
    const readings = num(r.scoredReadings) ?? 0;
    const ageH = (Date.now() - new Date(capturedAt).getTime()) / 3600_000;
    if (ageH > 36)
      flags.push({ level: 'warn', text: `Last snapshot was ${round(ageH)} hours ago.` });
    if (readings < 7)
      flags.push({
        level: 'info',
        text: `Only ${readings} day${readings === 1 ? '' : 's'} of history, so trends are rough.`,
      });
    if (stats.askChangePct != null && Math.abs(stats.askChangePct) >= SUSPECT_SWING_PCT)
      flags.push({
        level: 'warn',
        text: `Asking prices moved ${signed(stats.askChangePct)}% in one day. Swings this big are often a change in which listings eBay returned, so check before acting.`,
      });
    if (stats.supplyChangePct != null && Math.abs(stats.supplyChangePct) >= SUSPECT_SWING_PCT)
      flags.push({
        level: 'warn',
        text: `Listing count moved ${signed(stats.supplyChangePct)}% in one day, which may be an eBay search change rather than the market.`,
      });

    const direction = (fc?.direction as BriefMarket['trend']['direction']) ?? null;
    const confidence = (fc?.confidence as string) ?? null;
    return {
      key,
      label: ((r.label as string) ?? key).trim(),
      heat: toHeatIndex(num(r.heatScore), scale),
      heatChange: change(key),
      capturedAt,
      readings,
      trend: {
        direction: confidence === 'insufficient' ? null : direction,
        projectedHeat: toHeatIndex(num(fc?.projectedHeat), scale),
        confidence,
      },
      drivers: (r.heatDrivers as HeatDriver[] | null) ?? [],
      stats,
      hotInside: children,
      flags,
      takeaway: '',
    };
  }

  // ─────────────────────────────────────────────────────────────────────
  // Sentences: rules (always) then Claude (when available)
  // ─────────────────────────────────────────────────────────────────────

  private writeRules(b: MarketBriefPayload): void {
    for (const m of b.markets) m.takeaway = this.ruleTakeaway(m);

    const moving = b.markets
      .filter(m => m.heatChange != null && Math.abs(m.heatChange) >= 5)
      .sort((x, y) => Math.abs(y.heatChange!) - Math.abs(x.heatChange!));
    const top = moving[0];
    const hottest = b.markets[0];
    if (top) {
      const inside = top.hotInside.length
        ? `; inside it, ${top.hotInside.map(c => c.label).slice(0, 2).join(' and ')}`
        : '';
      const hedge = top.flags.some(f => f.level === 'warn')
        ? ' Part of it is a big one-day swing, so check before acting.'
        : '';
      b.headline = `${top.label} is ${top.heatChange! > 0 ? 'heating up' : 'cooling off'} (${signed(top.heatChange!)} to ${top.heat})${inside}.${hedge}`;
    } else if (hottest) {
      b.headline = `A quiet day. ${hottest.label} is still the hottest market at ${hottest.heat}.`;
    } else {
      b.headline = 'No market data yet.';
    }

    b.bullets = b.markets
      .filter(m => (m.heatChange != null && Math.abs(m.heatChange) >= 3) || m.hotInside.length)
      .sort((x, y) => Math.abs(y.heatChange ?? 0) - Math.abs(x.heatChange ?? 0))
      .slice(0, 4)
      .map(m => ({ market: m.key, text: `${m.label}: ${m.takeaway}` }));
  }

  private ruleTakeaway(m: BriefMarket): string {
    const s = m.stats;
    const parts: string[] = [];
    if (s.askChangePct != null)
      parts.push(
        Math.abs(s.askChangePct) < 2
          ? 'asks flat'
          : `asks ${s.askChangePct > 0 ? 'up' : 'down'} ${round(Math.abs(s.askChangePct))}%`,
      );
    if (s.supplyChangePct != null && Math.abs(s.supplyChangePct) >= 1)
      parts.push(
        `listings ${s.supplyChangePct < 0 ? 'down' : 'up'} ${round(Math.abs(s.supplyChangePct))}%`,
      );
    if (s.sellThroughPct != null)
      parts.push(
        s.sellThroughPct >= 40
          ? `fast sell-through (${round(s.sellThroughPct)}%)`
          : s.sellThroughPct <= 15
            ? `slow sell-through (${round(s.sellThroughPct)}%)`
            : `sell-through ${round(s.sellThroughPct)}%`,
      );

    const hc = m.heatChange;
    const lead =
      hc != null && hc >= 5
        ? 'Heating up'
        : hc != null && hc <= -5
          ? 'Cooling'
          : m.trend.direction === 'rising'
            ? 'Trending up'
            : m.trend.direction === 'cooling'
              ? 'Trending down'
              : 'Steady';
    // Price and supply first; sell-through only fills in when one is missing.
    let out = parts.length ? `${lead}: ${parts.slice(0, 2).join(', ')}` : lead;
    if (m.flags.some(f => f.level === 'warn')) out += ' (big one-day swing, may be noise)';
    if (m.hotInside.length)
      out += `. Moving inside: ${m.hotInside.map(c => c.label).slice(0, 2).join(', ')}`;
    return `${out}.`;
  }

  private async writeWithClaude(b: MarketBriefPayload, adminId: string | null): Promise<void> {
    if (!this.ai.isConfigured()) {
      b.aiNote = 'No Anthropic API key configured.';
      return;
    }
    if (!b.markets.length) return;

    const facts = {
      date: b.briefDate,
      overall: b.overall,
      ignoreDrivers: b.ignoredDrivers,
      markets: b.markets.map(m => ({
        key: m.key,
        label: m.label,
        heat: m.heat,
        heatChange: m.heatChange,
        sevenDayTrend: m.trend.direction,
        trendConfidence: m.trend.confidence,
        askChangePct: m.stats.askChangePct != null ? round(m.stats.askChangePct * 10) / 10 : null,
        supplyChangePct:
          m.stats.supplyChangePct != null ? round(m.stats.supplyChangePct * 10) / 10 : null,
        sellThroughPct: m.stats.sellThroughPct != null ? round(m.stats.sellThroughPct) : null,
        drivers: m.drivers
          .filter(d => !b.ignoredDrivers.includes(d.key))
          .map(d => ({ key: d.key, score: d.score, sharePct: round(d.share * 100) })),
        hotInside: m.hotInside.map(c => ({
          name: c.label,
          kind: c.scope,
          heat: c.heat,
          heatChange: c.heatChange,
          spiking: c.flagged,
          signals: c.reasons,
        })),
        dataFlags: m.flags.map(f => f.text),
      })),
    };

    try {
      const out = await this.ai.generateJson<{
        headline: string;
        bullets: { text: string; market: string }[];
        takeaways: { market: string; text: string }[];
      }>({
        model: BRIEF_MODEL,
        effort: 'low',
        maxTokens: 16000,
        system: BRIEF_SYSTEM,
        prompt: `Today's market data:\n${JSON.stringify(facts)}`,
        schema: BRIEF_SCHEMA,
        meta: { feature: 'market_brief', adminId },
      });
      const keys = new Set(b.markets.map(m => m.key));
      const byKey = new Map(
        (out.takeaways ?? [])
          .filter(t => keys.has(t.market) && t.text?.trim())
          .map(t => [t.market, t.text.trim()]),
      );
      for (const m of b.markets) m.takeaway = byKey.get(m.key) ?? m.takeaway;
      if (out.headline?.trim()) b.headline = out.headline.trim();
      const bullets = (out.bullets ?? [])
        .filter(x => x.text?.trim())
        .slice(0, 4)
        .map(x => ({ text: x.text.trim(), market: keys.has(x.market) ? x.market : null }));
      if (bullets.length) b.bullets = bullets;
      b.source = 'claude';
    } catch (err) {
      const msg = (err as Error).message ?? String(err);
      b.aiNote = /credit balance/i.test(msg)
        ? 'Anthropic account is out of credits.'
        : `Claude failed: ${msg.slice(0, 160)}`;
      this.logger.warn(`Market brief: falling back to rules (${b.aiNote})`);
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // Daily email
  // ─────────────────────────────────────────────────────────────────────

  /** Comma-separated MARKET_BRIEF_EMAILS. */
  private recipients(): string[] {
    return (this.config.get<string>('MARKET_BRIEF_EMAILS') ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(s => /.+@.+\..+/.test(s));
  }

  /**
   * After the 6am Pacific snapshot (7:30, retried 9:30 in case it ran late):
   * email the brief to the admins when something notable moved. Sends once a
   * day even with several API tasks running this cron.
   */
  @Cron('0 30 7,9 * * *', { timeZone: TZ })
  async dailyEmail(): Promise<void> {
    const to = this.recipients();
    if (!to.length) return;
    const latestAt = await this.latestMarketSnapshotAt();
    if (!latestAt || Date.now() - latestAt.getTime() > 12 * 3600_000) {
      this.logger.log('Market brief email: no fresh snapshot yet, skipped');
      return;
    }
    const brief = await this.get();
    if (!brief.notable.length) {
      this.logger.log('Market brief email: nothing notable today, not sent');
      return;
    }
    const claimed: { id: string }[] = await this.ds.query(
      `UPDATE market_briefs SET "emailedAt" = now()
        WHERE "briefDate" = $1 AND "emailedAt" IS NULL RETURNING id`,
      [brief.briefDate],
    );
    if (!claimed.length) return; // another task (or the 7:30 run) already sent it
    try {
      await this.send(brief, to);
      this.logger.log(`Market brief email sent to ${to.length} admin(s)`);
    } catch (err) {
      await this.ds.query(`UPDATE market_briefs SET "emailedAt" = NULL WHERE id = $1`, [
        claimed[0].id,
      ]);
      this.logger.warn(`Market brief email failed: ${(err as Error).message}`);
    }
  }

  /** Send today's brief to one admin now (the "email me this" button). */
  async sendTest(to: string): Promise<{ sentTo: string }> {
    const brief = await this.get();
    await this.send(brief, [to]);
    return { sentTo: to };
  }

  private async send(b: MarketBriefPayload, to: string[]): Promise<void> {
    const host = this.config.get<string>('APP_HOST_URL') || '';
    const dateLabel = new Intl.DateTimeFormat('en-US', {
      timeZone: TZ,
      weekday: 'long',
      month: 'long',
      day: 'numeric',
    }).format(new Date(`${b.briefDate}T12:00:00Z`));
    const subject = `Market brief: ${b.headline}`;
    const payload = {
      toAddress: to,
      subject: subject.length > 110 ? `${subject.slice(0, 107)}…` : subject,
      params: {
        dateLabel,
        headline: b.headline,
        bullets: b.bullets.map(x => x.text),
        markets: b.markets.map(m => ({
          label: m.label,
          heat: m.heat != null ? String(m.heat) : '—',
          change: m.heatChange != null ? signed(m.heatChange) : '',
          changeColor:
            m.heatChange == null || Math.abs(m.heatChange) < 1
              ? '#9ca3af'
              : m.heatChange > 0
                ? '#b4ff39'
                : '#f87171',
          takeaway: m.takeaway,
        })),
        dataNotes: [
          ...b.dataNotes,
          ...b.markets.flatMap(m =>
            m.flags.filter(f => f.level === 'warn').map(f => `${m.label}: ${f.text}`),
          ),
        ],
        siteLink: `${host}/analytics?tab=market`,
      },
    } as EmailPayloadDto;
    await this.emails.sendEmailSMTP(payload, EmailType.MarketBrief);
  }
}

const BRIEF_SYSTEM = `You write the daily Market Brief for collectIQ, a trading-card market analytics tool. The readers are the two founders, collectors and dealers who want to know in ten seconds what moved in the card market today and where to look.

You get today's numbers for each card market as JSON. Write:
- headline: one sentence, the single biggest takeaway across all markets today.
- bullets: 2 to 4 short sentences, most important first, each about one market (set "market" to that market's key). When a market's move is explained by specific sets, characters or cards in hotInside, name them.
- takeaways: one line for every market (set "market" to its key), at most about 18 words, saying what's going on there and why, using its numbers.

How to read the data:
- heat is a 0-100 index where 100 is the hottest reading ever recorded; heatChange is index points since yesterday.
- askChangePct is the day's change in median asking price; supplyChangePct is the change in how many listings are up (falling supply runs hotter); sellThroughPct is the share of yesterday's sampled listings that are gone today.
- sevenDayTrend is a simple straight-line projection; treat low confidence as a hint, not a forecast.
- drivers are the sub-scores behind heat (0-100 each; for price and supply 50 means flat) and sharePct is how much each counts.
- dataFlags are data-quality warnings. When a market has one, hedge ("if the jump holds") instead of stating the move as fact.
- Leave out any driver named in ignoreDrivers.

Style: plain and direct, written for a busy collector skimming on a phone. No hype, no emojis, no financial advice, no filler. Use only the facts given: never invent news, causes, prices or card names. A quiet market gets a short line.`;

const BRIEF_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'bullets', 'takeaways'],
  properties: {
    headline: { type: 'string' },
    bullets: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'market'],
        properties: { text: { type: 'string' }, market: { type: 'string' } },
      },
    },
    takeaways: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['market', 'text'],
        properties: { market: { type: 'string' }, text: { type: 'string' } },
      },
    },
  },
};
