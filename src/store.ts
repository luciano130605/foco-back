/**
 * Dónde se guardan los datos.
 * - MongoStore: producción (MongoDB Atlas, base "foco").
 * - MemoryStore: tests y desarrollo local sin base.
 */
import { MongoClient, type Collection, type Db } from 'mongodb'
import type { ExerciseT, RoutineT, SessionT, SettingsT } from './schemas.js'

export interface Profile {
  id: string
  name: string
  email: string
  heightCm: number
  age: number
  createdAt: string
}

export interface User {
  id: string
  email: string
  salt: string
  passHash: string
  profile: Profile
}

/** Todo lo de un usuario, para cargar la app en un celu nuevo. */
export interface Snapshot {
  profile: Profile
  routine: RoutineT | null
  settings: SettingsT | null
  exercises: ExerciseT[]
  sessions: SessionT[]
  bodyweight: { date: string; kg: number }[]
}

export interface Store {
  createUser(u: User): Promise<boolean>
  userByEmail(email: string): Promise<User | null>
  userById(id: string): Promise<User | null>
  snapshot(userId: string): Promise<Snapshot | null>
  putProfile(userId: string, p: Profile): Promise<void>
  putRoutine(userId: string, r: RoutineT): Promise<void>
  putSettings(userId: string, s: SettingsT): Promise<void>
  putExercise(userId: string, e: ExerciseT): Promise<void>
  putSession(userId: string, s: SessionT): Promise<void>
  deleteSession(userId: string, id: string): Promise<void>
  putBodyweight(userId: string, date: string, kg: number): Promise<void>
  deleteUser(userId: string): Promise<void>
  ping(): Promise<void>
  close(): Promise<void>
}

interface MemUser extends User {
  routine: RoutineT | null
  settings: SettingsT | null
  exercises: Map<string, ExerciseT>
  sessions: Map<string, SessionT>
  bodyweight: Map<string, number>
}

export class MemoryStore implements Store {
  private users = new Map<string, MemUser>()
  private get(id: string) {
    return this.users.get(id)
  }
  async createUser(u: User) {
    if ([...this.users.values()].some((x) => x.email === u.email)) return false
    this.users.set(u.id, { ...structuredClone(u), routine: null, settings: null, exercises: new Map(), sessions: new Map(), bodyweight: new Map() })
    return true
  }
  async userByEmail(email: string) {
    const u = [...this.users.values()].find((x) => x.email === email)
    return u ? this.publicUser(u) : null
  }
  async userById(id: string) {
    const u = this.get(id)
    return u ? this.publicUser(u) : null
  }
  private publicUser(u: MemUser): User {
    return structuredClone({ id: u.id, email: u.email, salt: u.salt, passHash: u.passHash, profile: u.profile })
  }
  async snapshot(userId: string) {
    const u = this.get(userId)
    if (!u) return null
    return structuredClone({
      profile: u.profile,
      routine: u.routine,
      settings: u.settings,
      exercises: [...u.exercises.values()],
      sessions: [...u.sessions.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
      bodyweight: [...u.bodyweight].map(([date, kg]) => ({ date, kg })).sort((a, b) => a.date.localeCompare(b.date)),
    })
  }
  async putProfile(userId: string, p: Profile) {
    const u = this.get(userId)
    if (u) u.profile = structuredClone(p)
  }
  async putRoutine(userId: string, r: RoutineT) {
    const u = this.get(userId)
    if (u) u.routine = structuredClone(r)
  }
  async putSettings(userId: string, s: SettingsT) {
    const u = this.get(userId)
    if (u) u.settings = structuredClone(s)
  }
  async putExercise(userId: string, e: ExerciseT) {
    this.get(userId)?.exercises.set(e.id, structuredClone(e))
  }
  async putSession(userId: string, s: SessionT) {
    this.get(userId)?.sessions.set(s.id, structuredClone(s))
  }
  async deleteSession(userId: string, id: string) {
    this.get(userId)?.sessions.delete(id)
  }
  async putBodyweight(userId: string, date: string, kg: number) {
    this.get(userId)?.bodyweight.set(date, Math.round(kg * 10) / 10)
  }
  async deleteUser(userId: string) {
    this.users.delete(userId)
  }
  async ping() {}
  async close() {}
}

const round1 = (kg: number) => Math.round(kg * 10) / 10

type UserDoc = {
  _id: string
  email: string
  salt: string
  passHash: string
  profile: Profile
  routine: RoutineT | null
  settings: SettingsT | null
  createdAt: Date
  updatedAt: Date
}
type ExerciseDoc = { userId: string; id: string; data: ExerciseT }
type SessionDoc = { userId: string; id: string; startedAt: string; data: SessionT }
type BodyweightDoc = { userId: string; date: string; kg: number }

const toUser = (d: UserDoc | null): User | null =>
  d ? { id: d._id, email: d.email, salt: d.salt, passHash: d.passHash, profile: d.profile } : null

/** Errores de clave duplicada de Mongo (email ya usado). */
const isDuplicate = (e: unknown) => typeof e === 'object' && e !== null && (e as { code?: number }).code === 11000

export class MongoStore implements Store {
  private users: Collection<UserDoc>
  private exercises: Collection<ExerciseDoc>
  private sessions: Collection<SessionDoc>
  private bodyweight: Collection<BodyweightDoc>

