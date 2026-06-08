/**
 * @fileoverview HRV (Heart Rate Variability) history retrieval tools
 *
 * Provides access to HRV status history via the Garmin gc-api endpoint.
 * This tool fills the gap left by the garmin-connect library which does not
 * expose HRV daily summaries natively. Essential for longitudinal HRV analysis,
 * recovery tracking, and correlation with training load.
 *
 * Tools provided:
 * - getHrvHistory: Retrieve HRV status data for a date range
 *
 * @category Basic
 */

import { GarminClient } from '../../client/garmin-client.js';
import { formatError } from '../../utils/response-helpers.js';
import { BaseDirectTool } from '../base/BaseDirectTool.js';
import { GetHrvHistoryParams } from '../../types/tool-params.js';
import { ToolResult } from '../../types/garmin-types.js';

export class HrvTools extends BaseDirectTool {
  constructor(garminClient: GarminClient) {
    super(garminClient);
  }

  /**
   * Retrieve HRV status history for a date range to analyze long-term recovery trends
   *
   * Returns nightly HRV summaries including weeklyAvg, lastNightAvg, lastNight5MinHigh,
   * baseline bands, and Garmin's recovery status (BALANCED, UNBALANCED, LOW, NONE).
   * Supports up to 365 days. Fetches in 90-day chunks automatically.
   *
   * @param params.startDate - Start of range in YYYY-MM-DD format (required)
   * @param params.endDate   - End of range in YYYY-MM-DD format (defaults to today)
   * @param params.includeBaseline - Include Garmin baseline bands in response (default: true)
   */
  async getHrvHistory(params: GetHrvHistoryParams): Promise<ToolResult> {
    if (!params?.startDate) {
      return this.createErrorResponse('startDate is required (YYYY-MM-DD)');
    }

    const startDate = new Date(params.startDate);
    const endDate = params.endDate ? new Date(params.endDate) : new Date();
    const includeBaseline = params.includeBaseline !== false;

    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
      return this.createErrorResponse('Invalid date format. Use YYYY-MM-DD.');
    }

    const msPerDay = 86400000;
    const totalDays = Math.round((endDate.getTime() - startDate.getTime()) / msPerDay);
    if (totalDays < 0) {
      return this.createErrorResponse('startDate must be before endDate');
    }
    if (totalDays > 365) {
      return this.createErrorResponse('Date range cannot exceed 365 days');
    }

    try {
      const summaries = await this.garminClient.getHrvHistory(startDate, endDate);

      const withHrv = summaries.filter((s: HrvSummary) => s.lastNightAvg != null);

      // Optionally strip baseline to reduce payload size
      const processed = includeBaseline
        ? summaries
        : summaries.map(({ baseline: _b, ...rest }: HrvSummary) => rest);

      const stats = withHrv.length > 0 ? {
        count: withHrv.length,
        avgHrv: Math.round(withHrv.reduce((sum: number, s: HrvSummary) => sum + (s.lastNightAvg ?? 0), 0) / withHrv.length),
        minHrv: Math.min(...withHrv.map((s: HrvSummary) => s.lastNightAvg ?? 0)),
        maxHrv: Math.max(...withHrv.map((s: HrvSummary) => s.lastNightAvg ?? 0)),
        statusCounts: withHrv.reduce((acc: Record<string, number>, s: HrvSummary) => {
          acc[s.status ?? 'NONE'] = (acc[s.status ?? 'NONE'] ?? 0) + 1;
          return acc;
        }, {} as Record<string, number>),
      } : null;

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            startDate: startDate.toISOString().split('T')[0],
            endDate: endDate.toISOString().split('T')[0],
            totalDays: totalDays + 1,
            daysWithData: withHrv.length,
            stats,
            summaries: processed,
          }, null, 2),
        }],
      };
    } catch (error) {
      return this.createErrorResponse(
        formatError('api', 'get HRV history', error instanceof Error ? error : 'Unknown error')
      );
    }
  }
}

// Internal type for HRV summary records
interface HrvSummary {
  calendarDate?: string;
  weeklyAvg?: number | null;
  lastNightAvg?: number | null;
  lastNight5MinHigh?: number | null;
  baseline?: unknown;
  status?: string | null;
}
