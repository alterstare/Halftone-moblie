// General-manga online source (comic site): a mirror whose address the user
// enters in Settings (it changes often).
//
// The site is a React SPA behind a Cloudflare bot challenge. The CF "Just a
// moment" / Turnstile check can NOT be solved headlessly — so when we hit it we
// SHOW the window and let the user clear it by hand once; the clearance cookie
// then persists in the scraper WebView's cookie jar, so later loads stay hidden.
//
// Real structure (verified against saved pages, 2026-07):
//   manga list   : /manhwa            webtoon list : /ing
//   search       : /search?q=<kw>&field=title&match=contains
//   series page  : /manhwa/<id>  or  /webtoon/<id>
//   chapter page : /<type>/<id>/<chapterId>
// Sort / genre / page on a list are client-side React buttons (no URL params),
// so we drive them by clicking in-page, then scrape `a.card`. Chapter rows are
// `li.ep-row-v2 > a.ep-row-v2-link`; chapter images are tuned live (no saved
// viewer page).
import * as fs from '../node/fs'
import { join } from '../node/path'
import { MM } from '../native'
import { fitName } from './nameFit'
import type { ChapterRecord } from '../downloads'
import type {
  ComicListSource,
  ComicSort,
  ComicType,
  ComicChapter,
  ComicListResult,
  ComicSummary
} from '../../shared/ipc'

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// Sort tab labels as they appear on the site (we click the matching button).
const SORT_LABEL: Record<ComicSort, string> = {
  date: '최신순',
  new: '신작순',
  bookmark: '북마크순',
  view: '조회순',
  rating: '평점순',
  chapter: '화수순'
}

// --- scraper WebView (native ComicWeb, serialized) ---
// The page lives in a second WebView behind the app (ComicWeb.java); it is
// brought to the front only for a Cloudflare check or manual browsing.

// Notified when a Cloudflare challenge needs the user (overlay shown) and when it
// clears, so the app can show/hide an "인증이 필요합니다" banner.
let onChallenge: ((active: boolean) => void) | null = null
export function setComicChallengeHandler(fn: (active: boolean) => void): void {
  onChallenge = fn
}

// What the scraper is doing right now (shown instead of a bare "불러오는 중…"
// while the site is slow / being retried); null = idle.
let onStatus: ((msg: string | null) => void) | null = null
export function setComicStatusHandler(fn: (msg: string | null) => void): void {
  onStatus = fn
}
const status = (msg: string | null): void => onStatus?.(msg)

// True once the user has a Cloudflare clearance cookie for `url`'s site.
async function hasClearance(url: string): Promise<boolean> {
  try {
    const c = (await MM.comicCookie({ url })).cookie ?? ''
    return /(^|;\s*)cf_clearance=/.test(c)
  } catch {
    return false
  }
}

// Compare urls ignoring trailing slash + hash (SPA route fragments).
function sameUrl(a: string, b: string): boolean {
  const norm = (u: string): string => u.replace(/#.*$/, '').replace(/\/+$/, '')
  return !!a && !!b && norm(a) === norm(b)
}

// One scraper page → one task at a time. The user always comes first:
//  • two lanes — 'user' (what the user is looking at: a chapter, a list, a
//    series' chapter list) runs before 'bg' (downloads);
//  • a running bg task gives way at its next checkpoint when a user task
//    arrives (YIELD — bgQueue runs it again afterwards);
//  • a reader's chapter load is dropped once nobody shows it any more
//    (comicCancelRead — rapid chapter flips load only the last one; leaving
//    to the list stops it), waiting or running (CANCELLED);
//  • `slot`: latest wins — a newer request of the same slot (list paging)
//    drops the older one.
// Long steps (navigation, waits, the page collect) call checkpoint().
export const CANCELLED = 'COMIC_CANCELLED'
const YIELD = 'COMIC_YIELD'
type Lane = 'user' | 'bg'
interface Task {
  run: () => Promise<void>
  check: () => void
  cancel: () => void
  slot?: string
}
const lanes: Record<Lane, Task[]> = { user: [], bg: [] }
let current: Task | null = null
let pumping = false
const userWaiting = (): boolean => lanes.user.length > 0
const checkpoint = (): void => current?.check()

function queue<T>(fn: () => Promise<T>, opts: { lane?: Lane; slot?: string; signal?: AbortSignal } = {}): Promise<T> {
  const lane = opts.lane ?? 'user'
  return new Promise<T>((resolve, reject) => {
    let cancelled = false
    const task: Task = {
      slot: opts.slot,
      cancel: () => {
        cancelled = true
      },
      check: () => {
        if (cancelled || opts.signal?.aborted) throw new Error(CANCELLED)
        if (lane === 'bg' && userWaiting()) throw new Error(YIELD)
      },
      run: async () => {
        try {
          task.check()
          resolve(await fn())
        } catch (e) {
          reject(e)
        }
      }
    }
    if (opts.slot) {
      for (const l of ['user', 'bg'] as Lane[])
        lanes[l] = lanes[l].filter((t) => {
          if (t.slot !== opts.slot) return true
          t.cancel()
          void t.run() // rejects at once (CANCELLED), never touches the page
          return false
        })
      if (current?.slot === opts.slot) current.cancel()
    }
    lanes[lane].push(task)
    void pump()
  })
}

async function pump(): Promise<void> {
  if (pumping) return
  pumping = true
  for (;;) {
    const t = lanes.user.shift() ?? lanes.bg.shift()
    if (!t) break
    current = t
    await t.run()
    current = null
    status(null)
  }
  pumping = false
}

// A download's scraper step: queued behind the user's, and re-run when it
// had to give way.
async function bgQueue<T>(fn: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await queue(fn, { lane: 'bg' })
    } catch (e: any) {
      if (e?.message !== YIELD) throw e
    }
  }
}

// Reader chapter loads by chapter url (comicCancelRead stops them).
const readers = new Map<string, Set<AbortController>>()
export function comicCancelRead(chapterUrl: string): void {
  for (const c of readers.get(chapterUrl) ?? []) c.abort()
}

interface Probe {
  challenge: boolean
  ready: boolean
  url: string
}
// Detect a Cloudflare interstitial vs. real content.
const PROBE = `(() => {
  const t = (document.title || '')
  const cf = document.querySelector('#challenge-form,#challenge-running,#challenge-stage,.cf-browser-verification,#cf-please-wait,iframe[src*="challenges.cloudflare"]')
  const challenge = !!cf || /just a moment|just amoment|잠시만|확인 중|attention required|사람인지 확인/i.test(t)
  const ready = !!document.querySelector('a.card, .ep-row-v2-link, .ep-list-v2, .vw-imgs, img.viewer-lazy-img, .filter .chips, .view-content img, .toon-content img, #viewer img, .viewer img')
  return { challenge, ready, url: location.href }
})()`

// An eval can hang forever if the page navigates and destroys the JS context
// mid-eval (the result callback then never fires). Since all scraping is
// serialized through one queue, a single hang would freeze every later call
// ("불러오는 중…" forever). Race every eval against a timeout so the queue can
// always make progress.
function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    p.catch(() => fallback),
    new Promise<T>((r) => setTimeout(() => r(fallback), ms))
  ])
}

