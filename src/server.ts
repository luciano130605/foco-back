import cors from '@fastify/cors'
import jwt from '@fastify/jwt'
import rateLimit from '@fastify/rate-limit'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { randomInt, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { checkPassword, hashPassword } from './auth.js'
import { Catalog } from './catalog.js'
import { registerIcons } from './icons.js'
import { registerMcp } from './mcp.js'
import { registerOAuth } from './oauth.js'
import {
  BodyWeight,
  Exercise,
  Login,
  ProfileUpdate,
  Register,
  Routine,
  Settings,
  ShareCreate,
  WorkoutSession,
} from './schemas.js'
import type { Profile, Share, Store } from './store.js'

export interface Config {
  jwtSecret: string
  origins: (string | RegExp)[]
  /** Duración del token. La app lo renueva sola mientras se usa. */
  tokenTtl?: string
  /** Dirección pública de la API, para el conector de Claude (OAuth + MCP). */
  publicUrl?: string
  /** Hosts a los que OAuth puede volver (los de Claude y ChatGPT). */
  redirectHosts?: string[]
  /** Catálogo de ejercicios para el conector (en tests, uno con fetch falso). */
  catalog?: Catalog
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    /** typ: sin typ = token de la app; 'mcp', 'refresh', 'code', 'client' = conector de Claude. */
    payload: { sub: string; typ?: string; [k: string]: unknown }
    user: { sub: string; typ?: string; [k: string]: unknown }
  }
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data)
  if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '))
  return r.data
}

const IdParam = z.object({ id: z.string().min(1).max(80) })
const ShareParam = z.object({ id: z.string().regex(/^[A-Za-z0-9]{10}$/) })

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
/** Id corto para el link (10 letras, ~58 bits: no se puede adivinar). */
const shareId = () => Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')

/** Lo que ve cualquiera con el link: la rutina y nada de la cuenta. */
const publicShare = (sh: Share) => ({ id: sh.id, title: sh.title, createdAt: sh.createdAt, days: sh.days, exercises: sh.exercises })
/** Lo que dura el acceso de un asistente sin usarse (igual que su refresh token). */
const CONNECTION_DAYS = 90
const DateParam = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })

