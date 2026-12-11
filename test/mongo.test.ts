/**
 * Mismos chequeos contra MongoDB real. Corre solo si hay TEST_MONGODB_URI:
 *   TEST_MONGODB_URI=mongodb://localhost:27017/foco-test npm test
 */
import { describe, expect, it } from 'vitest'
import { MongoStore } from '../src/store.js'

const url = process.env.TEST_MONGODB_URI

describe.skipIf(!url)('MongoStore', () => {
  it('crea los índices, guarda y devuelve el snapshot', async () => {
    const store = await MongoStore.connect(url!)
    await (await MongoStore.connect(url!)).close() // dos veces: los índices no se rompen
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
  it('anota los asistentes conectados', async () => {
    const store = await MongoStore.connect(url!)
    const id = crypto.randomUUID()
    await store.touchConnection(id, 'claude', '2026-12-10T00:00:00.000Z')
    await store.touchConnection(id, 'claude', '2026-12-11T00:00:00.000Z')
    await store.touchConnection(id, 'chatgpt', '2026-12-09T00:00:00.000Z')
    expect(await store.listConnections(id)).toEqual([
      { assistant: 'claude', connectedAt: '2026-12-10T00:00:00.000Z', lastUsedAt: '2026-12-11T00:00:00.000Z' },
      { assistant: 'chatgpt', connectedAt: '2026-12-09T00:00:00.000Z', lastUsedAt: '2026-12-09T00:00:00.000Z' },
    ])
    await store.deleteUser(id)
    expect(await store.listConnections(id)).toEqual([])
    await store.close()
  })
})
