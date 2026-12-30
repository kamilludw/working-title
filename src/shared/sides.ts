/** One of the models that are compared. `effort` is null when it has none. */
export interface Side {
  readonly model: string
  readonly effort: string | null
}

/** Tells them apart by their model, by its effort too where several have the same one, and else by a number. */
export const nameSides = (sides: ReadonlyArray<Side>): ReadonlyArray<string> => {
  const names: Array<string> = []
  for (const { effort, model } of sides) {
    const isShared = sides.some((other) => other.model === model && other.effort !== effort)
    const name = isShared && effort !== null ? `${model} ${effort}` : model
    let free = name
    for (let number = 2; names.includes(free); number++) free = `${name} ${number}`
    names.push(free)
  }
  return names
}
