/**
 * Mismos chequeos contra Postgres real. Corre solo si hay TEST_DATABASE_URL:
 *   TEST_DATABASE_URL=postgres://user:pass@localhost:5432/db npm test
 */
import { describe, expect, it } from 'vitest'
import { PgStore } from '../src/store.js'

const url = process.env.TEST_DATABASE_URL

describe.skipIf(!url)('PgStore', () => {
  it('crea el esquema, guarda y devuelve el snapshot', async () => {
    const store = await PgStore.connect(url!)
    await PgStore.connect(url!) // dos veces: el esquema no se rompe
    const id = crypto.randomUUID()
    const email = `${id}@test.com`
    const profile = { id, name: 'Lu', email, heightCm: 180, age: 21, createdAt: '2026-12-10T00:00:00Z' }
    expect(await store.createUser({ id, email, salt: 's', passHash: 'scrypt:aa', profile })).toBe(true)
    expect(await store.createUser({ id: crypto.randomUUID(), email, salt: 's', passHash: 'h', profile })).toBe(false)
    await store.putRoutine(id, { days: [{ weekday: 1, name: 'T', focus: '', exercises: [] }] })
    const sid = crypto.randomUUID()
    const s = { id: sid, date: '2026-12-10', dayName: 'E', focus: '', plan: [], sets: [], startedAt: '2026-12-10T20:00:00Z', finishedAt: null }
    await store.putSession(id, s)
    await store.putSession(id, { ...s, finishedAt: '2026-12-10T21:00:00Z' })
    await store.putBodyweight(id, '2026-12-10', 64.25)
    await store.putExercise(id, { id: 'mio-x', name: 'X', muscle: 'core', equipment: 'cuerpo', custom: true })
    const snap = await store.snapshot(id)
    expect(snap?.routine?.days[0]?.weekday).toBe(1)
    expect(snap?.sessions).toEqual([{ ...s, finishedAt: '2026-12-10T21:00:00Z' }])
    expect(snap?.bodyweight).toEqual([{ date: '2026-12-10', kg: 64.3 }])
    expect(snap?.exercises).toHaveLength(1)
    expect((await store.userByEmail(email))?.passHash).toBe('scrypt:aa')
    await store.deleteUser(id)
    expect(await store.snapshot(id)).toBeNull()
    await store.close()
  })
})