// Run an expression in the scraper page; resolves to its (JSON-able) value, or
// rejects when the in-page code threw.
async function evalRaw<T>(script: string): Promise<T> {
  const { json } = await MM.comicEval({ script })
  const r = JSON.parse(json) as { ok: boolean; v?: T; e?: string } | null
  if (!r || !r.ok) throw new Error(r?.e ?? 'eval failed')
  return r.v as T
}

// A Cloudflare challenge page is never probed with script: ComicWeb knows it
// natively (cf-mitigated header / title). Evaluating script in it every 300ms
// made Cloudflare issue cf_clearance and reject it on the very next load — an
// endless check (same as the desktop, 2026-10-09; here 2026-12-23).
const probe = async (): Promise<Probe | null> => {
  const st = await MM.comicState()
  if (st.challenge) return { challenge: true, ready: false, url: st.url }
  return withTimeout(evalRaw<Probe | null>(PROBE), 6000, null)
}

// Navigate, settle, and clear any CF challenge (showing the window so the user
// can solve it by hand). Resolves once real content is present.
//
// Key anti-loop rule: if we're ALREADY on this url with content rendered, do not
// reload — reloading re-arms the managed challenge and makes the bot window pop
// over and over when several scrape calls queue up. The cf_clearance cookie
// covers the whole domain, so once solved, later same-host loads pass silently.
// Only connection resets are retried: some networks reset the connection
// intermittently (in a browser you'd just hit refresh a few times). Other
// failures fail fast as before. A connection can also stall — no reset, no data
// — leaving the page (or its API calls) waiting forever: no page within
// STALL_MS, or a page whose content never arrives within CONTENT_STALL_MS,
// counts as a failure → drop the pooled sockets and reload.
const isReset = (desc: string): boolean => /ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED/.test(desc)
const MAX_RETRIES = 10
const retryDelay = (n: number): number => Math.min(400 * n, 2000)
const STALL_MS = 15000
const CONTENT_STALL_MS = 15000
const dropConnections = (): Promise<void> => MM.netReset().catch(() => {})

// Navigate and wait until the new page commits. Returns true when the load
// failed (connection reset, or nothing within STALL_MS).
async function navigate(target: string, retries: number): Promise<boolean> {
  status(retries ? `연결이 끊겨 다시 시도하는 중… (${retries}/${MAX_RETRIES})` : '사이트에 연결하는 중…')
  const { nav } = await MM.comicLoad({ url: target })
  const t0 = Date.now()
  for (;;) {
    checkpoint()
    const st = await MM.comicState()
    if (st.nav !== nav) return false // superseded
    if (st.errorDesc && isReset(st.errorDesc)) return true
    if (st.committed) return false
    if (Date.now() - t0 > STALL_MS) return true // stalled
    await delay(120)
  }
}

async function ensure(url: string, needContent: boolean, force = false): Promise<void> {
  checkpoint()
  if (!force && sameUrl((await MM.comicState()).url, url)) {
    const p = await probe()
    if (p && !p.challenge && (p.ready || !needContent)) return // already good — no reload
  }
  let shown = false
  try {
    // Initial load, re-tried while the connection itself fails.
    let retries = 0
    let failed = await navigate(url, retries)
    while (failed && retries < MAX_RETRIES) {
      retries++
      await dropConnections()
      await delay(retryDelay(retries))
      checkpoint()
      failed = await navigate(url, retries)
    }
    let contentRetried = false
    let challengeSince = 0
    let challenged = false
    const start = Date.now()
    if (!failed) status('페이지를 읽는 중…')
    for (let first = true; ; first = false) {
      if (!first) await delay(300)
      // A challenge holds the queue: a newer task navigating the page away
      // would re-arm it, and the user could never get through.
      if (!challenged) checkpoint()
      const st = await MM.comicState()
      // Connection reset after the page started (late failure) → reload.
      if (st.errorDesc && isReset(st.errorDesc) && retries < MAX_RETRIES) {
        retries++
        await dropConnections()
        await delay(retryDelay(retries))
        failed = await navigate(url, retries)
        continue
      }
      const p = await probe()
      if (!p) {
        if (Date.now() - start > 8000 && !needContent) break
        if (Date.now() - start > 30000) break
        continue
      }
      challenged = p.challenge
      if (p.challenge) {
        // Never reload during a challenge (that re-arms it). With a valid
        // clearance the interstitial passes on its own in a few seconds;
        // without one, or if it lingers (stale / rejected clearance — the old
        // check skipped the overlay then, and the stall reload below looped),
        // the user has to solve it.
        if (!challengeSince) challengeSince = Date.now()
        if (!shown && (Date.now() - challengeSince > 5000 || !(await hasClearance(url)))) {
          shown = true
          challengeSince = Date.now()
          await MM.comicShow({ title: '사람 확인을 완료해 주세요' })
          onChallenge?.(true) // tell the app to show the "인증 필요" banner
          status('사이트 인증 대기 중 — 열린 화면에서 인증을 마쳐 주세요')
        } else if (shown && !st.visible) {
          break // the user closed the overlay → give up on this load
        }
        if (shown && Date.now() - challengeSince > 180000) break // give up after 3 min
        continue
      }
      if (p.ready) {
        failed = false
        break
      }
      if (!shown) status('페이지를 읽는 중…')
      // Page is up but its content never arrives (stalled API call) → once per
      // ensure, drop the sockets and reload.
      if (needContent && !contentRetried && Date.now() - start > CONTENT_STALL_MS) {
        contentRetried = true
        await dropConnections()
        failed = await navigate(url, retries)
        continue
      }
      // No content selector needed → done once the page has settled a little.
      if (!needContent && Date.now() - start > 1500) break
      if (Date.now() - start > 30000) break // content never matched selectors → scrape anyway
    }
    if (failed) status('연결할 수 없습니다 — 잠시 후 다시 시도해 주세요')
  } finally {
    // Only hide if we popped it open for a challenge AND it's now resolved
    // (also when the task was cancelled / gave way meanwhile).
    if (shown && (await hasClearance(url))) await MM.comicHide()
    if (shown) onChallenge?.(false) // clear the banner (solved, or gave up)
  }
}

async function evalPage<T>(script: string, fallback: T): Promise<T> {
  // 30s cap: the in-page list script clicks + waits (≤~10s normally); a longer
  // wait means the context was torn down by a navigation → bail to the fallback.
  return withTimeout(evalRaw<T>(script), 30000, fallback)
}

// Sort tab → the site's `sort` query value (verified 2026-10; 최신순 = none).
const SORT_PARAM: Record<ComicSort, string> = {
  date: '',
  new: 'fresh',
  bookmark: 'hot',
  view: 'views',
  rating: 'rating',
  chapter: 'episodes'
}

// The list now mirrors its state in the URL (?g=<genre>&sort=<key>&page=<n>,
// search: &page=<n>), so open the exact page directly instead of loading page 1
// and clicking through genre/sort/pager (that took seconds per call and forced
// a reload whenever the previous click had changed the URL). 1-based `page`.
// Webtoon genre name → the site's tag id (learned from the URL after a click).
const webtoonTags: Record<string, string> = {}

// '전체' / '' → []; 'a,b' → ['a', 'b'].
const genreList = (g: string | undefined): string[] =>
  (g ?? '').split(',').map((x) => x.trim()).filter((x) => x && x !== '전체')

