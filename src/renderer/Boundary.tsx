import { Component, type ReactNode } from 'react'

interface Props {
  /** What is drawn. Another one gets a new try. */
  readonly of: string
  /** Shown instead when drawing fails. */
  readonly instead: (why: string) => ReactNode
  readonly children: ReactNode
}
interface State {
  readonly of: string
  readonly why: string | null
}

/** Keeps an error to what is in it. React would empty the whole window, and what was open is opened again at every start. */
export class Boundary extends Component<Props, State> {
  override state: State = { of: this.props.of, why: null }
  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { why: error instanceof Error ? error.message : String(error) }
  }
  static getDerivedStateFromProps({ of }: Props, state: State): State | null {
    return of === state.of ? null : { of, why: null }
  }
  override render() {
    return this.state.why === null ? this.props.children : this.props.instead(this.state.why)
  }
}

export const NotShown = ({ why }: { readonly why: string }) => (
  <p role="alert" className="p-5 text-muted">
    This can’t be shown: {why}
  </p>
)
