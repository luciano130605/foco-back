/**
 * OAuth 2.1 para el conector de Foco (MCP), en Claude o ChatGPT. El asistente se registra solo
 * (registro dinámico), manda a la persona a entrar con su cuenta de Foco y recibe un token que
 * sirve únicamente para /mcp. Clientes, códigos y tokens son JWT firmados; en la base solo queda
 * qué asistente se conectó a cada cuenta y cuándo la usó por última vez (para mostrarlo en el perfil).
 */
import { createHash, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { checkPassword } from './auth.js'
import type { Assistant, Store } from './store.js'

export interface OAuthConfig {
  /** Dirección pública de la API, sin barra final (https://api.foco.lucianodelapena.com). */
  publicUrl: string
  /** Hosts a los que se puede volver después de entrar (los de Claude y ChatGPT). */
  redirectHosts: string[]
}

export const ACCESS_TTL_SEC = 3600
const REFRESH_TTL = '90d'

const b64url = (b: Buffer) => b.toString('base64url')
const sha256 = (s: string) => createHash('sha256').update(s).digest()

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

type Params = Record<string, string | undefined>
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message)
  }
}

/** Qué asistente es, según a dónde vuelve el ingreso. */
export function assistantFor(redirectUri: string): Assistant {
  try {
    const h = new URL(redirectUri).hostname
    const is = (d: string) => h === d || h.endsWith(`.${d}`)
    if (is('claude.ai') || is('claude.com') || is('anthropic.com')) return 'claude'
    if (is('chatgpt.com') || is('openai.com')) return 'chatgpt'
  } catch {
    /* dirección rara: no es ninguno de los dos */
  }
  return 'otro'
}

const ASSISTANT_NAME: Record<Assistant, string> = { claude: 'Claude', chatgpt: 'ChatGPT', otro: 'Un asistente' }

/** Los tokens viejos no dicen el asistente: antes solo se podía conectar Claude. */
export const assistantOf = (v: unknown): Assistant => (v === 'chatgpt' || v === 'otro' ? v : 'claude')

export function protectedResourceUrl(cfg: OAuthConfig) {
  return `${cfg.publicUrl}/.well-known/oauth-protected-resource`
}

