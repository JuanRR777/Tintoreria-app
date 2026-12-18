import { processes as api, recipes, machines, pedidos as pedidosApi, getToken } from '../api.js'
import { toast }   from '../components/toast.js'
import { openModal, closeModal } from '../components/modal.js'
import { navigate } from '../router.js'
import { openRecipeForm } from './recipes.js'
import { setPageHeader } from '../layout.js'
import { saveState, readState } from '../ui-state.js'
import {
  esc, fiberLabel, stageBadge,
} from '../components/process-ui.js'

function kgText(value) {
  const n = Number(value) || 0
  return `${n.toLocaleString('es-CO', { maximumFractionDigits: 3 })} kg`
}

function kgShort(value) {
  return (Number(value) || 0).toLocaleString('es-CO', { maximumFractionDigits: 1 })
}

// 100 % solo cuando de verdad está completo: 99,6 % no se redondea hacia arriba.
function pctOf(used, total) {
  if (!total || total <= 0) return 0
  if (used >= total - 0.001) return 100
  return Math.max(0, Math.min(99, Math.round((used / total) * 100)))
}

function lineKey(item, color) {
  return `${String(item || '').trim()}\0${String(color || '').trim()}`
}

function asProgramList(data) {
  if (Array.isArray(data)) return data
  if (!data || typeof data !== 'object') return []
  const buckets = [data, data.data, data.result]
  for (const bucket of buckets) {
    if (!bucket || typeof bucket !== 'object') continue
    for (const key of ['programas', 'items', 'results', 'rows']) {
      if (Array.isArray(bucket[key])) return bucket[key]
    }
  }
  if (data.numero_programa || data.numero) return [data]
  return []
}

function weekLabel(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const iso = raw.match(/^(\d{4})\s*[-/]\s*W?(\d{1,2})$/i)
  if (iso && Number(iso[2]) <= 53) return `Sem. ${Number(iso[2])}/${iso[1]}`
  const slash = raw.match(/^(\d{1,2})\s*\/\s*(\d{4})$/)
  if (slash && Number(slash[1]) <= 53) return `Sem. ${Number(slash[1])}/${slash[2]}`
  return raw.replace(/^sem\.?\s*/i, 'Sem. ')
}

function weekParts(value) {
  const raw = String(value || '').trim()
  if (!raw) return null
  let match = raw.match(/^(\d{4})\s*[-/]\s*W?(\d{1,2})$/i)
  if (match && Number(match[2]) <= 53) return { year: Number(match[1]), week: Number(match[2]) }
  match = raw.match(/^(\d{1,2})\s*\/\s*(\d{4})$/)
  if (match && Number(match[1]) <= 53) return { year: Number(match[2]), week: Number(match[1]) }
  match = raw.match(/sem\.?\s*(\d{1,2})\s*\/\s*(\d{4})/i)
  if (match) return { year: Number(match[2]), week: Number(match[1]) }
  return null
}

function weekText(part) {
  const shown = shownWeek(part)
  return `Sem. ${shown.week}/${shown.year}`
}

function weekRangeLabel(values) {
  const parsed = (values || []).map(weekParts).filter(Boolean)
  parsed.sort((a, b) => a.year - b.year || a.week - b.week)
  if (!parsed.length) {
    const plain = (values || []).map((value) => weekLabel(value)).find(Boolean)
    return plain || 'Sin semana'
  }
  const first = weekText(parsed[0])
  const last = weekText(parsed[parsed.length - 1])
  return first === last ? first : `${first} — ${last}`
}

// Rango corto para la tarjeta: «Sem. 47 → 50/2026».
function weekSpan(values) {
  const parsed = (values || []).map(weekParts).filter(Boolean)
  parsed.sort((a, b) => a.year - b.year || a.week - b.week)
  const first = parsed[0]
  const last = parsed[parsed.length - 1]
  if (!first || weekKey(first) === weekKey(last)) return weekRangeLabel(values)
  const startShown = shownWeek(first)
  const endShown = shownWeek(last)
  const start = startShown.year === endShown.year ? `Sem. ${startShown.week}` : `Sem. ${startShown.week}/${startShown.year}`
  return `${start} → ${endShown.week}/${endShown.year}`
}

function normalizeProgram(raw) {
  const source = Array.isArray(raw.lineas) ? raw.lineas : (raw.items || raw.detalle || [])
  const lineas = (Array.isArray(source) ? source : []).map((ln) => {
    const semanas = Array.isArray(ln.semanas) ? ln.semanas.map((s) => String(s || '').trim()).filter(Boolean) : []
    const kg = Number(ln.kg ?? ln.kg_programado ?? ln.kilos ?? 0)
    const kgRem = Number(ln.kg_remisionado) || 0
    return {
      item: String(ln.item_codigo || ln.item || ln.codigo || '').trim(),
      color: String(ln.color_codigo || ln.color || '').trim(),
      kg,
      kgRem,
      pct: pctOf(kgRem, kg),
      cantidad: Number(ln.cantidad) || 0,
      unidad: String(ln.unidad_medida || '').trim(),
      nombre: String(ln.descripcion || ln.item_resumen || ln.item_nombre || ln.nombre || '').trim(),
      semana: weekRangeLabel(semanas.length ? semanas : [ln.semana_item, ln.semana].filter(Boolean)),
      slices: weekSlices(ln, semanas),
    }
  }).filter((ln) => ln.item && (ln.kg > 0 || ln.kgRem > 0))
  const numero = String(raw.numero_programa || raw.numero || raw.programa || '').trim()
  const pedido = String(raw.pedido_nro || raw.nro_documento || raw.pedido || '').trim()
  const semanas = Array.isArray(raw.semanas) ? raw.semanas : [raw.semana_desde, raw.semana_hasta, raw.semana_entrega]
  const kg = Number(raw.kg_programado) || lineas.reduce((sum, ln) => sum + ln.kg, 0)
  const kgRem = Number(raw.kg_remisionado) || lineas.reduce((sum, ln) => sum + ln.kgRem, 0)
  const estado = String(raw.estado || '').trim().toLowerCase()
  return {
    id: String(raw.pedido_id || pedido || numero),
    pedido,
    numero,
    cliente: String(raw.cliente || '').trim(),
    linea: String(raw.linea || '').trim().replace(/^[A-Z]*\d+\s*-\s*/i, ''),
    bodega: String(raw.bodega || '').trim(),
    semana: weekRangeLabel(semanas),
    rango: weekSpan(semanas),
    // Completado: el vendedor lo dio por cumplido con lo remisionado, aunque falten kilos.
    cerrado: estado === 'completado',
    // El atraso se decide por ítem, al entrar en su semana. Ver programInWeek.
    atrasado: false,
    kg,
    kgRem,
    kgTotal: kg,
    pct: pctOf(kgRem, kg),
    fecha: String(raw.fecha || raw.fecha_programa || '').trim(),
    estado,
    lineas,
  }
}

function weekKey(part) {
  return `${part.year}-W${String(part.week).padStart(2, '0')}`
}

function weekSlices(ln, semanas) {
  const parts = Array.isArray(ln.particiones) && ln.particiones.length
    ? ln.particiones.map((p) => ({ semana: p.semana, cantidad: Number(p.cantidad) || 0 }))
    : (semanas.length ? semanas : [ln.semana_item, ln.semana].filter(Boolean)).map((semana) => ({ semana, cantidad: 0 }))
  const grouped = new Map()
  for (const part of parts) {
    const parsed = weekParts(part.semana)
    if (!parsed) continue
    const key = weekKey(parsed)
    const slot = grouped.get(key) || { key, label: weekText(parsed), cantidad: 0 }
    slot.cantidad += part.cantidad
    grouped.set(key, slot)
  }
  const list = [...grouped.values()]
  if (!list.length) return []
  const total = list.reduce((sum, slot) => sum + slot.cantidad, 0)
  return list.map((slot) => {
    const share = total > 0 ? slot.cantidad / total : 1 / list.length
    const kg = (Number(ln.kg) || 0) * share
    const kgRem = (Number(ln.kg_remisionado) || 0) * share
    return {
      key: slot.key,
      label: slot.label,
      kg,
      kgRem,
      pct: pctOf(kgRem, kg),
    }
  })
}

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']

// Hoy a medianoche UTC, con la fecha del calendario local.
function todayUtc() {
  const now = new Date()
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()))
}

function addDays(date, days) {
  const copy = new Date(date)
  copy.setUTCDate(copy.getUTCDate() + days)
  return copy
}

function isoWeekOf(value) {
  const date = addDays(value, 4 - (value.getUTCDay() || 7))
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1))
  const week = Math.ceil((((date - yearStart) / 86400000) + 1) / 7)
  return { year: date.getUTCFullYear(), week }
}

function isoWeekNow() {
  return isoWeekOf(todayUtc())
}

function weekMonday(part) {
  const jan4 = new Date(Date.UTC(part.year, 0, 4))
  return addDays(jan4, 1 - (jan4.getUTCDay() || 7) + (part.week - 1) * 7)
}

// Domingo de la semana que contiene el 1 de enero: esa es la semana 1 de ese año.
function weekOneSunday(year) {
  const jan1 = new Date(Date.UTC(year, 0, 1))
  return addDays(jan1, -jan1.getUTCDay())
}

// En planta la semana 53 que ya entra en enero es la semana 1 del año siguiente.
function shownWeek(part) {
  const sunday = addDays(weekMonday(part), -1)
  for (const year of [sunday.getUTCFullYear(), sunday.getUTCFullYear() + 1]) {
    if (weekOneSunday(year).getTime() === sunday.getTime()) return { year, week: 1 }
  }
  let year = sunday.getUTCFullYear()
  if (sunday < weekOneSunday(year)) year -= 1
  const week = Math.round((sunday - weekOneSunday(year)) / 604800000) + 1
  return { year, week }
}

