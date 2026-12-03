import { type BetterAuthOptions, betterAuth } from 'better-auth'
import { emailOTP } from 'better-auth/plugins/email-otp'

import { env, isStagingEnv } from '#/config/env.ts'
import { db } from '#/db/connection.ts'
import { closeUserConnections } from '#/sync/connections.ts'

import { sendVerificationOTP } from './email-otp.ts'

export const authOptions = {
  appName: 'Habit Tracker',
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
  database: db,
  trustedOrigins: env.CORS_ORIGINS,
  plugins: [emailOTP({ sendVerificationOTP })],
  emailVerification: {
    autoSignInAfterVerification: true,
  },
  user: {
    deleteUser: {
      enabled: true,
      afterDelete: async (user) => closeUserConnections(user.id),
    },
  },
  ...(isStagingEnv() && {
    advanced: {
      defaultCookieAttributes: { sameSite: 'none', secure: true },
    },
  }),
} satisfies BetterAuthOptions

export const auth = betterAuth(authOptions)
