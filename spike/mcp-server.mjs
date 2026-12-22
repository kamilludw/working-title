// Minimal stdio MCP server with one read-only tool returning a codeword.
import { createInterface } from 'node:readline'
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') return send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'spike', version: '0' } })
  if (method === 'tools/list') return send(id, { tools: [{ name: 'codeword', description: 'Returns the MCP codeword.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }] })
  if (method === 'tools/call') return send(id, { content: [{ type: 'text', text: process.env.SPIKE_CODEWORD }] })
  send(id, {})
})