// Lunes a domingo de una semana ISO, ej. «23 – 29 nov 2026».
function weekDates(part) {
  const monday = weekMonday(part)
  const sunday = addDays(monday, 6)
  const month = (d) => MONTHS[d.getUTCMonth()].slice(0, 3)
  let start = `${monday.getUTCDate()}`
  if (monday.getUTCMonth() !== sunday.getUTCMonth()) start += ` ${month(monday)}`
  if (monday.getUTCFullYear() !== sunday.getUTCFullYear()) start += ` ${monday.getUTCFullYear()}`
  return `${start} – ${sunday.getUTCDate()} ${month(sunday)} ${sunday.getUTCFullYear()}`
}

// Un ítem está atrasado solo si su semana prometida ya pasó y no llega al 90%.
function itemLate(estado, key, pct) {
  return estado === 'en_produccion' && !!key && key < weekKey(isoWeekNow()) && !accepted(pct)
}

function programInWeek(program, key) {
  const lineas = program.lineas.flatMap((ln) => {
    const slice = (ln.slices || []).find((item) => item.key === key)
    if (!slice) return []
    const share = ln.kg > 0 ? slice.kg / ln.kg : 1
    const cantidad = /^kg/i.test(ln.unidad) ? ln.cantidad * share : Math.round(ln.cantidad * share)
    return [{
      ...ln,
      kg: slice.kg,
      kgRem: slice.kgRem,
      pct: slice.pct,
      cantidad,
      semana: slice.label,
      late: itemLate(program.estado, key, slice.pct),
    }]
  })
  if (!lineas.length) return null
  const kg = lineas.reduce((sum, ln) => sum + ln.kg, 0)
  const kgRem = lineas.reduce((sum, ln) => sum + ln.kgRem, 0)
  const part = weekParts(lineas[0].semana)
  return {
    ...program,
    lineas,
    kg,
    kgRem,
    pct: pctOf(kgRem, kg),
    semana: part ? weekText(part) : lineas[0].semana,
    atrasado: lineas.some((ln) => ln.late),
  }
}

const ACCEPT_PCT = 90

function accepted(pct) {
  return pct >= ACCEPT_PCT
}

function leftKg(program, ln, allocations) {
  // Pedido completado: se dio por cumplido, no queda nada por teñir.
  if (program.cerrado) return 0
  const local = usedFor(allocations, program.numero, ln.item, ln.color)
  return Math.max(0, ln.kg - Math.max(Number(ln.kgRem) || 0, local))
}

function usedFor(allocations, numero, item, color) {
  const key = lineKey(item, color)
  return (allocations || []).reduce((sum, row) => {
    if (String(row.numero_programa || '').trim() !== numero) return sum
    if (lineKey(row.item_codigo, row.color_codigo) !== key) return sum
    return sum + (Number(row.kg) || 0)
  }, 0)
}

function liquidateDose(ing, fiberKg, bathRatio) {
  const value = Number(ing.quantity_per_kg || ing.qty || 0)
  const basis = String(ing.dose_basis || '').trim()
  const unit = String(ing.unit || '').trim().toLowerCase()
  const fiber = Number(fiberKg) || 0
  let qtyKg = 0
  if (basis === 'percent' || unit === '%') {
    qtyKg = fiber * value / 100
  } else if (basis === 'g_l' || unit === 'g/l') {
    if (!bathRatio) return 'falta relación de baño'
    qtyKg = (value * Number(bathRatio) * fiber) / 1000
  } else if (unit === 'g' || unit === 'gr') {
    qtyKg = value * fiber / 1000
  } else {
    qtyKg = value * fiber
  }
  if (qtyKg < 1) return `${Number((qtyKg * 1000).toFixed(3))} g`
  return `${Number(qtyKg.toFixed(3))} kg`
}

export async function showView(container, params = {}) {
  setPageHeader({
    title: 'Procesos',
    subtitle: 'Elige ítems del programa y solo los kilos de este lote',
    actionsHtml: `
        <button class="btn btn-primary" id="btn-new-process">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
          Nuevo proceso
      </button>`,
  })
  container.innerHTML = `
    <section class="week-bar" aria-label="Semana de trabajo">
      <div class="week-switch" id="week-switch"></div>
      <div class="proc-overall" id="proc-overall"></div>
      <div class="week-cal" id="week-cal" role="dialog" aria-label="Calendario de semanas" hidden></div>
    </section>

    <div class="proc-head">
      <div class="line-tabs" id="line-tabs" role="tablist" aria-label="Línea">
        <button type="button" class="line-tab is-on" data-line="todos" role="tab" aria-selected="true">Todos</button>
        <button type="button" class="line-tab" data-line="hilaza" role="tab">Hilaza</button>
        <button type="button" class="line-tab" data-line="toalla" role="tab">Toalla</button>
      </div>
      <div class="state-tabs" role="tablist" aria-label="Estado de los pedidos">
        ${GROUPS.map((group) => `
          <button type="button" class="state-tab is-${group.id}" data-group="${group.id}" role="tab" title="${esc(group.hint)}">
            ${group.label}<span class="state-count"></span>
          </button>`).join('')}
    </div>
      <div class="board-sync">
        <span id="board-sync-text" role="status"></span>
        <button type="button" class="board-sync-btn" id="board-refresh" title="Actualizar pedidos" aria-label="Actualizar pedidos">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="21 4 21 10 15 10"/><path d="M20 15a8.5 8.5 0 1 1-2-8.7L21 10"/></svg>
        </button>
      </div>
      <div class="search-box">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        <input type="text" id="search-processes" placeholder="Buscar pedido, cliente, ítem, lote o receta...">
      </div>
    </div>
    <div id="programs-list"></div>
  `

  closeCalendar()
  document.getElementById('btn-new-process').onclick = () => openNewProcessForm(reload)

  const search = document.getElementById('search-processes')
  let debounce
  search.oninput = () => {
    clearTimeout(debounce)
    debounce = setTimeout(() => {
      rememberBoard()
      paintPrograms(search.value)
    }, 300)
  }
  search.value = restoredQuery
  restoredQuery = ''
  rememberBoard()

  document.querySelectorAll('.line-tab').forEach((tab) => {
    tab.onclick = () => {
      selectedLine = tab.dataset.line
      rememberBoard()
      paintTabs()
      paintPrograms(search.value)
    }
  })
  document.querySelectorAll('.state-tab').forEach((tab) => {
    tab.onclick = () => openGroup(tab.dataset.group)
  })
  document.getElementById('board-refresh').onclick = () => loadBoard()
  paintTabs()

  async function reload() {
    await loadBoard()
  }
  await loadBoard()
}

let boardPrograms = null
let boardAllocations = []
let programLoadToken = 0
let selectedWeekKey = ''
let pickedWeekKey = ''
let boardLoading = false
// Sesión y hora de la última carga completa; otra sesión no hereda la lista.
let boardOwner = null
let boardLoadedAt = null
let boardFailed = false

let selectedLine = 'todos'

// Los pedidos se separan por lo que hay que hacer con ellos.
const GROUPS = [
  { id: 'pendiente', label: 'Pendientes', hint: 'En producción y por debajo del 90% remisionado' },
  { id: 'umbral', label: 'Umbral', hint: 'En producción con 90% o más remisionado' },
  { id: 'completado', label: 'Completados', hint: 'El vendedor los dio por cumplidos' },
]
let selectedGroup = 'pendiente'

function groupOf(program) {
  if (program.cerrado) return 'completado'
  return accepted(program.pct) ? 'umbral' : 'pendiente'
}

function openGroup(id) {
  selectedGroup = id
  rememberBoard()
  paintPrograms(document.getElementById('search-processes')?.value)
}

// Tras un F5 se conserva la semana, la línea y la búsqueda.
let restoredQuery = ''
const savedBoard = readState('processes')
if (savedBoard) {
  pickedWeekKey = String(savedBoard.week || '')
  selectedLine = ['todos', 'hilaza', 'toalla'].includes(savedBoard.line) ? savedBoard.line : 'todos'
  restoredQuery = String(savedBoard.q || '')
  if (GROUPS.some((group) => group.id === savedBoard.group)) selectedGroup = savedBoard.group
}

function rememberBoard() {
  saveState('processes', {
    week: pickedWeekKey,
    line: selectedLine,
    group: selectedGroup,
    q: document.getElementById('search-processes')?.value || '',
  })
}

