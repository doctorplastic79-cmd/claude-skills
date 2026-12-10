// MEGA MCP — connettore MCP remoto (Streamable HTTP) per un account MEGA.
//
// Porta l'intero account MEGA dentro Claude: elenco, ricerca, lettura e
// scrittura di testi, cartelle, rinomina, spostamento, copia, cestino,
// caricamenti (da link o dal telefono), download diretti e link pubblici.
// Le credenziali arrivano SOLO dalle variabili d'ambiente:
//
//   MEGA_EMAIL     email dell'account MEGA
//   MEGA_PASSWORD  password dell'account MEGA (2FA non supportata da megajs)
//   AUTH_TOKEN     segreto che protegge l'endpoint: l'URL del connettore è
//                  /mcp/<AUTH_TOKEN>, tutto il resto risponde 401. Firma anche
//                  i link temporanei di download e di caricamento.
//   AUTH_TOKEN_SHA256  in alternativa ad AUTH_TOKEN: impronta SHA-256 del token
//                  (può stare in un file pubblico, es. il Dockerfile dello Space)
//   PUBLIC_URL     (facoltativo) indirizzo pubblico del servizio; su Render e su
//                  Hugging Face si ricava da solo (RENDER_EXTERNAL_URL, SPACE_HOST)
//   PORT           porta HTTP (default 10000, quella attesa da Render)

import express from 'express'
import crypto from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { Storage, File as MegaFile } from 'megajs'

const VERSION = '2.1.0'
const PORT = Number(process.env.PORT || 10000)
// Trim: un valore incollato nel pannello dell'hosting porta spesso spazi o un
// newline finale, che altrimenti farebbero fallire ogni confronto.
const AUTH_TOKEN = (process.env.AUTH_TOKEN || '').trim()
// In alternativa al token in chiaro basta la sua impronta SHA-256 (esadecimale):
// può stare anche in un file pubblico, perché dal hash non si risale al token.
const AUTH_TOKEN_SHA256 = (process.env.AUTH_TOKEN_SHA256 || '').trim().toLowerCase()

if (!AUTH_TOKEN && !/^[0-9a-f]{64}$/.test(AUTH_TOKEN_SHA256)) {
  console.error('AUTH_TOKEN (o AUTH_TOKEN_SHA256) mancante: rifiuto di partire senza protezione dell\'endpoint.')
  process.exit(1)
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest()

function tokenOk (given) {
  const g = String(given || '').trim()
  if (AUTH_TOKEN) {
    const a = sha256(g); const b = sha256(AUTH_TOKEN)
    return crypto.timingSafeEqual(a, b)
  }
  return crypto.timingSafeEqual(sha256(g), Buffer.from(AUTH_TOKEN_SHA256, 'hex'))
}

// Chiave dei link firmati: dal token, oppure (con la sola impronta pubblica)
// anche dalla password MEGA, che è segreta.
const LINK_KEY = AUTH_TOKEN
  ? sha256('mega-mcp-link:' + AUTH_TOKEN)
  : sha256('mega-mcp-link:' + AUTH_TOKEN_SHA256 + ':' + (process.env.MEGA_PASSWORD || '').trim())
const TRASH_PREFIX = 'cestino:'
const MAX_BUFFERED_DOWNLOAD = 300 * 1024 * 1024 // per link senza Content-Length
const MAX_COPY_FILES = 5000

// ---------------------------------------------------------------------------
// Sessione MEGA: login pigro e condiviso. Mai storage.reload() su una sessione
// viva (in megajs registra un secondo ascoltatore degli eventi e corrompe
// l'albero): per riallinearsi si rifà il login con una sessione nuova.
// ---------------------------------------------------------------------------

class NotFoundError extends Error {}

let storagePromise = null
let storageBornAt = 0
let testStorage = null

export function __setStorageForTests (s) { testStorage = s }

function getStorage () {
  if (testStorage) return Promise.resolve(testStorage)
  if (!storagePromise) {
    const p = (async () => {
      const email = (process.env.MEGA_EMAIL || '').trim()
      const password = (process.env.MEGA_PASSWORD || '').trim()
      if (!email || !password) {
        throw new Error('MEGA_EMAIL o MEGA_PASSWORD non configurate nelle variabili d\'ambiente del server.')
      }
      const storage = new Storage({ email, password, keepalive: true, userAgent: `MegaMCP/${VERSION}` })
      storage.on('error', (err) => console.error('Errore sessione MEGA:', err?.message || err))
      await storage.ready
      return storage
    })()
    storagePromise = p
    storageBornAt = Date.now()
    // Un login fallito non deve avvelenare le chiamate successive.
    p.catch(() => { if (storagePromise === p) storagePromise = null })
  }
  return storagePromise
}

function dropStorage () {
  if (testStorage) return
  const old = storagePromise
  storagePromise = null
  // La vecchia sessione può servire ancora a un caricamento in corso: si chiude
  // con calma, così il suo polling non resta acceso per sempre.
  if (old) {
    old.then((s) => {
      setTimeout(() => { try { s.close() } catch {} }, 15 * 60 * 1000).unref()
    }, () => {})
  }
}

const SESSION_ERROR = /ESID|EEXPIRED|\(-15\)|API is closed/i
const NETWORK_ERROR = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed|network/i

// mode 'read': riprova su qualunque errore di rete o di sessione.
// mode 'write': riprova solo quando di sicuro non è cambiato nulla (percorso
// non trovato prima di agire, sessione scaduta), per non duplicare operazioni.
async function withStorage (fn, mode = 'read') {
  try {
    return await fn(await getStorage())
  } catch (err) {
    const msg = String(err?.message || err)
    const stale = err instanceof NotFoundError && Date.now() - storageBornAt > 20000
    const retry = stale || SESSION_ERROR.test(msg) || (mode === 'read' && NETWORK_ERROR.test(msg))
    if (!retry || testStorage) throw err
    dropStorage()
    return fn(await getStorage())
  }
}

// ---------------------------------------------------------------------------
// Percorsi. "/" è il Cloud Drive; il prefisso "cestino:" indica il Cestino
// (es. "cestino:/" oppure "cestino:/vecchio.pdf").
// ---------------------------------------------------------------------------

const nfc = (s) => String(s ?? '').normalize('NFC')

function parsePath (input) {
  let s = nfc(input).trim()
  let trash = false
  if (s.toLowerCase().startsWith(TRASH_PREFIX)) {
    trash = true
    s = s.slice(TRASH_PREFIX.length)
  }
  const parts = s.split('/').map((p) => p.trim()).filter(Boolean)
  return { trash, parts }
}

function rootOf (storage, trash) {
  const root = trash ? storage.trash : storage.root
  if (!root) throw new Error(trash ? 'Cestino non disponibile.' : 'Cloud Drive non disponibile.')
  return root
}

// Con più elementi dallo stesso nome (MEGA li permette) vince il più recente:
// dopo una riscrittura la versione nuova è sempre quella trovata, anche se
// l'evento che toglie la vecchia dall'albero arriva in ritardo.
function newest (list) {
  return list.reduce((best, c) => (!best || (c.timestamp || 0) >= (best.timestamp || 0) ? c : best), null)
}

function findChild (folder, name) {
  const kids = folder.children || []
  const n = nfc(name)
  return newest(kids.filter((c) => nfc(c.name) === n)) ||
    newest(kids.filter((c) => nfc(c.name).toLowerCase() === n.toLowerCase()))
}

function resolveNode (storage, input) {
  const { trash, parts } = parsePath(input)
  let node = rootOf(storage, trash)
  for (let i = 0; i < parts.length; i++) {
    const where = (trash ? TRASH_PREFIX : '') + '/' + parts.slice(0, i).join('/')
    if (!node.directory) throw new NotFoundError(`"${where}" è un file, non una cartella.`)
    const next = findChild(node, parts[i])
    if (!next) {
      const names = (node.children || []).map((c) => c.name)
      const shown = names.slice(0, 60).join(', ') + (names.length > 60 ? `, … (+${names.length - 60})` : '')
      throw new NotFoundError(`Percorso non trovato: "${parts[i]}" non esiste in "${where}". Contenuto disponibile: ${shown || '(vuota)'}`)
    }
    node = next
  }
  return node
}

function resolveFolder (storage, input) {
  const node = resolveNode(storage, input)
  if (!node.directory) throw new Error(`"${input}" è un file, serve una cartella.`)
  return node
}

function resolveFile (storage, input) {
  const node = resolveNode(storage, input)
  if (node.directory) throw new Error(`"${input}" è una cartella, serve un file.`)
  return node
}

function nodePath (storage, node) {
  const names = []
  let n = node
  while (n && n !== storage.root && n !== storage.trash) {
    names.unshift(n.name)
    n = n.parent
  }
  const p = '/' + names.join('/')
  return n === storage.trash ? TRASH_PREFIX + p : p
}

function isRoot (storage, node) {
  return node === storage.root || node === storage.trash || node === storage.inbox
}

function isInside (node, ancestor) {
  for (let n = node; n; n = n.parent) if (n === ancestor) return true
  return false
}

function splitParent (input) {
  const { trash, parts } = parsePath(input)
  if (!parts.length) throw new Error('Serve un percorso completo, con il nome finale (es. "/Documenti/nota.txt").')
  if (trash) throw new Error('Nel Cestino non si possono creare file o cartelle.')
  return { parentPath: '/' + parts.slice(0, -1).join('/'), name: parts[parts.length - 1] }
}

function checkName (name) {
  const n = nfc(name).trim()
  if (!n || n === '.' || n === '..' || n.includes('/')) throw new Error(`Nome non valido: "${name}".`)
  return n
}

async function ensureFolder (storage, input) {
  const { trash, parts } = parsePath(input)
  if (trash) throw new Error('Nel Cestino non si possono creare cartelle.')
  let node = storage.root
  for (const part of parts) {
    const name = checkName(part)
    const next = findChild(node, name)
    if (next && !next.directory) throw new Error(`"${name}" esiste già come file in "${nodePath(storage, node)}".`)
    node = next || await node.mkdir(name)
  }
  return node
}

function uniqueName (folder, name) {
  if (!findChild(folder, name)) return name
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let i = 2; i < 10000; i++) {
    const candidate = `${base} (${i})${ext}`
    if (!findChild(folder, candidate)) return candidate
  }
  return `${base} (${Date.now()})${ext}`
}

