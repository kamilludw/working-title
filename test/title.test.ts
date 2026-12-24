import { describe, expect, it } from 'vitest'
import { nameFrom, titleFrom } from '../src/backend/title.ts'

describe('titles of chats', () => {
  it.each([
    ['fix the login test', 'fix the login test'],
    ['ok now i want a progress bar with the context used per chat', 'a progress bar with the context used per'],
    ['Can you please look at ADPLAT-1234? It fails since Monday', 'look at ADPLAT-1234'],
    ['npm test fails. Find out why and propose a fix.', 'npm test fails'],
    ['bump node to 24.1 in every package.json file of the repo', 'bump node to 24.1 in every package.json'],
    ['/review 5190', '/review 5190'],
    ['ok', 'ok'],
    ['a title\nand more', 'a title'],
    ['x'.repeat(100), 'x'.repeat(40)],
    ['  ', ''],
  ])('%s', (message, title) => expect(titleFrom(message)).toBe(title))
})

describe('names that an agent gave', () => {
  it.each([
    ['Fix the login test', 'Fix the login test'],
    ['Rename the id in the store.', 'Rename the id in the store'],
    ['Run tests, touch made.txt, write hi to hello.txt', 'Run tests, touch made.txt'],
    ['Rename the provider thread id in the store and its tests', 'Rename the provider thread id'],
    ['Exchange rates and the nightly fetch job retries', 'Exchange rates'],
    ['Raise the limit to 10,000 requests per minute', 'Raise the limit'],
    ['Update the broken checkout page tests in CI now', 'Update the broken checkout page tests'],
    // Nothing is left of these, or there is no such place.
    ['Fix, the extraordinarily complicated login test', 'Fix, the extraordinarily complicated'],
    ['Prüfe die Anmeldung der neuen Benutzer morgen', 'Prüfe die Anmeldung der neuen Benutzer'],
  ])('%s', (answer, name) => expect(nameFrom(answer)).toBe(name))
})