function listUrl(base: string, src: ComicListSource, page: number): string {
  const b = base.replace(/\/+$/, '')
  const u = new URL(
    src.query && src.query.trim() ? `${b}/search` : src.type === 'webtoon' ? `${b}/ing` : `${b}/manhwa`
  )
  if (src.query && src.query.trim()) {
    u.searchParams.set('q', src.query.trim())
    // Author search matches the site's author links (exact); title = contains.
    u.searchParams.set('field', src.field === 'author' ? 'author' : 'title')
    u.searchParams.set('match', src.field === 'author' ? 'exact' : 'contains')
    // Section filter: search otherwise mixes in novels and anime.
    u.searchParams.set('kind', src.type === 'webtoon' ? 'webtoon' : 'manhwa')
  } else {
    // Several genres (comma-joined in src.genre): 만화 = g=a,b; webtoon =
    // tag=<id>,<id> (g= is ignored there) — ids learned from clicks (webtoonTags);
    // genres without a known id are clicked in-page.
    const gs = genreList(src.genre)
    if (gs.length) {
      if (src.type !== 'webtoon') u.searchParams.set('g', gs.join(','))
      else {
        const ids = gs.map((g) => webtoonTags[g]).filter(Boolean)
        if (ids.length) u.searchParams.set('tag', ids.join(','))
      }
    }
    if (SORT_PARAM[src.sort]) u.searchParams.set('sort', SORT_PARAM[src.sort])
    if (src.type === 'webtoon') {
      if (src.cat) u.searchParams.set('cat', src.cat)
      if (src.day) u.searchParams.set('day', src.day)
      if (src.plat) u.searchParams.set('plat', src.plat)
    }
  }
  if (page > 1) u.searchParams.set('page', String(page))
  return u.href
}

// In-page: apply genre + sort + page (client-side React buttons), then scrape
// the cards and the available genre chips. Runs async (awaits re-renders).
function listScript(genres: string[], sortLabel: string, page: number): string {
  const G = JSON.stringify(genres)
  const S = JSON.stringify(sortLabel)
  return `(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms))
  const abs = (u) => { try { return new URL(u, location.href).href } catch { return u } }
  const txt = (el) => (el ? el.textContent : '').replace(/\\s+/g, ' ').trim()
  const chipText = (c) => { const f = c.querySelector('.chip-name-full'); return f ? txt(f) : txt(c) }
  // Chips of one labelled filter row (장르 / 플랫폼 …); pages with a single
  // unlabelled row fall back to every chip.
  const rowChips = (label) => {
    const row = [...document.querySelectorAll('.filter-row')].find((r) => txt(r.querySelector('.label')) === label)
    return row ? [...row.querySelectorAll('button.chip')] : null
  }
  const genreChips = () =>
    (rowChips('장르') || [...document.querySelectorAll('.filter .chips button.chip')]).filter((c) => !c.classList.contains('ani-more-toggle-chip'))
  // Wait until the card list re-renders (first card href changes), max ~2.5s,
  // instead of a fixed sleep after every click.
  const cardsSig = () => [...document.querySelectorAll('a.card')].slice(0, 3).map((a) => a.getAttribute('href')).join('|')
  const afterClick = async (before) => {
    for (let i = 0; i < 25; i++) { await sleep(100); if (cardsSig() !== before) { await sleep(150); return } }
  }
  // genres: every wanted chip must end up active (several allowed). Each click
  // on a webtoon list adds one id to ?tag= → learned[name] = that id.
  const learned = {}
  const tagSet = () => new Set((new URLSearchParams(location.search).get('tag') || '').split(',').filter(Boolean))
  if (${G}.length) {
    // The filter rows render after the cards on a fresh load — wait for them,
    // or the click is skipped and the list silently drops the genre.
    for (let i = 0; i < 40 && genreChips().length < 2; i++) await sleep(100)
    for (const want of ${G}) {
      // Server-rendered chips can exist before React has hydrated them (a click
      // then does nothing) → click, check it took, retry a few times.
      const find = () => genreChips().find((c) => chipText(c).replace(/^✓\\s*/, '') === want || (c.title || '') === want)
      for (let attempt = 0; attempt < 6; attempt++) {
        const g = find()
        if (!g || g.classList.contains('active')) break
        const before = tagSet()
        const b = cardsSig()
        g.click()
        await afterClick(b)
        const added = [...tagSet()].filter((t) => !before.has(t))
        if (added.length === 1) learned[want] = added[0]
        if (find() && find().classList.contains('active')) break
        await sleep(300)
      }
    }
  }
  // sort
  if (${S}) {
    const tabs = [...document.querySelectorAll('.sort-tabs button')]
    const s = tabs.find((b) => txt(b).includes(${S}))
    if (s && !s.classList.contains('active')) { const b = cardsSig(); s.click(); await afterClick(b) }
  }
  // page: the pager shows a 10-number window (desktop; mobile = 5) plus
  // "이전/다음 10페이지" buttons. Click the number when visible, else shift the
  // window toward it. Only the DESKTOP pager is used — the old code took the last
  // .pager-btn in the document, which is the mobile "끝" edge → jumped to the
  // last page, so nothing past page 10 was reachable.
  const target = ${page}
  const pager = () => document.querySelector('.pager-window--desktop') || document.querySelector('.pager')
  const curPage = () => { const a = pager() && pager().querySelector('.pager-num.is-active'); return a ? parseInt(txt(a)) || 1 : 1 }
  const nums = () => [...((pager() && pager().querySelectorAll('.pager-num')) || [])].map((b) => parseInt(txt(b))).filter((n) => !isNaN(n))
  const sig = () => curPage() + ':' + nums().join(',')
  // Wait for the React pager to re-render (active page or window changed).
  const settle = async (before) => {
    for (let i = 0; i < 50; i++) { await sleep(150); if (sig() !== before) { await sleep(350); return true } }
    return false
  }
  for (let guard = 0; guard < 200; guard++) {
    if (curPage() === target) break
    const p = pager(); if (!p) break
    const before = sig()
    const direct = [...p.querySelectorAll('.pager-num')].find((b) => parseInt(txt(b)) === target)
    if (direct) { direct.click(); await settle(before); continue }
    const ns = nums()
    const fwd = !ns.length || target > Math.max(...ns)
    const btn = p.querySelector(fwd ? '.pager-btn[aria-label^="다음"]' : '.pager-btn[aria-label^="이전"]')
    if (!btn || btn.disabled) {
      // Past the end → land on the last visible page instead of stopping mid-window.
      if (fwd && ns.length && curPage() !== Math.max(...ns)) {
        const lastBtn = [...p.querySelectorAll('.pager-num')].find((b) => parseInt(txt(b)) === Math.max(...ns))
        if (lastBtn) { lastBtn.click(); await settle(before) }
      }
      break
    }
    btn.click()
    if (!(await settle(before))) break
  }
  // scrape
  const out = []
  const seen = new Set()
  // Coerce a card link to the SERIES page (/type/id). Search-result cards often
  // point at the latest chapter (/type/id/chapter); opening that would scrape a
  // viewer with no chapter list → "화 목록을 찾지 못했습니다".
  const seriesUrl = (raw) => {
    try {
      const u = new URL(raw)
      const p = u.pathname.split('/').filter(Boolean)
      if (p.length > 2) { u.pathname = '/' + p.slice(0, 2).join('/'); u.search = ''; u.hash = '' }
      return u.href
    } catch { return raw }
  }
  for (const a of document.querySelectorAll('a.card')) {
    let url = abs(a.getAttribute('href')); if (!url) continue
    url = seriesUrl(url); if (seen.has(url)) continue
    // The first .thumb img is the source-platform logo (naver/kakao …); the real
    // cover is the img without the .platform-icon class.
    const img = a.querySelector('.thumb img:not(.platform-icon)') || a.querySelector('.thumb img')
    let thumb = img ? (img.getAttribute('data-src') || img.getAttribute('src')) : null
    if (thumb) thumb = abs(thumb)
    const title = txt(a.querySelector('.subject')) || (img && img.alt) || txt(a)
    if (!title) continue
    // Browse cards have .subject/.genre/.ep-no directly in the <a>; search
    // cards wrap them in .info (episode count in .ep) — match both.
    const genre = txt(a.querySelector('.genre')) || null
    const chapter = txt(a.querySelector('.ep-no, .info .ep')) || null
    // Author isn't on the list card (only the series page) → artist stays null.
    seen.add(url); out.push({ url, title, thumb, artist: null, genre, chapter })
  }
  // Active chips read "✓ 판타지" — report the bare name (the UI keeps its own selection).
  const genres = genreChips().map((c) => chipText(c).replace(/^✓\\s*/, '')).filter(Boolean)
  const platforms = (rowChips('플랫폼') || [])
    .filter((c) => c.dataset.platformId)
    .map((c) => ({ id: c.dataset.platformId, name: (c.querySelector('img')?.alt || c.getAttribute('aria-label') || c.title || txt(c)).replace(/\\s*(포함|제외).*$/, '') }))
  const vis = nums()
  const maxNum = vis.length ? Math.max(...vis) : 1
  const cur = curPage()
  // More pages beyond the visible window → the "다음 10페이지" button is enabled.
  const nextWin = pager() && pager().querySelector('.pager-btn[aria-label^="다음"]')
  const hasNext = cur < maxNum || (!!nextWin && !nextWin.disabled)
  return { items: out, hasNext, genres, platforms, page: cur, learned }
})()`
}