function lineFamily(linea) {
  const text = String(linea || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  if (text.includes('toalla')) return 'toalla'
  // Hilaza agrupa el hilo: ovillos, fibra y madejas.
  if (text.includes('hilaza') || text.includes('ovillo') || text.includes('fibra') || text.includes('madeja')) return 'hilaza'
  return ''
}

function programsOfLine(line = selectedLine) {
  const programs = boardPrograms || []
  if (line === 'todos') {
    return programs.filter((program) => {
      const family = lineFamily(program.linea)
      return family === 'hilaza' || family === 'toalla'
    })
  }
  return programs.filter((program) => lineFamily(program.linea) === line)
}

function weeksInBoard(programs = programsOfLine()) {
  const map = new Map()
  for (const program of programs) {
    const keys = new Set(program.lineas.flatMap((ln) => (ln.slices || []).map((slice) => slice.key)))
    for (const key of keys) {
      const week = map.get(key) || { key, part: weekParts(key), count: 0, late: 0, kg: 0, rem: 0 }
      const scoped = programInWeek(program, key)
      week.count += 1
      week.kg += scoped.kg
      week.rem += Math.min(scoped.kg, scoped.kgRem)
      if (scoped.atrasado && !accepted(scoped.pct)) week.late += 1
      map.set(key, week)
    }
  }
  return [...map.values()].sort((a, b) => a.key.localeCompare(b.key))
}

// Semana que toca hoy: la actual o, si no tiene pedidos, la siguiente que tenga.
function defaultWeek(weeks) {
  if (!weeks.length) return ''
  const now = weekKey(isoWeekNow())
  return (weeks.find((week) => week.key >= now) || weeks[weeks.length - 1]).key
}

function chooseWeek(weeks) {
  // La semana elegida se conserva al cambiar de línea, aunque la otra no tenga pedidos.
  if (pickedWeekKey && weekParts(pickedWeekKey)) return pickedWeekKey
  return defaultWeek(weeks)
}

function goToWeek(key, focusId) {
  pickedWeekKey = key
  rememberBoard()
  paintPrograms(document.getElementById('search-processes')?.value)
  const target = document.getElementById(focusId)
  if (target && !target.disabled) target.focus()
  else document.getElementById('week-open')?.focus()
}

function plural(n, one, many) {
  return `${n.toLocaleString('es-CO')} ${n === 1 ? one : many}`
}

function chevron(points, size = 20) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="${points}"/></svg>`
}

function renderWeekSwitch(weeks, host) {
  if (!host) return
  if (!weeks.length) {
    host.innerHTML = ''
    closeCalendar()
    return
  }
  const index = weeks.findIndex((week) => week.key === selectedWeekKey)
  const part = weekParts(selectedWeekKey)
  const week = weeks[index] || (part ? { key: selectedWeekKey, part, count: 0, late: 0, kg: 0, rem: 0 } : null)
  if (!week) {
    host.innerHTML = ''
    closeCalendar()
    return
  }
  const prev = [...weeks].reverse().find((item) => item.key < week.key)
  const next = weeks.find((item) => item.key > week.key)
  const isNow = week.key === weekKey(isoWeekNow())
  const hint = (target, label) => (target ? `${label}: semana ${shownWeek(target.part).week}` : 'No hay más semanas con pedidos')
  host.innerHTML = `
    <button type="button" class="week-arrow" id="week-prev" title="${hint(prev, 'Anterior')}" aria-label="${hint(prev, 'Anterior')}" ${prev ? '' : 'disabled'}>${chevron('15 18 9 12 15 6')}</button>
    <button type="button" class="week-now${isNow ? ' is-current' : ''}" id="week-open" title="Abrir calendario" aria-haspopup="dialog" aria-controls="week-cal" aria-expanded="${calMonth ? 'true' : 'false'}">
      <span class="week-now-title">Semana ${shownWeek(week.part).week} ${chevron('6 9 12 15 18 9', 14)}</span>
      <span class="week-now-dates">${weekDates(week.part)}</span>
    </button>
    <button type="button" class="week-arrow" id="week-next" title="${hint(next, 'Siguiente')}" aria-label="${hint(next, 'Siguiente')}" ${next ? '' : 'disabled'}>${chevron('9 18 15 12 9 6')}</button>
    <button type="button" class="week-today" id="week-today" ${week.key === defaultWeek(weeks) ? 'disabled' : ''}>Esta semana</button>`
  document.getElementById('week-prev').onclick = () => prev && goToWeek(prev.key, 'week-prev')
  document.getElementById('week-next').onclick = () => next && goToWeek(next.key, 'week-next')
  document.getElementById('week-today').onclick = () => goToWeek('', 'week-open')
  document.getElementById('week-open').onclick = () => {
    if (calMonth) closeCalendar()
    else openCalendar()
  }
  if (calMonth) renderCalendar(weeks)
}

// ---------------------------------------------------------------------------
// Calendario de semanas
// ---------------------------------------------------------------------------

// Mes visible mientras está abierto (año * 12 + mes); null = cerrado.
let calMonth = null

function monthIndex(date) {
  return date.getUTCFullYear() * 12 + date.getUTCMonth()
}

// El mes de una semana es el de su jueves, igual que en la numeración ISO.
function monthOfWeek(part) {
  return monthIndex(addDays(weekMonday(part), 3))
}

function openCalendar() {
  const part = weekParts(selectedWeekKey)
  if (!part) return
  calMonth = monthOfWeek(part)
  renderCalendar(weeksInBoard(), selectedWeekKey)
  document.getElementById('week-open')?.setAttribute('aria-expanded', 'true')
  document.addEventListener('pointerdown', onCalendarOutside, true)
  document.addEventListener('keydown', onCalendarKey, true)
}

function closeCalendar() {
  calMonth = null
  document.removeEventListener('pointerdown', onCalendarOutside, true)
  document.removeEventListener('keydown', onCalendarKey, true)
  const host = document.getElementById('week-cal')
  if (host) {
    host.hidden = true
    host.innerHTML = ''
  }
  document.getElementById('week-open')?.setAttribute('aria-expanded', 'false')
}

function onCalendarOutside(ev) {
  if (ev.target.closest?.('#week-cal, #week-open')) return
  closeCalendar()
}

function onCalendarKey(ev) {
  if (!document.getElementById('week-cal')) {
    closeCalendar()
    return
  }
  if (ev.key === 'Escape') {
    ev.preventDefault()
    ev.stopPropagation()
    closeCalendar()
    document.getElementById('week-open')?.focus()
    return
  }
  // Si el foco pasó a otro campo (por ejemplo el buscador), las flechas son de ese campo.
  const at = document.activeElement
  if (at && at !== document.body && !at.closest('#week-cal, #week-open')) return
  const step = { ArrowUp: -1, ArrowDown: 1 }[ev.key]
  if (step) {
    // Arriba y abajo recorren las semanas con pedidos, aunque cambie el mes.
    ev.preventDefault()
    const weeks = weeksInBoard()
    const from = document.activeElement?.dataset?.calWeek || selectedWeekKey
    const target = weeks[weeks.findIndex((week) => week.key === from) + step]
    if (!target) return
    const month = monthOfWeek(target.part)
    const dir = Math.sign(month - calMonth)
    calMonth = month
    renderCalendar(weeks, target.key, dir)
    return
  }
  const turn = { PageUp: -1, PageDown: 1, ArrowLeft: -1, ArrowRight: 1 }[ev.key]
  if (turn) {
    ev.preventDefault()
    turnMonth(turn)
  }
}

// Meses que se pueden recorrer: de la primera a la última semana con pedidos, y siempre el actual.
function monthLimits(weeks) {
  const months = [monthIndex(todayUtc()), ...weeks.map((week) => monthOfWeek(week.part))]
  return { min: Math.min(...months), max: Math.max(...months) }
}

function turnMonth(step) {
  const weeks = weeksInBoard()
  const { min, max } = monthLimits(weeks)
  const target = calMonth + step
  if (target < min || target > max) return
  calMonth = target
  renderCalendar(weeks, '', step)
}

function calendarRow(sunday, weeks, today) {
  const part = isoWeekOf(addDays(sunday, 1))
  const key = weekKey(part)
  const week = weeks.find((item) => item.key === key)
  const days = Array.from({ length: 7 }, (_, i) => addDays(sunday, i)).map((day, i) => {
    const cls = [
      i === 0 ? 'is-sunday' : '',
      monthIndex(day) === calMonth ? '' : 'is-out',
      day.getTime() === today ? 'is-today' : '',
    ].filter(Boolean).join(' ')
    return `<span class="cal-day ${cls}">${day.getUTCDate()}</span>`
  }).join('')
  const pct = week ? pctOf(week.rem, week.kg) : 0
  const info = week
    ? `<span class="cal-info">
        <span class="cal-info-top">
          <b>${plural(week.count, 'pedido', 'pedidos')}</b>
          ${week.late ? `<span class="cal-late" title="${plural(week.late, 'atrasado', 'atrasados')}">${week.late}</span>` : ''}
          <span class="cal-pct">${pct}%</span>
        </span>
        <span class="prog-track${pct === 100 ? ' is-done' : ''}"><span style="width:${pct}%"></span></span>
      </span>`
    : '<span class="cal-info is-empty">Sin pedidos</span>'
  const selected = key === selectedWeekKey
  const shown = shownWeek(part)
  const label = `Semana ${shown.week}, ${weekDates(part)}, ${week ? plural(week.count, 'pedido', 'pedidos') : 'sin pedidos'}${week?.late ? `, ${plural(week.late, 'atrasado', 'atrasados')}` : ''}`
  return `
    <button type="button" class="cal-week${selected ? ' is-on' : ''}" data-cal-week="${esc(key)}" aria-label="${esc(label)}" aria-pressed="${selected ? 'true' : 'false'}" ${week ? '' : 'disabled'}>
      <span class="cal-num">${shown.week}</span>${days}${info}
    </button>`
}

function renderCalendar(weeks, focusKey = '', dir = 0) {
  const host = document.getElementById('week-cal')
  if (!host || calMonth === null) return
  const { min, max } = monthLimits(weeks)
  // Al cambiar de línea o recargar puede quedar fuera de rango.
  calMonth = Math.max(min, Math.min(max, calMonth))
  // Si la lista se repinta sola (siguen llegando pedidos), se conserva el foco.
  const active = host.contains(document.activeElement) ? document.activeElement : null
  const keepWeek = focusKey || active?.dataset?.calWeek || ''
  const keepId = active?.id || ''

  const first = new Date(Date.UTC(Math.floor(calMonth / 12), calMonth % 12, 1))
  const last = new Date(Date.UTC(Math.floor(calMonth / 12), (calMonth % 12) + 1, 0))
  const today = todayUtc().getTime()
  let sunday = addDays(first, -first.getUTCDay())
  let rows = ''
  while (sunday <= last) {
    rows += calendarRow(sunday, weeks, today)
    sunday = addDays(sunday, 7)
  }
  const onToday = calMonth === monthIndex(todayUtc())
  host.innerHTML = `
    <div class="cal-head">
      <button type="button" class="cal-turn" id="cal-prev" aria-label="Mes anterior" ${calMonth > min ? '' : 'disabled'}>${chevron('15 18 9 12 15 6', 18)}</button>
      <strong class="cal-title" aria-live="polite">${MONTHS[calMonth % 12]} ${Math.floor(calMonth / 12)}</strong>
      <button type="button" class="cal-turn" id="cal-next" aria-label="Mes siguiente" ${calMonth < max ? '' : 'disabled'}>${chevron('9 18 15 12 9 6', 18)}</button>
      <button type="button" class="cal-today" id="cal-today" ${onToday ? 'disabled' : ''}>Hoy</button>
    </div>
    <div class="cal-days" aria-hidden="true"><span>Sem.</span>${['Do', 'Lu', 'Ma', 'Mi', 'Ju', 'Vi', 'Sá'].map((d, i) => `<span${i === 0 ? ' class="is-sunday"' : ''}>${d}</span>`).join('')}<span class="cal-days-info">Avance</span></div>
    <div class="cal-weeks${dir > 0 ? ' from-right' : ''}${dir < 0 ? ' from-left' : ''}">${rows}</div>
    ${weeks.some((week) => week.late) ? '<p class="cal-legend"><span class="cal-late">n</span> pedidos atrasados en esa semana</p>' : ''}`
  host.hidden = false
  document.getElementById('cal-prev').onclick = () => turnMonth(-1)
  document.getElementById('cal-next').onclick = () => turnMonth(1)
  document.getElementById('cal-today').onclick = () => turnMonth(monthIndex(todayUtc()) - calMonth)
  host.querySelectorAll('[data-cal-week]').forEach((btn) => {
    btn.onclick = () => {
      closeCalendar()
      goToWeek(btn.dataset.calWeek, 'week-open')
    }
  })
  const focus = (el) => {
    if (!el || el.disabled) return false
    el.focus({ preventScroll: true })
    return true
  }
  if (keepWeek && focus(host.querySelector(`[data-cal-week="${keepWeek}"]`))) return
  if (keepId && focus(document.getElementById(keepId))) return
  if (active || focusKey) focus(host.querySelector('.cal-week:not(:disabled), .cal-turn:not(:disabled)'))
}

function programMatches(program, q) {
  if (!q) return true
  const blob = [
    program.pedido, program.numero, program.cliente, program.linea, program.semana, program.rango, program.estado,
    ...program.lineas.flatMap((ln) => [ln.item, ln.color, ln.nombre, ln.semana]),
  ].join(' ').toLowerCase()
  return blob.includes(q)
}

function paintTabs() {
  document.querySelectorAll('.line-tab').forEach((tab) => {
    const on = tab.dataset.line === selectedLine
    tab.classList.toggle('is-on', on)
    tab.setAttribute('aria-selected', on ? 'true' : 'false')
  })
}

function paintGroups(byGroup, active) {
  document.querySelectorAll('.state-tab').forEach((tab) => {
    const id = tab.dataset.group
    const total = byGroup ? byGroup[id].length : 0
    const on = id === active
    tab.classList.toggle('is-on', on)
    tab.classList.toggle('is-empty', !total)
    tab.setAttribute('aria-selected', on ? 'true' : 'false')
    tab.querySelector('.state-count').textContent = byGroup ? String(total) : ''
  })
}

function paintPrograms(query) {
  const programsEl = document.getElementById('programs-list')
  if (!programsEl || !boardPrograms) return
  const weeks = weeksInBoard()
  selectedWeekKey = chooseWeek(weeks)
  renderWeekSwitch(weeks, document.getElementById('week-switch'))
  const q = String(query || '').trim().toLowerCase()
  const source = programsOfLine()
  const inWeek = source.map((program) => programInWeek(program, selectedWeekKey)).filter(Boolean)
  const programs = inWeek.filter((program) => programMatches(program, q))
  // El avance es de la semana completa; buscar solo filtra las tarjetas.
  renderOverall(inWeek, document.getElementById('proc-overall'))
  const byGroup = Object.fromEntries(GROUPS.map(({ id }) => [id, programs.filter((program) => groupOf(program) === id)]))
  // Al buscar se abre el grupo donde está lo encontrado; al borrar vuelve el elegido.
  const group = q && !byGroup[selectedGroup].length
    ? (GROUPS.find(({ id }) => byGroup[id].length)?.id || selectedGroup)
    : selectedGroup
  paintGroups(byGroup, group)
  const otherWeeks = q && !programs.length
    ? weeks.filter((week) => source.some((program) => {
      const scoped = programInWeek(program, week.key)
      return scoped && programMatches(scoped, q)
    }))
    : []
  renderProgramCards(byGroup, group, boardAllocations, programsEl, otherWeeks)
}

async function loadAllocations() {
  try {
    boardAllocations = await api.allocations() || []
    if (boardPrograms) paintPrograms(document.getElementById('search-processes')?.value)
  } catch {
    boardAllocations = []
  }
}

const PROGRAM_PAGE = 100

async function programPage(page) {
  const params = { page, limit: PROGRAM_PAGE }
  try {
    return await pedidosApi.programas(params)
  } catch (err) {
    if (err?.status === 401 || err?.status === 403) throw err
    return pedidosApi.programas(params)
  }
}

// Trae todas las páginas a la vez y solo entrega la lista completa.
async function fetchPrograms() {
  const first = await programPage(1)
  const pages = Math.max(1, Number(first?.total_pages) || 1)
  const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) => programPage(i + 2)))
  return [first, ...rest].flatMap(asProgramList)
}

function buildBoard(rawList) {
  const byKey = new Map()
  for (const program of rawList.map(normalizeProgram)) {
    if (program.numero && program.lineas.length) byKey.set(`${program.id}|${program.numero}`, program)
  }
  return [...byKey.values()]
}

const BOARD_MAX_AGE = 12 * 60 * 60 * 1000

// Después de un F5 se parte de la última carga completa de esta sesión.
function restoreBoard(session) {
  const saved = readState('board')
  if (!saved?.raw || !session || Date.now() - saved.at > BOARD_MAX_AGE) return
  try {
    boardPrograms = buildBoard(saved.raw)
    boardLoadedAt = new Date(saved.at)
    boardOwner = session
  } catch {
    boardPrograms = null
  }
}

// Primera carga: se reserva el espacio, sin cifras a medias.
function renderBoardSkeleton() {
  const set = (id, html) => {
    const el = document.getElementById(id)
    if (el) el.innerHTML = html
  }
  closeCalendar()
  paintGroups(null, selectedGroup)
  set('week-switch', `
    <span class="week-arrow bph"></span>
    <span class="week-now bph"></span>
    <span class="week-arrow bph"></span>
    <span class="week-today bph"></span>`)
  set('proc-overall', '<span class="bph bph-line" style="width:38%"></span><span class="bph bph-bar"></span>')
  const card = `
    <div class="proc-card prog-card" aria-hidden="true">
      <span class="bph bph-title" style="width:55%"></span>
      <span class="bph bph-line" style="width:62%"></span>
      <span class="bph bph-line" style="width:80%"></span>
      <span class="bph bph-pill" style="width:92px"></span>
      <span class="bph bph-bar"></span>
      <span class="bph bph-line" style="width:48%"></span>
    </div>`
  set('programs-list', `<p class="sr-only" role="status">Cargando pedidos…</p><div class="proc-grid prog-grid">${card.repeat(8)}</div>`)
}

function paintSync() {
  const text = document.getElementById('board-sync-text')
  const button = document.getElementById('board-refresh')
  if (!text || !button) return
  button.disabled = boardLoading
  button.classList.toggle('is-busy', boardLoading)
  const time = boardLoadedAt?.toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit' })
  text.classList.toggle('is-error', !boardLoading && boardFailed)
  if (boardLoading) text.textContent = boardPrograms ? 'Actualizando…' : 'Cargando pedidos…'
  else if (boardFailed) text.textContent = time ? `Sin conexión con PEDIDOS · datos de las ${time}` : ''
  else text.textContent = time ? `Actualizado ${time}` : ''
}

async function loadPrograms() {
  if (!document.getElementById('programs-list')) return
  const token = ++programLoadToken
  const session = getToken()
  if (boardOwner === null) restoreBoard(session)
  if (boardOwner !== session) {
    boardPrograms = null
    boardLoadedAt = null
  }
  boardLoading = true
  boardFailed = false
  // Con una carga anterior se muestra esa, completa, mientras llega la nueva.
  if (boardPrograms) paintPrograms(document.getElementById('search-processes')?.value)
  else renderBoardSkeleton()
  paintSync()
  let failure = null
  let list = null
  try {
    const raw = await fetchPrograms()
    list = buildBoard(raw)
    if (getToken() === session) saveState('board', { at: Date.now(), raw })
  } catch (err) {
    failure = err
  }
  if (token !== programLoadToken) return
  boardLoading = false
  if (list) {
    const changed = JSON.stringify(list) !== JSON.stringify(boardPrograms)
    boardPrograms = list
    boardOwner = session
    boardLoadedAt = new Date()
    if (changed) paintPrograms(document.getElementById('search-processes')?.value)
  } else {
    boardFailed = true
    if (!boardPrograms) renderBoardError(failure)
  }
  paintSync()
}

function renderBoardError(err) {
  const programsEl = document.getElementById('programs-list')
  if (!programsEl) return
  let message = err?.message || 'No se pudieron leer los pedidos'
  if (/404|1042|conectar/i.test(message)) message = 'PEDIDOS no está publicado o no responde.'
  document.getElementById('week-switch').innerHTML = ''
  document.getElementById('proc-overall').innerHTML = ''
  programsEl.innerHTML = `
      <div class="empty-state">
      <h3>No se pudieron cargar los pedidos</h3>
      <p>${esc(message)}</p>
      <div class="week-hits"><button type="button" class="btn btn-primary" id="board-retry">Reintentar</button></div>
      </div>`
  document.getElementById('board-retry').onclick = () => loadBoard()
}

async function loadBoard() {
  await Promise.all([loadAllocations(), loadPrograms()])
}

function renderOverall(programs, host) {
  if (!host) return
  const total = programs.reduce((sum, p) => sum + p.kg, 0)
  const rem = programs.reduce((sum, p) => sum + Math.min(p.kg, p.kgRem), 0)
  const pct = pctOf(rem, total)
  const late = programs.filter((p) => p.atrasado && !accepted(p.pct)).length
  if (!programs.length) {
    host.innerHTML = ''
    return
  }
  host.innerHTML = `
    <div class="proc-overall-row">
      <p class="proc-overall-meta"><strong>${kgShort(rem)}</strong> / ${kgShort(total)} kg remisionado</p>
      ${late ? `<span class="prog-pill is-late">${plural(late, 'atrasado', 'atrasados')}</span>` : ''}
      <strong class="proc-overall-pct">${pct}%</strong>
    </div>
    <div class="proc-overall-bar${pct === 100 ? ' is-done' : ''}" aria-hidden="true"><span style="width:${pct}%"></span></div>`
}

function emptyGroup(byGroup, group) {
  const rest = GROUPS.filter(({ id }) => id !== group && byGroup[id].length)
  const title = {
    pendiente: 'Nada pendiente esta semana',
    umbral: 'Ningún pedido en umbral esta semana',
    completado: 'Todavía no hay pedidos completados esta semana',
  }[group]
  return `
    <div class="empty-state">
      <h3>${title}</h3>
      ${rest.length ? `<div class="week-hits">${rest.map(({ id, label }) => `<button type="button" class="btn btn-secondary" data-open-group="${id}">Ver ${label.toLowerCase()} (${byGroup[id].length})</button>`).join('')}</div>` : ''}
    </div>`
}

function renderProgramCards(byGroup, group, allocations, container, otherWeeks = []) {
  const programs = byGroup[group]
  const total = GROUPS.reduce((sum, { id }) => sum + byGroup[id].length, 0)
  if (!total && otherWeeks.length) {
  container.innerHTML = `
      <div class="empty-state">
        <h3>No está en esta semana</h3>
        <p>Aparece en:</p>
        <div class="week-hits">${otherWeeks.map((week) => `<button type="button" class="btn btn-secondary" data-go-week="${esc(week.key)}">Semana ${shownWeek(week.part).week} de ${shownWeek(week.part).year}</button>`).join('')}</div>
      </div>`
    container.querySelectorAll('[data-go-week]').forEach((btn) => {
      btn.onclick = () => goToWeek(btn.dataset.goWeek, 'week-open')
    })
    return
  }
  if (!total) {
    const searching = String(document.getElementById('search-processes')?.value || '').trim()
    container.innerHTML = searching
      ? '<div class="empty-state"><h3>Sin resultados</h3><p>Ningún pedido coincide con la búsqueda.</p></div>'
      : '<div class="empty-state"><h3>Sin pedidos esta semana</h3><p>Esta línea no tiene programas en la semana elegida.</p></div>'
    return
  }
  if (!programs.length) {
    container.innerHTML = emptyGroup(byGroup, group)
    container.querySelectorAll('[data-open-group]').forEach((btn) => {
      btn.onclick = () => openGroup(btn.dataset.openGroup)
    })
    return
  }
  const grid = (list) => `<div class="proc-grid prog-grid">${list.map((p) => programCard(p, allocations)).join('')}</div>`
  const late = programs.filter((p) => group === 'pendiente' && p.atrasado)
  const rest = programs.filter((p) => !late.includes(p))
  // Solo se titula cuando hay de los dos: lo atrasado primero.
  container.innerHTML = late.length && rest.length
    ? `<h2 class="prog-block is-late">Atrasados <span>${late.length}</span></h2>${grid(late)}
       <h2 class="prog-block">A tiempo <span>${rest.length}</span></h2>${grid(rest)}`
    : grid([...late, ...rest])
  container.querySelectorAll('[data-open-program]').forEach((btn) => {
    btn.onclick = () => {
      const program = programs.find((item) => item.id === btn.dataset.openProgram)
      if (program) openProgramDetail(program, allocations)
    }
  })
}

function currentBoardParams() {
  return {
    search: document.getElementById('search-processes')?.value || undefined,
  }
}

function estadoLabel(estado) {
  const text = estado.replaceAll('_', ' ').replace('produccion', 'producción')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function startedProcesses(program, allocations) {
  const map = new Map()
  for (const row of allocations || []) {
    if (String(row.numero_programa || '').trim() !== String(program.numero || '').trim()) continue
    if (row.status === 'cancelled') continue
    const current = map.get(row.process_id)
    if (current) {
      current.kg += Number(row.kg) || 0
      if (row.color_codigo) current.colors.add(String(row.color_codigo))
      continue
    }
    map.set(row.process_id, {
      id: row.process_id,
      batch: row.batch_number,
      status: row.status,
      recipe: row.recipe_name || '',
      color: row.color_reference || row.color_codigo || '',
      colors: new Set(row.color_codigo ? [String(row.color_codigo)] : []),
      kg: Number(row.kg) || 0,
      weigh_total: row.weigh_total,
      weigh_done: row.weigh_done,
    })
  }
  return [...map.values()]
}

function startedStage(row) {
  if (row.status === 'completed') return 4
  const total = Number(row.weigh_total)
  const done = Number(row.weigh_done)
  if (row.status === 'in_progress' && !(total > 0 && done < total)) return 2
  return 1
}

function programPills(program, started = []) {
  const done = program.pct >= 100
  const threshold = !done && accepted(program.pct)
  const stageText = started.length
    ? (started.length === 1
      ? `Proceso iniciado · ${stageBadge(startedStage(started[0]), started[0].status)[1]}`
      : `${started.length} procesos iniciados`)
    : ''
  if (program.cerrado) {
    return `<span class="prog-pill is-done">${esc(estadoLabel(program.estado))}</span>${stageText ? `<span class="prog-pill is-process">${esc(stageText)}</span>` : ''}`
  }
  return `
    ${program.estado ? `<span class="prog-pill is-state">${esc(estadoLabel(program.estado))}</span>` : ''}
    ${done ? '<span class="prog-pill is-done">Completo</span>' : ''}
    ${threshold ? '<span class="prog-pill is-threshold">Umbral</span>' : ''}
    ${program.atrasado && !done && !threshold ? '<span class="prog-pill is-late">Atrasado</span>' : ''}
    ${stageText ? `<span class="prog-pill is-process">${esc(stageText)}</span>` : ''}`
}

// Solo <span> y <b>: este bloque también va dentro de un <button>.
function programProgress(program) {
  const partial = program.kgTotal > program.kg + 0.05
  return `
    <span class="prog-track${program.cerrado || accepted(program.pct) ? ' is-done' : ''}" aria-hidden="true"><span style="width:${program.pct}%"></span></span>
    <span class="prog-card-foot">
      <span><b>${kgShort(program.kgRem)}</b> / ${kgShort(program.kg)} kg remisionado</span>
      <strong>${program.pct}%</strong>
    </span>
    ${partial ? `<span class="prog-card-part">Parte de esta semana. Todo el programa: ${kgShort(program.kgTotal)} kg</span>` : ''}`
}

function programCard(program, allocations) {
  const done = program.cerrado || program.pct >= 100
  const threshold = !done && accepted(program.pct)
  const started = startedProcesses(program, allocations)
  const tone = done ? ' is-done' : (threshold ? ' is-threshold' : (program.atrasado ? ' is-late' : ''))
  return `
    <button type="button" class="proc-card prog-card${tone}${started.length ? ' is-started' : ''}" data-open-program="${esc(program.id)}">
      <span class="prog-card-top">
        <span class="proc-card-code">${esc(program.numero ? '#' + program.numero : 'Sin programa')}</span>
        ${program.linea ? `<span class="prog-line-tag">${esc(program.linea)}</span>` : ''}
      </span>
      <span class="prog-card-client">${esc(program.cliente || 'Sin cliente')}</span>
      <span class="prog-card-info">
        <span>${esc(program.pedido || 'Sin pedido')}</span>
        <span>${plural(program.lineas.length, 'ítem', 'ítems')}</span>
        <span>${esc(program.rango)}</span>
      </span>
      <span class="prog-pills">${programPills(program, started)}</span>
      <span class="prog-card-progress">${programProgress(program)}</span>
    </button>`
}

function openProgramDetail(program, allocations) {
  const started = startedProcesses(program, allocations)
  const pending = program.lineas.some((ln) => leftKg(program, ln, allocations) > 0.001)
  const facts = [
    ['Pedido', program.pedido],
    ['Línea', program.linea],
    ['Bodega', program.bodega],
    ['Semanas', program.rango],
  ].filter(([, value]) => value)
  const body = `
    <div class="prog-detail-top">
      <div class="prog-detail-title">
        <p class="prog-detail-client">${esc(program.cliente || 'Sin cliente')}</p>
        <span class="prog-pills">${programPills(program, started)}</span>
        </div>
      <dl class="prog-facts">
        ${facts.map(([label, value]) => `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('')}
      </dl>
      ${programProgress(program)}
      ${started.length ? `
        <div class="prog-started">
          <h4>Proceso ya iniciado</h4>
          ${started.map((item) => {
            const [, stage] = stageBadge(startedStage(item), item.status)
            const colors = [...item.colors]
            return `<div class="prog-started-row">
              <div>
                <strong>${esc(item.batch || 'Proceso')}</strong>
                <span>${esc([item.recipe, colors.length ? `color ${colors.join(', ')}` : item.color, `${kgShort(item.kg)} kg`].filter(Boolean).join(' · '))}</span>
              </div>
              <span class="prog-pill is-process">${esc(stage)}</span>
              <button type="button" class="btn btn-secondary btn-sm" data-open-weigh="${item.id}">Abrir etapa</button>
            </div>`
          }).join('')}
        </div>` : ''}
      ${program.cerrado ? '<p class="prog-closed">El vendedor dio este pedido por cumplido con lo remisionado. No se pueden iniciar más procesos.</p>' : ''}
    </div>
    <h4 class="prog-detail-sub">${plural(program.lineas.length, 'ítem', 'ítems')} en ${esc(program.semana)}</h4>
    <div class="prog-detail-list">
      ${[...program.lineas].sort((a, b) => a.pct - b.pct).map((ln) => {
        const left = leftKg(program, ln, allocations)
        const inLots = usedFor(allocations, program.numero, ln.item, ln.color)
        const done = program.cerrado || ln.pct >= 100
        const threshold = !done && accepted(ln.pct)
        const qty = ln.cantidad > 0 && !/^kg/i.test(ln.unidad) ? `${kgShort(ln.cantidad)} ${esc(ln.unidad || 'UN')}` : ''
        const yarn = lineFamily(program.linea) === 'hilaza' && ln.nombre
        const title = yarn ? ln.nombre : `${ln.item}${ln.color ? ` color ${ln.color}` : ''}`
        return `<article class="prog-item${done || threshold ? ' is-done' : ''}">
          <div class="prog-item-main">
            <strong>${esc(title)}${threshold ? '<em class="prog-threshold">Umbral</em>' : ''}${ln.late ? '<em class="prog-late-tag">Atrasado</em>' : ''}</strong>
            ${yarn ? `<p>${esc(ln.item)}${ln.color ? ` · color ${esc(ln.color)}` : ''}</p>` : (ln.nombre ? `<p>${esc(ln.nombre)}</p>` : '')}
          </div>
          <dl class="prog-item-nums">
            <div><dt>Pedido</dt><dd>${kgShort(ln.kg)} kg</dd>${qty ? `<dd class="prog-item-qty">${qty}</dd>` : ''}</div>
            <div><dt>Remisionado</dt><dd>${kgShort(ln.kgRem)} kg</dd></div>
            <div><dt>En lotes</dt><dd>${inLots > 0 ? `${kgShort(inLots)} kg` : '—'}</dd></div>
            <div class="${left > 0.001 ? 'is-left' : 'is-ok'}"><dt>${program.cerrado ? 'Estado' : 'Falta'}</dt><dd>${program.cerrado ? 'Cumplido' : (left > 0.001 ? `${kgShort(left)} kg` : 'Nada')}</dd></div>
          </dl>
          <div class="prog-item-bar">
            <span class="prog-track${done || threshold ? ' is-done' : ''}" aria-hidden="true"><span style="width:${ln.pct}%"></span></span>
            <strong>${ln.pct}%</strong>
          </div>
        </article>`
      }).join('')}
    </div>`
  const footer = `
    <button type="button" class="btn btn-secondary" id="prog-detail-close">Cerrar</button>
    ${program.cerrado ? '' : `<button type="button" class="btn btn-primary" id="prog-detail-start" ${pending ? '' : 'disabled'}>Iniciar proceso</button>`}`
  openModal(program.numero ? '#' + program.numero : program.pedido, body, { footerHTML: footer, size: 'wide', drawer: true })
  document.querySelectorAll('[data-open-weigh]').forEach((btn) => {
    btn.onclick = () => {
      closeModal()
      navigate('weighing', { processId: Number(btn.dataset.openWeigh) })
    }
  })
  document.getElementById('prog-detail-close').onclick = closeModal
  const start = document.getElementById('prog-detail-start')
  if (start) start.onclick = () => {
    closeModal()
    openProgramProcess(program, allocations, () => loadBoard(currentBoardParams()))
  }
}

// ---------------------------------------------------------------------------
// Formulario nuevo proceso
// ---------------------------------------------------------------------------

async function openNewProcessForm(onSuccess) {
  const [recipeList, machineList] = await Promise.all([
    recipes.list({ status: 'active' }),
    machines.list(),
  ])

  const actives = machineList.filter((m) => m.status === 'active').sort((a, b) => machineNumber(a) - machineNumber(b) || String(a.name).localeCompare(String(b.name), 'es'))
  const formHTML = `
    <form id="process-form">
      <div class="form-group">
        <label class="form-label">Receta <span class="required"></span></label>
        <select id="pf-recipe" class="form-select" required>
          <option value="">Seleccionar receta</option>
          ${recipeList.map((r) => `<option value="${r.id}">[${esc(r.code)}] ${esc(r.name)}</option>`).join('')}
        </select>
        <div id="pf-recipe-inherit" class="pf-inherit" hidden>
          Datos de la receta, no editables aquí
        </div>
      </div>
      <div class="form-group">
        <label class="form-label">Peso de fibra a teñir (kg) <span class="required"></span></label>
        <input id="pf-weight" class="form-input" type="number" min="0.001" step="0.001" placeholder="Ej: 200" required>
        <div class="form-hint" id="pf-water-hint"></div>
      </div>
      <div class="form-group">
        <label class="form-label">Fecha y hora programada <span class="required"></span></label>
        <input id="pf-when" class="form-input" type="datetime-local" required>
      </div>
      <div class="form-group">
        <label class="form-label">Máquina</label>
        <select id="pf-machine" class="form-select">
          <option value="">Sin asignar</option>
          ${actives.map((m) => `<option value="${m.id}">${esc(m.name)} (${esc(m.equipment_type || m.machine_type || '—')}) · cap. ${esc(m.capacity_kg || 0)} kg</option>`).join('')}
        </select>
        <div class="form-hint" id="pf-machine-hint"></div>
      </div>
      <div class="form-group">
        <label class="form-label">Notas</label>
        <textarea id="pf-notes" class="form-textarea" placeholder="Notas del lote"></textarea>
      </div>
      <div id="pf-error" class="form-error" style="display:none"></div>
    </form>
  `

  const footer = `
    <button class="btn btn-secondary" onclick="document.getElementById('modal-overlay').style.display='none'">Cancelar</button>
    <button class="btn btn-primary" id="pf-submit">Crear proceso</button>
  `

  openModal('Nuevo proceso de producción', formHTML, { footerHTML: footer })

  document.getElementById('pf-recipe').onchange = refreshProcessHints
  document.getElementById('pf-weight').oninput = refreshProcessHints
  document.getElementById('pf-machine').onchange = refreshProcessHints

  function refreshProcessHints() {
    const recipe = recipeList.find((r) => r.id === Number(document.getElementById('pf-recipe').value))
    const inherit = document.getElementById('pf-recipe-inherit')
    const waterHint = document.getElementById('pf-water-hint')
    const machineHint = document.getElementById('pf-machine-hint')
    const weight = Number(document.getElementById('pf-weight').value)
    const machine = actives.find((m) => m.id === Number(document.getElementById('pf-machine').value))

    if (!recipe) {
      inherit.hidden = true
      waterHint.textContent = ''
      machineHint.textContent = ''
      machineHint.className = 'form-hint'
      return
    }

    const color = recipe.color_name || recipe.color_reference || 'Sin definir'
    const recipeRatio = Number(recipe.bath_ratio_l_per_kg) || 0
    const machineRatio = machine && Number(machine.capacity_kg) > 0 && Number(machine.water_capacity_liters) > 0
      ? Number(machine.water_capacity_liters) / Number(machine.capacity_kg)
      : 0
    const ratio = machineRatio || recipeRatio
    const ings = recipe.ingredients || []
    const temps = ings.filter((i) => Number(i.is_temporary) === 1)
    const preview = (weight > 0 && ings.length)
      ? ings.slice(0, 6).map((i) => {
          const liq = liquidateDose(i, weight, ratio)
          return `<span>${esc(i.chemical_name || i.name || 'Químico')}: <strong>${liq}</strong></span>`
        }).join('')
      : ''
    inherit.hidden = false
    inherit.innerHTML = `
      ${recipe.commercial_ref ? `<span>Referencia: <strong>${esc(recipe.commercial_ref)}</strong></span>` : ''}
      ${recipe.yarn_title ? `<span>Título: <strong>${esc(recipe.yarn_title)}</strong></span>` : ''}
      <span>Fibra: <strong>${esc(fiberLabel(recipe.fiber_type))}</strong></span>
      ${recipe.process_path_label ? `<span>Ruta: <strong>${esc(recipe.process_path_label)}</strong></span>` : ''}
      <span>Color: <strong>${esc(color)}</strong></span>
      <span>Relación de baño: <strong>${ratio ? `${esc(Number(ratio.toFixed(1)))}:1` : '—'}</strong></span>
      <span>Químicos a pesar: <strong>${ings.length}</strong></span>
      ${temps.length ? `<span class="pf-temp-warn">Sin inventario: <strong>${temps.map((i) => esc(i.chemical_name || i.name)).join(', ')}</strong>.</span><button type="button" class="btn btn-secondary btn-sm" id="pf-edit-recipe">Editar receta para asociar</button>` : ''}
      ${preview}
      <small>El % va sobre los kg del lote. Los g/L usan la relación de baño de la máquina.</small>`
    document.getElementById('pf-edit-recipe')?.addEventListener('click', () => {
      const id = Number(document.getElementById('pf-recipe').value)
      closeModal()
      openRecipeForm(id, null, { step: 1 })
    })

    if (weight > 0 && ratio) {
      waterHint.textContent = `Volumen de baño estimado: ${(ratio * weight).toFixed(1)} L (relación ${Number(ratio.toFixed(1))}:1)`
    } else if (weight > 0 && !ratio) {
      waterHint.textContent = 'Falta relación de baño en la máquina'
    } else {
      waterHint.textContent = ''
    }

    if (!machine) {
      machineHint.textContent = ''
      machineHint.className = 'form-hint'
      return
    }
    const issues = []
    if (machine.capacity_kg && weight > Number(machine.capacity_kg)) {
      issues.push('El peso supera la capacidad de la máquina')
    }
    const needWater = ratio && weight > 0 ? ratio * weight : 0
    if (machine.water_capacity_liters && needWater > Number(machine.water_capacity_liters)) {
      issues.push('El volumen de baño supera el agua de la máquina')
    }
    if (issues.length) {
      machineHint.className = 'form-hint is-warn'
      machineHint.textContent = issues.join(' · ')
    } else {
      machineHint.className = 'form-hint is-ok'
      machineHint.textContent = 'Compatible con la capacidad de la máquina'
    }
  }

  document.getElementById('pf-submit').onclick = async () => {
    const errEl = document.getElementById('pf-error')
    const submit = document.getElementById('pf-submit')
    const recipeId = parseInt(document.getElementById('pf-recipe').value, 10)
    const weight = parseFloat(document.getElementById('pf-weight').value)
    const when = document.getElementById('pf-when').value

    if (!recipeId || !weight || weight <= 0) {
      errEl.textContent = 'Receta y peso de fibra son obligatorios'
      errEl.style.display = 'block'
      return
    }
    const chosen = recipeList.find((r) => r.id === recipeId)
    const temps = (chosen?.ingredients || []).filter((i) => Number(i.is_temporary) === 1)
    if (temps.length) {
      errEl.textContent = `Asocia estos productos temporales antes del proceso: ${temps.map((i) => i.chemical_name || i.name).join(', ')}`
      errEl.style.display = 'block'
      return
    }
    if (!when) {
      errEl.textContent = 'La fecha y hora programada es obligatoria'
      errEl.style.display = 'block'
      return
    }

    submit.disabled = true
    submit.textContent = 'Creando...'
    errEl.style.display = 'none'

    try {
      const process = await api.create({
        recipe_id: recipeId,
        machine_id: parseInt(document.getElementById('pf-machine').value, 10) || undefined,
        fiber_weight_kg: weight,
        scheduled_at: when || undefined,
        notes: document.getElementById('pf-notes').value.trim() || undefined,
      })
      toast.success(`Proceso ${process.batch_number} creado. Abriendo pesaje.`)
      closeModal()
      if (onSuccess) onSuccess()
      navigate('weighing', { processId: process.id })
    } catch (err) {
      errEl.textContent = err.message
      errEl.style.display = 'block'
      submit.disabled = false
      submit.textContent = 'Crear proceso'
    }
  }
}

function normRef(value) {
  return String(value || '').trim().toLowerCase()
}

function machineNumber(machine) {
  const match = String(machine.name || machine.code || '').match(/\d+/)
  return match ? Number(match[0]) : Number.MAX_SAFE_INTEGER
}

function recipeRefs(recipe) {
  return [recipe.commercial_ref, recipe.color_name, recipe.color_reference, recipe.name, recipe.yarn_title]
    .map(normRef)
    .filter((ref) => ref.length >= 6)
}

// En toalla coinciden el código y el color. En hilaza la receta se guarda con la descripción,
// por ejemplo «20/2 TURIN RESERVADO», no con 9179 ni con el color 0087.
function recipeForLine(recipeList, ln, yarn) {
  if (yarn && normRef(ln.nombre)) {
    const desc = normRef(ln.nombre)
    return recipeList.find((recipe) => recipeRefs(recipe).some((ref) => ref === desc || desc.includes(ref) || ref.includes(desc))) || null
  }
  const color = normRef(ln.color)
  const item = normRef(ln.item)
  return recipeList.find((recipe) => {
    const recipeColor = normRef(recipe.color_reference) || normRef(recipe.color_name)
    const recipeRef = normRef(recipe.commercial_ref)
    if (color && item) return recipeColor === color && recipeRef === item
    if (color) return recipeColor === color
    return !!item && recipeRef === item
  }) || null
}

async function openProgramProcess(program, allocations, onSuccess) {
  const [recipeList, machineList, pending, running, paused] = await Promise.all([
    recipes.list({ status: 'active' }),
    machines.list(),
    api.list({ status: 'pending', limit: 200 }).catch(() => []),
    api.list({ status: 'in_progress', limit: 200 }).catch(() => []),
    api.list({ status: 'paused', limit: 200 }).catch(() => []),
  ])
  const actives = machineList.filter((m) => m.status === 'active').sort((a, b) => machineNumber(a) - machineNumber(b) || String(a.name).localeCompare(String(b.name), 'es'))
  const busy = new Map()
  for (const process of [...pending, ...running, ...paused]) {
    const id = Number(process.machine_id)
    if (!id) continue
    busy.set(id, (busy.get(id) || 0) + (Number(process.fiber_weight_kg) || 0))
  }
  const yarn = lineFamily(program.linea) === 'hilaza'
  const rows = program.lineas.map((ln) => {
    return { ...ln, pending: Math.round(leftKg(program, ln, allocations)), over: accepted(ln.pct) }
  }).filter((ln) => ln.pending >= 1).sort((a, b) => b.pending - a.pending)
  const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16)
  const formHTML = `
    <form id="program-process-form">
      <p class="form-hint">Marca los ítems. Cada uno lleva su receta y su máquina. El número es los kilos que faltan y puedes bajarlo. Con 90% o más remisionado el faltante no entra solo: hay que indicar el motivo.</p>
      <div class="prog-picks">
        ${rows.map((ln, index) => `
          <div class="prog-pick${ln.over ? ' is-threshold' : ''}">
            <input type="checkbox" id="pp-pick-${index}" data-pick="${index}">
            <label for="pp-pick-${index}">
              <strong>${esc(yarn && ln.nombre ? ln.nombre : `${ln.item}${ln.color ? ` · color ${ln.color}` : ''}`)}${ln.over ? '<em class="prog-threshold">Umbral 90%</em>' : ''}</strong>
              <small>${ln.over
                ? `Ya está en el umbral aceptable (${ln.pct}% remisionado). Solo se tiñe el faltante si indicas el motivo.`
                : `${yarn && ln.nombre ? `${ln.item}${ln.color ? ` · color ${ln.color}` : ''} · ` : ''}Programado ${kgText(ln.kg)} kg · remisionado ${kgText(ln.kgRem)} kg (${ln.pct}%)`}</small>
            </label>
            <span class="prog-pick-kg">
              <input class="form-input" data-kg="${index}" type="number" min="1" max="${ln.pending}" step="1" value="${ln.pending}" disabled aria-label="Kilos faltantes">
              <em>kg faltantes</em>
            </span>
            <div class="prog-pick-setup" data-setup="${index}" hidden>
              <div class="prog-field">
                <label class="form-label">Receta <span class="required"></span></label>
                <div class="rec-pick">
                  <button type="button" class="mach-pick-btn rec-pick-btn" data-rec-btn="${index}"><span class="rec-empty">Seleccionar receta</span></button>
                  <input type="hidden" data-recipe="${index}" value="">
                </div>
              </div>
              <div class="prog-field">
                <label class="form-label">Máquina</label>
                <div class="mach-pick">
                  <button type="button" class="mach-pick-btn" data-mach-btn="${index}">Sin asignar</button>
                  <input type="hidden" data-machine="${index}" value="">
                </div>
              </div>
            </div>
          </div>`).join('')}
      </div>
      <div class="form-group" id="pp-reason-wrap" hidden>
        <label class="form-label">Motivo para teñir el faltante <span class="required"></span></label>
        <select id="pp-reason" class="form-select">
          <option value="">Seleccionar motivo</option>
          <option value="El cliente requiere el pedido completo">El cliente requiere el pedido completo</option>
          <option value="otro">Otro motivo</option>
        </select>
        <input id="pp-reason-other" class="form-input" hidden placeholder="Escribe el motivo">
        <div class="form-hint">Aplica a los ítems marcados que ya pasaron el 90%.</div>
      </div>
      <div class="form-group">
        <label class="form-label">Fecha y hora programada <span class="required"></span></label>
        <input id="pp-when" class="form-input" type="datetime-local" value="${stamp}" required>
      </div>
      <div class="form-group">
        <label class="form-label">Notas</label>
        <textarea id="pp-notes" class="form-textarea" placeholder="Notas del lote"></textarea>
      </div>
      <div id="pp-error" class="form-error" style="display:none"></div>
    </form>`
  const footer = `
    <button class="btn btn-secondary" id="pp-cancel">Cancelar</button>
    <button class="btn btn-primary" id="pp-submit">Crear proceso</button>`
  openModal(`Iniciar ${program.numero}`, formHTML, { footerHTML: footer, size: 'wide', drawer: true })
  document.getElementById('pp-cancel').onclick = closeModal
  const itemLabel = (ln) => `${ln.item}${ln.color ? ' color ' + ln.color : ''}`
  const showError = (text) => {
    const errEl = document.getElementById('pp-error')
    errEl.textContent = text
    errEl.style.display = 'block'
  }
  const takenKg = (machineId, exceptIndex) => {
    let kg = busy.get(Number(machineId)) || 0
    rows.forEach((_, index) => {
      if (String(index) === String(exceptIndex)) return
      if (!document.querySelector(`[data-pick="${index}"]`)?.checked) return
      const selected = parseInt(document.querySelector(`[data-machine="${index}"]`)?.value, 10)
      if (selected !== Number(machineId)) return
      kg += Math.round(Number(document.querySelector(`[data-kg="${index}"]`).value) || 0)
    })
    return kg
  }
  const machineLabel = (machine, index) => {
    const id = Number(machine.id)
    const cap = Number(machine.capacity_kg) || 0
    const reserved = takenKg(id, index)
    const free = cap > 0 ? Math.max(0, cap - reserved) : null
    const occupied = free != null && free <= 0
    const label = free == null
      ? machine.name
      : (occupied ? `${machine.name} · ocupada` : (reserved > 0 ? `${machine.name} · libre ${free} kg` : `${machine.name} · cap. ${cap} kg`))
    return { id, blocked: occupied, label }
  }
  document.getElementById('mach-menu')?.remove()
  document.getElementById('mach-notice')?.remove()
  const menu = document.createElement('div')
  menu.id = 'mach-menu'
  menu.className = 'mach-menu'
  menu.hidden = true
  document.body.appendChild(menu)
  const notice = document.createElement('div')
  notice.id = 'mach-notice'
  notice.className = 'mach-notice'
  notice.hidden = true
  notice.textContent = 'Máquina ocupada'
  document.body.appendChild(notice)
  let noticeTimer = 0
  const showOccupied = () => {
    notice.hidden = false
    clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => { notice.hidden = true }, 2600)
  }
  const closeMenu = () => { menu.hidden = true }
  const paintMachines = () => {
    document.querySelectorAll('[data-machine]').forEach((input) => {
      const index = input.dataset.machine
      const current = actives.map((machine) => machineLabel(machine, index)).find((item) => String(item.id) === input.value)
      if (current?.blocked) input.value = ''
      const button = document.querySelector(`[data-mach-btn="${index}"]`)
      button.textContent = input.value
        ? (actives.map((machine) => machineLabel(machine, index)).find((item) => String(item.id) === input.value)?.label || 'Sin asignar')
        : 'Sin asignar'
    })
    if (!menu.hidden) openMenu(menu.dataset.index, document.querySelector(`[data-mach-btn="${menu.dataset.index}"]`))
  }
  const openMenu = (index, anchor) => {
    if (!anchor) return
    const selected = document.querySelector(`[data-machine="${index}"]`).value
    const options = [{ id: '', blocked: false, label: 'Sin asignar' }, ...actives.map((machine) => machineLabel(machine, index))]
    menu.innerHTML = options.map((item) => `
      <button type="button" class="mach-opt${item.blocked ? ' is-busy' : ''}${String(item.id) === selected ? ' is-on' : ''}" data-id="${item.id}">${esc(item.label)}</button>`).join('')
    menu.dataset.index = index
    menu.hidden = false
    const rect = anchor.getBoundingClientRect()
    menu.style.top = `${rect.bottom + 4}px`
    menu.style.left = `${rect.left}px`
    menu.style.width = `${rect.width}px`
  }
  menu.onclick = (event) => {
    const option = event.target.closest('.mach-opt')
    if (!option) return
    if (option.classList.contains('is-busy')) {
      showOccupied()
      return
    }
    document.querySelector(`[data-machine="${menu.dataset.index}"]`).value = option.dataset.id
    closeMenu()
    paintMachines()
  }
  document.getElementById('rec-menu')?.remove()
  const recMenu = document.createElement('div')
  recMenu.id = 'rec-menu'
  recMenu.className = 'mach-menu rec-menu'
  recMenu.hidden = true
  document.body.appendChild(recMenu)
  const recipeFace = (id) => {
    const recipe = recipeList.find((item) => String(item.id) === String(id))
    if (!recipe) return '<span class="rec-empty">Seleccionar receta</span>'
    return `<span class="rec-code">${esc(recipe.code)}</span><strong>${esc(recipe.name)}</strong>`
  }
  const paintRecipes = () => {
    document.querySelectorAll('[data-recipe]').forEach((input) => {
      const button = document.querySelector(`[data-rec-btn="${input.dataset.recipe}"]`)
      if (button) button.innerHTML = recipeFace(input.value)
    })
  }
  const closeRecipes = () => { recMenu.hidden = true }
  const openRecipes = (index, anchor) => {
    if (!anchor) return
    closeMenu()
    const selected = document.querySelector(`[data-recipe="${index}"]`).value
    const choices = [{ id: '' }, ...recipeList.map((recipe) => ({ id: recipe.id }))]
    recMenu.innerHTML = choices.map((choice) => `
      <button type="button" class="mach-opt rec-opt${String(choice.id) === selected ? ' is-on' : ''}" data-id="${choice.id}">${recipeFace(choice.id)}</button>`).join('')
    recMenu.dataset.index = index
    recMenu.hidden = false
    const rect = anchor.getBoundingClientRect()
    recMenu.style.top = `${rect.bottom + 4}px`
    recMenu.style.left = `${rect.left}px`
    recMenu.style.width = `${rect.width}px`
  }
  recMenu.onclick = (event) => {
    const option = event.target.closest('.rec-opt')
    if (!option) return
    document.querySelector(`[data-recipe="${recMenu.dataset.index}"]`).value = option.dataset.id
    closeRecipes()
    paintRecipes()
  }
  document.querySelectorAll('[data-rec-btn]').forEach((button) => {
    button.onclick = () => {
      if (!recMenu.hidden && recMenu.dataset.index === button.dataset.recBtn) {
        closeRecipes()
        return
      }
      openRecipes(button.dataset.recBtn, button)
    }
  })
  if (!document.documentElement.dataset.machOutside) {
    document.documentElement.dataset.machOutside = '1'
    document.addEventListener('mousedown', (event) => {
      if (event.target.closest('.mach-menu, [data-mach-btn], [data-rec-btn]')) return
      const open = document.getElementById('mach-menu')
      const recipes = document.getElementById('rec-menu')
      if (open) open.hidden = true
      if (recipes) recipes.hidden = true
    })
  }
  const updateSubmitLabel = () => {
    const submit = document.getElementById('pp-submit')
    if (!submit || submit.disabled) return
    const count = rows.reduce((sum, _, index) => sum + (document.querySelector(`[data-pick="${index}"]`)?.checked ? 1 : 0), 0)
    submit.textContent = count > 1 ? `Crear ${count} procesos` : 'Crear proceso'
  }
  const syncReason = () => {
    const needs = rows.some((ln, index) => ln.over && document.querySelector(`[data-pick="${index}"]`)?.checked)
    const wrap = document.getElementById('pp-reason-wrap')
    wrap.hidden = !needs
    const other = document.getElementById('pp-reason').value === 'otro'
    document.getElementById('pp-reason-other').hidden = !needs || !other
    updateSubmitLabel()
  }
  document.getElementById('pp-reason').onchange = syncReason
  document.querySelectorAll('[data-pick]').forEach((box) => {
    box.onchange = () => {
      const index = box.dataset.pick
      const kg = document.querySelector(`[data-kg="${index}"]`)
      const setup = document.querySelector(`[data-setup="${index}"]`)
      kg.disabled = !box.checked
      setup.hidden = !box.checked
      if (box.checked) {
        const recipe = document.querySelector(`[data-recipe="${index}"]`)
        const match = recipeForLine(recipeList, rows[index], yarn)
        if (match && !recipe.value) {
          recipe.value = String(match.id)
          paintRecipes()
        }
      }
      syncReason()
      paintMachines()
    }
  })
  document.querySelectorAll('[data-mach-btn]').forEach((button) => {
    button.onclick = () => {
      if (!menu.hidden && menu.dataset.index === button.dataset.machBtn) {
        closeMenu()
        return
      }
      document.getElementById('rec-menu')?.setAttribute('hidden', '')
      openMenu(button.dataset.machBtn, button)
    }
  })
  document.querySelectorAll('[data-kg]').forEach((input) => {
    input.oninput = () => paintMachines()
  })
  paintMachines()
  document.getElementById('pp-submit').onclick = async () => {
    const errEl = document.getElementById('pp-error')
    const submit = document.getElementById('pp-submit')
    const chosen = rows.flatMap((ln, index) => {
      if (!document.querySelector(`[data-pick="${index}"]`)?.checked) return []
      const take = Math.round(Number(document.querySelector(`[data-kg="${index}"]`).value))
      const recipeId = parseInt(document.querySelector(`[data-recipe="${index}"]`).value, 10)
      const machineId = parseInt(document.querySelector(`[data-machine="${index}"]`).value, 10) || undefined
      return [{ ...ln, take, recipeId, machineId }]
    })
    const when = document.getElementById('pp-when').value
    if (!chosen.length) {
      showError('Marca al menos un ítem')
      return
    }
    if (chosen.some((ln) => !(ln.take > 0) || ln.take > ln.pending + 0.001)) {
      showError('Los kilos no pueden pasar de lo pendiente')
      return
    }
    const missingRecipe = chosen.find((ln) => !ln.recipeId)
    if (missingRecipe) {
      showError(`Elige la receta de ${itemLabel(missingRecipe)}`)
      return
    }
    const assigned = new Map()
    for (const ln of chosen) {
      if (!ln.machineId) continue
      assigned.set(ln.machineId, (assigned.get(ln.machineId) || 0) + ln.take)
    }
    const overCap = [...assigned].map(([machineId, kg]) => {
      const machine = actives.find((item) => Number(item.id) === machineId)
      const cap = Number(machine?.capacity_kg) || 0
      const free = cap > 0 ? cap - (busy.get(machineId) || 0) : null
      return free != null && kg > free ? { machine, free, kg } : null
    }).find(Boolean)
    if (overCap) {
      showError(`${overCap.machine.name} tiene ${Math.max(0, overCap.free)} kg libres y este lote le asigna ${overCap.kg} kg`)
      return
    }
    if (!when) {
      showError('La fecha es obligatoria')
      return
    }
    let reason = ''
    if (chosen.some((ln) => ln.over)) {
      const picked = document.getElementById('pp-reason').value
      reason = picked === 'otro' ? document.getElementById('pp-reason-other').value.trim() : picked
      if (!reason) {
        showError('Indica el motivo para teñir el faltante del umbral')
        return
      }
    }
    const extra = document.getElementById('pp-notes').value.trim()
    submit.disabled = true
    errEl.style.display = 'none'
    const created = []
    try {
      for (const ln of chosen) {
        submit.textContent = chosen.length > 1 ? `Creando ${created.length + 1} de ${chosen.length}...` : 'Creando...'
        const note = `${ln.item}${ln.color ? '/' + ln.color : ''} ${ln.take} kg faltantes`
        const process = await api.create({
          recipe_id: ln.recipeId,
          machine_id: ln.machineId,
          fiber_weight_kg: ln.take,
          scheduled_at: when,
          numero_programa: program.numero,
          color_reference: ln.color || undefined,
          notes: [`Programa ${program.numero}: ${note}`, reason && ln.over ? `Motivo: ${reason}` : '', extra].filter(Boolean).join('. '),
          order_lines: [{
            item_codigo: ln.item,
            color_codigo: ln.color || undefined,
            kg: ln.take,
            pedido_kg: ln.kg,
          }],
        })
        created.push(process)
      }
      toast.success(created.length === 1
        ? `Proceso ${created[0].batch_number} creado con ${kgText(chosen[0].take)}.`
        : `Se crearon ${created.length} procesos.`)
      closeModal()
      if (onSuccess) onSuccess()
  } catch (err) {
      errEl.textContent = created.length
        ? `Se crearon ${created.length} de ${chosen.length}. ${err.message}`
        : err.message
      if (err.status === 409 || created.length) loadBoard()
      errEl.style.display = 'block'
      submit.disabled = false
      updateSubmitLabel()
    }
  }
}
