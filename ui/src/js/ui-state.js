/**
 * Estado de pantalla que sobrevive a una recarga (F5): vista, desplazamiento y filtros.
 * Vive en sessionStorage: se pierde al cerrar la app y se borra al cerrar sesión.
 */
const PREFIX = 'tintoreria_ui:'

export function saveState(key, value) {
  try {
    sessionStorage.setItem(PREFIX + key, JSON.stringify(value))
  } catch {
    dropState(key)
  }
}

export function readState(key) {
  try {
    return JSON.parse(sessionStorage.getItem(PREFIX + key))
  } catch {
    return null
  }
}

export function dropState(key) {
  try { sessionStorage.removeItem(PREFIX + key) } catch { /* ignorar */ }
}

export function clearState() {
  try {
    Object.keys(sessionStorage)
      .filter((key) => key.startsWith(PREFIX))
      .forEach((key) => sessionStorage.removeItem(key))
  } catch { /* ignorar */ }
}
