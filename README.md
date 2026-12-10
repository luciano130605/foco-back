# foco-back

API de [Foco](https://foco.lucianodelapena.com): cuentas, rutina, entrenos, peso corporal, ajustes y
ejercicios propios. La lista de ejercicios no está acá: la app la baja de wger.de.

**Fastify 5 · Zod · JWT · Postgres (esquema `foco`) · TypeScript**

## Correrlo

```bash
npm install
npm run dev          # sin DATABASE_URL guarda en memoria
npm test             # tests de la API (memoria)
TEST_DATABASE_URL=postgres://… npm test   # además prueba contra Postgres real
```

## Variables

| Variable | Para qué |
| --- | --- |
| `DATABASE_URL` | Postgres. Crea solo el esquema `foco` y sus tablas al arrancar. |
| `PGSSL` | `true` si la base pide TLS (Northflank). |
| `JWT_SECRET` | Firma de los tokens. |
| `CORS_ORIGINS` | Webs que pueden llamar a la API, separadas por coma. |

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

Las rutas `/me` piden `Authorization: Bearer <token>`. Login y registro tienen límite de 10
pedidos por minuto. Las contraseñas se guardan con scrypt y sal propia.

## Base

```
foco.users       id, email (único), salt, pass_hash, profile, routine, settings
foco.exercises   (user_id, id) → data
foco.sessions    (user_id, id) → started_at, data
foco.bodyweight  (user_id, date) → kg
```

Todo se borra en cascada con el usuario.

## Deploy

Render (Docker, plan gratis) con `render.yaml`. `JWT_SECRET` lo genera Render; `DATABASE_URL`
se pega a mano.
