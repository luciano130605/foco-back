import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Catalog } from '../src/catalog.js'
import { buildServer } from '../src/server.js'
import { MemoryStore } from '../src/store.js'

const BASE = 'https://api.foco.test'
const CLAUDE_REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const REDIRECT = CLAUDE_REDIRECT
const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'

// wger falso: dos páginas.
const ex = (id: number, cat: number, equip: number[], es: string, desc = '') => ({
  id,
  category: { id: cat },
  equipment: equip.map((id) => ({ id })),
  images: [],
  translations: [{ language: 4, name: es, description: desc }],
})
let wgerCalls = 0
const fakeFetch = (async (url: string) => {
  wgerCalls++
  const second = String(url).includes('page=2')
  const body = second
    ? { count: 3, next: null, results: [ex(615, 9, [1], 'Sentadillas')] }
    : {
        count: 3,
        next: 'https://wger.de/api/v2/exerciseinfo/?limit=200&page=2',
        results: [ex(73, 11, [1], 'Press de banca', '<p>Acostado en el banco.</p>'), ex(537, 11, [3], 'Press inclinado con mancuernas')],
      }
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}) as typeof fetch

let app: Awaited<ReturnType<typeof buildServer>>
beforeAll(async () => {
  app = await buildServer(new MemoryStore(), {
    jwtSecret: 'x'.repeat(40),
    origins: ['https://foco.lucianodelapena.com'],
    publicUrl: BASE,
    catalog: new Catalog(fakeFetch),
  })
})
afterAll(() => app.close())

const form = (o: Record<string, string>) => ({
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  payload: new URLSearchParams(o).toString(),
})
const verifier = 'v'.repeat(50)
const challenge = createHash('sha256').update(verifier).digest('base64url')

async function account(email: string) {
  const r = await app.inject({ method: 'POST', url: '/auth/register', payload: { name: 'Luciano', email, password: 'clave-larga-1' } })
  return r.json().token as string
}

/** Hace todo el ingreso como lo haría Claude y devuelve los tokens. */
async function connect(email: string, password = 'clave-larga-1', REDIRECT = CLAUDE_REDIRECT, clientName = 'Claude') {
  const reg = await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: clientName, redirect_uris: [REDIRECT] } })
  expect(reg.statusCode).toBe(201)
  const clientId = reg.json().client_id as string
  const params = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'abc',
    scope: 'rutina',
    resource: `${BASE}/mcp`,
  }
  const page = await app.inject({ method: 'GET', url: `/oauth/authorize?${new URLSearchParams(params)}` })
  expect(page.statusCode).toBe(200)
  expect(page.body).toContain('Entrar y permitir')
  const login = await app.inject({ method: 'POST', url: '/oauth/authorize', ...form({ ...params, email, password }) })
  if (login.statusCode !== 302) return { login, clientId, params }
  const to = new URL(login.headers.location as string)
  expect(to.origin + to.pathname).toBe(REDIRECT)
  expect(to.searchParams.get('state')).toBe('abc')
  const code = to.searchParams.get('code')!
  const tok = await app.inject({
    method: 'POST',
    url: '/oauth/token',
    ...form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier }),
  })
  return { login, clientId, params, code, tok }
}

let rpcId = 0
async function rpc(token: string, method: string, params?: unknown) {
  const r = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: ++rpcId, method, ...(params ? { params } : {}) },
  })
  return r
}
async function call(token: string, name: string, args: unknown = {}) {
  const r = await rpc(token, 'tools/call', { name, arguments: args })
  expect(r.statusCode).toBe(200)
  const res = r.json().result
  return { isError: res.isError as boolean, text: res.content[0].text as string, data: res.isError ? null : JSON.parse(res.content[0].text) }
}

