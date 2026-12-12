/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_TURNSTILE_SITE_KEY?: string
  readonly VITE_TURNSTILE_FRAME_ORIGIN?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

declare const __DEPLOY_VERSION__: string
declare const __DEPLOY_BRANCH__: string
declare const __DEPLOY_COMMIT_URL__: string
declare const __DEPLOY_AUDIT_HISTORY_URL__: string

declare namespace React {
  namespace JSX {
    interface IntrinsicElements {
      'relative-time': React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & {
        datetime?: string
        format?: 'relative' | 'duration' | 'datetime' | 'auto'
        tense?: 'past' | 'future' | 'auto'
        precision?: 'year' | 'month' | 'day' | 'hour' | 'minute' | 'second'
      }
    }
  }
}
