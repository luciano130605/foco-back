import { buildServer } from './server.js'
import { MemoryStore, PgStore, type Store } from './store.js'

const env = process.env
const prod = env.NODE_ENV === 'production'

function required(name: string, devDefault: string) {
  const v = env[name]
  if (v) return v
  if (prod) throw new Error(`Falta la variable ${name}`)
  return devDefault
}

const store: Store = env.DATABASE_URL ? await PgStore.connect(env.DATABASE_URL) : new MemoryStore()

// Quién puede llamar a la API: la web de Foco + localhost en desarrollo.
const origins: (string | RegExp)[] = (env.CORS_ORIGINS ?? 'https://foco.lucianodelapena.com')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
if (!prod) origins.push(/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/)

const app = await buildServer(store, { jwtSecret: required('JWT_SECRET', 'dev-secret-no-usar-en-produccion-1234567890'), origins })

const port = Number(env.PORT ?? 8080)
await app.listen({ port, host: '0.0.0.0' })
console.log(`foco-back escuchando en :${port} (${env.DATABASE_URL ? 'Postgres' : 'memoria'})`)

for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.on(sig, async () => {
    await app.close()
    await store.close()
    process.exit(0)
  })
