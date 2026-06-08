/**
 * StrengthWorkoutBuilder Service
 *
 * Builds Garmin Connect workout payloads for strength training.
 * The garmin-connect library has no strength model, so the payload is
 * hand-built from verified captured values (see strength_workout_schema.md).
 *
 * Key design decisions:
 * - Weight is optional — lifter logs actual load on the watch (avoids lb↔kg display bug)
 * - Reps use native conditionTypeId 10 ("reps") — verified working via captured JSON
 * - Sets are a RepeatGroupDTO; >1 exercise in a block = superset
 * - Rest steps use lap.button so the user controls when to start the next set
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

// --- Garmin enum constants (captured from real workouts) -----------------------

const SPORT_STRENGTH = { sportTypeId: 5, sportTypeKey: 'strength_training', displayOrder: 5 };

const STEP_WARMUP  = { stepTypeId: 1, stepTypeKey: 'warmup',    displayOrder: 1 };
const STEP_INTERVAL = { stepTypeId: 3, stepTypeKey: 'interval', displayOrder: 3 };
const STEP_REST    = { stepTypeId: 5, stepTypeKey: 'rest',      displayOrder: 5 };
const STEP_REPEAT  = { stepTypeId: 6, stepTypeKey: 'repeat',    displayOrder: 6 };

const END_LAP  = { conditionTypeId: 1,  conditionTypeKey: 'lap.button', displayOrder: 1,  displayable: true  };
const END_TIME = { conditionTypeId: 2,  conditionTypeKey: 'time',       displayOrder: 2,  displayable: true  };
const END_ITER = { conditionTypeId: 7,  conditionTypeKey: 'iterations', displayOrder: 7,  displayable: false };
const END_REPS = { conditionTypeId: 10, conditionTypeKey: 'reps',       displayOrder: 10, displayable: true  };

const TARGET_NONE = { workoutTargetTypeId: 1, workoutTargetTypeKey: 'no.target', displayOrder: 1 };

const UNIT_KG = { unitId: 8, unitKey: 'kilogram', factor: 1000.0    };
const UNIT_LB = { unitId: 9, unitKey: 'pound',    factor: 453.59237 };

const WEIGHT_UNIT_ALIASES: Record<string, 'kilogram' | 'pound'> = {
  pound: 'pound', pounds: 'pound', lb: 'pound', lbs: 'pound',
  kilogram: 'kilogram', kilograms: 'kilogram', kilo: 'kilogram', kilos: 'kilogram',
  kg: 'kilogram', kgs: 'kilogram',
};

// --- Public-facing input types -------------------------------------------------

export interface StrengthExercise {
  category: string;       // ALL_CAPS category key e.g. "SQUAT", "BENCH_PRESS"
  exerciseName: string;   // ALL_CAPS exercise key e.g. "BARBELL_BACK_SQUAT"
  reps?: number;          // mutually exclusive with seconds
  seconds?: number;       // for timed holds/planks
  weight?: number;
  weightUnit?: string;    // "kg", "lb", or Garmin canonical form
  note?: string;
}

export interface StrengthBlock {
  sets: number;
  exercises: StrengthExercise[];   // >1 = superset
  restAfterSet?: boolean;          // default true
}

export interface StrengthWorkoutSpec {
  name: string;
  description?: string;
  blocks: StrengthBlock[];
  includeWarmup?: boolean;         // default true
}

// --- Internal helpers ----------------------------------------------------------

function normalizeWeightUnit(unit: string): 'kilogram' | 'pound' {
  const key = unit.trim().toLowerCase();
  const canonical = WEIGHT_UNIT_ALIASES[key];
  if (!canonical) {
    throw new Error(`Unknown weight unit "${unit}". Use "kg"/"kilogram" or "lb"/"pound".`);
  }
  return canonical;
}

function weightUnitObj(unit: 'kilogram' | 'pound') {
  return unit === 'kilogram' ? UNIT_KG : UNIT_LB;
}

function intervalStep(ex: StrengthExercise, order: number): Record<string, any> {
  if (ex.reps == null && ex.seconds == null) {
    throw new Error(`Exercise "${ex.exerciseName}": must specify either reps or seconds.`);
  }
  const [endCond, endVal] =
    ex.reps != null ? [END_REPS, ex.reps] : [END_TIME, ex.seconds!];

  const step: Record<string, any> = {
    type: 'ExecutableStepDTO',
    stepOrder: order,
    stepType: STEP_INTERVAL,
    endCondition: endCond,
    endConditionValue: endVal,
    targetType: TARGET_NONE,
    category: ex.category,
    exerciseName: ex.exerciseName,
  };
  if (ex.note) step.description = ex.note;
  if (ex.weight != null) {
    const unit = normalizeWeightUnit(ex.weightUnit ?? 'kg');
    step.weightValue = ex.weight;
    step.weightUnit = weightUnitObj(unit);
  }
  return step;
}

function restStep(order: number): Record<string, any> {
  return {
    type: 'ExecutableStepDTO',
    stepOrder: order,
    stepType: STEP_REST,
    endCondition: END_LAP,
    endConditionValue: 0,
    targetType: TARGET_NONE,
  };
}

function warmupStep(order: number): Record<string, any> {
  return {
    type: 'ExecutableStepDTO',
    stepOrder: order,
    stepType: STEP_WARMUP,
    endCondition: END_LAP,
    endConditionValue: 0,
    targetType: TARGET_NONE,
  };
}

// --- Main builder --------------------------------------------------------------

let _order = 0;
function nextOrder(): number { return ++_order; }

export function buildStrengthWorkout(spec: StrengthWorkoutSpec): Record<string, any> {
  if (!spec.blocks || spec.blocks.length === 0) {
    throw new Error('Workout must have at least one block.');
  }

  _order = 0;
  const steps: Record<string, any>[] = [];

  if (spec.includeWarmup !== false) {
    steps.push(warmupStep(nextOrder()));
  }

  for (const block of spec.blocks) {
    if (block.sets < 1) throw new Error('A block needs at least 1 set.');
    if (!block.exercises || block.exercises.length === 0) {
      throw new Error('A block needs at least 1 exercise.');
    }

    if (block.sets === 1) {
      // Single set: emit exercise steps inline, no repeat wrapper
      for (const ex of block.exercises) {
        steps.push(intervalStep(ex, nextOrder()));
      }
      continue;
    }

    // Multiple sets: wrap in RepeatGroupDTO
    const groupOrder = nextOrder();
    const children: Record<string, any>[] = [];
    for (const ex of block.exercises) {
      children.push(intervalStep(ex, nextOrder()));
    }
    if (block.restAfterSet !== false) {
      children.push(restStep(nextOrder()));
    }

    steps.push({
      type: 'RepeatGroupDTO',
      stepOrder: groupOrder,
      stepType: STEP_REPEAT,
      numberOfIterations: block.sets,
      endCondition: END_ITER,
      endConditionValue: block.sets,
      smartRepeat: false,
      skipLastRestStep: false,
      workoutSteps: children,
    });
  }

  const payload: Record<string, any> = {
    workoutName: spec.name,
    sportType: SPORT_STRENGTH,
    estimatedDurationInSecs: 0,
    workoutSegments: [
      {
        segmentOrder: 1,
        sportType: SPORT_STRENGTH,
        workoutSteps: steps,
      },
    ],
  };

  if (spec.description) {
    payload.description = spec.description;
  }

  return payload;
}

export function summarizeStrengthWorkout(spec: StrengthWorkoutSpec): string {
  const lines: string[] = [`# ${spec.name}`];
  if (spec.includeWarmup !== false) lines.push('  warmup (press lap to start)');

  for (const block of spec.blocks) {
    const names = block.exercises
      .map((ex) => {
        const base = ex.exerciseName;
        const vol = ex.reps != null ? `${ex.reps} reps` : `${ex.seconds}s`;
        const wt =
          ex.weight != null
            ? ` @ ${ex.weight}${(ex.weightUnit ?? 'kg').toLowerCase().startsWith('k') ? 'kg' : 'lb'}`
            : '';
        return `${base} ${vol}${wt}`;
      })
      .join(' + ');
    const tag = block.exercises.length > 1 ? 'superset' : 'exercise';
    lines.push(`  ${block.sets}×  ${names}   (${tag})`);
  }

  if (spec.description) lines.push(`  notes: ${spec.description}`);
  return lines.join('\n');
}
