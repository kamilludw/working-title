import { Schema } from 'effect'

/** A request the user can understand and act on; anything else is a defect. */
export class Rejected extends Schema.TaggedError<Rejected>()('Rejected', { message: Schema.String }) {}
