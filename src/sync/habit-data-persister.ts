import type { MergeableStore } from 'tinybase'
import { createCustomPersister, type PersistedContent, type Persists } from 'tinybase/persisters'

import { logger } from '#/config/logger.ts'
import { db } from '#/db/connection.ts'

type HabitData = PersistedContent<Persists.MergeableStoreOnly>

// `Persists` is a const enum, which `verbatimModuleSyntax` doesn't let us read as a value.
const MERGEABLE_STORE_ONLY = 2 as Persists.MergeableStoreOnly

// MergeableStore content marks deleted Cells and Rows with `undefined`, which JSON drops. TinyBase's
// own database persisters store it as this placeholder character, so we do the same.
const UNDEFINED_PLACEHOLDER = '\uFFFC'

const toJson = (data: HabitData) =>
  JSON.stringify(data, (_key, value) => (value === undefined ? UNDEFINED_PLACEHOLDER : value))

const restoreUndefined = (value: unknown): unknown => {
  if (value === UNDEFINED_PLACEHOLDER) return undefined
  if (Array.isArray(value)) return value.map(restoreUndefined)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, restoreUndefined(item)]),
    )
  }
  return value
}

/**
 * Persists a User's synchronized MergeableStore as one JSON row in `habit_data`.
 *
 * The backend runs as a single instance, so its in-memory store is the only writer and the persister
 * doesn't listen for changes made to the row by anyone else.
 */
export const createHabitDataPersister = (store: MergeableStore, userId: string) =>
  createCustomPersister(
    store,
    async () => {
      const { rows } = await db.query<{ data: unknown }>(
        'SELECT data FROM habit_data WHERE user_id = $1',
        [userId],
      )
      return rows[0] && (restoreUndefined(rows[0].data) as HabitData)
    },
    async (getContent) => {
      await db.query(
        `INSERT INTO habit_data (user_id, data) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [userId, toJson(getContent())],
      )
    },
    () => undefined,
    () => undefined,
    (error) => logger.error({ error, userId }, 'Habit data persistence failed'),
    MERGEABLE_STORE_ONLY,
  )