const CHAPTERS_SCRIPT = `(() => {
  const abs = (u) => { try { return new URL(u, location.href).href } catch { return u } }
  const txt = (el) => (el ? el.textContent : '').replace(/\\s+/g, ' ').trim()
  // Strip a leading "UP"/"NEW"/"N" badge word that got glued to the title.
  const clean = (t) => t.replace(/^\\s*(?:UP|NEW)\\s*/i, '').replace(/^N(?=\\d)/, '').trim()
  let rows = [...document.querySelectorAll('a.ep-row-v2-link, li.ep-row-v2 a[href], .ep-list-v2 a[href]')]
  // Fallback (site class names change over time): every link whose path is the
  // series path + one more segment is a chapter (e.g. /webtoon/123 → /webtoon/123/xyz).
  if (rows.length === 0) {
    const base = location.pathname.replace(/\\/+$/, '')
    rows = [...document.querySelectorAll('a[href]')].filter((a) => {
      try {
        const p = new URL(abs(a.getAttribute('href'))).pathname.replace(/\\/+$/, '')
        return p.indexOf(base + '/') === 0 && p.slice(base.length + 1).indexOf('/') < 0
      } catch { return false }
    })
  }
  const out = []
  const seen = new Set()
  for (const a of rows) {
    const url = abs(a.getAttribute('href')); if (!url || seen.has(url)) continue
    // Query <strong> directly (not '.ep-row-v2-title', which in tree order
    // precedes its own <strong> and would swallow the "UP"/"N" badge span).
    const strong = a.querySelector('.ep-row-v2-title strong') || a.querySelector('.ep-row-v2-title')
    const noEl = a.querySelector('.ep-row-v2-no')
    let title = clean(txt(strong) || txt(a))
    if (!title || /^(이전|다음|목록|처음|댓글|맨위|공유)$/.test(title)) continue
    let num = 0
    const m = title.match(/(\\d+(?:\\.\\d+)?)\\s*(?:화|회|장|권)/) || title.match(/(\\d+)/)
    if (m) num = parseFloat(m[1])
    if (!num && noEl) num = parseInt((noEl.textContent || '').replace(/[^0-9]/g, '')) || 0
    seen.add(url); out.push({ url, title, num })
  }
  // Episode list is paged (?epage=N, newest first). Report the last page so the
  // caller can walk the rest; reversal to reading order happens after merging.
  let last = 1
  for (const l of document.querySelectorAll('.episode-pager a[href*="epage="], a.pager-num[href*="epage="], a.pager-edge[href*="epage="]')) {
    try { const n = parseInt(new URL(abs(l.getAttribute('href'))).searchParams.get('epage') || '1'); if (n > last) last = n } catch {}
  }
  return { items: out, last, href: location.href }
})()`

// Chapter viewer → image urls. Verified (2026-07): page images are
// <img class="viewer-lazy-img" data-src="<real cdn url>" alt="page N"> inside
// .vw-imgs; the real URL is in data-src (present at load, no scroll needed).
// Ad images have no viewer-lazy-img class, so this never picks them up. Image
// host varies per chapter; referer = the comic site's domain (set by
// the native comic client). img_list kept as a legacy fallback.
const READ_SCRIPT = `(() => {
  const abs = (u) => { if (!u) return null; if (u.startsWith('//')) return 'https:' + u; try { return new URL(u, location.href).href } catch { return u } }
  const out = []
  const seen = new Set()
  // Reject obvious non-content images (logos, icons, avatars, ads, blank pixels).
  const uiBad = /logo|icon|sprite|banner|avatar|profile|button|btn|blank|loading|spinner|placeholder|\\/ads?[\\/_.]|adsby|1x1|pixel/i
  const push = (s) => { s = abs(s); if (s && !seen.has(s) && /^https?:/.test(s) && !uiBad.test(s)) { seen.add(s); out.push(s) } }
  // A viewer <img>'s real source can hide behind any of several lazy-load attrs.
  const lazy = (img) => img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-echo') || img.getAttribute('data-lazy') || img.getAttribute('data-url') || img.getAttribute('src')
  // 1) Known + likely viewer containers (site keeps renaming these).
  const conts = ['.vw-imgs', '.view-content', '.view-padding', '#view-content', '.toon-content', '.viewer', '.viewer-img', '#viewer', '.chapter-content', '.page-content', '.view-wrap', '.read-content', '.image-content', '.comic-page', 'article']
  let imgs = []
  for (const c of conts) { const f = document.querySelectorAll(c + ' img'); if (f.length) imgs = imgs.concat(Array.from(f)) }
  imgs = imgs.concat(Array.from(document.querySelectorAll('img.viewer-lazy-img, img[data-src], img[data-original], img[data-lazy]')))
  for (const img of imgs) push(lazy(img))
  // 2) JS array of urls embedded in a <script> (img_list / images / all_imgs / …).
  if (out.length === 0) {
    for (const s of document.querySelectorAll('script')) {
      const h = s.innerHTML
      const m = h.match(/(?:img_list|image_list|images|all_imgs|photos)\\s*=\\s*(\\[[\\s\\S]*?\\])/)
      if (m) {
        try { const p = JSON.parse(m[1]); if (Array.isArray(p)) p.forEach((x) => push(typeof x === 'string' ? x : (x && (x.src || x.url)))) }
        catch { (m[1].match(/["']([^"']+)["']/g) || []).forEach((u) => push(u.replace(/["']/g, ''))) }
        if (out.length) break
      }
    }
  }
  // 3) Last resort: every image on the page that looks like a content page file
  //    — except the site's ad banners (plus comment avatars / logo): banners
  //    sit in links that open a new tab and carry the advertiser's URL as alt
  //    (pages have alt="page N"); no images at all beats a "chapter" of ads.
  if (out.length === 0) {
    const isAd = (img) =>
      /^https?:/i.test(img.getAttribute('alt') || '') ||
      !!img.closest('a[target=_blank]') ||
      /avatar|logo|icon|brand/i.test(img.className || '')
    for (const img of document.querySelectorAll('img')) {
      const u = lazy(img)
      if (u && /\\.(jpe?g|png|webp|gif)(\\?|$)/i.test(u) && !isAd(img)) push(u)
    }
  }
  return out
})()`