  private constructor(
    private client: MongoClient,
    db: Db,
  ) {
    this.users = db.collection<UserDoc>('users')
    this.exercises = db.collection<ExerciseDoc>('exercises')
    this.sessions = db.collection<SessionDoc>('sessions')
    this.bodyweight = db.collection<BodyweightDoc>('bodyweight')
  }

  /** Conecta y crea los índices (se puede llamar varias veces). La base sale de la URL o es "foco". */
  static async connect(url: string, dbName?: string) {
    const client = new MongoClient(url, { maxPoolSize: 5, serverSelectionTimeoutMS: 10_000 })
    await client.connect()
    const db = client.db(dbName ?? (new URL(url.replace(/^mongodb(\+srv)?:/, 'http:')).pathname.slice(1) || 'foco'))
    const store = new MongoStore(client, db)
    await Promise.all([
      store.users.createIndex({ email: 1 }, { unique: true }),
      store.exercises.createIndex({ userId: 1, id: 1 }, { unique: true }),
      store.sessions.createIndex({ userId: 1, id: 1 }, { unique: true }),
      store.sessions.createIndex({ userId: 1, startedAt: 1 }),
      store.bodyweight.createIndex({ userId: 1, date: 1 }, { unique: true }),
    ])
    return store
  }

  async createUser(u: User) {
    const now = new Date()
    try {
      await this.users.insertOne({
        _id: u.id,
        email: u.email,
        salt: u.salt,
        passHash: u.passHash,
        profile: u.profile,
        routine: null,
        settings: null,
        createdAt: now,
        updatedAt: now,
      })
      return true
    } catch (e) {
      if (isDuplicate(e)) return false
      throw e
    }
  }
  async userByEmail(email: string) {
    return toUser(await this.users.findOne({ email }))
  }
  async userById(id: string) {
    return toUser(await this.users.findOne({ _id: id }))
  }
  async snapshot(userId: string): Promise<Snapshot | null> {
    const u = await this.users.findOne({ _id: userId })
    if (!u) return null
    const [exercises, sessions, bodyweight] = await Promise.all([
      this.exercises.find({ userId }).toArray(),
      this.sessions.find({ userId }).sort({ startedAt: 1 }).toArray(),
      this.bodyweight.find({ userId }).sort({ date: 1 }).toArray(),
    ])
    return {
      profile: u.profile,
      routine: u.routine,
      settings: u.settings,
      exercises: exercises.map((e) => e.data),
      sessions: sessions.map((s) => s.data),
      bodyweight: bodyweight.map((b) => ({ date: b.date, kg: b.kg })),
    }
  }
  private async setUser(userId: string, fields: Partial<UserDoc>) {
    await this.users.updateOne({ _id: userId }, { $set: { ...fields, updatedAt: new Date() } })
  }
  async putProfile(userId: string, p: Profile) {
    await this.setUser(userId, { profile: p })
  }
  async putRoutine(userId: string, r: RoutineT) {
    await this.setUser(userId, { routine: r })
  }
  async putSettings(userId: string, s: SettingsT) {
    await this.setUser(userId, { settings: s })
  }
  async putExercise(userId: string, e: ExerciseT) {
    await this.exercises.updateOne({ userId, id: e.id }, { $set: { data: e } }, { upsert: true })
  }
  async putSession(userId: string, s: SessionT) {
    await this.sessions.updateOne({ userId, id: s.id }, { $set: { startedAt: s.startedAt, data: s } }, { upsert: true })
  }
  async deleteSession(userId: string, id: string) {
    await this.sessions.deleteOne({ userId, id })
  }
  async putBodyweight(userId: string, date: string, kg: number) {
    await this.bodyweight.updateOne({ userId, date }, { $set: { kg: round1(kg) } }, { upsert: true })
  }
  async deleteUser(userId: string) {
    await Promise.all([
      this.exercises.deleteMany({ userId }),
      this.sessions.deleteMany({ userId }),
      this.bodyweight.deleteMany({ userId }),
    ])
    await this.users.deleteOne({ _id: userId })
  }
  async ping() {
    await this.client.db('admin').command({ ping: 1 })
  }
  async close() {
    await this.client.close()
  }
}
