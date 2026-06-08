/**
 * @fileoverview Garmin Connect strength workout creation tool
 *
 * Provides tools for creating structured strength workouts and scheduling them
 * to the Garmin Connect calendar. Supports exercises, supersets, sets/reps or
 * timed holds, and optional weight logging.
 *
 * Tools provided:
 * - createStrengthWorkout: Create a strength workout with exercises and schedule it
 *
 * @category Tracking
 * @see ../../services/strengthWorkoutBuilder for payload construction
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { GarminClient } from '../../client/garmin-client.js';
import { buildStrengthWorkout, summarizeStrengthWorkout } from '../../services/strengthWorkoutBuilder.js';
import type { StrengthExercise, StrengthBlock, StrengthWorkoutSpec } from '../../services/strengthWorkoutBuilder.js';
import { ToolResult } from '../../types/garmin-types.js';
import { logger } from '../../utils/logger.js';
import { CreateStrengthWorkoutParams } from '../../types/tool-params.js';

export class StrengthWorkoutTools {
  constructor(private garminClient: GarminClient) {}

  async createStrengthWorkout(params: CreateStrengthWorkoutParams): Promise<ToolResult> {
    try {
      if (!params?.name?.trim()) {
        return this.error('name is required');
      }
      if (!params.blocks || params.blocks.length === 0) {
        return this.error('blocks is required and must have at least one entry');
      }

      // Validate each block
      for (let i = 0; i < params.blocks.length; i++) {
        const b = params.blocks[i];
        if (b.sets < 1) return this.error(`blocks[${i}].sets must be ≥ 1`);
        if (!b.exercises || b.exercises.length === 0) {
          return this.error(`blocks[${i}].exercises must have at least one exercise`);
        }
        for (let j = 0; j < b.exercises.length; j++) {
          const ex = b.exercises[j];
          if (!ex.category) return this.error(`blocks[${i}].exercises[${j}].category is required`);
          if (!ex.exerciseName) return this.error(`blocks[${i}].exercises[${j}].exerciseName is required`);
          if (ex.reps == null && ex.seconds == null) {
            return this.error(`blocks[${i}].exercises[${j}]: either reps or seconds is required`);
          }
        }
      }

      // Map params to builder types
      const spec: StrengthWorkoutSpec = {
        name: params.name.trim(),
        description: params.description,
        includeWarmup: params.includeWarmup !== false,
        blocks: params.blocks.map((b) => ({
          sets: b.sets,
          restAfterSet: b.restAfterSet !== false,
          exercises: b.exercises.map((ex) => ({
            category: ex.category,
            exerciseName: ex.exerciseName,
            reps: ex.reps,
            seconds: ex.seconds,
            weight: ex.weight,
            weightUnit: ex.weightUnit,
            note: ex.note,
          } as StrengthExercise)),
        } as StrengthBlock)),
      };

      const payload = buildStrengthWorkout(spec);
      const preview = summarizeStrengthWorkout(spec);

      logger.debug('Creating strength workout', { name: spec.name });

      const response = await this.garminClient.createWorkout(payload as any);
      const workoutId = (response as any)?.workoutId;

      if (!workoutId) {
        return this.error('Workout was created but no workoutId was returned by Garmin');
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                success: true,
                workoutId,
                name: params.name,
                preview,
                message: `Strength workout created (id ${workoutId}). Use schedule_workout to put it on the calendar.`,
              },
              null,
              2
            ),
          },
        ],
      };
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('createStrengthWorkout failed', { error: msg });
      return this.error(`Failed to create strength workout: ${msg}`);
    }
  }

  private error(message: string): ToolResult {
    return {
      content: [{ type: 'text' as const, text: JSON.stringify({ error: message }, null, 2) }],
      isError: true,
    };
  }
}
