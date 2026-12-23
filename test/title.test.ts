import { describe, expect, it } from 'vitest'
import { titleFrom } from '../src/backend/title.ts'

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
