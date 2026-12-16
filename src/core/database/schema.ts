import Dexie, { Table } from 'dexie';
import {
  WorkoutPlan,
  WorkoutSession,
  EquipmentProfile,
  PerformanceMetric,
  PersonalRecord,
  AppSettings
} from '@/types';

export class WorkoutDatabase extends Dexie {
  workouts!: Table<WorkoutPlan>;
  sessions!: Table<WorkoutSession>;
  equipment!: Table<EquipmentProfile>;
  metrics!: Table<PerformanceMetric>;
  records!: Table<PersonalRecord>;
  settings!: Table<AppSettings & { id?: string }>;

  constructor() {
    super('WorkoutDatabase');

    this.version(1).stores({
      workouts: 'id, name, equipmentType, difficulty, isTemplate, createdAt, modifiedAt, *tags',
      sessions: 'id, workoutId, equipmentId, startTime, endTime, &[workoutId+startTime]',
      equipment: 'id, name, type, bluetoothId, createdAt, lastConnected',
      metrics: 'id, sessionId, metricType, timestamp, equipmentType, &[sessionId+timestamp]',
      records: 'id, metricType, equipmentType, achievedAt, sessionId',
      settings: 'id'
    });

    // Add hooks for data validation and defaults
    this.workouts.hook('creating', (_primKey, obj) => {
      obj.createdAt = obj.createdAt || Date.now();
      obj.modifiedAt = obj.modifiedAt || Date.now();
      obj.totalDuration = obj.steps.reduce((total, step) => total + step.duration, 0);
    });

    // Dexie applies the object returned by an 'updating' hook as additional modifications
    // (mutating `modifications` has no effect).
    this.workouts.hook('updating', (modifications) => {
      const mods = modifications as Partial<WorkoutPlan>;
      const extra: Partial<WorkoutPlan> = { modifiedAt: Date.now() };
      if (mods.steps) {
        extra.totalDuration = mods.steps.reduce((total, step) => total + step.duration, 0);
      }
      return extra;
    });

    this.sessions.hook('creating', (_primKey, obj) => {
      obj.startTime = obj.startTime || Date.now();
    });

    this.equipment.hook('creating', (_primKey, obj) => {
      obj.createdAt = obj.createdAt || Date.now();
    });
  }
}

export const db = new WorkoutDatabase();