// `slot`: the browse screen's own list requests — a newer page / filter drops
// an older one still loading.
export async function comicList(base: string, src: ComicListSource, page: number, slot?: string): Promise<ComicListResult> {
  return queue(async () => {
    // URL already selects genre/sort/page; the in-page script then finds them
    // active and does nothing (its clicking stays as a fallback).
    await ensure(listUrl(base, src, page + 1), true)
    // On a search results page there are no genre/sort tabs to drive — passing
    // '전체'/'' skips those in-page clicks (which would otherwise no-op or churn).
    const r = await evalPage<{
      items: ComicListResult['items']
      hasNext: boolean
      genres: string[]
      platforms?: { id: string; name: string }[]
      page?: number
      learned?: Record<string, string>
    }>(
      listScript(src.query ? [] : genreList(src.genre), src.query ? '' : SORT_LABEL[src.sort], page + 1),
      { items: [], hasNext: false, genres: [] }
    )
    // r.page = where the site actually landed (a jump past the end stops at the
    // last page) → report it so the UI shows the real page.
    if (src.type === 'webtoon' && r.learned) Object.assign(webtoonTags, r.learned)
    const landed = r.page && r.page > 0 ? r.page - 1 : page
    return { items: r.items ?? [], page: landed, hasNext: !!r.hasNext, genres: r.genres ?? [], platforms: r.platforms ?? [] }
  }, { slot })
}

export async function comicChapters(seriesUrl: string, lane: Lane = 'user'): Promise<ComicChapter[]> {
  const task = async (): Promise<ComicChapter[]> => {
    type R = { items: ComicChapter[]; last: number; href?: string }
    // One episode page. The scraper must be showing THAT page: a read of the
    // page before it (stale load state) dropped whole pages of the list →
    // reload once when the address doesn't match or nothing new came back.
    const seen = new Set<string>()
    const read = async (url: string): Promise<R & { added: ComicChapter[] }> => {
      let r: R = { items: [], last: 1 }
      let added: ComicChapter[] = []
      for (let attempt = 0; attempt < 2; attempt++) {
        await ensure(url, true, attempt > 0)
        r = await evalPage<R>(CHAPTERS_SCRIPT, { items: [], last: 1 })
        added = (r.items ?? []).filter((c) => !seen.has(c.url))
        if (r.href && sameUrl(r.href, url) && added.length) break
      }
      for (const c of added) seen.add(c.url)
      return { ...r, added }
    }
    const first = await read(seriesUrl)
    const all = [...first.added]
    // Walk every other episode page (?epage=2..last). Built from seriesUrl, not
    // the scraped href, so a mirror-domain link can't send us elsewhere.
    const last = Math.min(first.last || 1, 200)
    for (let p = 2; p <= last; p++) {
      checkpoint()
      status(`화 목록을 불러오는 중… (${p}/${last}쪽)`)
      const u = new URL(seriesUrl)
      u.searchParams.set('epage', String(p))
      all.push(...(await read(u.href)).added)
    }
    return all.reverse() // site lists newest-first → ascending reading order
  }
  return lane === 'bg' ? bgQueue(task) : queue(task)
}

// Author(s) of a series, from the "작가 … 다른 작품 검색" links on its page.
const AUTHOR_SCRIPT = `(() => {
  const seen = new Set(); const out = []
  for (const a of document.querySelectorAll('a[href*="field=author"]')) {
    const t = (a.textContent || '').replace(/\\s+/g, ' ').trim()
    if (t && !seen.has(t)) { seen.add(t); out.push(t) }
  }
  return out.length ? out.join(', ') : null
})()`

export async function comicSeriesAuthor(seriesUrl: string, lane: Lane = 'user'): Promise<string | null> {
  const task = async (): Promise<string | null> => {
    await ensure(seriesUrl, true)
    return evalPage<string | null>(AUTHOR_SCRIPT, null)
  }
  return lane === 'bg' ? bgQueue(task) : queue(task)
}

// Series title from its page: the main heading. Selectors change over time, so
// try several, then fall back to document.title with the site suffix trimmed.
const TITLE_SCRIPT = `(() => {
  const txt = (el) => (el ? el.textContent : '').replace(/\\s+/g, ' ').trim()
  for (const sel of ['.view-title', '.view-content .title', '.toon-title', '.series-title', '.board-title', '.view-info .subject', 'h1.title', 'h1', '.subject']) {
    const t = txt(document.querySelector(sel))
    if (t) return t
  }
  const d = (document.title || '').replace(/\\s*[-|·—][^-|·—]*$/, '').trim()
  return d || null
})()`

// Series page meta: genre tags (#판타지 …) and the source platform (카카오 …);
// weekday isn't on the series page. Not used yet — tags on download are
// postponed (they need a proper home in the series-tag model first).
const SERIES_META_SCRIPT = `(() => {
  const txt = (el) => (el ? el.textContent : '').replace(/\\s+/g, ' ').trim()
  const tags = [...document.querySelectorAll('.hero-v2-tags a, a[href*="field=genre"]')]
    .map((a) => txt(a).replace(/^#\\s*/, ''))
    .filter(Boolean)
  const pl = document.querySelector('.pill-plat')
  const platform = pl ? (txt(pl) || (pl.querySelector('img') && pl.querySelector('img').alt) || null) : null
  return { tags: [...new Set(tags)], platform }
})()`

export async function comicSeriesMeta(seriesUrl: string): Promise<{ tags: string[]; platform: string | null }> {
  return queue(async () => {
    await ensure(seriesUrl, true)
    return evalPage<{ tags: string[]; platform: string | null }>(SERIES_META_SCRIPT, { tags: [], platform: null })
  })
}

export async function comicSeriesTitle(seriesUrl: string): Promise<string | null> {
  return queue(async () => {
    await ensure(seriesUrl, true)
    return evalPage<string | null>(TITLE_SCRIPT, null)
  })
}

// Normalize a title for comparison: drop bracketed groups / decoration tags /
// separators, collapse spaces, lowercase.
function normTitle(s: string): string {
  return s
    .replace(/[[(【<{（][^\][)】>}）]*[\])】>}）]/g, ' ') // bracketed groups
    .replace(/[_~～〜·・|/\\]+/g, ' ') // separators
    .replace(/(완결|미리보기|단행본|연재|합본|무삭제|성인|시즌\s*\d+)/g, ' ') // decoration tags
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

