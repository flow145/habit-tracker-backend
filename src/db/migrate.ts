import { readdir, readFile } from 'node:fs/promises'

import { logger } from '#/config/logger.ts'
import { db } from '#/db/connection.ts'

const migrationsDir = new URL('./migrations/', import.meta.url)

const getAppliedMigrations = async () => {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `)
  const { rows } = await db.query<{ name: string }>('SELECT name FROM schema_migrations')
  return new Set(rows.map(({ name }) => name))
}

const applyMigration = async (name: string) => {
  const sql = await readFile(new URL(name, migrationsDir), 'utf8')
  const client = await db.connect()

  try {
    await client.query('BEGIN')
    await client.query(sql)
    await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name])
    await client.query('COMMIT')
    logger.info({ migration: name }, 'Migration applied')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

const migrate = async () => {
  const applied = await getAppliedMigrations()
  const pending = (await readdir(migrationsDir))
    .filter((name) => name.endsWith('.sql') && !applied.has(name))
    .sort()

  for (const name of pending) await applyMigration(name)

  logger.info({ applied: pending.length }, 'Migrations complete')
}

try {
  await migrate()
} catch (error) {
  logger.error({ error }, 'Migration failed')
  process.exitCode = 1
} finally {
  await db.end()
}
