import { demoIntegrity } from '../api/demo-integrity'
import { integrity as serverIntegrity } from '../api/server'
import { useSession } from './session'

/** The server's integrity findings and Falco alerts, or the demo's made-up ones. */
export function useIntegrityApi() {
  const { session } = useSession()
  return session?.mode === 'demo' ? demoIntegrity : serverIntegrity
}
