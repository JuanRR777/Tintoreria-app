/**
 * Recarga en desarrollo: avisa solo cuando cambia el CONTENIDO de un archivo de ui/src.
 *
 * En Windows fs.watch también avisa cuando un programa lee un archivo (fecha de
 * último acceso) o cambia sus atributos: el editor al tomar el foco, git, el
 * antivirus o el indexador. Por eso se compara el contenido antes de avisar.
 *
 * Solo se usa con la app en desarrollo; no va en el instalador.
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const WATCHED = new Set(['.js', '.css', '.html', '.svg', '.png', '.ico', '.woff2', '.json'])

function hashOf(file) {
  try {
    return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex')
  } catch {
    return null
  }
}

function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return listFiles(full)
    return WATCHED.has(path.extname(entry.name).toLowerCase()) ? [full] : []
  })
}

/** onChange recibe las rutas relativas cuyo contenido cambió. Devuelve una función para detenerlo. */
function watchSource(srcDir, onChange, { delay = 400 } = {}) {
  const known = new Map(listFiles(srcDir).map((file) => [file, hashOf(file)]))
  let pending = new Set()
  let rescan = false
  let timer = null

  function flush() {
    const files = rescan ? listFiles(srcDir) : [...pending]
    pending = new Set()
    rescan = false
    const changed = files.filter((file) => {
      const hash = hashOf(file)
      // Borrado o a medio guardar: se espera a que vuelva a estar completo.
      if (hash === null || hash === known.get(file)) return false
      known.set(file, hash)
      return true
    })
    if (changed.length) onChange(changed.map((file) => path.relative(srcDir, file)))
  }

  const watcher = fs.watch(srcDir, { recursive: true }, (_event, name) => {
    if (!name) rescan = true
    else if (WATCHED.has(path.extname(name).toLowerCase())) pending.add(path.join(srcDir, name))
    else return
    clearTimeout(timer)
    timer = setTimeout(flush, delay)
  })

  return () => {
    clearTimeout(timer)
    watcher.close()
  }
}

module.exports = { watchSource }
