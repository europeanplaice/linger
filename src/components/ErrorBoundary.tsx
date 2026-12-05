import { Component, type ReactNode } from 'react'
import { getActiveDictionary } from '../i18n'

interface Props {
  children: ReactNode
}

interface State {
  hasError: boolean
}

export class ErrorBoundary extends Component<Props, State> {
  static getDerivedStateFromError(): State {
    return { hasError: true }
  }

  constructor(props: Props) {
    super(props)
    this.state = { hasError: false }
  }

  componentDidCatch(error: unknown, info: { componentStack: string }): void {
    console.error('Uncaught error:', error, info.componentStack)
  }

  render(): ReactNode {
    if (this.state.hasError) {
      const copy = getActiveDictionary().errorBoundary
      return (
        <div className="error-boundary-fallback">
          <h2>{copy.title}</h2>
          <button onClick={() => window.location.reload()}>{copy.reload}</button>
        </div>
      )
    }
    return this.props.children
  }
}