export async function registerOAuth(app: FastifyInstance, store: Store, cfg: OAuthConfig) {
  const base = cfg.publicUrl
  const resource = `${base}/mcp`

  const allowedRedirect = (uri: string) => {
    try {
      const u = new URL(uri)
      const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
      if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) return false
      return cfg.redirectHosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`))
    } catch {
      return false
    }
  }

  /* ---------- descubrimiento ---------- */

  const resourceMeta = {
    resource,
    authorization_servers: [base],
    scopes_supported: ['rutina'],
    bearer_methods_supported: ['header'],
    resource_name: 'Foco',
  }
  app.get('/.well-known/oauth-protected-resource', async () => resourceMeta)
  app.get('/.well-known/oauth-protected-resource/mcp', async () => resourceMeta)

  const serverMeta = {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['rutina'],
  }
  app.get('/.well-known/oauth-authorization-server', async () => serverMeta)
  app.get('/.well-known/oauth-authorization-server/mcp', async () => serverMeta)

  /* ---------- registro del cliente (Claude o ChatGPT) ---------- */

  app.post('/oauth/register', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = (req.body ?? {}) as { redirect_uris?: unknown; client_name?: unknown }
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u): u is string => typeof u === 'string') : []
    if (uris.length === 0 || uris.length > 10)
      return reply.status(400).send({ error: 'invalid_redirect_uri', error_description: 'Faltan redirect_uris.' })
    const bad = uris.find((u) => !allowedRedirect(u))
    if (bad) return reply.status(400).send({ error: 'invalid_redirect_uri', error_description: `Dirección no permitida: ${bad}` })
    const name = str(body.client_name)?.slice(0, 80) ?? ASSISTANT_NAME[assistantFor(uris[0]!)]
    const client_id = app.jwt.sign({ sub: 'client', typ: 'client', ru: uris, name }, { expiresIn: '3650d' })
    return reply.status(201).send({
      client_id,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    })
  })

  const readClient = (clientId: string | undefined) => {
    if (!clientId) throw new OAuthError('invalid_client', 'Falta client_id.')
    try {
      const p = app.jwt.verify<{ typ?: string; ru?: string[]; name?: string }>(clientId)
      if (p.typ !== 'client' || !Array.isArray(p.ru)) throw new Error()
      return { redirectUris: p.ru, name: p.name ?? ASSISTANT_NAME[assistantFor(p.ru[0] ?? '')] }
    } catch {
      throw new OAuthError('invalid_client', 'Cliente desconocido.', 401)
    }
  }

  /* ---------- pantalla de ingreso ---------- */

  /** Revisa el pedido; si algo está mal, no se puede volver al asistente con seguridad. */
  const checkAuthorize = (q: Params) => {
    const client = readClient(q.client_id)
    if (!q.redirect_uri || !client.redirectUris.includes(q.redirect_uri)) throw new OAuthError('invalid_request', 'Dirección de vuelta no registrada.')
    if (q.response_type !== 'code') throw new OAuthError('unsupported_response_type', 'Solo response_type=code.')
    if (!q.code_challenge || q.code_challenge_method !== 'S256') throw new OAuthError('invalid_request', 'Falta PKCE (S256).')
    return client
  }

  const page = (reply: FastifyReply, status: number, body: string) =>
    reply
      .status(status)
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('x-frame-options', 'DENY')
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
      .send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Foco · Conectar</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0d0d;color:#f2f2f2;font:16px/1.45 system-ui,-apple-system,sans-serif}
main{width:min(380px,92vw);padding:28px 24px;border:1px solid #2a2a2a;border-radius:18px;background:#141414}
h1{margin:0 0 4px;font-size:26px;letter-spacing:-.02em}p{margin:0 0 18px;color:#a8a8a8}
label{display:block;font-size:13px;color:#a8a8a8;margin:12px 0 6px}
input{width:100%;padding:12px 14px;border-radius:12px;border:1px solid #333;background:#0d0d0d;color:#f2f2f2;font-size:16px}
button{width:100%;margin-top:20px;padding:13px;border:0;border-radius:12px;background:#d4ff3a;color:#0d0d0d;font-weight:700;font-size:16px;cursor:pointer}
.err{color:#ff8a7a;margin:12px 0 0}.mark{display:inline-block;width:10px;height:10px;border-radius:50%;background:#d4ff3a;margin-right:8px}
</style></head><body><main>${body}</main></body></html>`)

  const form = (q: Params, clientName: string, error?: string, email = '') => {
    const hidden = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource']
      .map((k) => (q[k] ? `<input type="hidden" name="${k}" value="${esc(q[k]!)}">` : ''))
      .join('')
    return `<h1><span class="mark"></span>Foco</h1>
<p>${esc(clientName)} quiere ver y editar tu rutina y leer tus entrenos. Entrá con tu cuenta de Foco para permitirlo.</p>
<form method="post" action="${esc(base)}/oauth/authorize">${hidden}
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required value="${esc(email)}">
<label for="password">Contraseña</label><input id="password" name="password" type="password" autocomplete="current-password" required>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<button type="submit">Entrar y permitir</button></form>`
  }

  const errorPage = (reply: FastifyReply, e: unknown) => {
    const msg = e instanceof OAuthError ? e.message : 'Pedido inválido.'
    return page(reply, 400, `<h1><span class="mark"></span>Foco</h1><p>No se pudo conectar: ${esc(msg)}</p>`)
  }

  app.get('/oauth/authorize', async (req, reply) => {
    const q = req.query as Params
    try {
      const client = checkAuthorize(q)
      return page(reply, 200, form(q, client.name))
    } catch (e) {
      return errorPage(reply, e)
    }
  })

  app.post('/oauth/authorize', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const q = (req.body ?? {}) as Params
    let client
    try {
      client = checkAuthorize(q)
    } catch (e) {
      return errorPage(reply, e)
    }
    const email = (str(q.email) ?? '').trim().toLowerCase().slice(0, 120)
    const password = str(q.password) ?? ''
    const user = email ? await store.userByEmail(email) : null
    const ok = await checkPassword(password.slice(0, 200), user?.salt ?? '00', user?.passHash ?? 'scrypt:00')
    if (!user || !ok) return page(reply, 401, form(q, client.name, 'Email o contraseña incorrectos.', email))

    const code = app.jwt.sign(
      {
        sub: user.id,
        typ: 'code',
        jti: randomUUID(),
        cid: b64url(sha256(q.client_id!)),
        ru: q.redirect_uri!,
        cc: q.code_challenge!,
        as: assistantFor(q.redirect_uri!),
      },
      { expiresIn: '5m' },
    )
    const to = new URL(q.redirect_uri!)
    to.searchParams.set('code', code)
    if (q.state) to.searchParams.set('state', q.state)
    to.searchParams.set('iss', base)
    return reply.header('cache-control', 'no-store').redirect(to.toString(), 302)
  })

  /* ---------- tokens ---------- */

  // Cada código sirve una sola vez (alcanza con recordarlo hasta que vence).
  const usedCodes = new Map<string, number>()
  const markUsed = (jti: string) => {
    const now = Date.now()
    for (const [k, until] of usedCodes) if (until < now) usedCodes.delete(k)
    if (usedCodes.has(jti)) return false
    usedCodes.set(jti, now + 10 * 60_000)
    return true
  }

  /** Da los tokens y anota que ese asistente usó la cuenta (si falla la anotación, igual conecta). */
  const issue = async (userId: string, assistant: Assistant) => {
    await store.touchConnection(userId, assistant, new Date().toISOString()).catch((e) => app.log.error(e))
    return {
      access_token: app.jwt.sign({ sub: userId, typ: 'mcp', aud: resource, as: assistant }, { expiresIn: ACCESS_TTL_SEC }),
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_SEC,
      refresh_token: app.jwt.sign({ sub: userId, typ: 'refresh', jti: randomUUID(), as: assistant }, { expiresIn: REFRESH_TTL }),
      scope: 'rutina',
    }
  }

  app.post('/oauth/token', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const b = (req.body ?? {}) as Params
    try {
      if (b.grant_type === 'authorization_code') {
        let p: { sub: string; typ?: string; jti?: string; cid?: string; ru?: string; cc?: string; as?: string }
        try {
          p = app.jwt.verify(b.code ?? '')
        } catch {
          throw new OAuthError('invalid_grant', 'Código vencido o inválido.')
        }
        if (p.typ !== 'code' || !p.jti) throw new OAuthError('invalid_grant', 'Código inválido.')
        if (!b.client_id || p.cid !== b64url(sha256(b.client_id))) throw new OAuthError('invalid_grant', 'El código es de otro cliente.')
        if (b.redirect_uri !== p.ru) throw new OAuthError('invalid_grant', 'redirect_uri no coincide.')
        if (!b.code_verifier || b64url(sha256(b.code_verifier)) !== p.cc) throw new OAuthError('invalid_grant', 'PKCE no coincide.')
        if (!markUsed(p.jti)) throw new OAuthError('invalid_grant', 'El código ya se usó.')
        if (!(await store.userById(p.sub))) throw new OAuthError('invalid_grant', 'La cuenta ya no existe.')
        return await issue(p.sub, p.as ? assistantOf(p.as) : assistantFor(p.ru ?? ''))
      }
      if (b.grant_type === 'refresh_token') {
        let p: { sub: string; typ?: string; as?: string }
        try {
          p = app.jwt.verify(b.refresh_token ?? '')
        } catch {
          throw new OAuthError('invalid_grant', 'Token vencido o inválido.')
        }
        if (p.typ !== 'refresh') throw new OAuthError('invalid_grant', 'Token inválido.')
        if (!(await store.userById(p.sub))) throw new OAuthError('invalid_grant', 'La cuenta ya no existe.')
        return await issue(p.sub, assistantOf(p.as))
      }
      throw new OAuthError('unsupported_grant_type', 'grant_type no soportado.')
    } catch (e) {
      if (e instanceof OAuthError) return reply.status(e.status).send({ error: e.code, error_description: e.message })
      throw e
    }
  })
}
