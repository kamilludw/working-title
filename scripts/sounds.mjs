// Makes the two sounds of the notifications: `node scripts/sounds.mjs`.
import { writeFileSync } from 'node:fs'

const RATE = 44_100
/** Tones that begin together and die away. Each has a pitch in hertz, a share, and after how many seconds it has faded to a third. */
const hit = (at, tones) => (time) =>
  time < at
    ? 0
    : tones.reduce(
        (sum, [pitch, share, fades]) =>
          sum + share * Math.sin(2 * Math.PI * pitch * (time - at)) * Math.exp((at - time) / fades),
        0,
      )
const write = (name, seconds, hits) => {
  const count = Math.round(seconds * RATE)
  const wav = Buffer.alloc(44 + count * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + count * 2, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  for (const [value, at] of [
    [1, 20],
    [1, 22],
    [2, 32],
    [16, 34],
  ])
    wav.writeUInt16LE(value, at)
  wav.writeUInt32LE(RATE, 24)
  wav.writeUInt32LE(RATE * 2, 28)
  wav.write('data', 36)
  wav.writeUInt32LE(count * 2, 40)
  for (let index = 0; index < count; index++) {
    const level = hits.reduce((sum, one) => sum + one(index / RATE), 0)
    wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, level)) * 32_767), 44 + index * 2)
  }
  writeFileSync(new URL(`../src/main/sounds/${name}.wav`, import.meta.url), wav)
}

const WOOD = [
  [210, 0.55, 0.045],
  [480, 0.25, 0.02],
  [1250, 0.12, 0.006],
]
// Twice, so that it can be told from a click through a wall.
write('knock', 0.5, [hit(0, WOOD), hit(0.16, WOOD)])
write('click', 0.2, [
  hit(0, [
    [1500, 0.16, 0.006],
    [820, 0.12, 0.012],
  ]),
])