function humanSize (bytes) {
  if (bytes == null) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes; let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`
}

function treeStats (node) {
  let files = 0; let folders = 0; let bytes = 0
  const visit = (n) => {
    for (const c of n.children || []) {
      if (c.directory) { folders++; visit(c) } else { files++; bytes += c.size || 0 }
    }
  }
  visit(node)
  return { files, folders, bytes }
}

function describeNode (storage, node) {
  const d = {
    name: node.name,
    path: nodePath(storage, node),
    type: node.directory ? 'cartella' : 'file'
  }
  if (!node.directory) {
    d.size = humanSize(node.size)
    d.sizeBytes = node.size
  } else {
    d.items = (node.children || []).length
  }
  if (node.timestamp) d.modified = new Date(node.timestamp * 1000).toISOString()
  if (node.shared && node.shareURL) d.publicLink = node.shareURL
  return d
}

function walk (node, visit) {
  for (const child of node.children || []) {
    visit(child)
    if (child.directory) walk(child, visit)
  }
}

// ---------------------------------------------------------------------------
// Modifiche all'albero locale. megajs aggiorna l'albero quando arrivano gli
// eventi del server; per rispondere subito con lo stato giusto lo spostamento
// si applica anche in locale (l'evento successivo diventa un no-op).
// ---------------------------------------------------------------------------

function applyLocalMove (node, target) {
  const old = node.parent
  if (old === target) return
  if (old?.children) {
    const i = old.children.indexOf(node)
    if (i >= 0) old.children.splice(i, 1)
  }
  node.parent = target
  if (!target.children) target.children = []
  if (!target.children.includes(node)) target.children.push(node)
}

async function moveNode (node, target) {
  await node.moveTo(target)
  applyLocalMove(node, target)
}

async function waitFor (cond, ms = 8000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return cond()
}

// La rimozione dall'albero la fa megajs all'arrivo dell'evento del server:
// non va anticipata a mano (il suo gestore toglierebbe l'elemento sbagliato).
const goneFrom = (node, parent) => () => !parent?.children || !parent.children.includes(node)

async function deleteForever (node, { wait = true } = {}) {
  const parent = node.parent
  await node.delete(true)
  if (wait) await waitFor(goneFrom(node, parent))
  return goneFrom(node, parent)
}

async function copyFile (storage, node, target, name) {
  // megajs copyTo cifra "sul posto" node.key (encryptECB scrive nel buffer):
  // senza ripristino, da quel momento l'originale si scarica cifrato.
  const key = Buffer.from(node.key)
  let resp
  try {
    resp = await node.copyTo(target)
  } finally {
    node.key = key
  }
  const f = resp?.f?.[0]
  const copy = f ? storage._importFile(f) : null
  if (copy && name && nfc(copy.name) !== nfc(name)) await copy.rename(name)
  return copy
}

async function copyTree (storage, src, target, name, counter) {
  if (!src.directory) {
    if (++counter.files > MAX_COPY_FILES) throw new Error(`Copia interrotta: più di ${MAX_COPY_FILES} file.`)
    counter.bytes += src.size || 0
    return copyFile(storage, src, target, name)
  }
  counter.folders++
  const dir = await target.mkdir(name)
  for (const child of [...(src.children || [])]) {
    await copyTree(storage, child, dir, child.name, counter)
  }
  return dir
}

// ---------------------------------------------------------------------------
// Caricamenti e download.
// ---------------------------------------------------------------------------

function uploadInto (folder, name, size, source, job) {
  return new Promise((resolve, reject) => {
    if (Buffer.isBuffer(source)) {
      const up = folder.upload({ name, size: source.length }, source)
      up.on('error', reject)
      up.on('complete', (file) => { if (job) job.bytes = source.length; resolve(file) })
      return
    }
    const up = folder.upload({ name, size })
    const counter = new Transform({
      transform (chunk, enc, cb) { if (job) job.bytes += chunk.length; cb(null, chunk) }
    })
    let done = false
    const fail = (err) => {
      if (done) return
      done = true
      try { source.unpipe?.(); counter.unpipe?.() } catch {}
      reject(err)
    }
    // Con un ascoltatore 'error' megajs segnala gli errori solo come evento.
    up.on('error', fail)
    counter.on('error', fail)
    source.on('error', fail)
    // Richiesta HTTP chiusa prima della fine (connessione persa dal telefono).
    source.on('close', () => { if (source.complete === false) fail(new Error('Caricamento interrotto dal mittente.')) })
    up.on('complete', (file) => { if (!done) { done = true; resolve(file) } })
    source.pipe(counter).pipe(up)
  })
}

async function writeBuffer (storage, folder, name, buffer, { replace }) {
  const existing = findChild(folder, name)
  if (existing && existing.directory) throw new Error(`"${name}" è una cartella.`)
  const finalName = existing && !replace ? uniqueName(folder, name) : (existing ? existing.name : name)
  const file = await uploadInto(folder, finalName, buffer.length, buffer)
  if (existing && replace) await moveNode(existing, storage.trash)
  return { file, replaced: Boolean(existing && replace) }
}

function directDownloadUrl (url) {
  let u
  try { u = new URL(url) } catch { throw new Error(`Link non valido: ${url}`) }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Sono accettati solo link http o https.')
  const host = u.hostname.toLowerCase()
  if (host === 'drive.google.com' || host === 'docs.google.com') {
    const m = u.pathname.match(/\/d\/([\w-]{10,})/)
    const id = m?.[1] || u.searchParams.get('id')
    if (id) return `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`
  }
  if (host.endsWith('dropbox.com')) {
    u.searchParams.delete('dl')
    u.searchParams.set('dl', '1')
    return u.toString()
  }
  return u.toString()
}

function nameFromResponse (res, url) {
  const cd = res.headers.get('content-disposition') || ''
  const star = cd.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/)
  if (star) { try { return decodeURIComponent(star[1].trim().replace(/"/g, '')) } catch {} }
  const plain = cd.match(/filename\s*=\s*"?([^";]+)"?/)
  if (plain) return plain[1].trim()
  try {
    const last = decodeURIComponent(new URL(res.url || url).pathname.split('/').filter(Boolean).pop() || '')
    if (last && last.includes('.')) return last
  } catch {}
  return ''
}

const MIME = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', ogg: 'audio/ogg',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff', svg: 'image/svg+xml',
  pdf: 'application/pdf', zip: 'application/zip', json: 'application/json',
  txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', csv: 'text/csv; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
}

function mimeOf (name) {
  const ext = String(name || '').split('.').pop().toLowerCase()
  return MIME[ext] || 'application/octet-stream'
}

// Link firmati (download diretto e caricamento): niente stato sul server, la
// firma HMAC con AUTH_TOKEN li rende validi fino alla scadenza. Cambiare
// AUTH_TOKEN li revoca tutti.
function signLink (payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = crypto.createHmac('sha256', LINK_KEY).update(body).digest('base64url')
  return `${body}.${sig}`
}

function verifyLink (token, kind) {
  const [body, sig] = String(token || '').split('.')
  if (!body || !sig) return null
  const expected = crypto.createHmac('sha256', LINK_KEY).update(body).digest()
  let given
  try { given = Buffer.from(sig, 'base64url') } catch { return null }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null
  let payload
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString()) } catch { return null }
  if (payload.k !== kind || !(payload.e > Date.now())) return null
  return payload
}

let lastBaseUrl = ''
function publicBase () {
  const space = process.env.SPACE_HOST ? `https://${process.env.SPACE_HOST}` : ''
  return (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || space || lastBaseUrl || `http://localhost:${PORT}`).replace(/\/+$/, '')
}

