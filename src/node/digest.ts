/**
 * Shared SHA-256 digest and fingerprint validation helpers for the Node engine.
 */

import { createHash } from 'node:crypto'

const FINGERPRINT = /^[a-f0-9]{64}$/u

/** Hash a JSON-serializable payload as a lowercase 64-character SHA-256 hex digest. */
export function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** Whether a value is a lowercase 64-character hexadecimal SHA-256 fingerprint. */
export function isFingerprint(value: unknown): value is string {
  return typeof value === 'string' && FINGERPRINT.test(value)
}
