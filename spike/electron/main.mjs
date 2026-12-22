// Spawns the backend in a utilityProcess, passes it a MessagePort, prints its report, exits.
import { app, MessageChannelMain, utilityProcess } from 'electron'
import { fileURLToPath } from 'node:url'

// Not a top-level await: `ready` only fires once this module has finished loading, so that deadlocks.
app.whenReady().then(() => {
  app.dock?.hide()
  const child = utilityProcess.fork(fileURLToPath(new URL('./backend.mjs', import.meta.url)), [], { stdio: 'inherit' })
  const { port1, port2 } = new MessageChannelMain()
  const timeout = setTimeout(() => { console.log('FAIL backend timed out'); app.exit(1) }, 30_000)
  child.on('exit', (code) => { console.log(`backend exited early: ${code}`); app.exit(1) })
  port1.on('message', ({ data }) => {
    clearTimeout(timeout)
    child.removeAllListeners('exit')
    for (const r of data) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}: ${r.detail}`)
    app.exit(data.every((r) => r.ok) ? 0 : 1)
  })
  port1.start()
  child.postMessage('port', [port2])
})
