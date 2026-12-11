/**
 * Lista de ejercicios de wger.de para el conector de Claude (la app la baja por su cuenta).
 * La conversión es copia de foco/src/lib/domain/wger.ts: si cambia allá, cambiarla acá.
 * Imágenes y textos: wger.de, CC BY-SA 4.0.
 */
import type { ExerciseT } from './schemas.js'

type Muscle = ExerciseT['muscle']
type Equip = ExerciseT['equipment']

/** Un ejercicio del catálogo (de wger o propio del usuario). */
export interface CatalogExercise {
  id: string
  name: string
  muscle: Muscle
  equipment: Equip
  description?: string | undefined
  custom?: boolean
}

interface WgerExerciseInfo {
  id: number
  category: { id: number }
  equipment: { id: number }[]
  translations: { language: number; name: string; description: string }[]
}
interface WgerPage {
  count: number
  next: string | null
  results: WgerExerciseInfo[]
}

export const WGER_URL = 'https://wger.de/api/v2/exerciseinfo/?limit=200'
const LANG = { es: 4, en: 2 } as const

const CATEGORY: Record<number, Muscle> = {
  10: 'core',
  8: 'brazos',
  12: 'espalda',
  14: 'gemelos',
  15: 'cardio',
  11: 'pecho',
  9: 'piernas',
  13: 'hombros',
}

// Si trae varios equipos, gana el primero de esta lista (el que "define" el ejercicio).
const EQUIPMENT_PRIORITY: [number, Equip][] = [
  [1, 'barra'],
  [2, 'barra'],
  [3, 'mancuernas'],
  [12, 'polea'],
  [10, 'kettlebell'],
  [11, 'banda'],
  [5, 'pelota'],
  [6, 'cuerpo'],
  [7, 'cuerpo'],
  [4, 'cuerpo'],
  [8, 'cuerpo'],
  [9, 'cuerpo'],
]

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }

/** HTML de wger → texto plano. */
export function stripHtml(html: string): string {
  return html
    .replace(/<\/(p|li|h\d)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, code: string) => {
      if (code[0] === '#') {
        const n = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
        return Number.isFinite(n) ? String.fromCodePoint(n) : m
      }
      return ENTITIES[code.toLowerCase()] ?? m
    })
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim()
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export function fromWger(x: WgerExerciseInfo): CatalogExercise | null {
  const t =
    x.translations.find((t) => t.language === LANG.es && t.name.trim()) ??
    x.translations.find((t) => t.language === LANG.en && t.name.trim())
  const muscle = CATEGORY[x.category.id]
  if (!t || !muscle) return null
  const ids = new Set(x.equipment.map((e) => e.id))
  const equipment = EQUIPMENT_PRIORITY.find(([id]) => ids.has(id))?.[1] ?? 'maquina'
  const description = stripHtml(t.description)
  return {
    id: `wger-${x.id}`,
    name: capitalize(t.name.trim().replace(/\s+/g, ' ')),
    muscle,
    equipment,
    description: description || undefined,
  }
}

/** Los mismos de foco/src/lib/domain/catalog.ts, por si wger no responde. */
const f = (id: number, name: string, muscle: Muscle, equipment: Equip): CatalogExercise => ({ id: `wger-${id}`, name, muscle, equipment })
export const FALLBACK: readonly CatalogExercise[] = [
  f(73, 'Press de banca', 'pecho', 'barra'),
  f(537, 'Press inclinado con mancuernas', 'pecho', 'mancuernas'),
  f(566, 'Press de hombros con barra', 'hombros', 'barra'),
  f(194, 'Fondos en paralelas', 'pecho', 'cuerpo'),
  f(348, 'Elevación lateral con mancuernas', 'hombros', 'mancuernas'),
  f(1185, 'Extensión de tríceps en polea con cuerda', 'brazos', 'polea'),
  f(475, 'Dominadas', 'espalda', 'cuerpo'),
  f(83, 'Remo inclinado con barra', 'espalda', 'barra'),
  f(355, 'Jalón al pecho', 'espalda', 'maquina'),
  f(1639, 'Face pull inclinado con mancuernas', 'espalda', 'mancuernas'),
  f(92, 'Curl de bíceps con mancuerna', 'brazos', 'mancuernas'),
  f(272, 'Curl martillo', 'brazos', 'mancuernas'),
  f(615, 'Sentadillas', 'piernas', 'barra'),
  f(371, 'Prensa de piernas', 'piernas', 'maquina'),
  f(507, 'Peso muerto rumano con barra', 'piernas', 'barra'),
  f(366, 'Curl femoral sentado', 'piernas', 'maquina'),
  f(622, 'Elevación de talón de pie', 'gemelos', 'maquina'),
]

/** Sin tildes ni mayúsculas, para buscar. */
export const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()

const DAY_MS = 86_400_000
const RETRY_MS = 10 * 60_000

/**
 * Catálogo en memoria: se baja de wger la primera vez que hace falta y se renueva cada día.
 * Si wger no responde, sigue con lo último que tenía (o con la lista de respaldo).
 */
export class Catalog {
  private list: CatalogExercise[] = [...FALLBACK]
  private byId = new Map(this.list.map((e) => [e.id, e]))
  private loadedAt = 0
  private failedAt = 0
  private loading: Promise<void> | null = null

  constructor(
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
    private readonly now: () => number = Date.now,
  ) {}

  /** Lista lista para usar (baja de wger si hace falta). */
  async all(): Promise<CatalogExercise[]> {
    const t = this.now()
    const stale = t - this.loadedAt > DAY_MS
    const canRetry = t - this.failedAt > RETRY_MS
    if (stale && canRetry) {
      this.loading ??= this.load().finally(() => (this.loading = null))
      // La primera vez espera; después renueva en segundo plano.
      if (this.loadedAt === 0) await this.loading
    }
    return this.list
  }

  async get(id: string) {
    await this.all()
    return this.byId.get(id)
  }

  private async load() {
    try {
      const out: CatalogExercise[] = []
      let url: string | null = WGER_URL
      while (url) {
        const res: Response = await this.fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) })
        if (!res.ok) throw new Error(`wger respondió ${res.status}`)
        const page = (await res.json()) as WgerPage
        for (const x of page.results) {
          const e = fromWger(x)
          if (e) out.push(e)
        }
        url = page.next
      }
      if (out.length === 0) throw new Error('wger no devolvió ejercicios')
      this.list = out
      this.byId = new Map(out.map((e) => [e.id, e]))
      this.loadedAt = this.now()
    } catch (e) {
      this.failedAt = this.now()
      console.warn('foco-back: no pude bajar los ejercicios de wger', e)
    }
  }
}

/** Busca por palabras (todas tienen que aparecer en el nombre), músculo y equipo. */
export function search(
  list: readonly CatalogExercise[],
  q: { texto?: string | undefined; musculo?: Muscle | undefined; equipo?: Equip | undefined; limite: number },
) {
  const words = norm(q.texto ?? '')
    .split(/\s+/)
    .filter(Boolean)
  const hits = list.filter((e) => {
    if (q.musculo && e.muscle !== q.musculo) return false
    if (q.equipo && e.equipment !== q.equipo) return false
    const name = norm(e.name)
    return words.every((w) => name.includes(w))
  })
  // Primero los propios y los de nombre más corto (suelen ser el ejercicio "base").
  hits.sort((a, b) => Number(!!b.custom) - Number(!!a.custom) || a.name.length - b.name.length)
  return { total: hits.length, items: hits.slice(0, q.limite) }
}
