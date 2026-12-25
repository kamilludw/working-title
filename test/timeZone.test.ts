import { afterEach, assert, describe, it } from '@effect/vitest'
import { refreshTimeZone } from '../src/backend/timeZone.ts'

const zone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone
const { TZ } = process.env

describe('refreshTimeZone', () => {
  afterEach(() => {
    if (TZ === undefined) delete process.env.TZ
    else process.env.TZ = TZ
  })
  it('ends with the zone of the Mac, and leaves nothing behind', () => {
    delete process.env.TZ
    const own = zone()
    refreshTimeZone()
    assert.strictEqual(zone(), own)
    assert.notProperty(process.env, 'TZ')
  })
  it('leaves one that the app was started with', () => {
    process.env.TZ = 'America/New_York'
    refreshTimeZone()
    assert.strictEqual(zone(), 'America/New_York')
  })
})
