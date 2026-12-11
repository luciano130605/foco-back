/**
 * Validación de todo lo que manda la app. Copia los tipos de foco/src/lib/domain/types.ts:
 * si cambian allá, cambiarlos acá.
 */
import { z } from 'zod'

const id = z.string().trim().min(1).max(80)
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const isoTime = z.string().min(1).max(40)
const text = (max: number) => z.string().trim().max(max)

export const MuscleGroup = z.enum(['pecho', 'espalda', 'piernas', 'gemelos', 'hombros', 'brazos', 'core', 'cardio'])
export const Equipment = z.enum(['barra', 'mancuernas', 'maquina', 'polea', 'cuerpo', 'kettlebell', 'banda', 'pelota'])

export const Exercise = z.object({
  id: id.startsWith('mio-'),
  name: text(80).min(1),
  muscle: MuscleGroup,
  equipment: Equipment,
  custom: z.literal(true),
  imageUrl: z.string().url().max(500).optional(),
  description: text(4000).optional(),
})

export const PlannedExercise = z.object({
  exerciseId: id,
  sets: z.number().int().min(1).max(20),
  reps: z.number().int().min(1).max(100).nullable(),
})

export const RoutineDay = z.object({
  weekday: z.number().int().min(0).max(6),
  name: text(40).min(1),
  focus: text(120),
  exercises: z.array(PlannedExercise).max(30),
})

export const Routine = z.object({
  days: z.array(RoutineDay).max(7).refine((d) => new Set(d.map((x) => x.weekday)).size === d.length, 'días repetidos'),
})

export const SetLog = z.object({
  exerciseId: id,
  weightKg: z.number().min(0).max(1000),
  reps: z.number().int().min(0).max(1000),
  doneAt: isoTime,
})

export const WorkoutSession = z.object({
  id: z.string().uuid(),
  date: isoDate,
  dayName: text(40),
  focus: text(120),
  plan: z.array(PlannedExercise).max(30),
  sets: z.array(SetLog).max(500),
  startedAt: isoTime,
  finishedAt: isoTime.nullable(),
})

export const BodyWeight = z.object({ kg: z.number().min(20).max(400) })

export const ProfileUpdate = z.object({
  name: text(60).min(1),
  heightCm: z.number().int().min(0).max(260),
  age: z.number().int().min(0).max(120),
})

export const Settings = z.object({
  defaultRestSec: z.number().int().min(15).max(900),
  reminders: z.object({
    train: z.boolean(),
    time: z.string().regex(/^\d{2}:\d{2}$/),
    restEnd: z.boolean(),
    weeklySummary: z.boolean(),
    records: z.boolean(),
  }),
})

/** Ejercicio dentro de una rutina compartida: lo justo para mostrarlo e importarlo. */
export const SharedExercise = z.object({
  id,
  name: text(80).min(1),
  muscle: MuscleGroup,
  equipment: Equipment,
  custom: z.boolean(),
  // Solo fotos de wger: la página pública no carga imágenes de cualquier lado.
  imageUrl: z.string().url().max(500).startsWith('https://wger.de/').optional(),
})

/** Lo que manda la app para crear un link: una copia de los días elegidos. */
export const ShareCreate = z
  .object({
    title: text(60).min(1),
    days: z.array(RoutineDay).min(1).max(7).refine((d) => new Set(d.map((x) => x.weekday)).size === d.length, 'días repetidos'),
    exercises: z.array(SharedExercise).max(210),
  })
  .refine((s) => {
    const known = new Set(s.exercises.map((e) => e.id))
    return s.days.every((d) => d.exercises.every((e) => known.has(e.exerciseId)))
  }, 'falta algún ejercicio')

export const Register = z.object({
  name: text(60).min(1),
  email: z.string().trim().toLowerCase().email().max(120),
  password: z.string().min(8).max(200),
})

export const Login = z.object({
  email: z.string().trim().toLowerCase().max(120),
  password: z.string().min(1).max(200),
})

export type ExerciseT = z.infer<typeof Exercise>
export type RoutineT = z.infer<typeof Routine>
export type SessionT = z.infer<typeof WorkoutSession>
export type SettingsT = z.infer<typeof Settings>
export type ShareCreateT = z.infer<typeof ShareCreate>
