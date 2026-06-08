/**
 * @fileoverview Local data cache tools for reading/appending historical health data
 *
 * Reads from and writes to a local JSON cache file managed by the user.
 * The cache file path is determined by the GARMIN_DATA_DIR environment variable.
 * Designed to complement the live Garmin API tools with historical context that
 * would require hundreds of individual API calls to reconstruct.
 *
 * Requires: GARMIN_DATA_DIR env var pointing to a directory containing
 * data_historicos.json and/or data_hrv_status.json.
 *
 * Tools provided:
 * - getLocalHistory: Read historical metrics from the local cache
 * - appendTodaySleep: Fetch today's sleep data from API and append to cache
 *
 * @category Basic
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { GarminClient } from '../../client/garmin-client.js';
import { formatError } from '../../utils/response-helpers.js';
import { BaseDirectTool } from '../base/BaseDirectTool.js';
import { GetLocalHistoryParams, AppendTodaySleepParams } from '../../types/tool-params.js';
import { ToolResult } from '../../types/garmin-types.js';

type MetricKey = 'vo2max_mensual' | 'peso_composicion' | 'km_mensuales_running' | 'ritmo_submaximo' | 'calidad_sueno' | 'eventos_clave';

const ALL_METRICS: MetricKey[] = [
  'vo2max_mensual',
  'peso_composicion',
  'km_mensuales_running',
  'ritmo_submaximo',
  'calidad_sueno',
  'eventos_clave',
];

export class LocalCacheTools extends BaseDirectTool {
  private dataDir: string | null;

  constructor(garminClient: GarminClient) {
    super(garminClient);
    this.dataDir = process.env.GARMIN_DATA_DIR ?? null;
  }

  private getDataDir(): string {
    if (!this.dataDir) {
      throw new Error('GARMIN_DATA_DIR environment variable is not set. Point it to the directory containing data_historicos.json.');
    }
    return this.dataDir;
  }

  private readHistoricos(): Record<string, unknown> {
    const path = join(this.getDataDir(), 'data_historicos.json');
    if (!existsSync(path)) {
      throw new Error(`data_historicos.json not found in ${this.dataDir}`);
    }
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  }

  /**
   * Read historical metrics from the local cache (data_historicos.json).
   *
   * Returns one or more sections of the historical data file. Useful for
   * providing Claude with multi-year context without repeated API calls.
   *
   * @param params.metrics - Which metrics to return (defaults to all)
   * @param params.startDate - Filter date-indexed data from this date
   * @param params.endDate - Filter date-indexed data to this date
   */
  async getLocalHistory(params: GetLocalHistoryParams): Promise<ToolResult> {
    try {
      const data = this.readHistoricos();
      const requested: MetricKey[] = (params?.metrics as MetricKey[]) ?? ALL_METRICS;

      const result: Record<string, unknown> = {
        meta: (data as Record<string, unknown>).meta,
      };

      for (const metric of requested) {
        if (!(metric in data)) continue;
        const section = (data as Record<string, unknown>)[metric] as Record<string, unknown>;

        // Apply date filter where the section has a 'datos' object keyed by YYYY-MM
        if ((params?.startDate || params?.endDate) && section?.datos && typeof section.datos === 'object') {
          const start = params.startDate ?? '0000-00';
          const end = params.endDate ? params.endDate.substring(0, 7) : '9999-99';
          const filtered: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(section.datos as Record<string, unknown>)) {
            if (k >= start.substring(0, 7) && k <= end) {
              filtered[k] = v;
            }
          }
          result[metric] = { ...section, datos: filtered };
        } else if ((params?.startDate || params?.endDate) && Array.isArray(section?.puntos ?? section?.datos)) {
          // date-keyed arrays (e.g. peso_composicion.puntos, calidad_sueno.datos)
          const arrKey = Array.isArray(section.puntos) ? 'puntos' : 'datos';
          const arr = (section[arrKey] as Array<{ fecha: string }>);
          const start = params.startDate ?? '0000-00-00';
          const end = params.endDate ?? '9999-99-99';
          result[metric] = {
            ...section,
            [arrKey]: arr.filter(item => item.fecha >= start && item.fecha <= end),
          };
        } else {
          result[metric] = section;
        }
      }

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify(result, null, 2),
        }],
      };
    } catch (error) {
      return this.createErrorResponse(
        formatError('local', 'read historical cache', error instanceof Error ? error : 'Unknown error')
      );
    }
  }

  /**
   * Fetch today's sleep data from the Garmin API and append it to the local cache.
   *
   * Reads today's sleep summary (SpO2 min/avg, deep sleep %, sleep score) and
   * appends a new entry to the calidad_sueno.datos array in data_historicos.json.
   * Skips if an entry for today already exists.
   *
   * @param params.date - Date to append (YYYY-MM-DD, defaults to today)
   */
  async appendTodaySleep(params: AppendTodaySleepParams): Promise<ToolResult> {
    try {
      const date = params?.date ? new Date(params.date) : new Date();
      const dateStr = date.toISOString().split('T')[0];

      const sleepData = await this.garminClient.getSleepData(date);
      const dto = sleepData?.dailySleepDTO;
      if (!dto?.sleepTimeSeconds) {
        return { content: [{ type: 'text' as const, text: `No sleep data available for ${dateStr}` }] };
      }

      const totalSec = dto.sleepTimeSeconds;
      const deepPct = dto.deepSleepSeconds != null && totalSec > 0
        ? Math.round((dto.deepSleepSeconds / totalSec) * 100)
        : null;

      const newEntry = {
        fecha: dateStr,
        sueno_profundo_pct: deepPct,
        spo2_min: (dto as Record<string, unknown>).lowestSpO2Value as number | null ?? null,
        spo2_avg: (dto as Record<string, unknown>).averageSpO2Value as number | null ?? null,
        sleep_score: sleepData.dailySleepDTO?.sleepQualityTypePK ?? null,
      };

      // Read → mutate → write
      const historicos = this.readHistoricos() as {
        calidad_sueno: { datos: Array<{ fecha: string }> };
      };
      const existing = historicos.calidad_sueno?.datos ?? [];
      if (existing.some((e) => e.fecha === dateStr)) {
        return {
          content: [{
            type: 'text' as const,
            text: `Entry for ${dateStr} already exists in cache. No changes made.\n\n${JSON.stringify(existing.find(e => e.fecha === dateStr), null, 2)}`,
          }],
        };
      }

      existing.push(newEntry);
      existing.sort((a, b) => a.fecha.localeCompare(b.fecha));
      historicos.calidad_sueno.datos = existing;

      const path = join(this.getDataDir(), 'data_historicos.json');
      writeFileSync(path, JSON.stringify(historicos, null, 2), 'utf8');

      return {
        content: [{
          type: 'text' as const,
          text: `Appended sleep data for ${dateStr}:\n\n${JSON.stringify(newEntry, null, 2)}`,
        }],
      };
    } catch (error) {
      return this.createErrorResponse(
        formatError('local', 'append today sleep', error instanceof Error ? error : 'Unknown error')
      );
    }
  }
}
