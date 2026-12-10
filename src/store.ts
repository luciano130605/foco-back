/**
 * Dónde se guardan los datos.
 * - PgStore: producción. Todo vive en el esquema "foco" (la base es compartida con otros proyectos).
 * - MemoryStore: tests y desarrollo local sin base.
 */
import pg from 'pg'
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
    this.get(userId)?.bodyweight.set(date, kg)
  }
  async deleteUser(userId: string) {
    this.users.delete(userId)
  }
  async ping() {}
  async close() {}
}

const SCHEMA = `
  create schema if not exists foco;
  create table if not exists foco.users (
    id         uuid primary key,
    email      text not null unique,
    salt       text not null,
    pass_hash  text not null,
    profile    jsonb not null,
    routine    jsonb,
    settings   jsonb,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  );
  create table if not exists foco.exercises (
    user_id uuid not null references foco.users(id) on delete cascade,
    id      text not null,
    data    jsonb not null,
    primary key (user_id, id)
  );
  create table if not exists foco.sessions (
    user_id    uuid not null references foco.users(id) on delete cascade,
    id         uuid not null,
    started_at text not null,
    data       jsonb not null,
    updated_at timestamptz not null default now(),
    primary key (user_id, id)
  );
  create table if not exists foco.bodyweight (
    user_id uuid not null references foco.users(id) on delete cascade,
    date    date not null,
    kg      numeric(5, 1) not null,
    primary key (user_id, date)
  );
`

type UserRow = { id: string; email: string; salt: string; pass_hash: string; profile: Profile }
const toUser = (r: UserRow | undefined): User | null =>
  r ? { id: r.id, email: r.email, salt: r.salt, passHash: r.pass_hash, profile: r.profile } : null

export class PgStore implements Store {
  private constructor(private pool: pg.Pool) {}

  static async connect(url: string) {
    // TLS si la URL lo pide (sslmode=…) o PGSSL=true. La base gestionada usa certificado propio.
    const wantsTls = /[?&]sslmode=(require|verify-ca|verify-full|prefer)/.test(url) || process.env.PGSSL === 'true'
    const clean = url.replace(/([?&])sslmode=[^&]*&?/, '$1').replace(/[?&]$/, '')
    const pool = new pg.Pool({ connectionString: clean, ssl: wantsTls ? { rejectUnauthorized: false } : undefined, max: 5 })
    await pool.query(SCHEMA)
    return new PgStore(pool)
  }

  async createUser(u: User) {
    const r = await this.pool.query(
      `insert into foco.users (id, email, salt, pass_hash, profile) values ($1, $2, $3, $4, $5)
       on conflict (email) do nothing`,
      [u.id, u.email, u.salt, u.passHash, u.profile],
    )
    return r.rowCount === 1
  }
  async userByEmail(email: string) {
    return toUser((await this.pool.query<UserRow>('select id, email, salt, pass_hash, profile from foco.users where email = $1', [email])).rows[0])
  }
  async userById(id: string) {
    return toUser((await this.pool.query<UserRow>('select id, email, salt, pass_hash, profile from foco.users where id = $1', [id])).rows[0])
  }
  async snapshot(userId: string) {
    const [u, ex, se, bw] = await Promise.all([
      this.pool.query<{ profile: Profile; routine: RoutineT | null; settings: SettingsT | null }>(
        'select profile, routine, settings from foco.users where id = $1',
        [userId],
      ),
      this.pool.query<{ data: ExerciseT }>('select data from foco.exercises where user_id = $1', [userId]),
      this.pool.query<{ data: SessionT }>('select data from foco.sessions where user_id = $1 order by started_at', [userId]),
      this.pool.query<{ date: string; kg: string }>(
        `select to_char(date, 'YYYY-MM-DD') as date, kg from foco.bodyweight where user_id = $1 order by date`,
        [userId],
      ),
    ])
    const row = u.rows[0]
    if (!row) return null
    return {
      profile: row.profile,
      routine: row.routine,
      settings: row.settings,
      exercises: ex.rows.map((r) => r.data),
      sessions: se.rows.map((r) => r.data),
      bodyweight: bw.rows.map((r) => ({ date: r.date, kg: Number(r.kg) })),
    }
  }
  private async setColumn(userId: string, col: 'profile' | 'routine' | 'settings', value: unknown) {
    await this.pool.query(`update foco.users set ${col} = $2, updated_at = now() where id = $1`, [userId, value])
  }
  putProfile(userId: string, p: Profile) {
    return this.setColumn(userId, 'profile', p)
  }
  putRoutine(userId: string, r: RoutineT) {
    return this.setColumn(userId, 'routine', r)
  }
  putSettings(userId: string, s: SettingsT) {
    return this.setColumn(userId, 'settings', s)
  }
  async putExercise(userId: string, e: ExerciseT) {
    await this.pool.query(
      `insert into foco.exercises (user_id, id, data) values ($1, $2, $3)
       on conflict (user_id, id) do update set data = excluded.data`,
      [userId, e.id, e],
    )
  }
  async putSession(userId: string, s: SessionT) {
    await this.pool.query(
      `insert into foco.sessions (user_id, id, started_at, data) values ($1, $2, $3, $4)
       on conflict (user_id, id) do update set started_at = excluded.started_at, data = excluded.data, updated_at = now()`,
      [userId, s.id, s.startedAt, s],
    )
  }
  async deleteSession(userId: string, id: string) {
    await this.pool.query('delete from foco.sessions where user_id = $1 and id = $2', [userId, id])
  }
  async putBodyweight(userId: string, date: string, kg: number) {
    await this.pool.query(
      `insert into foco.bodyweight (user_id, date, kg) values ($1, $2, $3)
       on conflict (user_id, date) do update set kg = excluded.kg`,
      [userId, date, kg],
    )
  }
  async deleteUser(userId: string) {
    await this.pool.query('delete from foco.users where id = $1', [userId])
  }
  async ping() {
    await this.pool.query('select 1')
  }
  async close() {
    await this.pool.end()
  }
}
