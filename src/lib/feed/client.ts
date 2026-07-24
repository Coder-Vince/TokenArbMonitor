// Minimal reconnecting WebSocket wrapper (native WebSocket, Node 22 — no deps).
// Reconnects with capped exponential backoff and calls onOpen again so the
// venue client can resubscribe. lastMsgAt drives staleness detection upstream.

export type FeedClient = {
  lastMsgAt: () => number
  stop: () => void
}

export function connectFeed(opts: {
  label: string
  url: string
  onOpen: (send: (msg: object) => void) => void
  onMessage: (data: any, send: (msg: object) => void) => void
}): FeedClient {
  let ws: WebSocket | null = null
  let stopped = false
  let attempt = 0
  let lastMsg = 0

  const open = () => {
    if (stopped) return
    try {
      ws = new WebSocket(opts.url)
    } catch {
      scheduleReconnect()
      return
    }
    const send = (msg: object) => {
      try {
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
      } catch {
        /* socket died between check and send — reconnect handles it */
      }
    }
    ws.onopen = () => {
      attempt = 0
      lastMsg = Date.now()
      opts.onOpen(send)
    }
    ws.onmessage = (e) => {
      lastMsg = Date.now()
      try {
        opts.onMessage(JSON.parse(String(e.data)), send)
      } catch {
        /* non-JSON frame — ignore */
      }
    }
    ws.onclose = () => scheduleReconnect()
    ws.onerror = () => {
      try {
        ws?.close()
      } catch {
        /* already closing */
      }
    }
  }

  const scheduleReconnect = () => {
    if (stopped) return
    const delay = Math.min(30_000, 1_000 * 2 ** attempt++)
    setTimeout(open, delay)
  }

  open()
  return {
    lastMsgAt: () => lastMsg,
    stop: () => {
      stopped = true
      try {
        ws?.close()
      } catch {
        /* fine */
      }
    },
  }
}

export function chunk<T>(xs: T[], n: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n))
  return out
}
