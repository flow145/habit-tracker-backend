import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api'
import { z } from 'zod'

import { env } from '#/config/env.ts'
import { db } from '#/db/connection.ts'

export const OTP_RESEND_COOLDOWN_ERROR_CODE = 'OTP_RESEND_COOLDOWN'

const SEND_OTP_PATH = '/email-otp/send-verification-otp'

const otpRequestSchema = z.object({
  email: z.string().transform((email) => email.toLowerCase()),
  type: z.enum(['sign-in', 'email-verification', 'forget-password']),
})

const verifyPathTypes: Record<string, string> = {
  '/sign-in/email-otp': 'sign-in',
  '/email-otp/verify-email': 'email-verification',
}

const parseEmail = (body: unknown) => {
  const result = z.object({ email: z.string() }).safeParse(body)
  return result.success ? result.data.email.toLowerCase() : null
}

// Claimed for every email, User or not, so the cooldown never reveals registration.
const claimResendCooldown = async (email: string, type: string) => {
  await db.query('DELETE FROM otp_resend_cooldown WHERE available_at <= now()')

  // The outer SELECT sees the table before the INSERT, so it returns the active row when the
  // conflicting row was not replaced.
  const { rows } = await db.query<{ available_at: Date; allowed: boolean }>(
    `WITH claimed AS (
       INSERT INTO otp_resend_cooldown (email, type, available_at)
       VALUES ($1, $2, now() + make_interval(secs => $3))
       ON CONFLICT (email, type) DO UPDATE SET available_at = EXCLUDED.available_at
       WHERE otp_resend_cooldown.available_at <= now()
       RETURNING available_at
     )
     SELECT available_at, true AS allowed FROM claimed
     UNION ALL
     SELECT available_at, false AS allowed FROM otp_resend_cooldown
     WHERE email = $1 AND type = $2 AND NOT EXISTS (SELECT 1 FROM claimed)`,
    [email, type, env.OTP_RESEND_COOLDOWN_SECONDS],
  )

  const row = rows[0]
  if (row) return { allowed: row.allowed, availableAt: row.available_at }

  // A concurrent request claimed the cooldown after this statement's snapshot.
  return {
    allowed: false,
    availableAt: new Date(Date.now() + env.OTP_RESEND_COOLDOWN_SECONDS * 1000),
  }
}

const getResendAvailableAt = async (email: string, type: string) => {
  const { rows } = await db.query<{ available_at: Date }>(
    'SELECT available_at FROM otp_resend_cooldown WHERE email = $1 AND type = $2',
    [email, type],
  )
  return rows[0]?.available_at ?? new Date()
}

export const clearResendCooldown = async (email: string, type: string) => {
  await db.query('DELETE FROM otp_resend_cooldown WHERE email = $1 AND type = $2', [
    email.toLowerCase(),
    type,
  ])
}

const beforeSendOtp = createAuthMiddleware(async (ctx) => {
  if (ctx.path !== SEND_OTP_PATH) return

  const request = otpRequestSchema.safeParse(ctx.body)
  // Let Better Auth return its own validation errors.
  if (!request.success || !z.email().safeParse(request.data.email).success) return

  const { email, type } = request.data
  const { allowed, availableAt } = await claimResendCooldown(email, type)

  if (!allowed) {
    throw new APIError('TOO_MANY_REQUESTS', {
      code: OTP_RESEND_COOLDOWN_ERROR_CODE,
      message: 'Wait before requesting another code',
      resendAvailableAt: availableAt.toISOString(),
    })
  }
})

// A failed send clears the cooldown in `sendVerificationOTP` instead: Better Auth skips after
// hooks for errors that aren't `APIError`s.
const afterOtpEndpoints = createAuthMiddleware(async (ctx) => {
  if (isAPIError(ctx.context.returned)) return

  if (ctx.path === SEND_OTP_PATH) {
    const request = otpRequestSchema.safeParse(ctx.body)
    if (!request.success) return

    const { email, type } = request.data
    const resendAvailableAt = await getResendAvailableAt(email, type)
    return ctx.json({ success: true, resendAvailableAt: resendAvailableAt.toISOString() })
  }

  const verifiedType = verifyPathTypes[ctx.path]
  const email = verifiedType && parseEmail(ctx.body)
  if (email) await clearResendCooldown(email, verifiedType)
})

export const otpResendCooldownHooks = {
  before: beforeSendOtp,
  after: afterOtpEndpoints,
}
