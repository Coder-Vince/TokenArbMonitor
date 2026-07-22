import { QueryClient } from '@tanstack/react-query'

let browserClient: QueryClient | undefined

// One client in the browser (so the cache/polling is shared); a fresh one per
// render on the server.
export function getQueryClient(): QueryClient {
  if (typeof window === 'undefined') {
    return new QueryClient({ defaultOptions: { queries: { staleTime: 5_000 } } })
  }
  if (!browserClient) {
    browserClient = new QueryClient({ defaultOptions: { queries: { staleTime: 5_000 } } })
  }
  return browserClient
}