// Two search-query variants for a local title: the raw name and a bracket/tag-
// stripped version. Site search is `field=title&match=contains`, so a noisy
// local folder name ([작가], (완결), 단행본…) may only match once stripped.
// NOTE: no word-truncation variants — a generic short head matches the wrong
// series and, when trusted, mislabels every work's author.
function titleQueries(title: string): string[] {
  const raw = title.trim()
  const stripped = normTitle(raw)
  return stripped && stripped !== raw.toLowerCase() ? [raw, stripped] : [raw]
}

// Confirm a search result really is the queried work before trusting its
// metadata (author/cover). A loose `contains` search can return an unrelated
// first hit; requiring the normalized titles to contain one another guards
// against applying a wrong author to a whole library.
function titleMatches(query: string, resultTitle: string): boolean {
  const a = normTitle(query)
  const b = normTitle(resultTitle)
  if (!a || !b) return false
  return a === b || a.includes(b) || b.includes(a)
}

// Run the title search over the query variants and return a result that both
// satisfies `pick` AND whose title matches the query (so we never accept an
// arbitrary hit from a broad search). A result whose normalized title is
// EXACTLY the query wins over one that merely contains it — otherwise a series
// split by subtitle ("강철의 연금술사" / "… 외전" / "… 완전판") got whichever
// variant the site listed first. Containment is only the fallback.
const isComicUrl = (u: string): boolean => /\/(manhwa|webtoon)\//.test(u)

async function firstMatch(
  base: string,
  title: string,
  pick: (it: ComicSummary) => boolean
): Promise<ComicSummary | null> {
  const want = normTitle(title)
  let loose: ComicSummary | null = null
  // Search the manga section, then webtoon (search is filtered by kind=, see
  // listUrl) — a webtoon's cover/author only shows up in the webtoon section.
  // isComicUrl guards against anime/novel entries of the same name.
  for (const q of titleQueries(title)) {
    for (const type of ['manga', 'webtoon'] as const) {
      const r = await comicList(base, { genre: '전체', sort: 'date', type, query: q }, 0).catch(() => null)
      const ok = r?.items.filter((it) => isComicUrl(it.url) && pick(it) && titleMatches(title, it.title)) ?? []
      const exact = ok.find((it) => normTitle(it.title) === want)
      if (exact) return exact
      loose ??= ok[0] ?? null
    }
  }
  return loose
}

// Best-guess author for a local work by its title: search → confirm the result
// is the same title → its page → author. Returns null (leave artist empty)
// unless a confident title match is found — never guesses.
export async function comicAuthorForTitle(base: string, title: string): Promise<string | null> {
  if (!title.trim()) return null
  const hit = await firstMatch(base, title, (it) => !!it.url)
  if (!hit?.url) return null
  return comicSeriesAuthor(hit.url)
}

// The viewer box (.vw-imgs) exists as soon as the page renders, but its <img>s
// arrive later from the site's image API. ensure() counts the empty box as
// "ready", so on a slow connection READ_SCRIPT ran before any page image existed
// and fell through to the last-resort scan (= the ad banners). Wait until a page
// image shows up (gives up after `ms`; READ_SCRIPT's fallbacks run as before).
const HAS_PAGE_IMG = `!!document.querySelector('.vw-imgs img, img.viewer-lazy-img, img.viewer-ratio-img')`
async function waitPageImages(ms: number): Promise<void> {
  const end = Date.now() + ms
  while (!(await evalPage<boolean>(HAS_PAGE_IMG, false)) && Date.now() < end) {
    checkpoint()
    await delay(300)
  }
}

// The viewer is a virtual list: only the pages near the scroll position are in
// the DOM (the rest is an empty spacer), so READ_SCRIPT alone saw ~5 of a
// chapter's pages (2026-10, a 9-page chapter → 5). Scroll the hidden page from
// top to bottom collecting every <img alt="page N">, until the bottom is
// reached and nothing new turns up; then back to the top. Runs in ~1.2s slices
// (state kept on window) so the pages found so far can be shown meanwhile.
const COLLECT_RESET = `(() => { window.__mmPages = new Map(); window.__mmStall = 0; (document.scrollingElement || document.documentElement).scrollTop = 0; return true })()`
const COLLECT_STEP = `(async () => {
  const se = document.scrollingElement || document.documentElement
  const got = window.__mmPages || (window.__mmPages = new Map())
  const grab = () => {
    for (const img of document.querySelectorAll('.vw-imgs img, img.viewer-ratio-img, img.viewer-lazy-img')) {
      const n = parseInt((img.getAttribute('alt') || '').replace(/[^0-9]/g, ''))
      const u = img.getAttribute('data-src') || img.getAttribute('src')
      if (n > 0 && u && /^https?:/.test(u)) got.set(n, u)
    }
  }
  const step = Math.max(200, Math.round(innerHeight * 0.8))
  let stall = window.__mmStall || 0
  const end = Date.now() + 1200
  while (Date.now() < end && stall < 6) {
    grab()
    const before = got.size
    se.scrollTop = se.scrollTop + step
    await new Promise((r) => setTimeout(r, 120))
    grab()
    const atEnd = se.scrollTop + innerHeight >= se.scrollHeight - 2
    if (got.size === before && atEnd) stall++
    else stall = 0
  }
  window.__mmStall = stall
  const done = stall >= 6
  if (done) se.scrollTop = 0
  return { urls: [...got.keys()].sort((a, b) => a - b).map((k) => got.get(k)), done }
})()`

// `fresh`: reload the chapter page even if it's already open (the user's
// 다시 불러오기 — a partial load, an expired image token…).
// `onMore` (the reader): resolve as soon as the first pages are known, then
// report the growing list through onMore(urls, state) while the rest is
// collected: 'more' (still going), 'done' (complete) or 'cut' (stopped early —
// a user task came in — so the list is partial); comicCancelRead drops it.
// Without it (downloads, lane 'bg') wait for the whole list.
export function comicReadUrls(
  chapterUrl: string,
  fresh = false,
  onMore?: (urls: string[], state: 'more' | 'done' | 'cut') => void
): Promise<string[]> {
  let early: (urls: string[]) => void = () => {}
  const first = new Promise<string[]>((r) => (early = r))
  let sent = false
  const send = (urls: string[], state: 'more' | 'done' | 'cut'): void => {
    if (!onMore) return
    if (!sent) {
      sent = true
      early(urls)
      if (state === 'more') return
    }
    onMore(urls, state)
  }
  const task = async (): Promise<string[]> => {
    await ensure(chapterUrl, true, fresh)
    status('만화 이미지를 기다리는 중…')
    await waitPageImages(20000)
    const listed = await evalPage<string[]>(READ_SCRIPT, [])
    if (listed.length) send(listed, 'more')
    status('만화 이미지 목록을 모으는 중…')
    await evalPage<boolean>(COLLECT_RESET, false)
    let urls = listed
    let done = false
    // (cap: a very long webtoon; the slices keep each eval short)
    const deadline = Date.now() + 180000
    while (!done && Date.now() < deadline) {
      checkpoint() // cancelled (reader) / give way (download)
      if (onMore && userWaiting()) break // the user wants the scraper for something else
      const r = await evalPage<{ urls: string[]; done: boolean }>(COLLECT_STEP, { urls: [], done: true })
      done = r.done
      const best = r.urls.length >= listed.length ? r.urls : listed
      if (best.length > urls.length) {
        urls = best
        if (!done) send(urls, 'more')
      }
    }
    send(urls, done ? 'done' : 'cut')
    return urls
  }
  if (!onMore) return bgQueue(task)
  const ctl = new AbortController()
  let set = readers.get(chapterUrl)
  if (!set) readers.set(chapterUrl, (set = new Set()))
  set.add(ctl)
  const own = set
  const full = queue(task, { signal: ctl.signal }).finally(() => {
    own.delete(ctl)
    if (!own.size && readers.get(chapterUrl) === own) readers.delete(chapterUrl)
  })
  full.catch(() => {}) // after the early answer, a late failure is only a partial list
  return Promise.race([first, full])
}

