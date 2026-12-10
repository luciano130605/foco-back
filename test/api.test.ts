import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildServer } from '../src/server.js'
import { MemoryStore } from '../src/store.js'

let app: Awaited<ReturnType<typeof buildServer>>
beforeAll(async () => {
  app = await buildServer(new MemoryStore(), { jwtSecret: 'x'.repeat(40), origins: ['https://foco.lucianodelapena.com'] })
})
afterAll(() => app.close())

const sid = '1b4e28ba-2fa1-41d2-883f-0016d3cca427'
const session = {
  id: sid,
  date: '2026-12-10',
  dayName: 'Empuje',
  focus: 'Pecho',
  plan: [{ exerciseId: 'wger-73', sets: 4, reps: 8 }],
  sets: [{ exerciseId: 'wger-73', weightKg: 52.5, reps: 8, doneAt: '2026-12-10T21:00:00Z' }],
  startedAt: '2026-12-10T20:50:00Z',
  finishedAt: null,
}

async function register(email = 'luciano@mail.com') {
  const r = await app.inject({ method: 'POST', url: '/auth/register', payload: { name: 'Luciano', email, password: 'clave-larga-1' } })
  return { r, token: r.json().token as string }
}
const as = (token: string) => ({ authorization: `Bearer ${token}` })

describe('cuentas', () => {
  it('registra, no repite email y no devuelve la contraseña', async () => {
    const { r } = await register('a@b.com')
    expect(r.statusCode).toBe(201)
    expect(r.json().profile).toMatchObject({ name: 'Luciano', email: 'a@b.com', heightCm: 0 })
    expect(JSON.stringify(r.json())).not.toMatch(/clave|scrypt|salt/)
    const again = await register('A@B.com')
    expect(again.r.statusCode).toBe(409)
  })
  it('entra con la contraseña correcta y rechaza la incorrecta', async () => {
    await register('c@d.com')
    const bad = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'c@d.com', password: 'otra' } })
    expect(bad.statusCode).toBe(401)
    const ok = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'C@d.com', password: 'clave-larga-1' } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().token).toBeTruthy()
  })
  it('valida los datos', async () => {
    const r = await app.inject({ method: 'POST', url: '/auth/register', payload: { name: '', email: 'x', password: 'corta' } })
    expect(r.statusCode).toBe(400)
  })
  it('pide token en /me', async () => {
    expect((await app.inject({ method: 'GET', url: '/me/snapshot' })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/me/snapshot', headers: { authorization: 'Bearer basura' } })).statusCode).toBe(401)
  })
})

describe('datos del usuario', () => {
  it('guarda todo y lo devuelve en el snapshot', async () => {
    const { token } = await register('e@f.com')
    const h = as(token)
    expect((await app.inject({ method: 'PUT', url: '/me/profile', headers: h, payload: { name: 'Lu', heightCm: 180, age: 21 } })).json()).toMatchObject({ heightCm: 180, email: 'e@f.com' })
    const routine = { days: [{ weekday: 0, name: 'Empuje', focus: 'Pecho', exercises: [{ exerciseId: 'wger-73', sets: 4, reps: 8 }] }] }
    expect((await app.inject({ method: 'PUT', url: '/me/routine', headers: h, payload: routine })).statusCode).toBe(200)
    const settings = { defaultRestSec: 90, reminders: { train: true, time: '17:30', restEnd: true, weeklySummary: false, records: true } }
    expect((await app.inject({ method: 'PUT', url: '/me/settings', headers: h, payload: settings })).statusCode).toBe(200)
    const ex = { id: 'mio-1', name: 'Mi ejercicio', muscle: 'pecho', equipment: 'barra', custom: true }
    expect((await app.inject({ method: 'PUT', url: '/me/exercises/mio-1', headers: h, payload: ex })).statusCode).toBe(200)
    expect((await app.inject({ method: 'PUT', url: `/me/sessions/${sid}`, headers: h, payload: session })).statusCode).toBe(200)
    expect((await app.inject({ method: 'PUT', url: '/me/bodyweight/2026-12-10', headers: h, payload: { kg: 64 } })).statusCode).toBe(200)

    const snap = (await app.inject({ method: 'GET', url: '/me/snapshot', headers: h })).json()
    expect(snap).toMatchObject({ routine, settings, exercises: [ex], sessions: [session], bodyweight: [{ date: '2026-12-10', kg: 64 }] })
    expect(snap.profile).toMatchObject({ name: 'Lu', age: 21 })

    await app.inject({ method: 'DELETE', url: `/me/sessions/${sid}`, headers: h })
    expect((await app.inject({ method: 'GET', url: '/me/snapshot', headers: h })).json().sessions).toEqual([])
  })
  it('rechaza datos raros', async () => {
    const { token } = await register('g@h.com')
    const h = as(token)
    expect((await app.inject({ method: 'PUT', url: '/me/routine', headers: h, payload: { days: [{ weekday: 9, name: 'x', focus: '', exercises: [] }] } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'PUT', url: '/me/sessions/otro-id', headers: h, payload: session })).statusCode).toBe(400)
    expect((await app.inject({ method: 'PUT', url: '/me/bodyweight/2026-12-10', headers: h, payload: { kg: 5000 } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'PUT', url: '/me/exercises/wger-1', headers: h, payload: { id: 'wger-1', name: 'x', muscle: 'pecho', equipment: 'barra', custom: true } })).statusCode).toBe(400)
  })
  it('cada usuario ve solo lo suyo y puede borrar su cuenta', async () => {
    const a = await register('i@j.com')
    const b = await register('k@l.com')
    await app.inject({ method: 'PUT', url: `/me/sessions/${sid}`, headers: as(a.token), payload: session })
    expect((await app.inject({ method: 'GET', url: '/me/snapshot', headers: as(b.token) })).json().sessions).toEqual([])
    expect((await app.inject({ method: 'DELETE', url: '/me', headers: as(a.token) })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/me/snapshot', headers: as(a.token) })).statusCode).toBe(401)
  })
  it('renueva el token', async () => {
    const { token } = await register('m@n.com')
    const r = await app.inject({ method: 'POST', url: '/auth/refresh', headers: as(token) })
    expect(r.statusCode).toBe(200)
    expect(r.json().token).toBeTruthy()
  })
})