// ---------------------------------------------------------------------------
// Lavori in background (caricamenti da link, importazioni di cartelle).
// ---------------------------------------------------------------------------

const jobs = new Map()

function newJob (kind, info) {
  const id = crypto.randomBytes(4).toString('hex')
  const job = { id, kind, status: 'in corso', bytes: 0, total: null, startedAt: new Date().toISOString(), ...info }
  jobs.set(id, job)
  while (jobs.size > 60) jobs.delete(jobs.keys().next().value)
  return job
}

function jobView (job) {
  const v = { ...job }
  delete v.promise
  if (job.total) v.progress = `${Math.min(100, Math.round(job.bytes / job.total * 100))}%`
  v.transferred = humanSize(job.bytes)
  if (job.total) v.totalSize = humanSize(job.total)
  return v
}

function runJob (job, work) {
  job.promise = (async () => {
    try {
      const result = await work(job)
      Object.assign(job, { status: 'completato', finishedAt: new Date().toISOString() }, result || {})
    } catch (err) {
      Object.assign(job, { status: 'errore', error: String(err?.message || err), finishedAt: new Date().toISOString() })
    }
  })()
  return job
}

async function settle (job, ms) {
  await Promise.race([job.promise, new Promise((resolve) => setTimeout(resolve, ms))])
  return jobView(job)
}

