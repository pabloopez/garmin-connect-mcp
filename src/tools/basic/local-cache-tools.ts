/**
 * @fileoverview Local data cache tools for reading, updating, and syncing historical health data
 *
 * Reads from and writes to local JSON files managed by the user.
 * The data directory is set via the GARMIN_DATA_DIR environment variable.
 *
 * Files managed:
 * - data_historicos.json  — derived aggregates: VO2max, weight, km/month, sleep, pace
 * - data_hrv_status.json  — raw nightly HRV records (1 per day)
 * - data_activities_full.json — normalized activity records
 *
 * Tools provided:
 * - getLocalHistory:  Read historical metrics (with optional date filter)
 * - appendTodaySleep: Append a single sleep record (legacy, use sync_today instead)
 * - syncToday:        Full sync — HRV + sleep + weight + activities + derived aggregates
 *
 * @category Basic
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { GarminClient } from '../../client/garmin-client.js';
import { gramsToKg, metersToKm } from '../../utils/data-transforms.js';
import { formatError } from '../../utils/response-helpers.js';
import { BaseDirectTool } from '../base/BaseDirectTool.js';
import { GetLocalHistoryParams, AppendTodaySleepParams, SyncTodayParams } from '../../types/tool-params.js';
import { ToolResult } from '../../types/garmin-types.js';
import { IActivity } from 'garmin-connect/dist/garmin/types/activity.js';

// Activity types counted as running for derived aggregates
const RUNNING_TYPES = new Set(['running', 'trail_running', 'treadmill_running', 'virtual_run']);
// Activity types excluded from training load entirely
const EXCLUDED_TYPES = new Set([
  'yoga', 'pilates', 'strength_training', 'bouldering', 'indoor_climbing',
  'hiit', 'stair_climbing', 'other', 'indoor_cardio', 'resort_skiing_snowboarding_ws',
]);

type MetricKey = 'vo2max_mensual' | 'peso_composicion' | 'km_mensuales_running' | 'ritmo_submaximo' | 'calidad_sueno' | 'eventos_clave';

const ALL_METRICS: MetricKey[] = [
  'vo2max_mensual', 'peso_composicion', 'km_mensuales_running',
  'ritmo_submaximo', 'calidad_sueno', 'eventos_clave',
];

// ── Lightweight local record types ───────────────────────────────────────────

interface HrvRecord {
  calendarDate: string;
  weeklyAvg?: number | null;
  lastNightAvg?: number | null;
  lastNight5MinHigh?: number | null;
  baseline?: unknown;
  status?: string | null;
}

interface SleepRecord {
  fecha: string;
  sueno_profundo_pct: number | null;
  spo2_min: number | null;
  spo2_avg: number | null;
  sleep_score: number | null;
}

interface WeightRecord {
  fecha: string;
  peso_kg: number;
  grasa_pct: number | null;
  grasa_kg: number | null;
  musculo_kg: number | null;
  metodo: string;
}

interface LocalActivity {
  activityId: number;
  name: string | null;
  type: { key: string; id: number | null; parentId: number | null };
  timing: {
    startTimeLocal: string;
    startTimeGMT: string | null;
    durationSeconds: number | null;
    elapsedDurationSeconds: number | null;
    movingDurationSeconds: number | null;
  };
  metrics: {
    distance: number | null;
    calories: number | null;
    elevationGain: number | null;
    elevationLoss: number | null;
    averageSpeed: number | null;
    maxSpeed: number | null;
    steps: number | null;
  };
  heartRate: { average: number | null; max: number | null };
  cadence: {
    averageRunning: number | null;
    maxRunning: number | null;
    averageBiking: number | null;
    maxBiking: number | null;
  };
  training: {
    aerobicEffect: number | null;
    anaerobicEffect: number | null;
    trainingEffectLabel: string | null;
    vO2MaxValue: number | null;
  };
  location: {
    startLatitude: number | null;
    startLongitude: number | null;
    endLatitude: number | null;
    endLongitude: number | null;
    locationName: string | null;
  };
}

// ── Main class ────────────────────────────────────────────────────────────────

export class LocalCacheTools extends BaseDirectTool {
  private dataDir: string | null;

  constructor(garminClient: GarminClient) {
    super(garminClient);
    this.dataDir = process.env.GARMIN_DATA_DIR ?? null;
  }

  // ── Path helpers ─────────────────────────────────────────────────────────

  private requireDataDir(): string {
    if (!this.dataDir) {
      throw new Error(
        'GARMIN_DATA_DIR environment variable is not set. ' +
        'Point it to the directory containing data_historicos.json.'
      );
    }
    return this.dataDir;
  }

  private path(filename: string): string {
    return join(this.requireDataDir(), filename);
  }

  private readJson<T>(filename: string, fallback: T): T {
    const p = this.path(filename);
    if (!existsSync(p)) return fallback;
    return JSON.parse(readFileSync(p, 'utf8')) as T;
  }

  private writeJson(filename: string, data: unknown): void {
    writeFileSync(this.path(filename), JSON.stringify(data, null, 2), 'utf8');
  }

  // ── Public tools ─────────────────────────────────────────────────────────

  /**
   * Read historical metrics from the local cache (data_historicos.json).
   */
  async getLocalHistory(params: GetLocalHistoryParams): Promise<ToolResult> {
    try {
      const data = this.readJson<Record<string, unknown>>('data_historicos.json', {});
      const requested: MetricKey[] = (params?.metrics as MetricKey[]) ?? ALL_METRICS;

      const result: Record<string, unknown> = { meta: data.meta };

      for (const metric of requested) {
        if (!(metric in data)) continue;
        const section = data[metric] as Record<string, unknown>;

        if ((params?.startDate || params?.endDate) && section?.datos && typeof section.datos === 'object' && !Array.isArray(section.datos)) {
          const start = (params.startDate ?? '0000-00').substring(0, 7);
          const end   = (params.endDate   ?? '9999-99').substring(0, 7);
          const filtered: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(section.datos as Record<string, unknown>)) {
            if (k >= start && k <= end) filtered[k] = v;
          }
          result[metric] = { ...section, datos: filtered };
        } else if ((params?.startDate || params?.endDate) && Array.isArray(section?.puntos ?? section?.datos)) {
          const arrKey = Array.isArray(section.puntos) ? 'puntos' : 'datos';
          const arr = section[arrKey] as Array<{ fecha: string }>;
          const start = params.startDate ?? '0000-00-00';
          const end   = params.endDate   ?? '9999-99-99';
          result[metric] = {
            ...section,
            [arrKey]: arr.filter(item => item.fecha >= start && item.fecha <= end),
          };
        } else {
          result[metric] = section;
        }
      }

      return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return this.createErrorResponse(
        formatError('local', 'read historical cache', error instanceof Error ? error : 'Unknown error')
      );
    }
  }

  /**
   * Full sync: HRV + sleep + weight + activities → upsert local files + recompute aggregates.
   *
   * @param params.date  - Target date (default: today)
   * @param params.days  - How many past days to include in the activity scan (default: 7)
   */
  async syncToday(params: SyncTodayParams): Promise<ToolResult> {
    const date    = params?.date ? new Date(params.date) : new Date();
    const dateStr = date.toISOString().split('T')[0];
    const daysBack = Math.max(1, Math.min(params?.days ?? 7, 90));

    const synced: Record<string, unknown> = {};
    const errors: string[] = [];

    // ── 1. HRV ────────────────────────────────────────────────────────────
    try {
      const startHrv = new Date(date.getTime() - (daysBack - 1) * 86400000);
      const raw = await this.garminClient.getHrvHistory(startHrv, date) as HrvRecord[];
      const { upserted } = this.upsertHrvRecords(raw);
      synced.hrv = { fetched: raw.length, upserted };
    } catch (e) {
      errors.push(`hrv: ${e instanceof Error ? e.message : String(e)}`);
    }

    // ── 2. Sleep ──────────────────────────────────────────────────────────
    try {
      const sleepData = await this.garminClient.getSleepData(date);
      const entry = this.extractSleepEntry(dateStr, sleepData);
      if (entry) {
        const { upserted } = this.upsertSleepEntry(entry);
        synced.sleep = { upserted, data: entry };
      } else {
        synced.sleep = { upserted: false, reason: 'no sleep data for this date' };
      }
    } catch (e) {
      errors.push(`sleep: ${e instanceof Error ? e.message : String(e)}`);
    }

    // ── 3. Weight ─────────────────────────────────────────────────────────
    try {
      const weightData = await this.garminClient.getDailyWeightData(date);
      if (weightData?.totalAverage?.weight) {
        const entry = this.extractWeightEntry(dateStr, weightData);
        const { upserted } = this.upsertWeightEntry(entry);
        synced.weight = { upserted, data: entry };
      } else {
        synced.weight = { upserted: false, reason: 'no weight data for this date' };
      }
    } catch (e) {
      errors.push(`weight: ${e instanceof Error ? e.message : String(e)}`);
    }

    // ── 4. Activities ─────────────────────────────────────────────────────
    try {
      const cutoffMs = date.getTime() - daysBack * 86400000;
      const raw = await this.garminClient.getActivities(0, 50) as IActivity[];
      const recent = raw.filter(a => {
        const t = a.startTimeLocal ? new Date(a.startTimeLocal as unknown as string).getTime() : 0;
        return t >= cutoffMs;
      });
      const normalized = recent.map(a => this.normalizeActivity(a));
      const { added, updated } = this.upsertActivities(normalized);
      if (added + updated > 0) {
        this.recomputeMonthlyAggregates();
      }
      synced.activities = { fetched: recent.length, added, updated };
    } catch (e) {
      errors.push(`activities: ${e instanceof Error ? e.message : String(e)}`);
    }

    return {
      content: [{
        type: 'text' as const,
        text: JSON.stringify({ date: dateStr, daysBack, synced, errors }, null, 2),
      }],
    };
  }

  /** Legacy: append only today's sleep entry. Use syncToday instead. */
  async appendTodaySleep(params: AppendTodaySleepParams): Promise<ToolResult> {
    try {
      const date    = params?.date ? new Date(params.date) : new Date();
      const dateStr = date.toISOString().split('T')[0];
      const sleepData = await this.garminClient.getSleepData(date);
      const entry = this.extractSleepEntry(dateStr, sleepData);
      if (!entry) {
        return { content: [{ type: 'text' as const, text: `No sleep data available for ${dateStr}` }] };
      }
      const { upserted, wasNew } = this.upsertSleepEntry(entry);
      const msg = wasNew
        ? `Appended new sleep record for ${dateStr}`
        : `Updated existing sleep record for ${dateStr}`;
      return { content: [{ type: 'text' as const, text: `${msg}\n\n${JSON.stringify(entry, null, 2)}` }] };
    } catch (error) {
      return this.createErrorResponse(
        formatError('local', 'append today sleep', error instanceof Error ? error : 'Unknown error')
      );
    }
  }

  // ── HRV helpers ───────────────────────────────────────────────────────────

  private upsertHrvRecords(incoming: HrvRecord[]): { upserted: number } {
    if (incoming.length === 0) return { upserted: 0 };
    const existing = this.readJson<HrvRecord[]>('data_hrv_status.json', []);
    const byDate = new Map(existing.map(r => [r.calendarDate, r]));
    let upserted = 0;
    for (const rec of incoming) {
      if (!rec.calendarDate) continue;
      const prev = byDate.get(rec.calendarDate);
      if (!prev || JSON.stringify(prev) !== JSON.stringify(rec)) {
        byDate.set(rec.calendarDate, rec);
        upserted++;
      }
    }
    if (upserted > 0) {
      const sorted = Array.from(byDate.values()).sort((a, b) =>
        (a.calendarDate ?? '').localeCompare(b.calendarDate ?? '')
      );
      this.writeJson('data_hrv_status.json', sorted);
    }
    return { upserted };
  }

  // ── Sleep helpers ─────────────────────────────────────────────────────────

  private extractSleepEntry(dateStr: string, sleepData: Record<string, unknown>): SleepRecord | null {
    const dto = sleepData?.dailySleepDTO as Record<string, unknown> | undefined;
    if (!dto?.sleepTimeSeconds) return null;
    const totalSec = dto.sleepTimeSeconds as number;
    const deepSec  = dto.deepSleepSeconds as number | null ?? null;
    return {
      fecha:              dateStr,
      sueno_profundo_pct: deepSec != null && totalSec > 0 ? Math.round((deepSec / totalSec) * 100) : null,
      spo2_min:           (dto.lowestSpO2Value  as number | null) ?? null,
      spo2_avg:           (dto.averageSpO2Value as number | null) ?? null,
      sleep_score:        (sleepData.sleepScores as Record<string, unknown>)?.overall as number | null ?? null,
    };
  }

  private upsertSleepEntry(entry: SleepRecord): { upserted: boolean; wasNew: boolean } {
    const historicos = this.readJson<Record<string, unknown>>('data_historicos.json', {});
    const sueno = (historicos.calidad_sueno ?? { datos: [] }) as { datos: SleepRecord[] };
    const idx = sueno.datos.findIndex(e => e.fecha === entry.fecha);
    const wasNew = idx === -1;
    if (wasNew) {
      sueno.datos.push(entry);
      sueno.datos.sort((a, b) => a.fecha.localeCompare(b.fecha));
    } else {
      sueno.datos[idx] = entry;
    }
    historicos.calidad_sueno = sueno;
    this.writeJson('data_historicos.json', historicos);
    return { upserted: true, wasNew };
  }

  // ── Weight helpers ────────────────────────────────────────────────────────

  private extractWeightEntry(dateStr: string, weightData: Record<string, unknown>): WeightRecord {
    const avg = weightData.totalAverage as Record<string, number | null>;
    const weightKg = gramsToKg(avg.weight as number);
    const fatPct   = avg.bodyFat as number | null ?? null;
    const muscleG  = avg.muscleMass as number | null ?? null;
    return {
      fecha:      dateStr,
      peso_kg:    weightKg,
      grasa_pct:  fatPct,
      grasa_kg:   fatPct != null ? Math.round(weightKg * fatPct) / 100 : null,
      musculo_kg: muscleG != null ? Math.round(muscleG / 100) / 10 : null,
      metodo:     'BIA_garmin',
    };
  }

  private upsertWeightEntry(entry: WeightRecord): { upserted: boolean; wasNew: boolean } {
    const historicos = this.readJson<Record<string, unknown>>('data_historicos.json', {});
    const section = (historicos.peso_composicion ?? { puntos: [] }) as { puntos: WeightRecord[] };
    const idx = section.puntos.findIndex(e => e.fecha === entry.fecha);
    const wasNew = idx === -1;
    if (wasNew) {
      section.puntos.push(entry);
      section.puntos.sort((a, b) => a.fecha.localeCompare(b.fecha));
    } else {
      section.puntos[idx] = entry;
    }
    historicos.peso_composicion = section;
    this.writeJson('data_historicos.json', historicos);
    return { upserted: true, wasNew };
  }

  // ── Activity helpers ──────────────────────────────────────────────────────

  private normalizeActivity(a: IActivity): LocalActivity {
    return {
      activityId: a.activityId as unknown as number,
      name:       a.activityName ?? null,
      type: {
        key:      a.activityType?.typeKey ?? 'unknown',
        id:       a.activityType?.typeId ?? null,
        parentId: a.activityType?.parentTypeId ?? null,
      },
      timing: {
        startTimeLocal:          a.startTimeLocal as unknown as string ?? null,
        startTimeGMT:            a.startTimeGMT   as unknown as string ?? null,
        durationSeconds:         a.duration        ?? null,
        elapsedDurationSeconds:  a.elapsedDuration ?? null,
        movingDurationSeconds:   a.movingDuration  ?? null,
      },
      metrics: {
        distance:      a.distance     ? metersToKm(a.distance) : null,
        calories:      a.calories     ?? null,
        elevationGain: a.elevationGain ?? null,
        elevationLoss: a.elevationLoss ?? null,
        averageSpeed:  a.averageSpeed  ?? null,
        maxSpeed:      a.maxSpeed      ?? null,
        steps:         a.steps        ?? null,
      },
      heartRate: {
        average: a.averageHR ?? null,
        max:     a.maxHR     ?? null,
      },
      cadence: {
        averageRunning: a.averageRunningCadenceInStepsPerMinute ?? null,
        maxRunning:     a.maxRunningCadenceInStepsPerMinute     ?? null,
        averageBiking:  a.averageBikingCadenceInRevPerMinute    ?? null,
        maxBiking:      a.maxBikingCadenceInRevPerMinute        ?? null,
      },
      training: {
        aerobicEffect:       a.aerobicTrainingEffect  ?? null,
        anaerobicEffect:     a.anaerobicTrainingEffect ?? null,
        trainingEffectLabel: a.trainingEffectLabel     ?? null,
        vO2MaxValue:         a.vO2MaxValue             ?? null,
      },
      location: {
        startLatitude:  a.startLatitude  ?? null,
        startLongitude: a.startLongitude ?? null,
        endLatitude:    a.endLatitude    ?? null,
        endLongitude:   a.endLongitude   ?? null,
        locationName:   a.locationName   ?? null,
      },
    };
  }

  private upsertActivities(incoming: LocalActivity[]): { added: number; updated: number } {
    const existing = this.readJson<LocalActivity[]>('data_activities_full.json', []);
    const byId = new Map(existing.map(a => [a.activityId, a]));
    let added = 0; let updated = 0;
    for (const act of incoming) {
      if (!byId.has(act.activityId)) {
        byId.set(act.activityId, act);
        added++;
      } else {
        // Update only if fields changed (light check via VO2max + HR)
        const prev = byId.get(act.activityId)!;
        if (prev.training?.vO2MaxValue !== act.training?.vO2MaxValue ||
            prev.heartRate?.average   !== act.heartRate?.average) {
          byId.set(act.activityId, act);
          updated++;
        }
      }
    }
    if (added + updated > 0) {
      const sorted = Array.from(byId.values()).sort((a, b) =>
        (a.timing.startTimeLocal ?? '').localeCompare(b.timing.startTimeLocal ?? '')
      );
      this.writeJson('data_activities_full.json', sorted);
    }
    return { added, updated };
  }

  // ── Derived aggregates ────────────────────────────────────────────────────

  /**
   * Recompute km_mensuales_running and vo2max_mensual from all activities in cache.
   * Called automatically after any activity upsert that adds or changes records.
   */
  private recomputeMonthlyAggregates(): void {
    const activities = this.readJson<LocalActivity[]>('data_activities_full.json', []);
    const historicos = this.readJson<Record<string, unknown>>('data_historicos.json', {});

    const kmByMonth: Record<string, number>     = {};
    const vo2ByMonth: Record<string, number[]>  = {};

    for (const act of activities) {
      const typeKey = act.type?.key ?? '';
      if (EXCLUDED_TYPES.has(typeKey)) continue;
      const ym = (act.timing.startTimeLocal ?? '').substring(0, 7);
      if (!ym || ym.length !== 7) continue;

      // km — only running types
      if (RUNNING_TYPES.has(typeKey) && act.metrics.distance) {
        kmByMonth[ym] = (kmByMonth[ym] ?? 0) + act.metrics.distance;
      }

      // VO2max — all aerobic activities that have it
      const vo2 = act.training?.vO2MaxValue;
      if (vo2 && vo2 > 0 && RUNNING_TYPES.has(typeKey)) {
        if (!vo2ByMonth[ym]) vo2ByMonth[ym] = [];
        vo2ByMonth[ym].push(vo2);
      }
    }

    // Round km to 1 decimal
    const kmRounded: Record<string, number> = {};
    for (const [ym, km] of Object.entries(kmByMonth)) {
      kmRounded[ym] = Math.round(km * 10) / 10;
    }

    // VO2max monthly mean
    const vo2Mean: Record<string, number> = {};
    for (const [ym, vals] of Object.entries(vo2ByMonth)) {
      vo2Mean[ym] = Math.round((vals.reduce((s, v) => s + v, 0) / vals.length) * 10) / 10;
    }

    // Merge into historicos (preserve description/meta fields, replace datos)
    const kmSection  = (historicos.km_mensuales_running  ?? {}) as Record<string, unknown>;
    const vo2Section = (historicos.vo2max_mensual         ?? {}) as Record<string, unknown>;

    historicos.km_mensuales_running = { ...kmSection,  datos: kmRounded };
    historicos.vo2max_mensual       = { ...vo2Section, datos: vo2Mean   };

    this.writeJson('data_historicos.json', historicos);
  }
}