describe('descubrimiento y OAuth', () => {
  it('publica los datos que busca Claude', async () => {
    const pr = (await app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource' })).json()
    expect(pr).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] })
    const as = (await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })).json()
    expect(as).toMatchObject({ issuer: BASE, token_endpoint: `${BASE}/oauth/token`, registration_endpoint: `${BASE}/oauth/register`, code_challenge_methods_supported: ['S256'] })
  })
  it('sin token, /mcp responde 401 con la dirección de los metadatos', async () => {
    const r = await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'initialize' } })
    expect(r.statusCode).toBe(401)
    expect(r.headers['www-authenticate']).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource"`)
  })
  it('no registra direcciones de vuelta ajenas', async () => {
    const r = await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: ['https://malo.com/cb'] } })
    expect(r.statusCode).toBe(400)
    const r2 = await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: ['http://claude.ai/cb'] } })
    expect(r2.statusCode).toBe(400)
  })
  it('entra con la cuenta de Foco y da tokens que sirven solo para /mcp', async () => {
    const appToken = await account('oauth@foco.com')
    const { tok, code, clientId } = await connect('oauth@foco.com')
    expect(tok!.statusCode).toBe(200)
    const t = tok!.json()
    expect(t).toMatchObject({ token_type: 'Bearer', expires_in: 3600 })
    // El código no se puede usar dos veces.
    const again = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      ...form({ grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier }),
    })
    expect(again.json().error).toBe('invalid_grant')
    // El token del conector no abre la app, y el de la app no abre el conector.
    expect((await app.inject({ method: 'GET', url: '/me/snapshot', headers: { authorization: `Bearer ${t.access_token}` } })).statusCode).toBe(401)
    expect((await rpc(appToken, 'ping')).statusCode).toBe(401)
    expect((await rpc(t.access_token, 'ping')).json()).toMatchObject({ result: {} })
    // Se renueva con el refresh_token.
    const ref = await app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'refresh_token', refresh_token: t.refresh_token }) })
    expect(ref.statusCode).toBe(200)
    expect((await rpc(ref.json().access_token, 'ping')).statusCode).toBe(200)
    // El refresh no sirve como token de acceso.
    expect((await rpc(t.refresh_token, 'ping')).statusCode).toBe(401)
  })
  it('rechaza contraseña incorrecta y PKCE equivocado', async () => {
    await account('pkce@foco.com')
    const bad = await connect('pkce@foco.com', 'otra-clave-123')
    expect(bad.login.statusCode).toBe(401)
    expect(bad.login.body).toContain('incorrectos')

    const ok = await connect('pkce@foco.com')
    expect(ok.tok!.statusCode).toBe(200)
    const { params } = ok
    const login = await app.inject({ method: 'POST', url: '/oauth/authorize', ...form({ ...params, email: 'pkce@foco.com', password: 'clave-larga-1' }) })
    const code = new URL(login.headers.location as string).searchParams.get('code')!
    const r = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      ...form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: params.client_id, code_verifier: 'w'.repeat(50) }),
    })
    expect(r.json().error).toBe('invalid_grant')
  })
  it('no vuelve a una dirección que el cliente no registró', async () => {
    const reg = (await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [REDIRECT] } })).json()
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://claude.ai/otra', code_challenge: challenge, code_challenge_method: 'S256' })
    const r = await app.inject({ method: 'GET', url: `/oauth/authorize?${q}` })
    expect(r.statusCode).toBe(400)
  })
})