async function fetchIntoMega (storage, job, { url, folder, name, replace }) {
  const res = await fetch(directDownloadUrl(url), {
    redirect: 'follow',
    headers: { 'user-agent': `Mozilla/5.0 (MegaMCP/${VERSION})` }
  })
  if (!res.ok || !res.body) throw new Error(`Il link ha risposto ${res.status} ${res.statusText}`)
  const type = res.headers.get('content-type') || ''
  let finalName = checkName(name || nameFromResponse(res, url) || 'file-scaricato')
  if (!name && type.includes('text/html') && /google|dropbox/.test(new URL(res.url || url).hostname)) {
    throw new Error('Il link restituisce una pagina web, non il file: il file non è condiviso pubblicamente o il link non è diretto.')
  }
  const existing = findChild(folder, finalName)
  if (existing && existing.directory) throw new Error(`"${finalName}" è una cartella.`)
  if (existing && !replace) finalName = uniqueName(folder, finalName)
  job.name = finalName
  const len = Number(res.headers.get('content-length'))
  let file
  if (Number.isFinite(len) && len > 0 && !res.headers.get('content-encoding')) {
    job.total = len
    file = await uploadInto(folder, finalName, len, Readable.fromWeb(res.body), job)
  } else {
    const chunks = []
    let total = 0
    for await (const chunk of Readable.fromWeb(res.body)) {
      total += chunk.length
      job.bytes = total
      if (total > MAX_BUFFERED_DOWNLOAD) throw new Error('File senza dimensione dichiarata e più grande di 300 MB: serve un link diretto.')
      chunks.push(chunk)
    }
    const buf = Buffer.concat(chunks)
    job.total = buf.length
    file = await uploadInto(folder, finalName, buf.length, buf, job)
  }
  if (existing && replace && !existing.directory) await moveNode(existing, storage.trash)
  return { path: nodePath(storage, file), size: humanSize(file.size), replaced: Boolean(existing && replace) }
}

async function importSharedFolder (storage, job, shared, target) {
  // I file di un link a cartella non si importano lato server con megajs:
  // si trasferiscono uno per uno (consuma traffico dell'account).
  const stats = { files: 0, folders: 0 }
  const total = treeStats(shared)
  job.total = total.bytes
  const visit = async (src, dest) => {
    for (const child of src.children || []) {
      if (child.directory) {
        stats.folders++
        await visit(child, findChild(dest, child.name)?.directory ? findChild(dest, child.name) : await dest.mkdir(child.name))
      } else {
        stats.files++
        job.current = child.name
        const name = uniqueName(dest, child.name)
        await uploadInto(dest, name, child.size, child.download(), job)
      }
    }
  }
  await visit(shared, target)
  delete job.current
  return { files: stats.files, folders: stats.folders }
}

// ---------------------------------------------------------------------------
// Definizione del server MCP (stateless: uno per richiesta).
// ---------------------------------------------------------------------------

function textResult (data) {
  return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] }
}

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }

const pathArg = (example) => z.string().min(1).describe(`Percorso, es. "${example}". "/" è il Cloud Drive; il prefisso "cestino:" indica il Cestino.`)

