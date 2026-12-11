import { buildServer } from './server.js'
import { MemoryStore, MongoStore, type Store } from './store.js'

const env = process.env
const prod = env.NODE_ENV === 'production'

function required(name: string, devDefault: string) {
  const v = env[name]
  if (v) return v
  if (prod) throw new Error(`Falta la variable ${name}`)
  return devDefault
}

// En producción la base es obligatoria: sin ella los datos se perderían en cada reinicio.
const mongoUrl = prod ? required('MONGODB_URI', '') : env.MONGODB_URI
const store: Store = mongoUrl ? await MongoStore.connect(mongoUrl) : new MemoryStore()

// Quién puede llamar a la API: la web de Foco + localhost en desarrollo.
const origins: (string | RegExp)[] = (env.CORS_ORIGINS ?? 'https://foco.lucianodelapena.com')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
if (!prod) origins.push(/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/)

const app = await buildServer(store, {
  jwtSecret: required('JWT_SECRET', 'dev-secret-no-usar-en-produccion-1234567890'),
  origins,
  // Dirección pública, para el conector de Claude (OAuth + MCP en /mcp).
  publicUrl: env.PUBLIC_URL ?? (prod ? 'https://api.foco.lucianodelapena.com' : `http://localhost:${env.PORT ?? 8080}`),
  ...(env.OAUTH_REDIRECT_HOSTS ? { redirectHosts: env.OAUTH_REDIRECT_HOSTS.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
})

const port = Number(env.PORT ?? 8080)
await app.listen({ port, host: '0.0.0.0' })
console.log(`foco-back escuchando en :${port} (${mongoUrl ? 'MongoDB' : 'memoria'})`)

for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.on(sig, async () => {
    await app.close()
    await store.close()
    process.exit(0)
  })