describe('herramientas', () => {
  let token: string
  let appToken: string
  beforeAll(async () => {
    appToken = await account('rutina@foco.com')
    token = (await connect('rutina@foco.com')).tok!.json().access_token
  })

  it('initialize y tools/list', async () => {
    const init = (await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })).json()
    expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'foco' }, capabilities: { tools: {} } })
    expect(init.result.serverInfo.icons[0]).toMatchObject({ mimeType: 'image/svg+xml' })
    expect(init.result.serverInfo.icons[0].src).toMatch(/\/favicon\.svg$/)
    const notif = await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', method: 'notifications/initialized' } })
    expect(notif.statusCode).toBe(202)
    const names = (await rpc(token, 'tools/list')).json().result.tools.map((t: { name: string }) => t.name)
    expect(names).toEqual(['ver_rutina', 'buscar_ejercicios', 'ver_ejercicio', 'guardar_dia', 'quitar_dia', 'ver_entrenos'])
    expect((await rpc(token, 'nada')).json().error.code).toBe(-32601)
  })

  it('busca en el catálogo de wger sin tildes', async () => {
    const r = await call(token, 'buscar_ejercicios', { texto: 'PRESS', musculo: 'pecho' })
    expect(r.data.ejercicios.map((e: { id: string }) => e.id)).toEqual(['wger-73', 'wger-537'])
    const s = await call(token, 'buscar_ejercicios', { texto: 'sentadilla' })
    expect(s.data.ejercicios[0]).toMatchObject({ id: 'wger-615', musculo: 'piernas', equipo: 'barra' })
    const f = await call(token, 'ver_ejercicio', { ejercicioId: 'wger-73' })
    expect(f.data.comoSeHace).toBe('Acostado en el banco.')
  })

  it('guarda y quita días, y la app los ve', async () => {
    const empty = await call(token, 'ver_rutina')
    expect(empty.data.rutina.dias).toEqual([])
    const g = await call(token, 'guardar_dia', {
      dia: 'lunes',
      nombre: 'Empuje',
      foco: 'Pecho',
      ejercicios: [
        { ejercicioId: 'wger-73', series: 4, reps: 8 },
        { ejercicioId: 'wger-537', series: 3, reps: null },
      ],
    })
    expect(g.isError).toBe(false)
    expect(g.data.antes).toBe('descanso')
    await call(token, 'guardar_dia', { dia: 'jueves', nombre: 'Piernas', foco: 'Piernas', ejercicios: [{ ejercicioId: 'wger-615', series: 5, reps: 5 }] })

    const snap = (await app.inject({ method: 'GET', url: '/me/snapshot', headers: { authorization: `Bearer ${appToken}` } })).json()
    expect(snap.routine).toEqual({
      days: [
        { weekday: 0, name: 'Empuje', focus: 'Pecho', exercises: [{ exerciseId: 'wger-73', sets: 4, reps: 8 }, { exerciseId: 'wger-537', sets: 3, reps: null }] },
        { weekday: 3, name: 'Piernas', focus: 'Piernas', exercises: [{ exerciseId: 'wger-615', sets: 5, reps: 5 }] },
      ],
    })

    const v = await call(token, 'ver_rutina')
    expect(v.data.rutina.dias[0].ejercicios[0]).toMatchObject({ nombre: 'Press de banca', series: 4, reps: 8 })
    expect(v.data.rutina.dias[0].ejercicios[1].reps).toBe('al fallo')
    expect(v.data.rutina.descanso).toEqual(['martes', 'miercoles', 'viernes', 'sabado', 'domingo'])

    const q = await call(token, 'quitar_dia', { dia: 'jueves' })
    expect(q.data.antes.nombre).toBe('Piernas')
    expect((await call(token, 'ver_rutina')).data.rutina.dias).toHaveLength(1)
  })

  it('no guarda ejercicios que no existen ni datos raros', async () => {
    const r = await call(token, 'guardar_dia', { dia: 'martes', nombre: 'X', foco: '', ejercicios: [{ ejercicioId: 'wger-999999', series: 3, reps: 10 }] })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('wger-999999')
    const r2 = await call(token, 'guardar_dia', { dia: 'feriado', nombre: 'X', foco: '', ejercicios: [] })
    expect(r2.isError).toBe(true)
    const r3 = await call(token, 'guardar_dia', { dia: 'martes', nombre: 'X', foco: '', ejercicios: [{ ejercicioId: 'wger-73', series: 99, reps: 10 }] })
    expect(r3.isError).toBe(true)
  })

  it('muestra los entrenos recientes con pesos', async () => {
    const today = new Date().toISOString().slice(0, 10)
    const s = {
      id: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
      date: today,
      dayName: 'Empuje',
      focus: 'Pecho',
      plan: [{ exerciseId: 'wger-73', sets: 2, reps: 8 }],
      sets: [
        { exerciseId: 'wger-73', weightKg: 50, reps: 8, doneAt: `${today}T21:00:00Z` },
        { exerciseId: 'wger-73', weightKg: 52.5, reps: 7, doneAt: `${today}T21:03:00Z` },
      ],
      startedAt: `${today}T20:50:00Z`,
      finishedAt: `${today}T21:30:00Z`,
    }
    await app.inject({ method: 'PUT', url: `/me/sessions/${s.id}`, headers: { authorization: `Bearer ${appToken}` }, payload: s })
    const r = await call(token, 'ver_entrenos', { semanas: 2 })
    expect(r.data.entrenos[0]).toMatchObject({ fecha: today, ejercicios: [{ nombre: 'Press de banca', series: ['50 kg × 8', '52.5 kg × 7'] }] })
  })

  it('baja wger una sola vez', () => {
    expect(wgerCalls).toBe(2)
  })

  it('sirve el ícono de Foco en el dominio', async () => {
    const svg = await app.inject({ method: 'GET', url: '/favicon.svg' })
    expect(svg.statusCode).toBe(200)
    expect(svg.headers['content-type']).toContain('image/svg+xml')
    for (const url of ['/favicon.ico', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png']) {
      const r = await app.inject({ method: 'GET', url })
      expect(r.statusCode).toBe(200)
      expect(r.rawPayload.subarray(1, 4).toString()).toBe('PNG')
    }
    const home = await app.inject({ method: 'GET', url: '/' })
    expect(home.body).toContain('rel="icon"')
  })
})