export function buildServer () {
  const server = new McpServer({ name: 'mega', version: VERSION })
  const tool = (name, title, description, inputSchema, annotations, handler) =>
    server.registerTool(name, { title, description, inputSchema, annotations: { title, ...annotations } }, handler)

  // --- Lettura -------------------------------------------------------------

  tool('mega_list', 'Elenca cartella',
    'Elenca il contenuto di una cartella dell\'account MEGA. Usa "/" per la radice (Cloud Drive) e "cestino:/" per il Cestino.',
    { path: z.string().default('/').describe('Percorso della cartella, es. "/" oppure "/Foto/2025" oppure "cestino:/"') },
    READ,
    async ({ path }) => withStorage(async (storage) => {
      const node = resolveNode(storage, path)
      if (!node.directory) return textResult(describeNode(storage, node))
      const entries = (node.children || [])
        .map((c) => describeNode(storage, c))
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'cartella' ? -1 : 1))
      return textResult({ path: nodePath(storage, node), entries, total: entries.length })
    })
  )

  tool('mega_find', 'Cerca file',
    'Cerca file e cartelle per nome (sottostringa, senza distinzione maiuscole) in tutto l\'account MEGA o dentro una cartella.',
    {
      query: z.string().min(1).describe('Testo da cercare nel nome, es. "fattura" o ".mp3"'),
      folder: z.string().optional().describe('Limita la ricerca a questa cartella (default: tutto il Cloud Drive)'),
      type: z.enum(['tutti', 'file', 'cartella']).default('tutti').describe('Filtra per tipo'),
      limit: z.number().int().min(1).max(500).default(100).describe('Numero massimo di risultati')
    },
    READ,
    async ({ query, folder, type, limit }) => withStorage(async (storage) => {
      const base = folder ? resolveFolder(storage, folder) : storage.root
      const q = nfc(query).toLowerCase()
      const matches = []
      walk(base, (node) => {
        if (type === 'file' && node.directory) return
        if (type === 'cartella' && !node.directory) return
        if (nfc(node.name).toLowerCase().includes(q)) matches.push(describeNode(storage, node))
      })
      return textResult({ query, folder: nodePath(storage, base), matches: matches.slice(0, limit), total: matches.length, truncated: matches.length > limit })
    })
  )

  tool('mega_info', 'Dettagli elemento',
    'Dettagli di un file o di una cartella: dimensione, data, link pubblico attivo; per le cartelle anche il totale ricorsivo di file, sottocartelle e spazio.',
    { path: pathArg('/Documenti/contratto.pdf') },
    READ,
    async ({ path }) => withStorage(async (storage) => {
      const node = resolveNode(storage, path)
      const d = describeNode(storage, node)
      if (node.parent) d.parent = nodePath(storage, node.parent)
      if (node.directory) {
        const s = treeStats(node)
        Object.assign(d, { totalFiles: s.files, totalFolders: s.folders, totalSize: humanSize(s.bytes), totalBytes: s.bytes })
      } else {
        d.mimeType = mimeOf(node.name)
      }
      return textResult(d)
    })
  )

  tool('mega_quota', 'Spazio account',
    'Mostra lo spazio usato, libero e totale dell\'account MEGA e il traffico di trasferimento.',
    {},
    READ,
    async () => withStorage(async (storage) => {
      const info = await storage.getAccountInfo()
      const free = Math.max(0, info.spaceTotal - info.spaceUsed)
      return textResult({
        spaceUsed: humanSize(info.spaceUsed),
        spaceFree: humanSize(free),
        spaceTotal: humanSize(info.spaceTotal),
        usedPercent: info.spaceTotal ? `${(info.spaceUsed / info.spaceTotal * 100).toFixed(1)}%` : undefined,
        spaceUsedBytes: info.spaceUsed,
        spaceFreeBytes: free,
        spaceTotalBytes: info.spaceTotal,
        transferUsed: info.downloadBandwidthUsed != null ? humanSize(info.downloadBandwidthUsed) : undefined,
        transferTotal: info.downloadBandwidthTotal ? humanSize(info.downloadBandwidthTotal) : undefined
      })
    })
  )

  tool('mega_read_text', 'Leggi testo',
    'Legge il contenuto di un file di testo (txt, md, csv, json, codice…). Per i file grandi restituisce l\'inizio fino a max_kb.',
    {
      path: pathArg('/Diario progetti/Diario progetti.md'),
      max_kb: z.number().int().min(1).max(4096).default(512).describe('Quanti KB leggere al massimo')
    },
    READ,
    async ({ path, max_kb: maxKb }) => withStorage(async (storage) => {
      const node = resolveFile(storage, path)
      const size = node.size || 0
      const max = maxKb * 1024
      let buf = Buffer.alloc(0)
      if (size > 0) buf = await node.downloadBuffer(size > max ? { start: 0, end: max - 1 } : {})
      const text = buf.toString('utf8')
      const sample = text.slice(0, 65536)
      const controls = (sample.match(/[\u0000-\u0008\u000E-\u001F\u007F]/g) || []).length
      const binary = buf.includes(0) || controls > sample.length / 50 ||
        (text.match(/�/g) || []).length > Math.max(8, text.length / 100)
      if (binary) throw new Error(`"${node.name}" non sembra un file di testo: per scaricarlo usa mega_direct_link.`)
      return textResult({ path: nodePath(storage, node), size: humanSize(size), truncated: size > max, text })
    })
  )

  tool('mega_direct_link', 'Link di download diretto',
    'Crea un link HTTPS temporaneo di download diretto di un file (si apre nel browser, si riproduce, e altri strumenti — Higgsfield, LALAL, ElevenLabs… — lo possono importare). Non rende pubblico il file su MEGA: scade da solo. Chi ha il link può scaricare il file finché è valido.',
    {
      path: pathArg('/Video/clip.mp4'),
      hours: z.number().min(0.1).max(168).default(24).describe('Validità in ore (max 168 = 7 giorni)')
    },
    READ,
    async ({ path, hours }) => withStorage(async (storage) => {
      const node = resolveFile(storage, path)
      const expires = Date.now() + hours * 3600 * 1000
      const token = signLink({ k: 'dl', n: node.nodeId, e: expires })
      const url = `${publicBase()}/dl/${token}/${encodeURIComponent(node.name)}`
      return textResult({ path: nodePath(storage, node), size: humanSize(node.size), url, expires: new Date(expires).toISOString() })
    })
  )

  // --- Scrittura -----------------------------------------------------------

  tool('mega_mkdir', 'Crea cartella',
    'Crea una cartella, comprese le cartelle intermedie mancanti. Se esiste già la restituisce senza duplicarla.',
    { path: pathArg('/Clinica/2026/Dicembre') },
    WRITE,
    async ({ path }) => withStorage(async (storage) => {
      const existed = (() => { try { return resolveNode(storage, path).directory } catch { return false } })()
      const node = await ensureFolder(storage, path)
      return textResult({ ...describeNode(storage, node), created: !existed })
    }, 'write')
  )

  tool('mega_write_text', 'Scrivi file di testo',
    'Crea un file di testo con il contenuto indicato (cartelle mancanti comprese). Se il file esiste: con overwrite=true la versione precedente va nel Cestino, altrimenti il nuovo file prende un nome con numero.',
    {
      path: pathArg('/Note/idee.md'),
      content: z.string().describe('Contenuto completo del file (UTF-8)'),
      overwrite: z.boolean().default(false).describe('Sostituire il file se esiste già')
    },
    WRITE,
    async ({ path, content, overwrite }) => withStorage(async (storage) => {
      const { parentPath, name } = splitParent(path)
      const folder = await ensureFolder(storage, parentPath)
      const { file, replaced } = await writeBuffer(storage, folder, checkName(name), Buffer.from(content, 'utf8'), { replace: overwrite })
      return textResult({ ...describeNode(storage, file), replaced })
    }, 'write')
  )

  tool('mega_append_text', 'Aggiungi a file di testo',
    'Aggiunge testo in fondo a un file di testo (es. una riga al "Diario progetti"). Se il file non esiste lo crea. Va a capo da solo tra il vecchio e il nuovo testo.',
    {
      path: pathArg('/Diario progetti/Diario progetti.md'),
      text: z.string().min(1).describe('Testo da aggiungere in fondo')
    },
    WRITE,
    async ({ path, text }) => withStorage(async (storage) => {
      const { parentPath, name } = splitParent(path)
      const folder = await ensureFolder(storage, parentPath)
      const existing = findChild(folder, checkName(name))
      if (existing?.directory) throw new Error(`"${name}" è una cartella.`)
      if (existing && existing.size > 20 * 1024 * 1024) throw new Error('File oltre 20 MB: per aggiunte così grandi riscrivilo con mega_write_text.')
      const old = existing && existing.size > 0 ? await existing.downloadBuffer({}) : Buffer.alloc(0)
      const sep = old.length && old[old.length - 1] !== 0x0a ? '\n' : ''
      const tail = text.endsWith('\n') ? text : text + '\n'
      const buf = Buffer.concat([old, Buffer.from(sep + tail, 'utf8')])
      // MEGA non modifica i file: si carica la nuova versione con lo stesso nome
      // e solo dopo si elimina la vecchia (il contenuto è già nella nuova).
      const file = await uploadInto(folder, existing ? existing.name : checkName(name), buf.length, buf)
      if (existing) await deleteForever(existing)
      return textResult({ ...describeNode(storage, file), created: !existing, appendedBytes: Buffer.byteLength(sep + tail) })
    }, 'write')
  )

  tool('mega_rename', 'Rinomina',
    'Rinomina un file o una cartella (resta nella stessa cartella).',
    {
      path: pathArg('/Foto/IMG_0001.jpg'),
      new_name: z.string().min(1).describe('Nuovo nome, senza "/"')
    },
    WRITE,
    async ({ path, new_name: newName }) => withStorage(async (storage) => {
      const node = resolveNode(storage, path)
      if (isRoot(storage, node)) throw new Error('La radice non si può rinominare.')
      const name = checkName(newName)
      const clash = findChild(node.parent, name)
      if (clash && clash !== node) throw new Error(`Esiste già "${name}" in "${nodePath(storage, node.parent)}".`)
      const before = nodePath(storage, node)
      await node.rename(name)
      return textResult({ from: before, ...describeNode(storage, node) })
    }, 'write')
  )

  tool('mega_move', 'Sposta',
    'Sposta un file o una cartella in un\'altra cartella (creata se manca). Serve anche a ripristinare dal Cestino: path "cestino:/nome", destinazione la cartella voluta.',
    {
      path: pathArg('/Download/referto.pdf'),
      destination: z.string().min(1).describe('Cartella di destinazione, es. "/Pazienti/2026"')
    },
    WRITE,
    async ({ path, destination }) => withStorage(async (storage) => {
      const node = resolveNode(storage, path)
      if (isRoot(storage, node)) throw new Error('La radice non si può spostare.')
      const target = parsePath(destination).trash ? resolveFolder(storage, destination) : await ensureFolder(storage, destination)
      if (node.directory && isInside(target, node)) throw new Error('Non si può spostare una cartella dentro se stessa.')
      if (node.parent === target) return textResult({ ...describeNode(storage, node), note: 'Già in quella cartella.' })
      const clash = findChild(target, node.name)
      const before = nodePath(storage, node)
      await moveNode(node, target)
      let renamed
      if (clash && clash !== node) {
        renamed = uniqueName(target, node.name)
        // uniqueName vede anche il nodo appena spostato: il nome scelto è libero.
        await node.rename(renamed)
      }
      return textResult({ from: before, ...describeNode(storage, node), renamedToAvoidClash: renamed })
    }, 'write')
  )

  tool('mega_copy', 'Copia',
    'Copia un file o una cartella intera (con tutto il contenuto) in un\'altra cartella, dentro MEGA senza scaricare nulla. Se il nome esiste già, la copia prende un nome con numero.',
    {
      path: pathArg('/Modelli/consenso.pdf'),
      destination: z.string().min(1).describe('Cartella di destinazione, es. "/Pazienti/Rossi"'),
      new_name: z.string().optional().describe('Nome della copia (facoltativo)')
    },
    WRITE,
    async ({ path, destination, new_name: newName }) => withStorage(async (storage) => {
      const node = resolveNode(storage, path)
      if (isRoot(storage, node)) throw new Error('La radice non si può copiare.')
      const target = await ensureFolder(storage, destination)
      if (node.directory && isInside(target, node)) throw new Error('Non si può copiare una cartella dentro se stessa.')
      const name = uniqueName(target, checkName(newName || node.name))
      const counter = { files: 0, folders: 0, bytes: 0 }
      const copy = await copyTree(storage, node, target, name, counter)
      return textResult({
        from: nodePath(storage, node),
        to: copy ? nodePath(storage, copy) : `${nodePath(storage, target)}/${name}`,
        files: counter.files,
        folders: counter.folders,
        size: humanSize(counter.bytes)
      })
    }, 'write')
  )

  tool('mega_delete', 'Elimina',
    'Sposta un file o una cartella nel Cestino (recuperabile con mega_move). Con permanent=true lo elimina per sempre, senza recupero: usarlo solo dopo conferma esplicita dell\'utente.',
    {
      path: pathArg('/Download/vecchio.zip'),
      permanent: z.boolean().default(false).describe('Eliminazione definitiva (irreversibile)')
    },
    DESTRUCTIVE,
    async ({ path, permanent }) => withStorage(async (storage) => {
      const node = resolveNode(storage, path)
      if (isRoot(storage, node)) throw new Error('La radice e il Cestino non si possono eliminare.')
      const d = describeNode(storage, node)
      if (node.directory) Object.assign(d, { containedFiles: treeStats(node).files })
      if (permanent) {
        await deleteForever(node)
        return textResult({ deleted: d, permanent: true })
      }
      if (node.parent === storage.trash) return textResult({ ...d, note: 'Già nel Cestino. Per eliminarlo per sempre usa permanent=true.' })
      await moveNode(node, storage.trash)
      return textResult({ movedToTrash: d, nowAt: nodePath(storage, node) })
    }, 'write')
  )

  tool('mega_empty_trash', 'Svuota Cestino',
    'Elimina per sempre tutto il contenuto del Cestino (irreversibile). Usarlo solo dopo conferma esplicita dell\'utente, passando confirm=true.',
    { confirm: z.literal(true).describe('Deve essere true: conferma esplicita dell\'utente') },
    DESTRUCTIVE,
    async () => withStorage(async (storage) => {
      const kids = [...(storage.trash?.children || [])]
      let files = 0; let bytes = 0
      for (const k of kids) {
        if (k.directory) { const s = treeStats(k); files += s.files; bytes += s.bytes } else { files++; bytes += k.size || 0 }
      }
      const checks = []
      for (const k of kids) checks.push(await deleteForever(k, { wait: false }))
      await waitFor(() => checks.every((c) => c()), 15000)
      return textResult({ removedItems: kids.length, removedFiles: files, freed: humanSize(bytes) })
    }, 'write')
  )

  // --- Condivisione --------------------------------------------------------

  tool('mega_export_link', 'Link pubblico MEGA',
    'Genera (o restituisce, se esiste) il link pubblico mega.nz di un file o di una cartella. ATTENZIONE: il link contiene la chiave di decifratura, chiunque lo riceve può scaricare il contenuto finché non lo revochi con mega_unexport.',
    { path: pathArg('/Documenti/contratto.pdf') },
    { ...WRITE, idempotentHint: true },
    async ({ path }) => withStorage(async (storage) => {
      const node = resolveNode(storage, path)
      if (isRoot(storage, node)) throw new Error('La radice non si può esportare.')
      const link = await node.link({})
      node.shared = true
      node.shareURL = link
      return textResult({ path: nodePath(storage, node), type: node.directory ? 'cartella' : 'file', link, warning: 'Link pubblico: condividerlo equivale a condividere il contenuto.' })
    }, 'write')
  )

  tool('mega_unexport', 'Revoca link pubblico',
    'Revoca il link pubblico mega.nz di un file o di una cartella: il vecchio link smette di funzionare.',
    { path: pathArg('/Documenti/contratto.pdf') },
    { ...WRITE, idempotentHint: true },
    async ({ path }) => withStorage(async (storage) => {
      const node = resolveNode(storage, path)
      if (node.directory) {
        await node.unshareFolder().catch(() => {})
        await node.api.request({ a: 'l', n: node.nodeId, d: 1 }).catch(() => {})
      } else {
        await node.unshare()
      }
      node.shared = false
      delete node.shareURL
      return textResult({ path: nodePath(storage, node), unexported: true })
    }, 'write')
  )

  // --- Trasferimenti -------------------------------------------------------

  tool('mega_upload_from_url', 'Carica da link',
    'Scarica un file da un link (diretto, Google Drive o Dropbox pubblici, file generati da altri strumenti) e lo salva su MEGA. I file piccoli finiscono subito; quelli grandi continuano in background: controlla con mega_job_status.',
    {
      url: z.string().url().describe('Link del file da scaricare'),
      folder: z.string().default('/').describe('Cartella MEGA di destinazione (creata se manca)'),
      name: z.string().optional().describe('Nome del file su MEGA (default: quello del link)'),
      overwrite: z.boolean().default(false).describe('Se esiste un file con lo stesso nome, sostituirlo (il vecchio va nel Cestino)')
    },
    { ...WRITE, openWorldHint: true },
    async ({ url, folder, name, overwrite }) => withStorage(async (storage) => {
      const dest = await ensureFolder(storage, folder)
      const job = newJob('carica-da-link', { url, folder: nodePath(storage, dest) })
      runJob(job, (j) => fetchIntoMega(storage, j, { url, folder: dest, name: name ? checkName(name) : '', replace: overwrite }))
      return textResult(await settle(job, 25000))
    }, 'write')
  )

  tool('mega_create_upload_link', 'Link per caricare file',
    'Crea una pagina web temporanea per caricare file dal telefono o dal computer direttamente in una cartella MEGA (anche video grandi). Dai il link all\'utente; i caricamenti compaiono poi in mega_job_status.',
    {
      folder: z.string().default('/').describe('Cartella MEGA di destinazione (creata se manca)'),
      hours: z.number().min(0.1).max(72).default(24).describe('Validità del link in ore')
    },
    WRITE,
    async ({ folder, hours }) => withStorage(async (storage) => {
      const dest = await ensureFolder(storage, folder)
      const expires = Date.now() + hours * 3600 * 1000
      const token = signLink({ k: 'up', f: dest.nodeId, e: expires })
      return textResult({ folder: nodePath(storage, dest), uploadPage: `${publicBase()}/up/${token}`, expires: new Date(expires).toISOString(), note: 'Chi ha il link può caricare file in questa cartella finché è valido.' })
    }, 'write')
  )

  tool('mega_import_link', 'Importa link MEGA',
    'Importa nel proprio account un link pubblico mega.nz (file o cartella) ricevuto da altri. I file si importano all\'istante; le cartelle si copiano in background (mega_job_status).',
    {
      link: z.string().min(10).describe('Link mega.nz completo di chiave (dopo il #)'),
      folder: z.string().default('/').describe('Cartella di destinazione (creata se manca)')
    },
    { ...WRITE, openWorldHint: true },
    async ({ link, folder }) => withStorage(async (storage) => {
      const dest = await ensureFolder(storage, folder)
      const shared = MegaFile.fromURL(link.trim())
      await shared.loadAttributes()
      if (!shared.directory) {
        const file = await dest.importFile(shared)
        const clash = (dest.children || []).filter((c) => c !== file && nfc(c.name) === nfc(file.name))
        if (clash.length) await file.rename(uniqueName(dest, file.name))
        return textResult({ imported: describeNode(storage, file) })
      }
      const name = uniqueName(dest, checkName(shared.name || 'Cartella importata'))
      const root = await dest.mkdir(name)
      const job = newJob('importa-cartella', { link: link.split('#')[0], folder: nodePath(storage, root) })
      runJob(job, (j) => importSharedFolder(storage, j, shared, root))
      return textResult(await settle(job, 20000))
    }, 'write')
  )

  tool('mega_job_status', 'Stato trasferimenti',
    'Stato dei caricamenti e delle importazioni in corso o recenti (da link, dalla pagina di caricamento, cartelle importate). Senza job_id elenca gli ultimi.',
    { job_id: z.string().optional().describe('ID del lavoro restituito da mega_upload_from_url o mega_import_link') },
    READ,
    async ({ job_id: id }) => {
      if (id) {
        const job = jobs.get(id)
        if (!job) throw new Error(`Lavoro "${id}" non trovato (il server potrebbe essersi riavviato).`)
        return textResult(jobView(job))
      }
      const list = [...jobs.values()].reverse().slice(0, 20).map(jobView)
      return textResult({ jobs: list, total: jobs.size })
    }
  )

  tool('mega_refresh', 'Aggiorna da MEGA',
    'Ricarica da capo l\'elenco dei file dall\'account MEGA (utile se sono stati cambiati da un\'altra app pochi istanti fa).',
    {},
    READ,
    async () => {
      dropStorage()
      const storage = await getStorage()
      const s = treeStats(storage.root)
      return textResult({ refreshed: true, files: s.files, folders: s.folders, size: humanSize(s.bytes) })
    }
  )

  return server
}