export async function buildServer(store: Store, cfg: Config) {
  const app = Fastify({ logger: process.env.NODE_ENV === 'production', bodyLimit: 1_000_000, trustProxy: true })

  await app.register(cors, { origin: cfg.origins, methods: ['GET', 'PUT', 'POST', 'DELETE'] })
  await app.register(jwt, { secret: cfg.jwtSecret, sign: { expiresIn: cfg.tokenTtl ?? '60d' } })
  await app.register(rateLimit, { global: false })
  // El ingreso de OAuth manda formularios comunes.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)))
  })

  app.setErrorHandler((err: Error, _req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message })
    const status = (err as { statusCode?: number }).statusCode
    if (status && status < 500) return reply.status(status).send({ error: err.message })
    app.log.error(err)
    return reply.status(500).send({ error: 'Error del servidor' })
  })

  const auth = async (req: FastifyRequest) => {
    try {
      await req.jwtVerify()
    } catch {
      throw new HttpError(401, 'Sesión vencida. Entrá de nuevo.')
    }
    // Los tokens del conector de Claude no sirven para la app.
    if (req.user.typ) throw new HttpError(401, 'Sesión vencida. Entrá de nuevo.')
    const user = await store.userById(req.user.sub)
    if (!user) throw new HttpError(401, 'La cuenta ya no existe.')
    return user
  }
  const session = (reply: FastifyReply, id: string, email: string, profile: Profile) => ({
    token: reply.server.jwt.sign({ sub: id }),
    user: { id, email },
    profile,
  })

  app.get('/health', async () => {
    await store.ping()
    return { ok: true }
  })

  const authLimit = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }

  app.post('/auth/register', authLimit, async (req, reply) => {
    const body = parse(Register, req.body)
    const { salt, passHash } = await hashPassword(body.password)
    const id = randomUUID()
    const profile: Profile = { id, name: body.name, email: body.email, heightCm: 0, age: 0, createdAt: new Date().toISOString() }
    if (!(await store.createUser({ id, email: body.email, salt, passHash, profile })))
      throw new HttpError(409, 'Ya hay una cuenta con ese email.')
    return reply.status(201).send(session(reply, id, body.email, profile))
  })

  app.post('/auth/login', authLimit, async (req, reply) => {
    const body = parse(Login, req.body)
    const user = await store.userByEmail(body.email)
    // Siempre calculamos el hash, exista o no el usuario, para no revelar qué emails hay.
    const ok = await checkPassword(body.password, user?.salt ?? '00', user?.passHash ?? 'scrypt:00')
    if (!user || !ok) throw new HttpError(401, 'Email o contraseña incorrectos.')
    return session(reply, user.id, user.email, user.profile)
  })

  /** Token nuevo mientras la app se use (así no vence nunca a alguien activo). */
  app.post('/auth/refresh', async (req, reply) => {
    const user = await auth(req)
    return session(reply, user.id, user.email, user.profile)
  })

  app.get('/me/snapshot', async (req) => {
    const user = await auth(req)
    return store.snapshot(user.id)
  })

  app.put('/me/profile', async (req) => {
    const user = await auth(req)
    const p = parse(ProfileUpdate, req.body)
    // id, email y fecha de alta los pone el servidor.
    const profile = { ...user.profile, ...p }
    await store.putProfile(user.id, profile)
    return profile
  })

  app.put('/me/routine', async (req) => {
    const user = await auth(req)
    await store.putRoutine(user.id, parse(Routine, req.body))
    return { ok: true }
  })

  app.put('/me/settings', async (req) => {
    const user = await auth(req)
    await store.putSettings(user.id, parse(Settings, req.body))
    return { ok: true }
  })

  app.put('/me/exercises/:id', async (req) => {
    const user = await auth(req)
    const { id } = parse(IdParam, req.params)
    const e = parse(Exercise, req.body)
    if (e.id !== id) throw new HttpError(400, 'El id no coincide.')
    await store.putExercise(user.id, e)
    return { ok: true }
  })

  app.put('/me/sessions/:id', async (req) => {
    const user = await auth(req)
    const { id } = parse(IdParam, req.params)
    const s = parse(WorkoutSession, req.body)
    if (s.id !== id) throw new HttpError(400, 'El id no coincide.')
    await store.putSession(user.id, s)
    return { ok: true }
  })

  app.delete('/me/sessions/:id', async (req) => {
    const user = await auth(req)
    const { id } = parse(IdParam, req.params)
    await store.deleteSession(user.id, id)
    return { ok: true }
  })

  app.put('/me/bodyweight/:date', async (req) => {
    const user = await auth(req)
    const { date } = parse(DateParam, req.params)
    const { kg } = parse(BodyWeight, req.body)
    await store.putBodyweight(user.id, date, kg)
    return { ok: true }
  })

  /* ---------- rutinas compartidas ---------- */

  /** Crea un link con una copia de los días elegidos. Solo guarda la rutina: ni email ni entrenos. */
  app.post('/me/shares', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const user = await auth(req)
    const body = parse(ShareCreate, req.body)
    // Solo los ejercicios que usan los días.
    const used = new Set(body.days.flatMap((d) => d.exercises.map((e) => e.exerciseId)))
    const share: Share = {
      id: shareId(),
      userId: user.id,
      createdAt: new Date().toISOString(),
      title: body.title,
      days: body.days,
      exercises: body.exercises.filter((e, i, all) => used.has(e.id) && all.findIndex((x) => x.id === e.id) === i),
    }
    await store.createShare(share)
    return reply.status(201).send(publicShare(share))
  })

  app.get('/me/shares', async (req) => {
    const user = await auth(req)
    return (await store.listShares(user.id)).map((sh) => ({ id: sh.id, title: sh.title, createdAt: sh.createdAt, days: sh.days.length }))
  })

  app.delete('/me/shares/:id', async (req) => {
    const user = await auth(req)
    const { id } = parse(ShareParam, req.params)
    await store.deleteShare(user.id, id)
    return { ok: true }
  })

  /** Público: lo abre cualquiera que tenga el link, con o sin cuenta. */
  app.get('/shares/:id', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const p = ShareParam.safeParse(req.params)
    const sh = p.success ? await store.getShare(p.data.id) : null
    if (!sh) throw new HttpError(404, 'Ese link no existe o lo dejaron de compartir.')
    return publicShare(sh)
  })

  /* ---------- asistentes conectados ---------- */

  /**
   * Qué asistentes (Claude, ChatGPT) usaron el conector de esta cuenta y cuándo.
   * Un asistente renueva su acceso al menos cada 90 días mientras siga conectado;
   * si pasó más, el acceso ya venció y hay que volver a conectarlo.
   */
  app.get('/me/connections', async (req) => {
    const user = await auth(req)
    const cutoff = Date.now() - CONNECTION_DAYS * 86_400_000
    return (await store.listConnections(user.id)).map((c) => ({
      ...c,
      active: Date.parse(c.lastUsedAt) >= cutoff,
    }))
  })

  /** Borra la cuenta y todos sus datos. */
  app.delete('/me', async (req) => {
    const user = await auth(req)
    await store.deleteUser(user.id)
    return { ok: true }
  })

  const oauth = {
    publicUrl: (cfg.publicUrl ?? 'http://localhost:8080').replace(/\/+$/, ''),
    redirectHosts: cfg.redirectHosts ?? ['claude.ai', 'claude.com', 'chatgpt.com'],
  }
  registerIcons(app)
  await registerOAuth(app, store, oauth)
  await registerMcp(app, store, cfg.catalog ?? new Catalog(), oauth)

  return app
}