describe('asistentes conectados', () => {
  const list = async (appToken: string) => {
    const r = await app.inject({ method: 'GET', url: '/me/connections', headers: { authorization: `Bearer ${appToken}` } })
    expect(r.statusCode).toBe(200)
    return r.json() as { assistant: string; connectedAt: string; lastUsedAt: string; active: boolean }[]
  }

  it('sin conectar no hay ninguno, y pide sesión de la app', async () => {
    const appToken = await account('nadie@foco.com')
    expect(await list(appToken)).toEqual([])
    expect((await app.inject({ method: 'GET', url: '/me/connections' })).statusCode).toBe(401)
  })

  it('anota Claude al conectarse', async () => {
    const appToken = await account('claude@foco.com')
    const { tok } = await connect('claude@foco.com')
    expect(tok!.statusCode).toBe(200)
    const [c, ...rest] = await list(appToken)
    expect(rest).toEqual([])
    expect(c).toMatchObject({ assistant: 'claude', active: true })
    // El token del conector no sirve para ver esto (es de la app).
    const r = await app.inject({ method: 'GET', url: '/me/connections', headers: { authorization: `Bearer ${tok!.json().access_token}` } })
    expect(r.statusCode).toBe(401)
  })

  it('ChatGPT se puede conectar y queda anotado aparte', async () => {
    const appToken = await account('gpt@foco.com')
    const { tok, login } = await connect('gpt@foco.com', 'clave-larga-1', CHATGPT_REDIRECT, 'ChatGPT')
    expect(login.statusCode).toBe(302)
    expect(tok!.statusCode).toBe(200)
    const r = await rpc(tok!.json().access_token, 'tools/list')
    expect(r.statusCode).toBe(200)
    await connect('gpt@foco.com')
    const got = await list(appToken)
    expect(got.map((c) => c.assistant).sort()).toEqual(['chatgpt', 'claude'])
    expect(got.every((c) => c.active)).toBe(true)
  })

  it('la pantalla de ingreso nombra al asistente aunque no mande nombre', async () => {
    const reg = (await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [CHATGPT_REDIRECT] } })).json()
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: CHATGPT_REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })
    const page = await app.inject({ method: 'GET', url: `/oauth/authorize?${q}` })
    expect(page.body).toContain('ChatGPT quiere ver y editar tu rutina')
  })

  it('un refresh token de antes (sin asistente) cuenta como Claude', async () => {
    const appToken = await account('viejo@foco.com')
    const me = (await app.inject({ method: 'GET', url: '/me/snapshot', headers: { authorization: `Bearer ${appToken}` } })).json()
    const old = app.jwt.sign({ sub: me.profile.id, typ: 'refresh', jti: 'x1' }, { expiresIn: '90d' })
    const r = await app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'refresh_token', refresh_token: old }) })
    expect(r.statusCode).toBe(200)
    expect((await list(appToken)).map((c) => c.assistant)).toEqual(['claude'])
    // El refresh nuevo ya dice qué asistente es.
    const again = await app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'refresh_token', refresh_token: r.json().refresh_token }) })
    expect(again.statusCode).toBe(200)
    expect((await list(appToken)).map((c) => c.assistant)).toEqual(['claude'])
  })

  it('al borrar la cuenta se borran sus conexiones', async () => {
    const store = new MemoryStore()
    await store.touchConnection('u1', 'claude', '2026-01-01T00:00:00.000Z')
    await store.touchConnection('u1', 'claude', '2026-02-01T00:00:00.000Z')
    expect(await store.listConnections('u1')).toEqual([
      { assistant: 'claude', connectedAt: '2026-01-01T00:00:00.000Z', lastUsedAt: '2026-02-01T00:00:00.000Z' },
    ])
    await store.deleteUser('u1')
    expect(await store.listConnections('u1')).toEqual([])
  })
})