// ---------------------------------------------------------------------------
// HTTP: endpoint MCP, download diretti, pagina di caricamento.
// ---------------------------------------------------------------------------

export const app = express()
app.disable('x-powered-by')

app.get('/', (req, res) => res.type('text/plain').send(`MEGA MCP ${VERSION} attivo. Endpoint: POST /mcp/<AUTH_TOKEN>`))

app.all('/mcp/:token', express.json({ limit: '25mb' }), async (req, res) => {
  let given = ''
  try { given = decodeURIComponent(req.params.token) } catch {}
  if (!tokenOk(given)) {
    return res.status(401).json({ error: 'token non valido' })
  }
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol).split(',')[0].trim()
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim()
  if (host) lastBaseUrl = `${proto}://${host}`
  // Un GET dal browser è il modo più semplice per verificare l'URL a mano:
  // rispondere in chiaro che il token è corretto evita di dover indovinare.
  if (req.method !== 'POST') {
    return res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Token corretto: questo URL e quello giusto da incollare nel connettore. Endpoint accessibile solo via POST (MCP).'
      },
      id: null
    })
  }
  try {
    const server = buildServer()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on('close', () => { transport.close(); server.close() })
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  } catch (err) {
    console.error('Errore MCP:', err)
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: `Errore interno: ${err.message}` },
        id: null
      })
    }
  }
})

