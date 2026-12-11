# foco-back

API de [Foco](https://foco.lucianodelapena.com): cuentas, rutina, entrenos, peso corporal, ajustes y
ejercicios propios. La lista de ejercicios no está acá: la app la baja de wger.de.

**Fastify 5 · Zod · JWT · MongoDB · TypeScript**

## Correrlo

```bash
npm install
npm run dev          # sin MONGODB_URI guarda en memoria
npm test             # tests de la API (memoria)
TEST_MONGODB_URI=mongodb://… npm test   # además prueba contra MongoDB real
```

## Variables

| Variable | Para qué |
| --- | --- |
| `MONGODB_URI` | MongoDB Atlas. Usa la base `foco` (o la que diga la URL) y crea los índices al arrancar. Obligatoria en producción. |
| `JWT_SECRET` | Firma de los tokens. |
| `CORS_ORIGINS` | Webs que pueden llamar a la API, separadas por coma. |
| `PUBLIC_URL` | Dirección pública de la API (para el conector de Claude). En producción: `https://api.foco.lucianodelapena.com`. |
| `OAUTH_REDIRECT_HOSTS` | Opcional. Hosts a los que vuelve el ingreso del conector (por defecto `claude.ai,claude.com,chatgpt.com`). |

## Endpoints

| Método | Ruta | Qué hace |
| --- | --- | --- |
| GET | `/health` | Estado (también prueba la base) |
| POST | `/auth/register` | `{ name, email, password }` → `{ token, user, profile }` |
| POST | `/auth/login` | `{ email, password }` → `{ token, user, profile }` |
| POST | `/auth/refresh` | Token nuevo |
| GET | `/me/snapshot` | Todo lo del usuario (para un celu nuevo) |
| PUT | `/me/profile` · `/me/routine` · `/me/settings` | Reemplaza ese dato |
| PUT | `/me/exercises/:id` | Ejercicio propio (`mio-…`) |
| PUT / DELETE | `/me/sessions/:id` | Un entreno |
| PUT | `/me/bodyweight/:date` | Peso del día `{ kg }` |
| DELETE | `/me` | Borra la cuenta y todo |
| POST | `/me/shares` | `{ title, days, exercises }` → link para compartir (copia fija de esos días) |
| GET / DELETE | `/me/shares` · `/me/shares/:id` | Links propios / dejar de compartir uno |
| GET | `/shares/:id` | Público: la rutina compartida (sin email, entrenos ni nada de la cuenta) |
| GET | `/me/connections` | Asistentes conectados por el conector: `[{ assistant, connectedAt, lastUsedAt, active }]` |
| POST | `/mcp` | Conector de Claude o ChatGPT (MCP), ver abajo |

Las rutas `/me` piden `Authorization: Bearer <token>`. Cada cuenta guarda hasta 30 links
(al crear otro se borra el más viejo); las fotos de una rutina compartida solo pueden ser de wger.de. Login y registro tienen límite de 10
pedidos por minuto. Las contraseñas se guardan con scrypt y sal propia.

## Conector de Claude y ChatGPT (MCP)

`https://api.foco.lucianodelapena.com/mcp` es un servidor MCP (Streamable HTTP, sin sesión) para agregar
en Claude como conector personalizado. Al conectarlo, Claude abre `/oauth/authorize`, entrás con tu
cuenta de Foco y listo: el token que recibe sirve solo para `/mcp` (no abre la app) y dura una hora,
con renovación automática. Clientes, códigos y tokens son JWT; en la base (colección `connections`) solo
queda qué asistente se conectó (Claude o ChatGPT, según a dónde vuelve el ingreso) y cuándo usó la cuenta
por última vez, para mostrarlo en el perfil. Se cuenta como conectado si la usó en los últimos 90 días.

Herramientas: `ver_rutina`, `buscar_ejercicios` (catálogo de wger + ejercicios propios),
`ver_ejercicio`, `guardar_dia`, `quitar_dia` y `ver_entrenos`. Los cambios a la rutina se guardan
igual que desde la app y aparecen en el celu en la siguiente sincronización.

| Ruta | Para qué |
| --- | --- |
| `/.well-known/oauth-protected-resource` · `/.well-known/oauth-authorization-server` | Descubrimiento |
| `POST /oauth/register` | Registro dinámico del cliente (solo vuelve a claude.ai, claude.com o chatgpt.com) |
| `GET/POST /oauth/authorize` | Pantalla de ingreso con email y contraseña de Foco |
| `POST /oauth/token` | Código (con PKCE S256) o refresh → token |

## Base

```
foco.users       id, email (único), salt, pass_hash, profile, routine, settings
foco.exercises   (user_id, id) → data
foco.sessions    (user_id, id) → started_at, data
foco.bodyweight  (user_id, date) → kg
```

Todo se borra en cascada con el usuario.

## Deploy

Render (Docker, plan gratis) con `render.yaml`. `JWT_SECRET` lo genera Render; `MONGODB_URI`
se pega a mano. Colecciones: `users` (perfil, rutina y ajustes), `exercises`, `sessions` y `bodyweight`.