// Manually open a site in the visible overlay (default the configured base) so
// the user can clear Cloudflare, log in, or navigate a backup site by hand.
export async function comicOpenSite(base: string, url?: string): Promise<void> {
  return queue(async () => {
    const target = url && url.trim() ? url.trim() : base.replace(/\/+$/, '') + '/'
    // Show first: the hidden-page image block must not strip the page the user
    // is about to browse by hand.
    await MM.comicShow({ title: target })
    await MM.comicLoad({ url: target })
  })
}

// --- Generic (gnuboard-style backup site) adapter ---
// These sites aren't the main comic site's React SPA: the user opens the site by hand,
// navigates to a chapter-LIST page, and we scrape whatever is currently loaded.
// Selectors mirror the user's own downloader notes (list + viewer variants).

// Scrape the chapter list from the page CURRENTLY loaded in the window (no
// navigation) — the user must be on a list page. Returns ascending chapters.
const GENERIC_LIST_SCRIPT = `(() => {
  const cur = location.href
  const domain = (cur.match(/^https?:\\/\\/[^\\/]+/) || [''])[0]
  const numOf = (el) => {
    const n = el.querySelector('.ep-row-v2-no, .wr-num, .td_num, .num, .no, .episode-num, .list-num')
    if (n) return parseInt((n.innerText || '').replace(/[^0-9]/g, '')) || 0
    const t = el.querySelector('.ep-row-v2-title strong, .title span, .episode-title, .subject')
    if (t) { const x = t.innerText.trim(); const m = x.match(/(\\d+)\\s*(?:화|회|장)/) || x.match(/^(\\d+)/); if (m) return parseInt(m[1]) }
    const x = (el.innerText || '').trim(); const m = x.match(/(\\d+)\\s*(?:화|회|장)/) || x.match(/^(\\d+)/); return m ? parseInt(m[1]) : 0
  }
  const linkOf = (el) => {
    const tn = el.querySelector('.ep-row-v2-title strong, .title span, .episode-title, .subject')
    const ct = tn ? tn.innerText.trim() : null
    const a = el.querySelector('a')
    if (a && a.getAttribute('href')) return { href: a.href, text: ct || (a.innerText || '').replace(/\\s+/g, ' ').trim() }
    const cn = el.hasAttribute('onclick') ? el : el.querySelector('[onclick]')
    if (cn) {
      const o = cn.getAttribute('onclick')
      if (o && o.includes('location.href')) {
        const m = o.match(/location\\.href\\s*=\\s*['"]([^'"]+)['"]/)
        if (m) { let h = m[1]; try { h = new URL(h, cur).href } catch (e) { if (!h.startsWith('http')) h = domain + (h.startsWith('/') ? '' : '/') + h } return { href: h, text: ct || (el.innerText || '').trim() } }
      }
    }
    return null
  }
  const sels = ['.ep-list-v2 .ep-row-v2', '.list-episode-card .episode-card', '.episode-list li', '.list-body li', '#bo_list tbody tr', '.list-board li', '.list-wrap li', '.list-item', 'table.table tbody tr']
  let list = []
  for (const s of sels) { const f = document.querySelectorAll(s); if (f.length) { list = Array.from(f); break } }
  list = list.reverse() // DOM is newest-first → ascending reading order
  const out = []
  const seen = new Set()
  for (const el of list) {
    const ld = linkOf(el); if (!ld || !ld.href || seen.has(ld.href)) continue
    if (/#$|javascript:/i.test(ld.href)) continue
    seen.add(ld.href); out.push({ url: ld.href, title: ld.text || '', num: numOf(el) })
  }
  return { items: out }
})()`

export async function comicScrapeList(): Promise<ComicChapter[]> {
  return queue(async () => {
    const r = await evalPage<{ items: ComicChapter[] }>(GENERIC_LIST_SCRIPT, { items: [] })
    return r.items ?? []
  })
}

// Viewer-page image extraction for the backup sites (img_list script + a wide
// set of viewer <img> containers).
const GENERIC_READ_SCRIPT = `(() => {
  const abs = (u) => { if (!u) return null; if (u.startsWith('//')) return 'https:' + u; try { return new URL(u, location.href).href } catch { return u } }
  const out = []; const seen = new Set()
  const push = (s) => { s = abs(s); if (s && !seen.has(s) && /^https?:/.test(s)) { seen.add(s); out.push(s) } }
  for (const sc of document.querySelectorAll('script')) {
    if (sc.innerHTML.includes('img_list')) {
      const m = sc.innerHTML.match(/img_list\\s*=\\s*(\\[[^\\]]+\\])/)
      if (m) { try { const p = JSON.parse(m[1]); if (Array.isArray(p)) p.forEach(push) } catch { (m[1].match(/["']([^"']+)["']/g) || []).forEach((u) => push(u.replace(/["']/g, ''))) } }
    }
  }
  for (const img of document.querySelectorAll('.vw-imgs img, .view-padding div img, #bo_v_con img, .bo_v_con img, .view-content img, .viewer-img img, #viewer img, .toon-img img, .webtoon-body img, .view-wrap img, img.viewer-lazy-img')) {
    push(img.getAttribute('data-src') || img.getAttribute('src'))
  }
  return out
})()`

// Download a list of already-scraped chapters (from a backup site) to disk. Each
// chapter page is loaded in the (hidden) window and its images extracted, so it
// runs in the background — the user need not keep the site window open.
export async function downloadGenericChapters(
  chapters: ComicChapter[],
  title: string,
  destRoot: string,
  onProgress: (done: number, total: number, label: string, page?: number, pages?: number) => void,
  only?: string[],
  signal?: AbortSignal,
  record?: ChapterRecord // resumed download: chapters already saved in full
): Promise<string> {
  const pick = only ? new Set(only) : null
  const targets = pick ? chapters.filter((c) => pick.has(c.url)) : chapters
  if (!targets.length) throw new Error('다운로드할 화가 없습니다')
  const seriesDir = join(destRoot, safeName(title))
  await fs.mkdir(seriesDir, { recursive: true })
  const total = targets.length
  for (let i = 0; i < targets.length; i++) {
    signal?.throwIfAborted()
    const ch = targets[i]
    onProgress(i, total, ch.title, 0, 0)
    const n = Math.floor(ch.num || i + 1)
    const chDir = join(seriesDir, safeName(chapterFolderName(title, ch.title, n)))
    if (await chapterSaved(record, ch.url, chDir)) continue
    const urls = await bgQueue(async () => {
      await ensure(ch.url, true)
      return evalPage<string[]>(GENERIC_READ_SCRIPT, [])
    })
    if (!urls.length) continue
    let referer = ch.url
    try {
      referer = new URL(ch.url).origin + '/'
    } catch {
      /* keep chapter url */
    }
    await fs.mkdir(chDir, { recursive: true })
    onProgress(i, total, ch.title, 0, urls.length)
    if (await saveChapterImages(chDir, urls, referer, (p, ps) => onProgress(i, total, ch.title, p, ps))) await record?.done(ch.url)
  }
  onProgress(total, total, '완료')
  return seriesDir
}

