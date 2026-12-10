/** Contraseñas con scrypt (sal propia por usuario) y comparación en tiempo constante. */
import { randomBytes, scrypt as _scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const scrypt = promisify(_scrypt) as (pw: string, salt: string, len: number) => Promise<Buffer>

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex')
  const hash = (await scrypt(password, salt, 32)).toString('hex')
  return { salt, passHash: `scrypt:${hash}` }
}

export async function checkPassword(password: string, salt: string, passHash: string) {
  if (!passHash.startsWith('scrypt:')) return false
  const want = Buffer.from(passHash.slice(7), 'hex')
  const got = await scrypt(password, salt, want.length)
  return want.length === got.length && timingSafeEqual(want, got)
}