// Download diretto (supporta Range, così i video si possono riprodurre e saltare).
app.get('/dl/:token/:name?', async (req, res) => {
  const p = verifyLink(req.params.token, 'dl')
  if (!p) return res.status(403).type('text/plain').send('Link scaduto o non valido.')
  let node
  try {
    const storage = await getStorage()
    node = storage.files[p.n]
    if (!node) { dropStorage(); node = (await getStorage()).files[p.n] }
  } catch (err) {
    return res.status(502).type('text/plain').send(`MEGA non raggiungibile: ${err.message}`)
  }
  if (!node || node.directory) return res.status(404).type('text/plain').send('File non più presente su MEGA.')
  const size = node.size || 0
  res.set({
    'Content-Type': mimeOf(node.name),
    'Accept-Ranges': 'bytes',
    'Content-Disposition': `${req.query.download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(node.name)}`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  let start = 0; let end = size - 1
  const range = String(req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/)
  if (range && size > 0) {
    if (range[1] === '') { start = Math.max(0, size - Number(range[2])) } else {
      start = Number(range[1])
      if (range[2] !== '') end = Math.min(size - 1, Number(range[2]))
    }
    if (!(start <= end) || start >= size) {
      res.set('Content-Range', `bytes */${size}`)
      return res.status(416).end()
    }
    res.status(206).set('Content-Range', `bytes ${start}-${end}/${size}`)
  }
  res.set('Content-Length', String(size === 0 ? 0 : end - start + 1))
  if (req.method === 'HEAD' || size === 0) return res.end()
  const stream = node.download(range ? { start, end } : {})
  stream.on('error', (err) => {
    console.error('Errore download:', err?.message || err)
    res.destroy(err)
  })
  res.on('close', () => { try { stream.destroy?.() } catch {} })
  stream.pipe(res)
})

const UPLOAD_PAGE = (folderPath, expires) => `<!doctype html>
<html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Carica su MEGA</title>
<style>
  body{font-family:-apple-system,system-ui,Segoe UI,Roboto,sans-serif;background:#F5EFEA;color:#2b1520;margin:0;padding:24px}
  main{max-width:560px;margin:0 auto;background:#fff;border-radius:16px;padding:24px;box-shadow:0 2px 12px rgba(96,40,64,.12)}
  h1{color:#602840;font-size:22px;margin:0 0 4px}
  .dest{color:#7a5a66;font-size:14px;margin-bottom:20px;word-break:break-all}
  label.pick{display:block;border:2px dashed #C49A54;border-radius:12px;padding:28px;text-align:center;cursor:pointer;color:#602840;font-weight:600}
  input[type=file]{display:none}
  button{margin-top:16px;width:100%;padding:14px;border:0;border-radius:12px;background:#602840;color:#F5EFEA;font-size:16px;font-weight:600}
  button:disabled{opacity:.5}
  .row{margin-top:14px;font-size:14px}
  .bar{height:8px;background:#efe4dc;border-radius:4px;overflow:hidden;margin-top:6px}
  .bar i{display:block;height:100%;width:0;background:#C49A54;transition:width .2s}
  .ok{color:#2e7d32}.err{color:#b3261e}
  small{display:block;margin-top:18px;color:#9a8790}
</style></head><body><main>
<h1>Carica su MEGA</h1>
<div class="dest">Cartella: <b>${folderPath.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]))}</b></div>
<label class="pick" for="f">Tocca per scegliere i file</label>
<input id="f" type="file" multiple>
<div id="list"></div>
<button id="go" disabled>Carica</button>
<small>Link valido fino al ${new Date(expires).toLocaleString('it-IT', { timeZone: 'Europe/Rome' })}. Tieni la pagina aperta fino alla fine.</small>
</main>
<script>
const input=document.getElementById('f'),list=document.getElementById('list'),go=document.getElementById('go');
let rows=[];
input.onchange=()=>{list.innerHTML='';rows=[...input.files].map(f=>{const d=document.createElement('div');d.className='row';
d.innerHTML='<div></div><div class="bar"><i></i></div>';d.firstChild.textContent=f.name+' ('+(f.size/1048576).toFixed(1)+' MB)';list.appendChild(d);return{f,d}});go.disabled=!rows.length};
function send(r){return new Promise(res=>{const x=new XMLHttpRequest();x.open('PUT',location.pathname+'?name='+encodeURIComponent(r.f.name));
x.setRequestHeader('Content-Type','application/octet-stream');
x.upload.onprogress=e=>{if(e.lengthComputable)r.d.querySelector('i').style.width=(e.loaded/e.total*100)+'%'};
x.onload=()=>{let j={};try{j=JSON.parse(x.responseText)}catch(e){}const ok=x.status<300;r.d.firstChild.className=ok?'ok':'err';
r.d.firstChild.textContent=(ok?'✓ ':'✗ ')+r.f.name+(ok?' → '+(j.path||''):' — '+(j.error||x.status));res()};
x.onerror=()=>{r.d.firstChild.className='err';r.d.firstChild.textContent='✗ '+r.f.name+' — connessione persa';res()};x.send(r.f)})}
go.onclick=async()=>{go.disabled=true;input.disabled=true;for(const r of rows)await send(r);go.textContent='Fatto';};
</script></body></html>`

app.get('/up/:token', async (req, res) => {
  const p = verifyLink(req.params.token, 'up')
  if (!p) return res.status(403).type('text/plain').send('Link di caricamento scaduto o non valido.')
  try {
    const storage = await getStorage()
    const folder = storage.files[p.f]
    if (!folder || !folder.directory) return res.status(404).type('text/plain').send('Cartella di destinazione non più presente.')
    res.set('Cache-Control', 'no-store').type('html').send(UPLOAD_PAGE(nodePath(storage, folder), p.e))
  } catch (err) {
    res.status(502).type('text/plain').send(`MEGA non raggiungibile: ${err.message}`)
  }
})

async function receiveUpload (req, res) {
  const p = verifyLink(req.params.token, 'up')
  if (!p) return res.status(403).json({ error: 'Link scaduto o non valido.' })
  const size = Number(req.headers['content-length'])
  if (!Number.isFinite(size) || size < 0) return res.status(411).json({ error: 'Serve la dimensione del file (Content-Length).' })
  let job
  try {
    const storage = await getStorage()
    const folder = storage.files[p.f]
    if (!folder || !folder.directory) return res.status(404).json({ error: 'Cartella di destinazione non più presente.' })
    const name = uniqueName(folder, checkName(String(req.query.name || req.headers['x-filename'] || 'file')))
    job = newJob('carica-da-pagina', { folder: nodePath(storage, folder), name, total: size })
    let file
    if (size === 0) {
      file = await uploadInto(folder, name, 0, Buffer.alloc(0), job)
    } else {
      file = await uploadInto(folder, name, size, req, job)
    }
    Object.assign(job, { status: 'completato', finishedAt: new Date().toISOString(), path: nodePath(storage, file) })
    res.json({ ok: true, path: nodePath(storage, file), size: humanSize(file.size) })
  } catch (err) {
    if (job) Object.assign(job, { status: 'errore', error: String(err?.message || err), finishedAt: new Date().toISOString() })
    if (!res.headersSent) res.status(500).json({ error: String(err?.message || err) })
  }
}

app.put('/up/:token', receiveUpload)
app.post('/up/:token', receiveUpload)

// Un errore imprevisto in un trasferimento non deve spegnere il connettore.
process.on('unhandledRejection', (err) => console.error('Promessa rifiutata non gestita:', err?.message || err))
process.on('uncaughtException', (err) => console.error('Eccezione non gestita:', err?.stack || err))

if (process.env.MEGA_MCP_NO_LISTEN !== '1') {
  app.listen(PORT, () => {
    console.log(`MEGA MCP ${VERSION} in ascolto sulla porta ${PORT}`)
  })
}
