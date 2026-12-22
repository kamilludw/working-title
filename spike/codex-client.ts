// Bare JSON-RPC client for `codex app-server` over stdio.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

type Json = any
export const startCodex = async (bin: string, env: NodeJS.ProcessEnv, args: string[] = []) => {
  const child = spawn(bin, ['app-server', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = '', nextId = 0
  child.stderr.on('data', (d) => { stderr += d })
  const pending = new Map<number, { resolve: (v: Json) => void, reject: (e: Error) => void }>()
  const listeners = new Set<(m: Json) => void>()
  const approvals: { method: string, params: Json }[] = []
  const send = (m: Json) => child.stdin.write(JSON.stringify(m) + '\n')

  child.on('exit', (code) => { for (const p of pending.values()) p.reject(new Error(`codex exited ${code}: ${stderr.slice(-1500)}`)) })
  createInterface({ input: child.stdout }).on('line', (line) => {
    const m = JSON.parse(line)
    if (m.method && m.id !== undefined) {
      // Any approval request is recorded and refused: the design claims none are needed.
      approvals.push({ method: m.method, params: m.params })
      const result = m.method.startsWith('mcpServer/') ? { action: 'decline', content: null, _meta: null } : { decision: 'decline' }
      return send({ id: m.id, result })
    }
    if (m.method) return listeners.forEach((l) => l(m))
    const p = pending.get(m.id)
    pending.delete(m.id)
    m.error ? p?.reject(new Error(JSON.stringify(m.error))) : p?.resolve(m.result)
  })
  const request = (method: string, params: Json): Promise<Json> =>
    new Promise((resolve, reject) => { const id = nextId++; pending.set(id, { resolve, reject }); send({ id, method, params }) })

  const turn = (threadId: string, text: string, timeoutMs = 90_000): Promise<{ text: string, items: Json[], status: string, error: Json }> =>
    new Promise((resolve, reject) => {
      const items: Json[] = []
      const done = () => { clearTimeout(timer); listeners.delete(on) }
      const timer = setTimeout(() => { done(); reject(new Error(`turn timed out; items: ${JSON.stringify(items).slice(0, 1500)}`)) }, timeoutMs)
      const on = (m: Json) => {
        if (m.params?.threadId !== threadId) return
        if (m.method === 'item/completed') items.push(m.params.item)
        if (m.method !== 'turn/completed') return
        done()
        const { status, error } = m.params.turn
        resolve({ text: items.filter((i) => i.type === 'agentMessage').map((i) => i.text).join('\n'), items, status, error })
      }
      listeners.add(on)
      request('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] }).catch((e) => { done(); reject(e) })
    })

  const info = await request('initialize', { clientInfo: { name: 'working-title-spike', title: null, version: '0' }, capabilities: null })
  send({ method: 'initialized' })
  return { info, request, turn, approvals, stop: () => child.kill() }
}
