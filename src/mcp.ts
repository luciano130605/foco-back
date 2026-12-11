/**
 * Servidor MCP (Streamable HTTP, sin sesión): Claude lee y edita la rutina desde un conector.
 * Cada pedido es un POST a /mcp con JSON-RPC y el token que dio /oauth/token.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { iconList } from './icons.js'
import { search, type Catalog, type CatalogExercise } from './catalog.js'
import { assistantOf, protectedResourceUrl, type OAuthConfig } from './oauth.js'
import { MuscleGroup, Equipment, Routine, type RoutineT } from './schemas.js'
import type { Store } from './store.js'

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26']
const DIAS = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'domingo'] as const
const DIA_LABEL = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo']

const Dia = z.enum(DIAS)

const INSTRUCTIONS = `Foco es la app de gimnasio de la persona. Con estas herramientas ves y editás su rutina semanal \
(un día por día de la semana; los días sin entreno son descanso) y leés sus entrenos anteriores para ajustar series y pesos. \
Los ejercicios salen del catálogo de wger: buscá el id con buscar_ejercicios antes de usarlo. \
La rutina solo guarda series y repeticiones; el peso se anota en la app al entrenar, así que los pesos sugeridos van en tu respuesta. \
Antes de cambiar la rutina, mostrá la propuesta y esperá que la persona diga que sí. Los cambios se ven en la app al abrirla.`

interface ToolDef {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: Record<string, boolean | string>
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const diaProp = { type: 'string', enum: [...DIAS], description: 'Día de la semana, sin tilde.' }

export const TOOLS: ToolDef[] = [
  {
    name: 'ver_rutina',
    title: 'Ver rutina',
    description: 'Devuelve la rutina semanal completa (días, ejercicios, series y repeticiones) y los datos básicos de la persona (edad, altura, último peso corporal).',
    inputSchema: obj({}),
    annotations: { title: 'Ver rutina', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'buscar_ejercicios',
    title: 'Buscar ejercicios',
    description:
      'Busca en el catálogo de ejercicios (wger, en español cuando hay traducción, y los ejercicios propios de la persona). Todas las palabras de "texto" tienen que estar en el nombre. Devuelve id, nombre, músculo y equipo. Usá el id en guardar_dia.',
    inputSchema: obj({
      texto: { type: 'string', description: 'Palabras del nombre, por ejemplo "press banca" o "curl".' },
      musculo: { type: 'string', enum: MuscleGroup.options },
      equipo: { type: 'string', enum: Equipment.options },
      limite: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
    }),
    annotations: { title: 'Buscar ejercicios', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'ver_ejercicio',
    title: 'Ver ejercicio',
    description: 'Devuelve la ficha de un ejercicio por su id: nombre, músculo, equipo y cómo se hace.',
    inputSchema: obj({ ejercicioId: { type: 'string' } }, ['ejercicioId']),
    annotations: { title: 'Ver ejercicio', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'guardar_dia',
    title: 'Guardar día de la rutina',
    description:
      'Crea o reemplaza un día de la rutina con estos ejercicios, en este orden. Devuelve cómo quedó el día y cómo estaba antes, para poder volver atrás. Pedile el sí a la persona antes de usarla.',
    inputSchema: obj(
      {
        dia: diaProp,
        nombre: { type: 'string', maxLength: 40, description: 'Nombre corto del día: "Empuje", "Tirón", "Piernas"…' },
        foco: { type: 'string', maxLength: 120, description: 'Músculos que trabaja, para mostrar: "Pecho · Hombros · Tríceps".' },
        ejercicios: {
          type: 'array',
          maxItems: 30,
          items: obj(
            {
              ejercicioId: { type: 'string', description: 'Id de buscar_ejercicios, por ejemplo "wger-73".' },
              series: { type: 'integer', minimum: 1, maximum: 20 },
              reps: { type: ['integer', 'null'], minimum: 1, maximum: 100, description: 'Repeticiones objetivo; null = al fallo.' },
            },
            ['ejercicioId', 'series', 'reps'],
          ),
        },
      },
      ['dia', 'nombre', 'foco', 'ejercicios'],
    ),
    annotations: { title: 'Guardar día', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'quitar_dia',
    title: 'Pasar un día a descanso',
    description: 'Saca un día de la rutina (queda de descanso). Devuelve cómo estaba, para poder volver atrás. Pedile el sí a la persona antes de usarla.',
    inputSchema: obj({ dia: diaProp }, ['dia']),
    annotations: { title: 'Pasar a descanso', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'ver_entrenos',
    title: 'Ver entrenos',
    description:
      'Devuelve los entrenos de las últimas semanas con cada serie hecha (peso en kg y repeticiones), para ver progreso y sugerir pesos. Se puede filtrar por un ejercicio.',
    inputSchema: obj({
      semanas: { type: 'integer', minimum: 1, maximum: 26, default: 4 },
      ejercicioId: { type: 'string' },
    }),
    annotations: { title: 'Ver entrenos', readOnlyHint: true, openWorldHint: false },
  },
]

const Args = {
  buscar_ejercicios: z.object({
    texto: z.string().max(100).optional(),
    musculo: MuscleGroup.optional(),
    equipo: Equipment.optional(),
    limite: z.number().int().min(1).max(50).default(20),
  }),
  ver_ejercicio: z.object({ ejercicioId: z.string().min(1).max(80) }),
  guardar_dia: z.object({
    dia: Dia,
    nombre: z.string().trim().min(1).max(40),
    foco: z.string().trim().max(120),
    ejercicios: z
      .array(
        z.object({
          ejercicioId: z.string().min(1).max(80),
          series: z.number().int().min(1).max(20),
          reps: z.number().int().min(1).max(100).nullable(),
        }),
      )
      .max(30),
  }),
  quitar_dia: z.object({ dia: Dia }),
  ver_entrenos: z.object({ semanas: z.number().int().min(1).max(26).default(4), ejercicioId: z.string().max(80).optional() }),
}

class ToolError extends Error {}

function parseArgs<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data ?? {})
  if (!r.success) throw new ToolError(r.error.issues.map((i) => `${i.path.join('.') || 'argumentos'}: ${i.message}`).join('; '))
  return r.data
}

type Json = Record<string, unknown>
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

export async function registerMcp(app: FastifyInstance, store: Store, catalog: Catalog, cfg: OAuthConfig) {
  const resource = `${cfg.publicUrl}/mcp`

  // Último uso de cada asistente: se anota como mucho cada 10 minutos por cuenta.
  const lastTouch = new Map<string, number>()
  const touch = (userId: string, assistant: ReturnType<typeof assistantOf>) => {
    const key = `${userId}:${assistant}`
    const now = Date.now()
    if (now - (lastTouch.get(key) ?? 0) < 10 * 60_000) return
    if (lastTouch.size > 5000) lastTouch.clear()
    lastTouch.set(key, now)
    store.touchConnection(userId, assistant, new Date(now).toISOString()).catch((e) => app.log.error(e))
  }

  const authUser = async (req: FastifyRequest) => {
    const h = req.headers.authorization
    const token = h?.startsWith('Bearer ') ? h.slice(7) : ''
    if (!token) return null
    try {
      const p = app.jwt.verify<{ sub: string; typ?: string; aud?: string; as?: string }>(token)
      if (p.typ !== 'mcp' || p.aud !== resource) return null
      const user = await store.userById(p.sub)
      if (user) touch(user.id, assistantOf(p.as))
      return user
    } catch {
      return null
    }
  }

  /** Ejercicios de wger + los propios de la persona. */
  const exercisesFor = async (userId: string) => {
    const [list, snap] = await Promise.all([catalog.all(), store.snapshot(userId)])
    const custom: CatalogExercise[] = (snap?.exercises ?? []).map((e) => ({ ...e, custom: true }))
    return { list: [...custom, ...list], snap }
  }

  const describeDay = (d: RoutineT['days'][number], byId: Map<string, CatalogExercise>) => ({
    dia: DIAS[d.weekday],
    nombre: d.name,
    foco: d.focus,
    ejercicios: d.exercises.map((p) => {
      const e = byId.get(p.exerciseId)
      return {
        ejercicioId: p.exerciseId,
        nombre: e?.name ?? '(ejercicio que ya no está en el catálogo)',
        musculo: e?.muscle,
        equipo: e?.equipment,
        series: p.sets,
        reps: p.reps ?? 'al fallo',
      }
    }),
  })

  const describeRoutine = (r: RoutineT | null, byId: Map<string, CatalogExercise>) => {
    const days = [...(r?.days ?? [])].sort((a, b) => a.weekday - b.weekday)
    const used = new Set(days.map((d) => d.weekday))
    return {
      dias: days.map((d) => describeDay(d, byId)),
      descanso: DIAS.filter((_, i) => !used.has(i)),
    }
  }

  const tools: Record<string, (userId: string, args: unknown) => Promise<Json>> = {
    async ver_rutina(userId) {
      const { list, snap } = await exercisesFor(userId)
      const byId = new Map(list.map((e) => [e.id, e]))
      const last = snap?.bodyweight.at(-1)
      return {
        perfil: {
          nombre: snap?.profile.name,
          edad: snap?.profile.age || null,
          alturaCm: snap?.profile.heightCm || null,
          pesoCorporalKg: last ? { kg: last.kg, fecha: last.date } : null,
        },
        rutina: describeRoutine(snap?.routine ?? null, byId),
      }
    },

    async buscar_ejercicios(userId, raw) {
      const a = parseArgs(Args.buscar_ejercicios, raw)
      const { list } = await exercisesFor(userId)
      const { total, items } = search(list, a)
      return {
        total,
        ejercicios: items.map((e) => ({ id: e.id, nombre: e.name, musculo: e.muscle, equipo: e.equipment, ...(e.custom ? { propio: true } : {}) })),
      }
    },

    async ver_ejercicio(userId, raw) {
      const a = parseArgs(Args.ver_ejercicio, raw)
      const { list } = await exercisesFor(userId)
      const e = list.find((x) => x.id === a.ejercicioId)
      if (!e) throw new ToolError(`No encontré el ejercicio ${a.ejercicioId}.`)
      return { id: e.id, nombre: e.name, musculo: e.muscle, equipo: e.equipment, comoSeHace: e.description ?? null }
    },

    async guardar_dia(userId, raw) {
      const a = parseArgs(Args.guardar_dia, raw)
      const { list, snap } = await exercisesFor(userId)
      const byId = new Map(list.map((e) => [e.id, e]))
      const missing = a.ejercicios.filter((x) => !byId.has(x.ejercicioId)).map((x) => x.ejercicioId)
      if (missing.length) throw new ToolError(`No encontré estos ejercicios: ${missing.join(', ')}. Buscalos con buscar_ejercicios.`)
      const weekday = DIAS.indexOf(a.dia)
      const days = snap?.routine?.days ?? []
      const before = days.find((d) => d.weekday === weekday)
      const day = {
        weekday,
        name: a.nombre,
        focus: a.foco,
        exercises: a.ejercicios.map((x) => ({ exerciseId: x.ejercicioId, sets: x.series, reps: x.reps })),
      }
      const routine = Routine.parse({ days: [...days.filter((d) => d.weekday !== weekday), day].sort((x, y) => x.weekday - y.weekday) })
      await store.putRoutine(userId, routine)
      return {
        guardado: `${DIA_LABEL[weekday]} guardado.`,
        dia: describeDay(day, byId),
        antes: before ? describeDay(before, byId) : 'descanso',
      }
    },

    async quitar_dia(userId, raw) {
      const a = parseArgs(Args.quitar_dia, raw)
      const { list, snap } = await exercisesFor(userId)
      const byId = new Map(list.map((e) => [e.id, e]))
      const weekday = DIAS.indexOf(a.dia)
      const days = snap?.routine?.days ?? []
      const before = days.find((d) => d.weekday === weekday)
      if (!before) return { guardado: `${DIA_LABEL[weekday]} ya era de descanso.` }
      await store.putRoutine(userId, { days: days.filter((d) => d.weekday !== weekday) })
      return { guardado: `${DIA_LABEL[weekday]} quedó de descanso.`, antes: describeDay(before, byId) }
    },

    async ver_entrenos(userId, raw) {
      const a = parseArgs(Args.ver_entrenos, raw)
      const { list, snap } = await exercisesFor(userId)
      const byId = new Map(list.map((e) => [e.id, e]))
      const since = new Date(Date.now() - a.semanas * 7 * 86_400_000).toISOString().slice(0, 10)
      const sessions = (snap?.sessions ?? []).filter((s) => s.date >= since)
      const out = sessions
        .map((s) => {
          const ids = [...new Set(s.sets.map((x) => x.exerciseId))].filter((id) => !a.ejercicioId || id === a.ejercicioId)
          return {
            fecha: s.date,
            dia: s.dayName,
            terminado: s.finishedAt !== null,
            ejercicios: ids.map((id) => ({
              ejercicioId: id,
              nombre: byId.get(id)?.name ?? id,
              series: s.sets.filter((x) => x.exerciseId === id).map((x) => `${x.weightKg} kg × ${x.reps}`),
            })),
          }
        })
        .filter((s) => s.ejercicios.length > 0)
      return { desde: since, entrenos: out }
    },
  }

  const handle = async (msg: unknown, userId: string): Promise<Json | null> => {
    if (typeof msg !== 'object' || msg === null || (msg as Json).jsonrpc !== '2.0') return rpcError(null, -32600, 'Pedido inválido')
    const { id, method, params } = msg as { id?: unknown; method?: unknown; params?: Json }
    const isNotification = id === undefined
    if (typeof method !== 'string') return isNotification ? null : rpcError(id, -32600, 'Pedido inválido')
    if (isNotification) return null // notifications/initialized, cancelled… no hace falta responder

    switch (method) {
      case 'initialize': {
        const asked = typeof params?.protocolVersion === 'string' ? params.protocolVersion : ''
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'foco', title: 'Foco', version: '1.0.0', websiteUrl: 'https://foco.lucianodelapena.com', icons: iconList(cfg.publicUrl) },
            instructions: INSTRUCTIONS,
          },
        }
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
      case 'tools/call': {
        const name = typeof params?.name === 'string' ? params.name : ''
        const fn = tools[name]
        if (!fn) return rpcError(id, -32602, `Herramienta desconocida: ${name}`)
        try {
          const data = await fn(userId, params?.arguments)
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data, null, 1) }], isError: false } }
        } catch (e) {
          if (e instanceof ToolError) return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: e.message }], isError: true } }
          app.log.error(e)
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Error del servidor de Foco. Probá de nuevo.' }], isError: true } }
        }
      }
      default:
        return rpcError(id, -32601, `Método no soportado: ${method}`)
    }
  }

  app.post('/mcp', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const user = await authUser(req)
    if (!user)
      return reply
        .status(401)
        .header('www-authenticate', `Bearer resource_metadata="${protectedResourceUrl(cfg)}", scope="rutina"`)
        .send({ error: 'invalid_token' })
    const body = req.body
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => handle(m, user.id)))).filter((x) => x !== null)
      return out.length ? reply.send(out) : reply.status(202).send()
    }
    const out = await handle(body, user.id)
    return out ? reply.send(out) : reply.status(202).send()
  })

  // Sin sesiones ni avisos del servidor: GET (stream) y DELETE (cerrar sesión) no aplican.
  const notAllowed = async (_req: FastifyRequest, reply: import('fastify').FastifyReply) =>
    reply.status(405).header('allow', 'POST').send({ error: 'Usá POST' })
  app.get('/mcp', notAllowed)
  app.delete('/mcp', notAllowed)
}
