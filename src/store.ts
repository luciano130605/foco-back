/**
 * Dónde se guardan los datos.
 * - MongoStore: producción (MongoDB Atlas, base "foco").
 * - MemoryStore: tests y desarrollo local sin base.
 */
import { MongoClient, type Collection, type Db } from 'mongodb'
import type { ExerciseT, RoutineT, SessionT, SettingsT, ShareCreateT } from './schemas.js'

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

/** Rutina compartida: copia fija de los días elegidos, tal como estaban al crear el link. */
export interface Share extends ShareCreateT {
  id: string
  userId: string
  createdAt: string
}

/** Cuántos links guarda cada cuenta: al crear uno más se borra el más viejo. */
export const MAX_SHARES = 30

/** Asistentes que se conectan a Foco por el conector (OAuth + MCP). */
export const ASSISTANTS = ['claude', 'chatgpt', 'otro'] as const
export type Assistant = (typeof ASSISTANTS)[number]

/** Un asistente conectado a la cuenta: cuándo se conectó y cuándo la usó por última vez. */
export interface Connection {
  assistant: Assistant
  connectedAt: string
  lastUsedAt: string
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
  createShare(s: Share): Promise<void>
  getShare(id: string): Promise<Share | null>
  /** Los links de la cuenta, del más nuevo al más viejo. */
  listShares(userId: string): Promise<Share[]>
  deleteShare(userId: string, id: string): Promise<void>
  /** Anota que el asistente usó la cuenta (al conectarse o al renovar/usar el token). */
  touchConnection(userId: string, assistant: Assistant, at: string): Promise<void>
  listConnections(userId: string): Promise<Connection[]>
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
  private shares = new Map<string, Share>()
  private connections = new Map<string, Connection & { userId: string }>()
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
    for (const [id, sh] of this.shares) if (sh.userId === userId) this.shares.delete(id)
    for (const [id, c] of this.connections) if (c.userId === userId) this.connections.delete(id)
  }
  async createShare(sh: Share) {
    this.shares.set(sh.id, structuredClone(sh))
    for (const old of (await this.listShares(sh.userId)).slice(MAX_SHARES)) this.shares.delete(old.id)
  }
  async getShare(id: string) {
    const sh = this.shares.get(id)
    return sh ? structuredClone(sh) : null
  }
  async listShares(userId: string) {
    return [...this.shares.values()]
      .filter((x) => x.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((x) => structuredClone(x))
  }
  async deleteShare(userId: string, id: string) {
    if (this.shares.get(id)?.userId === userId) this.shares.delete(id)
  }
  async touchConnection(userId: string, assistant: Assistant, at: string) {
    const key = `${userId}:${assistant}`
    const old = this.connections.get(key)
    this.connections.set(key, { userId, assistant, connectedAt: old?.connectedAt ?? at, lastUsedAt: at })
  }
  async listConnections(userId: string) {
    return [...this.connections.values()]
      .filter((c) => c.userId === userId)
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))
      .map(({ assistant, connectedAt, lastUsedAt }) => ({ assistant, connectedAt, lastUsedAt }))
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
type ShareDoc = Omit<Share, 'id'> & { _id: string }
type ConnectionDoc = Connection & { _id: string; userId: string }

const toShare = ({ _id, ...rest }: ShareDoc): Share => ({ id: _id, ...rest })

const toUser = (d: UserDoc | null): User | null =>
  d ? { id: d._id, email: d.email, salt: d.salt, passHash: d.passHash, profile: d.profile } : null

/** Errores de clave duplicada de Mongo (email ya usado). */
const isDuplicate = (e: unknown) => typeof e === 'object' && e !== null && (e as { code?: number }).code === 11000

export class MongoStore implements Store {
  private users: Collection<UserDoc>
  private exercises: Collection<ExerciseDoc>
  private sessions: Collection<SessionDoc>
  private bodyweight: Collection<BodyweightDoc>
  private shares: Collection<ShareDoc>
  private connections: Collection<ConnectionDoc>

  private constructor(
    private client: MongoClient,
    db: Db,
  ) {
    this.users = db.collection<UserDoc>('users')
    this.exercises = db.collection<ExerciseDoc>('exercises')
    this.sessions = db.collection<SessionDoc>('sessions')
    this.bodyweight = db.collection<BodyweightDoc>('bodyweight')
    this.shares = db.collection<ShareDoc>('shares')
    this.connections = db.collection<ConnectionDoc>('connections')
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
      store.shares.createIndex({ userId: 1, createdAt: -1 }),
      store.connections.createIndex({ userId: 1 }),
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
      this.shares.deleteMany({ userId }),
      this.connections.deleteMany({ userId }),
    ])
    await this.users.deleteOne({ _id: userId })
  }
  async createShare(sh: Share) {
    const { id, ...rest } = sh
    await this.shares.insertOne({ _id: id, ...rest })
    const old = await this.shares.find({ userId: sh.userId }, { projection: { _id: 1 } }).sort({ createdAt: -1 }).skip(MAX_SHARES).toArray()
    if (old.length) await this.shares.deleteMany({ _id: { $in: old.map((o) => o._id) } })
  }
  async getShare(id: string) {
    const d = await this.shares.findOne({ _id: id })
    return d ? toShare(d) : null
  }
  async listShares(userId: string) {
    return (await this.shares.find({ userId }).sort({ createdAt: -1 }).toArray()).map(toShare)
  }
  async deleteShare(userId: string, id: string) {
    await this.shares.deleteOne({ _id: id, userId })
  }
  async touchConnection(userId: string, assistant: Assistant, at: string) {
    await this.connections.updateOne(
      { _id: `${userId}:${assistant}` },
      { $set: { lastUsedAt: at }, $setOnInsert: { userId, assistant, connectedAt: at } },
      { upsert: true },
    )
  }
  async listConnections(userId: string) {
    const docs = await this.connections.find({ userId }).sort({ lastUsedAt: -1 }).toArray()
    return docs.map(({ assistant, connectedAt, lastUsedAt }) => ({ assistant, connectedAt, lastUsedAt }))
  }
  async ping() {
    await this.client.db('admin').command({ ping: 1 })
  }
  async close() {
    await this.client.close()
  }
}
