import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

const hash = (value: string) => createHash('sha256').update(value).digest()
export function tokenMatches(actual: string, expected: string) {
  return timingSafeEqual(hash(actual), hash(expected))
}
export function verifySignature(headers: IncomingHttpHeaders, body: Buffer, key: string, now = Date.now(), windowSeconds = 300) {
  const timestamp = headers['x-lark-request-timestamp']
  const nonce = headers['x-lark-request-nonce']
  const signature = headers['x-lark-signature']
  if (typeof timestamp !== 'string' || !/^\d+$/.test(timestamp) || Math.abs(Math.floor(now / 1000) - Number(timestamp)) > windowSeconds ||
      typeof nonce !== 'string' || !nonce || typeof signature !== 'string' || !/^[\da-f]{64}$/i.test(signature)) return false
  const digest = createHash('sha256').update(timestamp + nonce + key).update(body).digest()
  return timingSafeEqual(digest, Buffer.from(signature, 'hex'))
}
export function encryptEvent(plaintext: string, key: string) {
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-cbc', hash(key), iv)
  return Buffer.concat([iv, cipher.update(plaintext, 'utf8'), cipher.final()]).toString('base64')
}
export function decryptEvent(encoded: string, key: string) {
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length < 32 || bytes.length % 16 || bytes.toString('base64') !== encoded) throw new Error('Invalid encrypted event')
  const cipher = createDecipheriv('aes-256-cbc', hash(key), bytes.subarray(0, 16))
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat([cipher.update(bytes.subarray(16)), cipher.final()]))
  } catch { throw new Error('Invalid encrypted event') }
}