// Best-guess cover image url for a series title (search → first card thumb).
// Returns the raw CDN url (unwrapped); the caller fetches it via the comic
// session. Used by the offline library's "cover regen from online" feature.
export async function comicCoverForTitle(base: string, title: string): Promise<string | null> {
  if (!title.trim()) return null
  // Take the first result that actually carries a cover (the first card's thumb
  // can be null when only the platform-icon img is present).
  const hit = await firstMatch(base, title, (it) => !!it.thumb)
  return hit?.thumb ?? null
}

// Save a comic image (through the reader's image cache: WebView cookies + site
// referer) into a file. Used for cover regeneration.
export async function comicImageToFile(url: string, path: string): Promise<void> {
  await MM.imageToFile({ url, kind: 'comic', path })
}

// --- download a whole series into the local general-manga library ---
function safeName(s: string): string {
  // Illegal chars out, then the length cap (fitName also strips a trailing
  // '.'/space — Windows forbids them and silently drops them, breaking the
  // recorded path).
  return fitName(s.replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim()) || 'untitled'
}
function extOf(url: string): string {
  const m = url.split('?')[0].match(/\.(png|jpe?g|gif|webp|avif)$/i)
  return m ? '.' + m[1].toLowerCase() : '.jpg'
}

// Save a chapter's page images into chDir as img0000.ext, img0001.ext …, four
// at a time, written natively. Resumable: an image already on disk (non-empty)
// is skipped, so a retry continues where a stopped/failed download left off. A
// failing image is skipped; the rest still download. `referer` overrides the
// comic site referer (backup sites need their own domain).
// Resolves true when every image is on disk (none skipped as failed).
async function saveChapterImages(
  chDir: string,
  urls: string[],
  referer?: string,
  onPage?: (page: number, pages: number) => void // after each image (saved, already there or failed)
): Promise<boolean> {
  const headers: Record<string, string> = referer ? { Referer: referer } : {}
  let next = 0
  let failed = 0
  let settled = 0
  const tick = (): void => onPage?.(++settled, urls.length)
  const worker = async (): Promise<void> => {
    for (;;) {
      const j = next++
      if (j >= urls.length) return
      const fp = join(chDir, `img${String(j).padStart(4, '0')}${extOf(urls[j])}`)
      const st = await fs.stat(fp).catch(() => null)
      if (st && st.size > 0) {
        tick()
        continue
      }
      // Retry network errors (connection resets); HTTP errors fail at once.
      for (let attempt = 0; ; attempt++) {
        try {
          await MM.httpDownload({ url: urls[j], kind: 'comic', headers, path: fp })
          break
        } catch (e) {
          if (attempt >= 4 || /->\s*\d{3}/.test(String(e))) {
            failed++
            break // skip a bad image
          }
          await delay(300 * (attempt + 1))
        }
      }
      tick()
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  return failed === 0
}

// Recorded as complete AND its folder still has files (the user may have
// deleted it since).
async function chapterSaved(record: ChapterRecord | undefined, url: string, chDir: string): Promise<boolean> {
  if (!record?.has(url)) return false
  const names = await fs.readdir(chDir).catch(() => [] as string[])
  return names.length > 0
}

// Chapter folder name = "<n>화 <subtitle>" (or just "<n>화" when the chapter has
// no title of its own). The series name lives on the parent folder only, so it's
// stripped from the chapter title along with any chapter tokens / leading index.
// Mirrors the renderer's analyzeSeries/chapterSubtitle output so a freshly
// downloaded folder and a batch-renamed one land on the same name.
const CH_TOKEN_G = /(\d+(?:[.\-]\d+)?)(?:화|회|권|화차|話|장)/g
export function chapterFolderName(seriesTitle: string, chTitle: string, n: number): string {
  const label = `${n}화`
  // Strip chapter tokens first, THEN the leading index run, then a lone 화 unit
  // orphaned by the token removal (fixes "N화 화"). Finally drop the series name.
  let s = (chTitle || '').replace(CH_TOKEN_G, ' ')
  s = s.replace(/^[\s\d.\-_]+/, ' ')
  s = s.replace(/^[\s,·…\-_]*[화회장권話](?=\s|$)/, ' ')
  s = s.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (seriesTitle.trim()) {
    const pre = seriesTitle.trim().split(/\s+/)
    const w = s.split(/\s+/).filter(Boolean)
    let k = 0
    while (k < pre.length && k < w.length && w[k] === pre[k]) k++
    s = w.slice(k).join(' ').replace(/^[\s,·…\-_]+/, '').trim()
  }
  return s ? `${label} ${s}` : label
}

export async function comicDownloadSeries(
  seriesUrl: string,
  title: string,
  destRoot: string,
  onProgress: (done: number, total: number, label: string, page?: number, pages?: number) => void,
  only?: string[], // when set, download only these chapter urls (선택/이어서)
  signal?: AbortSignal,
  record?: ChapterRecord // resumed download: chapters already saved in full
): Promise<string> {
  const all = await comicChapters(seriesUrl, 'bg')
  if (!all.length) throw new Error('화 목록을 찾지 못했습니다')
  const pick = only ? new Set(only) : null
  const chapters = pick ? all.filter((c) => pick.has(c.url)) : all
  if (!chapters.length) throw new Error('다운로드할 화가 없습니다')
  const seriesDir = join(destRoot, safeName(title))
  await fs.mkdir(seriesDir, { recursive: true })
  const total = chapters.length
  for (let i = 0; i < chapters.length; i++) {
    signal?.throwIfAborted()
    const ch = chapters[i]
    onProgress(i, total, ch.title, 0, 0)
    // Folder = "<n>화 <subtitle>" (series name is only on the parent). The chapter
    // number sorts/merges subset & 이어서 downloads correctly on its own.
    const n = Math.floor(ch.num || i + 1)
    const chDir = join(seriesDir, safeName(chapterFolderName(title, ch.title, n)))
    if (await chapterSaved(record, ch.url, chDir)) continue
    let urls = await comicReadUrls(ch.url)
    if (!urls.length) {
      // Page didn't deliver its images (slow/stalled load) → load it once more
      // from scratch before giving up on this chapter.
      await bgQueue(async () => {
        await dropConnections()
        await MM.comicLoad({ url: 'about:blank' })
      })
      urls = await comicReadUrls(ch.url)
    }
    if (!urls.length) continue
    await fs.mkdir(chDir, { recursive: true })
    onProgress(i, total, ch.title, 0, urls.length)
    if (await saveChapterImages(chDir, urls, undefined, (p, ps) => onProgress(i, total, ch.title, p, ps))) await record?.done(ch.url)
  }
  onProgress(total, total, '완료')
  return seriesDir
}

export type { ComicType, ComicSort }
