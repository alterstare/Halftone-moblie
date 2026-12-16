// Global app state (zustand): library data, navigation + tabs, home controls,
// downloads / background jobs, online state and favorites. Components select
// slices with useStore((s) => …); actions call window.api (main IPC) and
// write the results back here. The AppState interface documents each field;
// the implementation below is grouped into the same sections.
import { create } from 'zustand'
import { useMemo } from 'react'
import type { Work, Settings, SortMode, SessionState, OnlineFav, FitMode, ReadProgress, OnlineHistoryEntry } from '../../shared/types'
import { DEFAULT_SETTINGS, SPLIT_SETTING_KEYS, workCodes } from '../../shared/types'
import type { DoujinListSource, DoujinProgress, ComicChapter, UpdateStatus } from '../../shared/ipc'
import { warmThumbs, invalidateThumb, cancelWarm } from './thumbs'
import type { WarmToken } from './thumbs'
import { convertWorkToWebp } from './convert'
import { thumbTargetIds, groupSeries, titleKey, seriesRoots, isComicCode } from './util'
import { getFavSummary } from './favSummaries'
import { isNarrow } from './mobile'
import { favoriteByCode, favoriteWork } from './folderOps'
import type { ListAnchor } from './scrollRestore'

// Tablet: the reader list docked open / closed is remembered for the next
// start (phone: an overlay drawer, always starts closed — see App.tsx).
const LIST_COLLAPSED_KEY = 'mm-list-collapsed'
function savedListCollapsed(): boolean {
  try {
    return !isNarrow() && localStorage.getItem(LIST_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

// Merge the active mode's per-mode overrides over the base settings so doujin and
// general-manga keep independent display/reader/sort prefs. The result still
// carries `perMode`, so it round-trips through saveSettings unchanged.
export function effectiveSettings(s: Settings, mode: 'doujin' | 'normal'): Settings {
  const overlay = s.perMode?.[mode]
  if (!overlay) return s
  // Only keys that are still split apply — stale overlay entries from keys that
  // became shared (e.g. theme) must not shadow the shared value.
  const picked = Object.fromEntries(
    SPLIT_SETTING_KEYS.filter((k) => k in overlay).map((k) => [k, overlay[k]])
  ) as Partial<Settings>
  return { ...s, ...picked }
}

export interface OnlineGallery {
  // For doujin this is the numeric gallery code; for manga-site it's the chapter
  // viewer URL (always starts with http, which is how the reader tells them
  // apart). Unique per online tab either way.
  code: string
  title: string
  artist: string | null
  kind?: 'doujin' | 'comic' // undefined = doujin (legacy)
  seriesUrl?: string // manga-site: the series page, for the sibling-chapter list
  chapterLabel?: string // manga-site: current chapter label ("n화"), shown in the tab title
  thumb?: string | null // manga-site: wrapped cover url (doujin fetches its own)
}

// Everything needed to (re)start a download. Stored on the DownloadItem so a
// stopped/failed download can be retried or resumed from the activity list.
export type DownloadSpec =
  | { kind: 'doujin'; input: string; title?: string }
  | { kind: 'comic'; seriesUrl: string; title: string; chapterUrls?: string[] }
  | { kind: 'generic'; title: string; chapters: ComicChapter[]; only?: string[] }

// The progress code a spec reports under (matches main's emitted code).
export function specCode(s: DownloadSpec): string {
  if (s.kind === 'doujin') return (s.input.match(/\d{5,}/) ?? [s.input])[0]
  if (s.kind === 'comic') return s.seriesUrl
  return 'backup:' + s.title
}

// Downloads still queued / running are remembered (localStorage) so a start
// after the app was closed or killed picks them up again (resumeDownloads).
// Finished, failed and user-stopped ones drop out. Files already on disk are
// skipped by the download itself, so a resume continues where it stopped.
const DL_QUEUE_KEY = 'mm-dl-queue'
const DL_ACTIVE = new Set(['queued', 'fetching', 'downloading'])
let dlQueueSaved = ''
function saveDlQueue(items: DownloadItem[]): void {
  const specs = items.filter((d) => d.spec && DL_ACTIVE.has(d.phase)).map((d) => d.spec!)
  const json = JSON.stringify(specs)
  if (json === dlQueueSaved) return
  dlQueueSaved = json
  try {
    if (specs.length) localStorage.setItem(DL_QUEUE_KEY, json)
    else localStorage.removeItem(DL_QUEUE_KEY)
  } catch {
    /* storage unavailable — no resume */
  }
}
export function resumeDownloads(): void {
  let specs: DownloadSpec[] = []
  try {
    specs = JSON.parse(localStorage.getItem(DL_QUEUE_KEY) || '[]')
  } catch {
    /* corrupt → nothing to resume */
  }
  for (const s of specs) void useStore.getState().startDownload(s).catch(() => {})
}

// One entry in the download manager list (feature 1). Keyed by gallery code.
export interface DownloadItem {
  code: string
  title: string
  done: number
  total: number
  phase: DoujinProgress['phase']
  error?: string
  spec?: DownloadSpec // how to (re)start this download; set on dispatch
  page?: number // 일반 만화: pages saved of the current chapter (DoujinProgress)
  pages?: number
}

// A background task shown in the global activity bar (library scan, metadata…).
// Online downloads live in `downloads` and are merged into the same UI, so this
// covers everything else. total=0 → indeterminate (spinner, no percentage).
export interface Job {
  id: string
  kind: 'scan' | 'meta' | 'thumb' | 'organize' | 'convert'
  mode: 'doujin' | 'normal' // which library the task belongs to (bar is per-mode)
  title: string
  status: 'running' | 'done' | 'error' | 'cancelled'
  done: number
  total: number
  detail?: string
  error?: string
  startedAt: number
  endedAt?: number
  canCancel?: boolean // started with an onCancel (activity rows show ×)
}

// onCancel handlers of the running jobs that can be stopped.
const jobCancels = new Map<string, () => void>()
// Latest scanLibraryJob run — an older (cancelled) one finishing late must not
// clear `loading` under a newer scan.
let scanRun = 0

// A download's library mode is encoded in its code: numeric = doujin gallery;
// an http(s) url (manga-site chapter) or a "backup:" code = general-manga (normal).
export function downloadMode(code: string): 'doujin' | 'normal' {
  return isComicCode(code) || code.startsWith('backup:') ? 'normal' : 'doujin'
}

// Alert a failed startDownload — unless the failure already shows on its 작업
// 목록 row (startDownload marks those `inList`), which has its own retry.
export function alertDownloadError(e: any): void {
  if (!e?.inList) alert(String(e?.message ?? e))
}

export interface Tab {
  id: string
  workId: string // '' for online-only tabs
  online?: OnlineGallery
  scrollTop: number
  // Split view: when `split` is true the tab shows two panes side by side. The
  // right pane may be empty (rightWorkId '' and no rightOnline) → shows a picker.
  split?: boolean
  rightWorkId?: string
  rightOnline?: OnlineGallery
  rightScrollTop?: number
  // Paged / two-page modes: the page each pane was on (tied to the work, so a
  // chapter swap in the same tab starts fresh). Restores on tab switch and F5.
  pagePos?: { workId: string; idx: number }
  rightPagePos?: { workId: string; idx: number }
  splitRatio?: number // left pane fraction, 0..1 (default 0.5)
  groupId?: string // manual tab group membership
  mode?: 'doujin' | 'normal' // which library this tab belongs to
  // Glance (peek) tab: rendered in a floating overlay, hidden from the tab bar,
  // discarded on close. Promote clears the flag → becomes a normal tab.
  glance?: boolean
  // Work ids visited in this tab's LEFT pane (oldest→newest, excluding current).
  // Back (mouse side button) rewinds through these; when empty, back closes the
  // tab. Only in-tab work swaps (replaceTabWork) push here.
  back?: string[]
  // Same for online galleries / chapters picked from the online sidebar
  // (replaceTabOnline); chapter prev/next passes noBack.
  onlineBack?: OnlineGallery[]
  // Per-tab (per-pane) view state: zoom + reading mode. Kept on the tab so each
  // tab remembers its own; a newly opened tab inherits the last-viewed tab's.
  // Undefined → fall back to settings.readerMode / 100%.
  zoom?: number
  readerMode?: 'scroll' | 'paged' | 'spread'
  fit?: FitMode
  rightZoom?: number
  rightReaderMode?: 'scroll' | 'paged' | 'spread'
  rightFit?: FitMode
}

export interface TabGroup {
  id: string
  name: string
  color: string
}

// A work/online reference used when filling a split pane.
export interface PaneSrc {
  workId?: string
  online?: OnlineGallery
}

export type Filter =
  | { kind: 'all' }
  | { kind: 'artist'; value: string }
  | { kind: 'tag'; value: string }
  | { kind: 'favorites' }
  // Works in ANY of the checked favorite lists: value = list names (FAV_BASE =
  // the hearts), codes = union of the checked imported lists' gallery codes.
  | { kind: 'favlists'; value: string[]; codes: string[] }

type View = 'home' | 'reader' | 'settings' | 'download' | 'browse' | 'manage' | 'history'

// One browser-style navigation entry: enough to restore where the user was.
export interface NavEntry {
  view: View
  activeTabId: string | null
  libraryMode: 'doujin' | 'normal'
  manageMode: 'duplicates' | 'translations' | 'merge' | 'collections'
  // Only meaningful when view === 'browse': the online list source + page, so back
  // steps through previous online searches/pages before leaving the online view.
  browseSource?: DoujinListSource
  browsePage?: number
}

// One reversible navBack step, consumed by navForward.
type RedoEntry =
  // In-tab work rewind: restore the tab's work + its back stack to before the back.
  | { kind: 'work'; tabId: string; workId: string; back: string[]; libraryMode: 'doujin' | 'normal' }
  // Tab was closed while stepping out: reopen it and step the nav history forward.
  | { kind: 'close'; tab: Tab }
  // Plain history step: just move the nav position forward.
  | { kind: 'nav' }

interface AppState {
  works: Work[]
  settings: Settings
  loading: boolean

  // navigation
  view: View
  manageMode: 'duplicates' | 'translations' | 'merge' | 'collections'
  // Which library the home/list views show: doujin galleries or general manga.
  libraryMode: 'doujin' | 'normal'
  menuOpen: boolean // ☰ left nav drawer
  // Unsaved-settings guard. Settings marks itself dirty; any attempt to navigate
  // away while dirty is stashed in `pendingNav` so a confirm modal can offer
  // 저장 / 저장 안 함 / 닫기 before the navigation runs.
  settingsDirty: boolean
  pendingNav: (() => void) | null
  // Home scroll memory: last scrollTop of the library home, restored when the user
  // returns; a bumped nonce tells Home to jump to the top (홈 pressed while home).
  homeScroll: number
  homeAnchor: ListAnchor | null // top card + offset (scrollRestore.ts)
  homePage: number
  homeTopNonce: number
  // Browser-style navigation history (mouse back/forward side buttons).
  navStack: NavEntry[]
  navPos: number
  // Redo stack for the forward button: each entry knows how to reverse one
  // navBack step (rewind an in-tab work / reopen a closed tab / step nav forward).
  // Cleared whenever a NEW navigation happens (browser semantics).
  navRedo: RedoEntry[]
  listCollapsed: boolean // reader left list pane hidden
  thumbNonce: number // bumped to force all <Thumb>s to reload (cover regen)
  tabs: Tab[]
  tabGroups: TabGroup[]
  activeTabId: string | null

  // home controls
  search: string
  // A tag clicked on a work card seeds the home search input (not applied
  // immediately) — Home appends it on nonce change. Mirrors the online flow.
  searchSeed: { tok: string; nonce: number } | null
  sort: SortMode
  sortDir: 'asc' | 'desc' // home list sort direction (desc = default order)
  favSort: 'rank' | 'recent' // favorites-view sort; persists across Home remounts
  filter: Filter
  randomSeed: number
  popularRanks: Record<string, number> | null
  showCoded: boolean
  showUncoded: boolean
  langFilter: { korean: boolean; english: boolean; japanese: boolean; other: boolean; self: boolean; none?: boolean } // self = 자체 번역, none = 미분류 (no language)
  groupFilter: Record<string, boolean> // group id -> shown (missing = shown)
  showUngrouped: boolean
  rootFilter: Record<string, boolean> // library folder -> shown (missing = shown)

  // reader split
  listWidth: number
  normalListWidth: number
  readerMode: 'scroll' | 'paged' | 'spread'
  homeLayout: 'list' | 'grid'

  // online
  browseSource: DoujinListSource
  browsePage: number
  // Bumped when the online (🌐) button is pressed while already on the browse
  // view → tells the open browse component to jump to the first page + scroll
  // top, WITHOUT resetting the language/sort/genre filters.
  browseTopNonce: number
  // Seed for a general-manga online author search, set from a clicked author
  // name elsewhere (reader header / card). ComicBrowse consumes it on change.
  comicAuthorSeed: { name: string; nonce: number } | null
  // A cross-search (local ⇄ online) jumped from `from` to `to`: Android back on
  // `to` returns to `from` as it was, not to the full list. `nonce` tells the
  // online list the new search came from outside (not one of its own).
  crossBack: {
    from: { view: View; activeTabId: string | null; libraryMode: 'doujin' | 'normal' }
    to: 'home' | 'browse'
    nonce: number
  } | null
  // Back along crossBack (false if there is none).
  crossGoBack: () => boolean
  clearCrossBack: () => void
  onlineProgress: Record<string, { scrollTop: number; pageIdx: number }>
  // Reader left-list UI state per tab (search box, query, page) — see useTabState.
  sideState: Record<string, Record<string, unknown>>
  setSideState: (tabId: string, key: string, v: unknown) => void
  // General-manga chapter → when last opened (persisted, main progress.json).
  readProgress: Record<string, ReadProgress>
  setReadProgressAll: (p: Record<string, ReadProgress>) => void
  markRead: (key: string) => void
  // 기록: online works opened in the reader (persisted, history.json).
  onlineHistory: Record<string, OnlineHistoryEntry>
  setOnlineHistory: (h: Record<string, OnlineHistoryEntry>) => void
  // Phone tab switcher (grid of open tabs) shown over the app.
  tabSwitcherOpen: boolean
  setTabSwitcherOpen: (b: boolean) => void
  downloads: DownloadItem[] // active + finished downloads this session (newest first)
  onlineFavs: Record<string, OnlineFav> // doujin gallery favorites/ranks by code
  jobs: Job[] // background tasks (scan/meta/…) this session, newest first
  activityOpen: boolean // is the activity panel (above the bar) expanded
  update: UpdateStatus | null // auto-update state, shown as a row in the activity bar
  setUpdate: (s: UpdateStatus) => void
  installUpdate: () => void // quit + install the downloaded update
  needDownloadDir: boolean // download attempted with no destination folder → prompt
  pipAsk: boolean // first 일반 만화 download → ask about PIP (settings.comicDownloadPip)
  setNeedDownloadDir: (v: boolean) => void
  favDownloadedOnly: boolean // local favorites view: show only already-downloaded entries
  setFavDownloadedOnly: (v: boolean) => void
  favOnlineOnly: boolean // online favorites views: show only favorites not yet downloaded
  setFavOnlineOnly: (v: boolean) => void
  onlineListFav: boolean // reader's left online list shows favorites (opened from fav view)
  setOnlineListFav: (v: boolean) => void

  // Job helpers + the tasks that run through them (kept in the store so they
  // survive view switches — progress + completion show in the global activity bar).
  toggleActivity: (open?: boolean) => void
  clearDoneJobs: () => void
  // onCancel = the job can be stopped from the activity list (cancelJob).
  startJob: (kind: Job['kind'], mode: Job['mode'], title: string, detail?: string, onCancel?: () => void) => string
  cancelJob: (id: string) => void
  updateJob: (id: string, patch: Partial<Job>) => void
  endJob: (id: string, patch: Partial<Job>) => void
  scanFolderJob: (path: string, mode: Job['mode']) => Promise<void>
  scanLibraryJob: (quick?: boolean) => Promise<void>

  setWorks: (w: Work[]) => void
  upsertWork: (w: Work) => void
  addWork: (w: Work) => void
  removeWork: (id: string) => void
  setSettings: (s: Settings) => void
  // Prepend a query to the online search history (deduped, capped, persisted).
  pushSearchHistory: (q: string) => void
  // Toggle a general-manga in-app favorite (series key or chapter work id).
  toggleNormalFav: (kind: 'series' | 'chapter', key: string, fav: boolean) => Promise<void>
  setLoading: (b: boolean) => void
  setSettingsDirty: (b: boolean) => void
  // Run `nav`, or (if in dirty Settings) stash it for the leave-confirm modal.
  guardedNav: (nav: () => void) => void
  clearPendingNav: () => void
  setHomeScroll: (n: number, anchor?: ListAnchor) => void
  setHomePage: (n: number) => void
  scrollHomeTop: () => void
  scrollBrowseTop: () => void
  // Record the current location in the nav history (deduped); step back/forward.
  recordNav: () => void
  navBack: () => void
  navForward: () => void

  goHome: () => void
  // Browser-style back: from a reader, return to the list it came from — the
  // online browse for an online tab, the library home for a local work.
  goBack: () => void
  goSettings: () => void
  goHistory: () => void
  goDownload: () => void
  goBrowse: () => void
  goManage: (mode: 'duplicates' | 'translations' | 'merge' | 'collections') => void
  setLibraryMode: (m: 'doujin' | 'normal') => void
  toggleMenu: () => void
  setMenuOpen: (b: boolean) => void
  toggleListCollapsed: () => void
  bumpThumbNonce: () => void
  // Replace the work shown in one pane of a tab in place (chapter prev/next).
  // noBack: chapter prev/next & continuous reading — not a sidebar pick, so
  // Android back doesn't rewind through it.
  replaceTabWork: (tabId: string, side: 'left' | 'right', workId: string, noBack?: boolean) => void
  // Continuous reading: the ordered work ids of the current left list. The reader
  // uses it to flow from the last page of one work into the next (and back).
  readingQueue: string[]
  setReadingQueue: (ids: string[]) => void
  // Per-tab flag: the next load should start at the LAST page / bottom (used when
  // continuing BACKWARD into the previous work). Reader consumes + clears it.
  startAtBottom: Record<string, boolean>
  clearStartAtBottom: (tabId: string) => void
  // Advance the left pane to the neighbour work in readingQueue. dir +1 = next,
  // -1 = previous. Returns true if it moved (a neighbour existed).
  continueReading: (tabId: string, side: 'left' | 'right', dir: 1 | -1) => boolean
  replaceTabOnline: (tabId: string, g: OnlineGallery, noBack?: boolean) => void
  // Android back: step an online tab back to the gallery it showed before a
  // sidebar pick. False when there's nothing to rewind.
  popOnlineBack: (tabId: string) => boolean
  openTab: (workId: string) => void
  openOnline: (g: OnlineGallery) => void
  // Open a manga-site (general-manga online) chapter, keeping general-manga mode.
  openComic: (g: OnlineGallery) => void
  // Open in a background tab: add the tab but stay on the current view/tab.
  openTabBackground: (workId: string) => void
  openOnlineBackground: (g: OnlineGallery) => void
  openComicBackground: (g: OnlineGallery) => void
  closeTab: (tabId: string) => void
  // Tabs currently collapse-animating before closeTab actually removes them. The
  // tab bar renders these with a closing animation; requestCloseTab starts it.
  closingTabs: string[]
  requestCloseTab: (tabId: string) => void
  // Stack of recently closed tabs; reopenClosedTab restores the most recent.
  closedTabs: Tab[]
  reopenClosedTab: () => void
  // Glance (peek) overlay: open a work/online gallery in a floating reader without
  // creating a real tab. Promote turns it into a normal tab.
  glanceTabId: string | null
  openGlance: (src: { workId: string } | { online: OnlineGallery }) => void
  closeGlance: () => void
  promoteGlance: () => void
  activateTab: (tabId: string) => void
  moveTab: (dragId: string, overId: string | null) => void // reorder; null = move to end
  refreshTab: (tabId: string) => void // reload that tab's content
  reloadNonce: number
  // Split view.
  openSplit: (workId: string) => void
  openSplitOnline: (g: OnlineGallery) => void
  openSplitFromTab: (tabId: string) => void
  fillSplitRight: (tabId: string, src: PaneSrc) => void
  closeSplitSide: (tabId: string, side: 'left' | 'right') => void
  splitDetach: (tabId: string) => void // 뷰 분리: split → two separate tabs
  swapSplitSides: (tabId: string) => void // 뷰 반전: swap left/right
  swapTabIntoSplit: (sourceTabId: string, side: 'left' | 'right') => void // move a tab into the active split, swapping out the old pane
  setSplitRatio: (tabId: string, ratio: number) => void
  // Manual tab groups.
  createTabGroup: (name?: string) => string
  setTabGroup: (tabId: string, groupId: string | null) => void
  renameTabGroup: (groupId: string, name: string) => void
  deleteTabGroup: (groupId: string) => void
  setTabRightScroll: (tabId: string, scrollTop: number) => void
  setTabScroll: (tabId: string, scrollTop: number) => void
  setTabPage: (tabId: string, side: 'left' | 'right', pos: { workId: string; idx: number }) => void
  // Persist a pane's zoom / reading mode onto its tab.
  setTabReader: (
    tabId: string,
    side: 'left' | 'right',
    patch: { zoom?: number; readerMode?: 'scroll' | 'paged' | 'spread'; fit?: FitMode }
  ) => void
  restoreSession: (s: SessionState) => void

  setSearch: (s: string) => void
  addSearchToken: (tok: string) => void
  setSort: (s: SortMode) => void
  toggleSortDir: () => void
  setFavSort: (s: 'rank' | 'recent') => void
  setFilter: (f: Filter) => void
  reshuffle: () => void
  setPopularRanks: (r: Record<string, number>) => void
  setShowCoded: (b: boolean) => void
  setShowUncoded: (b: boolean) => void
  setLangFilter: (cat: 'korean' | 'english' | 'japanese' | 'other' | 'self' | 'none', on: boolean) => void
  setGroupFilter: (id: string, on: boolean) => void
  setShowUngrouped: (b: boolean) => void
  setRootFilter: (root: string, on: boolean) => void
  resetCategoryFilters: () => void
  createGroup: (name: string) => Promise<string | null>
  deleteGroup: (id: string) => Promise<void>
  // Rename a group (and its folders on disk). Throws with a Korean message on failure.
  renameGroup: (id: string, name: string) => Promise<void>
  setSeriesTags: (key: string, tags: string[]) => Promise<void>
  pushDownloadProgress: (p: DoujinProgress) => void
  // Dispatch (or redispatch) a download through the main queue. Records the spec
  // on the item so it can be stopped/retried later, calls the right IPC, and
  // adds the resulting work(s) to the library. Returns created works, or null if
  // the download was stopped. Real failures reject so callers can surface them.
  startDownload: (spec: DownloadSpec) => Promise<Work[] | null>
  stopDownload: (code: string) => void // abort a running/queued download
  retryDownload: (code: string) => void // restart a stopped/failed download
  removeDownload: (code: string) => void // cancel + drop from the activity list
  stopAllDownloads: (mode: 'doujin' | 'normal') => void
  startAllDownloads: (mode: 'doujin' | 'normal') => void
  setListWidth: (px: number, persist?: boolean) => void
  setNormalListWidth: (px: number, persist?: boolean) => void
  setReaderMode: (m: 'scroll' | 'paged' | 'spread') => void
  setLastReaderMode: (lib: 'doujin' | 'normal', m: 'scroll' | 'paged' | 'spread') => void
  setLastFit: (lib: 'doujin' | 'normal', f: FitMode) => void
  // Save a few (shared) settings directly, e.g. the dragged sidebar-toggle spot.
  patchSettings: (p: Partial<Settings>) => void
  // Reader 넘김 button: tap-to-flip side (paged) / bottom tap (scroll). Per-mode
  // settings, so the current library mode's overlay is updated as well.
  setTapFlip: (p: Partial<Pick<Settings, 'pagedFlipSide' | 'scrollTapFlip'>>) => void
  setLastZoom: (lib: 'doujin' | 'normal', z: number) => void
  setHomeLayout: (l: 'list' | 'grid') => void
  setBrowseSource: (s: DoujinListSource) => void
  // Cross-search: jump to the online browse and run a query (from a local card),
  // or jump to the local home and search there (from an online card).
  searchOnline: (query: string) => void
  searchLocal: (query: string) => void
  addFavoriteTag: (tag: string) => void // add a tag/artist to the highlighted set
  toggleExcludeTag: (token: string) => void // add/remove a doujin 검색 제외 태그 (search token)
  setBrowsePage: (p: number) => void
  searchComicAuthor: (name: string) => void
  setOnlineProgress: (code: string, p: { scrollTop: number; pageIdx: number }) => void
  setOnlineFavs: (list: OnlineFav[]) => void
  toggleOnlineFav: (code: string, meta?: Partial<OnlineFav>) => Promise<void>
  // Unified favorite toggle: flips BOTH the online favorite and (if the gallery is
  // in the local library) the local favorite, so a favorite is one state everywhere.
  toggleUnifiedFav: (code: string, meta?: Partial<OnlineFav>) => Promise<void>
  // Heart a local work: doujin-coded works via the favorites list (same as
  // toggleUnifiedFav), others locally.
  setWorkFavorite: (work: Work, fav: boolean) => Promise<void>
  // General-manga unified favorite: a local series (by key) and its online manga-site
  // series (by url) are linked by normalized title and toggled together.
  toggleNormalUnifiedFav: (p: { title: string; localKey?: string; url?: string; meta?: Partial<OnlineFav> }) => Promise<void>
  setOnlineRank: (code: string, rank: number, meta?: Partial<OnlineFav>) => Promise<void>
}

export function applyFav(favs: Record<string, OnlineFav>, fav: OnlineFav): Record<string, OnlineFav> {
  const n = { ...favs }
  if (!fav.favorite && fav.rank === 0) delete n[fav.code]
  else n[fav.code] = fav
  return n
}

// Tab ids carry this page load's stamp: tabs brought back by a restore
// (background kill, soft reload, saved session) keep ids from an earlier load,
// and a plain counter restarting at 1 handed new tabs those same ids — one id
// on two tabs made opening overwrite / closing remove the other tab too.
const tabStamp = Date.now().toString(36)
let tabSeq = 1
const newTabId = (): string => `t${tabStamp}-${tabSeq++}`

// The screen the reader was entered from when it isn't a library list (기록 /
// 관리): leaving the reader (back, closing its last tab) returns there.
let readerFrom: 'history' | 'manage' | null = null
export const readerReturnView = (): 'history' | 'manage' | null => readerFrom

// Palette cycled through for new manual tab groups.
const TAB_GROUP_COLORS = ['#4c8dff', '#3ddc84', '#ff9b4d', '#c77dff', '#ff5d8f', '#36c5d0', '#ffcc4d']

// View state (zoom + mode) a newly opened tab inherits from the last-viewed tab,
// so prev/next-chapter and list-selected works keep the current look. Reader mode
// is only inherited within the SAME library (doujin/normal); across libraries the
// tab starts unset so the Reader restores that library's own last-used mode.
function inheritReader(
  st: AppState,
  newMode?: 'doujin' | 'normal'
): { zoom?: number; readerMode?: Tab['readerMode']; fit?: Tab['fit'] } {
  const cur = st.tabs.find((t) => t.id === st.activeTabId)
  const sameLib = !newMode || cur?.mode === newMode
  return {
    zoom: sameLib ? cur?.zoom : undefined,
    readerMode: sameLib ? cur?.readerMode : undefined,
    fit: sameLib ? cur?.fit : undefined
  }
}

function makeTab(src: { workId?: string; online?: OnlineGallery; scrollTop?: number }): Tab {
  return {
    id: newTabId(),
    workId: src.online ? '' : src.workId ?? '',
    online: src.online,
    scrollTop: src.scrollTop ?? 0
  }
}

// Set one pane of a tab to `src`. If that pane already held a work, the displaced
// work is spun back out into its own standalone tab (inserted right after) so it
// is never silently lost.
function setPane(tabs: Tab[], tabId: string, side: 'left' | 'right', src: PaneSrc): Tab[] {
  const T = tabs.find((t) => t.id === tabId)
  if (!T) return tabs
  const oldWork = side === 'right' ? T.rightWorkId : T.workId
  const oldOnline = side === 'right' ? T.rightOnline : T.online
  const displaced = oldWork || oldOnline ? makeTab({ workId: oldWork, online: oldOnline }) : null
  const out = tabs.map((t) => {
    if (t.id !== tabId) return t
    if (side === 'right') {
      return {
        ...t,
        split: true,
        rightWorkId: src.online ? '' : src.workId ?? '',
        rightOnline: src.online,
        rightScrollTop: 0,
        splitRatio: t.splitRatio ?? 0.5
      }
    }
    return { ...t, workId: src.online ? '' : src.workId ?? '', online: src.online, scrollTop: 0 }
  })
  if (displaced) {
    const idx = out.findIndex((t) => t.id === tabId)
    out.splice(idx + 1, 0, displaced)
  }
  return out
}

// Shared logic for "open in split": fill the active reader tab's right pane, or
// create a new split tab with the content on the left.
function splitInto(st: AppState, src: PaneSrc): Partial<AppState> {
  const active = st.tabs.find((t) => t.id === st.activeTabId)
  if (st.view === 'reader' && active) {
    return { tabs: setPane(st.tabs, active.id, 'right', src) }
  }
  // New split tab (opened from the library/home). Stamp the tab's library mode
  // from the work so it lands in the right tab bar and switches the mode.
  const mode: 'doujin' | 'normal' = src.online
    ? src.online.kind === 'comic'
      ? 'normal'
      : 'doujin'
    : (st.works.find((w) => w.id === src.workId)?.library ?? 'doujin')
  const tab: Tab = { ...makeTab(src), mode, split: true, splitRatio: 0.5 }
  return { tabs: [...st.tabs, tab], activeTabId: tab.id, view: 'reader', libraryMode: mode }
}

// Route a navigation through the unsaved-settings guard: if the user is in
// Settings with unsaved edits, stash the navigation for the confirm modal instead
// of running it now.
// Where a cross-search jumps from (store.crossBack). A search started on the
// destination itself is not a jump: the way back stays as it was.
let crossNonce = 0
function crossJump(st: AppState, to: 'home' | 'browse'): Pick<AppState, 'crossBack'> {
  if (st.view === to) return { crossBack: st.crossBack }
  return {
    crossBack: {
      from: { view: st.view, activeTabId: st.activeTabId, libraryMode: st.libraryMode },
      to,
      nonce: ++crossNonce
    }
  }
}

function guardLeave(get: () => AppState, set: (p: Partial<AppState>) => void, nav: () => void): void {
  const s = get()
  if (s.view === 'settings' && s.settingsDirty) {
    set({ pendingNav: () => nav() })
    return
  }
  nav()
}

function sameNav(a: NavEntry, b: NavEntry): boolean {
  if (
    a.view !== b.view ||
    a.activeTabId !== b.activeTabId ||
    a.libraryMode !== b.libraryMode ||
    a.manageMode !== b.manageMode
  )
    return false
  // On the online view, the page + search source also distinguish entries.
  if (a.view === 'browse')
    return a.browsePage === b.browsePage && JSON.stringify(a.browseSource) === JSON.stringify(b.browseSource)
  return true
}

// Jump to a stored nav entry. A reader entry whose tab has since closed falls
// back to the library home so we never show a dead tab.
function applyNav(
  get: () => AppState,
  set: (p: Partial<AppState>) => void,
  e: NavEntry
): void {
  const st = get()
  if (e.view === 'reader' && !st.tabs.some((t) => t.id === e.activeTabId)) {
    set({ view: 'home', activeTabId: null, libraryMode: e.libraryMode })
    return
  }
  set({ view: e.view, activeTabId: e.activeTabId, libraryMode: e.libraryMode, manageMode: e.manageMode })
  // Restore the online list position for browse entries.
  if (e.view === 'browse') {
    if (e.browseSource) set({ browseSource: e.browseSource })
    if (e.browsePage != null) set({ browsePage: e.browsePage })
  }
}

// 기록: remember an online work opened in the reader (doujin by gallery code,
// manga-site by series url). Cover: the card's thumb when known, else the
// cached gallery summary's.
function recordOnline(
  get: () => AppState,
  set: (p: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => void,
  g: OnlineGallery,
  kind: 'doujin' | 'comic'
): void {
  const key = kind === 'comic' ? (g.seriesUrl ?? g.code) : g.code
  const fav = get().onlineFavs[key]
  const entry = {
    key,
    kind,
    code: g.code,
    title: g.title,
    artist: g.artist,
    thumbUrl: g.thumb ?? fav?.thumbUrl ?? getFavSummary(key)?.thumbUrl ?? null,
    language: fav?.language ?? getFavSummary(key)?.language ?? null,
    pageCount: fav?.pageCount ?? getFavSummary(key)?.pageCount ?? 0
  }
  void window.api.recordOnlineView(entry).then((e) => set((st) => ({ onlineHistory: { ...st.onlineHistory, [key]: e } })))
}

// Save split (per library mode) settings into the current mode's overlay and
// the base, like setTapFlip.
function saveModeSetting(
  get: () => AppState,
  set: (p: Partial<AppState>) => void,
  p: Partial<Settings>
): void {
  const cur = get().settings
  const mode = get().libraryMode
  const s = { ...cur, ...p, perMode: { ...(cur.perMode ?? {}), [mode]: { ...(cur.perMode?.[mode] ?? {}), ...p } } }
  set({ settings: s })
  void window.api.saveSettings(s)
}

export const useStore = create<AppState>((set, get) => ({
  works: [],
  settings: { ...DEFAULT_SETTINGS },
  loading: false,

  view: 'home',
  manageMode: 'duplicates',
  libraryMode: 'doujin',
  menuOpen: false,
  settingsDirty: false,
  pendingNav: null,
  homeScroll: 0,
  homeAnchor: null,
  homePage: 0,
  homeTopNonce: 0,
  navStack: [],
  navPos: -1,
  navRedo: [],
  listCollapsed: savedListCollapsed(),
  thumbNonce: 0,
  tabs: [],
  closedTabs: [],
  glanceTabId: null,
  tabGroups: [],
  activeTabId: null,
  reloadNonce: 0,

  search: '',
  searchSeed: null,
  sort: 'random',
  sortDir: 'desc',
  favSort: 'recent',
  filter: { kind: 'all' },
  randomSeed: Math.random(),
  popularRanks: null,
  showCoded: true,
  showUncoded: true,
  langFilter: { korean: true, english: true, japanese: true, other: true, self: true, none: true },
  groupFilter: {},
  showUngrouped: true,
  rootFilter: {},

  listWidth: DEFAULT_SETTINGS.listPaneWidth,
  normalListWidth: DEFAULT_SETTINGS.normalListPaneWidth,
  readerMode: DEFAULT_SETTINGS.readerMode,
  homeLayout: DEFAULT_SETTINGS.homeLayout,
  browseSource: { kind: 'index', language: 'korean' },
  browsePage: 0,
  browseTopNonce: 0,
  comicAuthorSeed: null,
  crossBack: null,
  crossGoBack: () => {
    const st = get()
    const c = st.crossBack
    if (!c) return false
    // A reader whose tab has closed since → the library home.
    const ok = c.from.view !== 'reader' || st.tabs.some((t) => t.id === c.from.activeTabId)
    set({
      crossBack: null,
      view: ok ? c.from.view : 'home',
      activeTabId: ok ? c.from.activeTabId : null,
      libraryMode: c.from.libraryMode
    })
    return true
  },
  clearCrossBack: () => set({ crossBack: null }),
  onlineProgress: {},
  sideState: {},
  readProgress: {},
  onlineHistory: {},
  tabSwitcherOpen: false,
  downloads: [],
  onlineFavs: {},
  jobs: [],
  activityOpen: false,
  update: null,
  needDownloadDir: false,
  pipAsk: false,
  favDownloadedOnly: false,
  favOnlineOnly: false,
  onlineListFav: false,


  // ---------- library data (works / settings) ----------
  setWorks: (works) => set({ works }),
  upsertWork: (w) => set((st) => ({ works: st.works.map((x) => (x.id === w.id ? w : x)) })),
  addWork: (w) =>
    set((st) => ({
      works: st.works.some((x) => x.id === w.id)
        ? st.works.map((x) => (x.id === w.id ? w : x))
        : [w, ...st.works]
    })),
  removeWork: (id) =>
    set((st) => ({
      works: st.works.filter((x) => x.id !== id),
      tabs: st.tabs.filter((t) => t.workId !== id)
    })),
  setSettings: (raw) =>
    set((st) => {
      const settings = effectiveSettings(raw, st.libraryMode)
      return {
        settings,
        sort: settings.defaultSort,
        sortDir: settings.homeSortDir ?? 'desc',
        listWidth: settings.listPaneWidth,
        normalListWidth: settings.normalListPaneWidth,
        readerMode: settings.readerMode,
        homeLayout: settings.homeLayout
      }
    }),
  toggleNormalFav: async (kind, key, fav) => {
    const saved = await window.api.setNormalFav(kind, key, fav)
    get().setSettings(saved)
  },
  setLoading: (loading) => set({ loading }),


  // ---------- navigation: views, unsaved-settings guard, back/forward history ----------
  setSettingsDirty: (b) => set({ settingsDirty: b }),
  guardedNav: (nav) => guardLeave(get, set, nav),
  clearPendingNav: () => set({ pendingNav: null }),
  // A plain number (jump to top / page change) drops the anchor.
  setHomeScroll: (n, anchor) => set({ homeScroll: n, homeAnchor: anchor ?? null }),
  setHomePage: (n) => set({ homePage: n }),
  // (A reset also forgets the way back of a cross-search.)
  scrollHomeTop: () => set((st) => ({ homeScroll: 0, homeAnchor: null, homeTopNonce: st.homeTopNonce + 1, crossBack: null })),
  scrollBrowseTop: () => set((st) => ({ browseTopNonce: st.browseTopNonce + 1, crossBack: null })),

  recordNav: () =>
    set((st) => {
      const cur: NavEntry = {
        view: st.view,
        activeTabId: st.activeTabId,
        libraryMode: st.libraryMode,
        manageMode: st.manageMode,
        ...(st.view === 'browse'
          ? { browseSource: st.browseSource, browsePage: st.browsePage }
          : {})
      }
      const top = st.navStack[st.navPos]
      // Equal to the current position → this change came from back/forward (or is a
      // no-op); don't record it. Otherwise truncate any forward history and push.
      if (top && sameNav(top, cur)) return {}
      const stack = st.navStack.slice(0, st.navPos + 1)
      stack.push(cur)
      const capped = stack.slice(-100)
      return { navStack: capped, navPos: capped.length - 1, navRedo: [] }
    }),
  // Back/forward (incl. mouse side buttons) route through guardLeave, so an
  // unsaved-settings edit pops the save-confirm modal just like menu navigation.
  navBack: () =>
    guardLeave(get, set, () => {
      const st = get()
      // In a reader tab, back first rewinds through the works visited IN this tab
      // (in-tab swaps aren't in the nav history). Only once we're back at the work
      // the tab was first opened on does back close the tab and step out.
      const pushRedo = (e: RedoEntry): void => set((s) => ({ navRedo: [...s.navRedo, e] }))
      if (st.view === 'reader') {
        const tab = st.tabs.find((t) => t.id === st.activeTabId)
        if (tab && tab.back && tab.back.length) {
          const back = [...tab.back]
          const prev = back.pop()!
          const mode = (st.works.find((w) => w.id === prev)?.library ?? 'doujin') as 'doujin' | 'normal'
          // Redo restores the work we're leaving + its back stack as it is now.
          pushRedo({ kind: 'work', tabId: tab.id, workId: tab.workId, back: tab.back ?? [], libraryMode: st.libraryMode })
          set({
            tabs: st.tabs.map((t) =>
              t.id === tab.id ? { ...t, workId: prev, online: undefined, scrollTop: 0, back, mode } : t
            ),
            libraryMode: mode
          })
          return
        }
        // First work → close the tab, then step to the previous screen.
        const closeId = st.activeTabId
        if (st.navPos > 0) {
          if (tab) pushRedo({ kind: 'close', tab })
          set({ navPos: st.navPos - 1 })
          applyNav(get, set, st.navStack[st.navPos - 1])
        } else {
          set({ view: 'home', activeTabId: null })
        }
        if (closeId) set((s) => ({ tabs: s.tabs.filter((t) => t.id !== closeId) }))
        return
      }
      // Non-reader screens: normal history back.
      if (st.navPos <= 0) return
      pushRedo({ kind: 'nav' })
      set({ navPos: st.navPos - 1 })
      applyNav(get, set, st.navStack[st.navPos - 1])
    }),
  // Redo the last navBack: pull the top redo entry and reverse that one step.
  navForward: () =>
    guardLeave(get, set, () => {
      const st = get()
      if (st.navRedo.length === 0) return
      const e = st.navRedo[st.navRedo.length - 1]
      set({ navRedo: st.navRedo.slice(0, -1) })
      if (e.kind === 'work') {
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === e.tabId ? { ...t, workId: e.workId, online: undefined, scrollTop: 0, back: e.back } : t
          ),
          libraryMode: e.libraryMode
        }))
        return
      }
      if (e.kind === 'close') {
        // Reopen the closed tab, then step the nav history back to its reader entry.
        set((s) => ({ tabs: s.tabs.some((t) => t.id === e.tab.id) ? s.tabs : [...s.tabs, e.tab] }))
        if (st.navPos < st.navStack.length - 1) {
          set((s) => ({ navPos: s.navPos + 1 }))
          applyNav(get, set, st.navStack[get().navPos])
        }
        return
      }
      // kind 'nav'
      if (st.navPos < st.navStack.length - 1) {
        set((s) => ({ navPos: s.navPos + 1 }))
        applyNav(get, set, st.navStack[get().navPos])
      }
    }),

  goHome: () => guardLeave(get, set, () => set({ view: 'home', activeTabId: null })),
  goBack: () =>
    set((st) => {
      if (st.view !== 'reader') return {}
      const active = st.tabs.find((t) => t.id === st.activeTabId)
      // Online tab → back to the online browse; local work → back to the library
      // home. Keep the tab open so it can be reopened. libraryMode already tracks
      // the tab's mode, so browse renders the right list (doujin vs 일반 만화).
      return active?.online ? { view: 'browse' } : { view: 'home', activeTabId: null }
    }),
  goSettings: () => set({ view: 'settings' }),
  goHistory: () => guardLeave(get, set, () => set({ view: 'history' })),
  goDownload: () => guardLeave(get, set, () => set({ view: 'download' })),
  goBrowse: () => guardLeave(get, set, () => set({ view: 'browse' })),
  goManage: (mode) => guardLeave(get, set, () => set({ view: 'manage', manageMode: mode })),
  // Switch library mode → reset home filters and go to the home list.
  setLibraryMode: (m) =>
    guardLeave(get, set, () =>
      set((st) => {
        // Re-apply the target mode's per-mode setting overrides.
        const settings = effectiveSettings(st.settings, m)
        return {
          libraryMode: m,
          view: 'home',
          activeTabId: null,
          filter: { kind: 'all' },
          search: '',
          settings,
          sort: settings.defaultSort,
          sortDir: settings.homeSortDir ?? 'desc',
          readerMode: settings.readerMode,
          homeLayout: settings.homeLayout
        }
      })
    ),
  toggleMenu: () => set((st) => ({ menuOpen: !st.menuOpen })),
  setMenuOpen: (b) => set({ menuOpen: b }),
  toggleListCollapsed: () =>
    set((st) => {
      const listCollapsed = !st.listCollapsed
      if (!isNarrow()) {
        try {
          localStorage.setItem(LIST_COLLAPSED_KEY, listCollapsed ? '1' : '0')
        } catch {
          /* storage unavailable */
        }
      }
      return { listCollapsed }
    }),
  bumpThumbNonce: () => set((st) => ({ thumbNonce: st.thumbNonce + 1 })),

  // ---------- tabs: replace / continuous reading / open ----------
  replaceTabWork: (tabId, side, workId, noBack) =>
    set((st) => {
      const mode = (st.works.find((w) => w.id === workId)?.library ?? 'doujin') as 'doujin' | 'normal'
      return {
        tabs: st.tabs.map((t) => {
          if (t.id !== tabId) return t
          if (side === 'right') return { ...t, rightWorkId: workId, rightOnline: undefined, rightScrollTop: 0 }
          // Push the outgoing work so back can rewind to it (skip no-op re-opens).
          const prev = t.workId
          const back =
            !noBack && prev && prev !== workId ? [...(t.back ?? []), prev].slice(-100) : t.back
          return { ...t, workId, online: undefined, scrollTop: 0, mode, back }
        }),
        navRedo: [] // a new forward move invalidates the redo stack
      }
    }),

  readingQueue: [],
  setReadingQueue: (ids) => {
    // Avoid needless re-renders when the list is unchanged.
    const cur = get().readingQueue
    if (cur.length === ids.length && cur.every((x, i) => x === ids[i])) return
    set({ readingQueue: ids })
  },
  startAtBottom: {},
  clearStartAtBottom: (tabId) =>
    set((st) => {
      if (!st.startAtBottom[tabId]) return {}
      const next = { ...st.startAtBottom }
      delete next[tabId]
      return { startAtBottom: next }
    }),
  continueReading: (tabId, side, dir) => {
    if (side !== 'left') return false
    const st = get()
    const tab = st.tabs.find((t) => t.id === tabId)
    if (!tab || !tab.workId) return false
    const i = st.readingQueue.indexOf(tab.workId)
    if (i < 0) return false
    const nextId = st.readingQueue[i + dir]
    if (!nextId) return false
    st.replaceTabWork(tabId, 'left', nextId, true)
    if (dir < 0) set((s) => ({ startAtBottom: { ...s.startAtBottom, [tabId]: true } }))
    return true
  },

  // Load another online chapter/gallery IN the same tab (left pane) instead of
  // spawning a new one — used by the reader's chapter list + prev/next buttons.
  replaceTabOnline: (tabId, g, noBack) =>
    set((st) => ({
      tabs: st.tabs.map((t) => {
        if (t.id !== tabId) return t
        const prev = t.online
        const onlineBack =
          !noBack && prev && prev.code !== g.code ? [...(t.onlineBack ?? []), prev].slice(-100) : t.onlineBack
        return { ...t, workId: '', online: g, scrollTop: 0, onlineBack }
      })
    })),
  popOnlineBack: (tabId) => {
    const t = get().tabs.find((x) => x.id === tabId)
    if (!t?.onlineBack?.length) return false
    const stack = [...t.onlineBack]
    const prev = stack.pop()!
    set((st) => ({
      tabs: st.tabs.map((x) => (x.id === tabId ? { ...x, workId: '', online: prev, scrollTop: 0, onlineBack: stack } : x))
    }))
    return true
  },

  openTab: (workId) => {
    const modeOf = (id: string): 'doujin' | 'normal' =>
      (get().works.find((w) => w.id === id)?.library ?? 'doujin') as 'doujin' | 'normal'
    const existing = get().tabs.find((t) => t.workId === workId)
    if (existing) {
      set({ activeTabId: existing.id, view: 'reader', libraryMode: existing.mode ?? modeOf(workId) })
      return
    }
    const mode = modeOf(workId)
    set((st) => {
      const tab: Tab = { id: newTabId(), workId, scrollTop: 0, mode, ...inheritReader(st, mode) }
      return { tabs: [...st.tabs, tab], activeTabId: tab.id, view: 'reader', libraryMode: mode }
    })
  },

  openOnline: (g) => {
    recordOnline(get, set, g, 'doujin')
    const existing = get().tabs.find((t) => t.online?.code === g.code)
    if (existing) {
      set({ activeTabId: existing.id, view: 'reader', libraryMode: 'doujin' })
      return
    }
    set((st) => {
      const tab: Tab = { id: newTabId(), workId: '', online: g, scrollTop: 0, mode: 'doujin', ...inheritReader(st, 'doujin') }
      return { tabs: [...st.tabs, tab], activeTabId: tab.id, view: 'reader', libraryMode: 'doujin' }
    })
  },

  // Same as openOnline but stays in general-manga mode and stamps the tab as
  // normal, so the reader shows the manga-site chapter list (not the doujin browse).
  openComic: (g) => {
    recordOnline(get, set, g, 'comic')
    const existing = get().tabs.find((t) => t.online?.code === g.code)
    if (existing) {
      set({ activeTabId: existing.id, view: 'reader', libraryMode: 'normal' })
      return
    }
    set((st) => {
      const tab: Tab = {
        id: newTabId(),
        workId: '',
        online: { ...g, kind: 'comic' },
        scrollTop: 0,
        mode: 'normal',
        ...inheritReader(st, 'normal')
      }
      return { tabs: [...st.tabs, tab], activeTabId: tab.id, view: 'reader', libraryMode: 'normal' }
    })
  },

  openTabBackground: (workId) =>
    set((st) => {
      if (st.tabs.some((t) => t.workId === workId)) return {} // already open
      const mode = (st.works.find((w) => w.id === workId)?.library ?? 'doujin') as 'doujin' | 'normal'
      const tab: Tab = { id: newTabId(), workId, scrollTop: 0, mode, ...inheritReader(st, mode) }
      return { tabs: [...st.tabs, tab] } // no activeTabId / view change
    }),

  openOnlineBackground: (g) =>
    set((st) => {
      if (st.tabs.some((t) => t.online?.code === g.code)) return {}
      const tab: Tab = { id: newTabId(), workId: '', online: g, scrollTop: 0, mode: 'doujin', ...inheritReader(st, 'doujin') }
      return { tabs: [...st.tabs, tab] }
    }),

  openComicBackground: (g) =>
    set((st) => {
      if (st.tabs.some((t) => t.online?.code === g.code)) return {}
      const tab: Tab = {
        id: newTabId(),
        workId: '',
        online: { ...g, kind: 'comic' },
        scrollTop: 0,
        mode: 'normal',
        ...inheritReader(st, 'normal')
      }
      return { tabs: [...st.tabs, tab] }
    }),

  moveTab: (dragId, overId) =>
    set((st) => {
      if (dragId === overId) return {}
      const from = st.tabs.findIndex((t) => t.id === dragId)
      if (from < 0) return {}
      const tabs = [...st.tabs]
      const [moved] = tabs.splice(from, 1)
      // Insert directly before overId (index recomputed after removal), or append.
      const to = overId ? tabs.findIndex((t) => t.id === overId) : -1
      if (to < 0) tabs.push(moved)
      else tabs.splice(to, 0, moved)
      return { tabs }
    }),

  refreshTab: (tabId) =>
    set((st) => ({
      activeTabId: tabId,
      view: 'reader',
      reloadNonce: st.reloadNonce + 1
    })),

  // Open a work in split view. If a reader tab is active, the work fills that
  // tab's right pane; otherwise a new split tab opens with the work on the left.

  // ---------- split view ----------
  openSplit: (workId) =>
    set((st) => splitInto(st, { workId })),
  openSplitOnline: (g) =>
    set((st) => splitInto(st, { online: g })),

  openSplitFromTab: (tabId) =>
    set((st) => {
      const src = st.tabs.find((t) => t.id === tabId)
      const active = st.tabs.find((t) => t.id === st.activeTabId)
      if (!src) return {}
      // Fill a different active reader's right pane with this tab's content and
      // remove the now-absorbed standalone tab. (Any previous right pane is spun
      // back out by setPane.)
      if (st.view === 'reader' && active && active.id !== tabId) {
        const payload: PaneSrc = src.online ? { online: src.online } : { workId: src.workId }
        const tabs = setPane(st.tabs, active.id, 'right', payload).filter((t) => t.id !== tabId)
        return { tabs }
      }
      return { activeTabId: tabId, view: 'reader' }
    }),

  fillSplitRight: (tabId, src) => set((st) => ({ tabs: setPane(st.tabs, tabId, 'right', src) })),

  splitDetach: (tabId) =>
    set((st) => {
      const t = st.tabs.find((x) => x.id === tabId)
      if (!t) return {}
      const unsplit = (x: Tab): Tab => ({
        ...x,
        split: false,
        rightWorkId: undefined,
        rightOnline: undefined,
        rightScrollTop: undefined
      })
      const tabs = st.tabs.map((x) => (x.id === tabId ? unsplit(x) : x))
      if (t.rightWorkId || t.rightOnline) {
        const detached = makeTab({ workId: t.rightWorkId, online: t.rightOnline, scrollTop: t.rightScrollTop })
        const idx = tabs.findIndex((x) => x.id === tabId)
        tabs.splice(idx + 1, 0, detached)
      }
      return { tabs }
    }),

  swapSplitSides: (tabId) =>
    set((st) => ({
      tabs: st.tabs.map((t) => {
        if (t.id !== tabId || !(t.rightWorkId || t.rightOnline)) return t
        return {
          ...t,
          workId: t.rightWorkId ?? '',
          online: t.rightOnline,
          scrollTop: t.rightScrollTop ?? 0,
          rightWorkId: t.online ? '' : t.workId,
          rightOnline: t.online,
          rightScrollTop: t.scrollTop
        }
      })
    })),

  swapTabIntoSplit: (sourceId, side) =>
    set((st) => {
      const active = st.tabs.find((t) => t.id === st.activeTabId)
      const source = st.tabs.find((t) => t.id === sourceId)
      if (!active?.split || !source || active.id === sourceId) return {}
      const paneW = side === 'right' ? active.rightWorkId : active.workId
      const paneO = side === 'right' ? active.rightOnline : active.online
      const paneS = side === 'right' ? active.rightScrollTop : active.scrollTop
      const tabs = st.tabs.map((t) => {
        if (t.id === active.id) {
          if (side === 'right') {
            return { ...t, rightWorkId: source.online ? '' : source.workId, rightOnline: source.online, rightScrollTop: 0 }
          }
          return { ...t, workId: source.online ? '' : source.workId, online: source.online, scrollTop: 0 }
        }
        if (t.id === source.id) {
          // The standalone source tab now shows the displaced pane content.
          return {
            ...t,
            workId: paneO ? '' : paneW ?? '',
            online: paneO,
            scrollTop: paneS ?? 0,
            split: false,
            rightWorkId: undefined,
            rightOnline: undefined,
            rightScrollTop: undefined
          }
        }
        return t
      })
      return { tabs }
    }),

  closeSplitSide: (tabId, side) =>
    set((st) => {
      const t = st.tabs.find((x) => x.id === tabId)
      if (!t) return {}
      if (side === 'right') {
        return {
          tabs: st.tabs.map((x) =>
            x.id === tabId
              ? { ...x, split: false, rightWorkId: undefined, rightOnline: undefined, rightScrollTop: undefined }
              : x
          )
        }
      }
      // Closing the left pane: promote the right pane to be the sole work, or
      // close the whole tab if the right pane is empty.
      const hasRight = !!(t.rightWorkId || t.rightOnline)
      if (!hasRight) {
        // delegate to the normal close
        const idx = st.tabs.findIndex((x) => x.id === tabId)
        const tabs = st.tabs.filter((x) => x.id !== tabId)
        let activeTabId = st.activeTabId
        let view = st.view
        if (st.activeTabId === tabId) {
          const next = tabs[idx] ?? tabs[idx - 1]
          activeTabId = next?.id ?? null
          view = next ? 'reader' : readerFrom ?? 'home'
        }
        return { tabs, activeTabId, view }
      }
      return {
        tabs: st.tabs.map((x) =>
          x.id === tabId
            ? {
                ...x,
                workId: t.rightWorkId ?? '',
                online: t.rightOnline,
                scrollTop: t.rightScrollTop ?? 0,
                split: false,
                rightWorkId: undefined,
                rightOnline: undefined,
                rightScrollTop: undefined
              }
            : x
        )
      }
    }),

  setSplitRatio: (tabId, ratio) =>
    set((st) => ({
      tabs: st.tabs.map((t) =>
        t.id === tabId ? { ...t, splitRatio: Math.max(0.15, Math.min(0.85, ratio)) } : t
      )
    })),


  // ---------- tab groups, close / reopen, glance, per-tab reader state, session restore ----------
  createTabGroup: (name) => {
    const id = 'tg' + Date.now().toString(36)
    const existing = get().tabGroups
    const color = TAB_GROUP_COLORS[existing.length % TAB_GROUP_COLORS.length]
    // Default name auto-numbers (새 그룹 1, 2, …) so groups are distinguishable.
    const used = existing.map((g) => Number(/^새 그룹 (\d+)$/.exec(g.name)?.[1] ?? 0))
    const n = Math.max(0, ...used) + 1
    set((st) => ({ tabGroups: [...st.tabGroups, { id, name: name?.trim() || `새 그룹 ${n}`, color }] }))
    return id
  },

  setTabGroup: (tabId, groupId) =>
    set((st) => {
      const tabs = st.tabs.map((t) => (t.id === tabId ? { ...t, groupId: groupId ?? undefined } : t))
      if (!groupId) return { tabs }
      // Keep group members contiguous: move the tab right after the last member.
      const moving = tabs.find((t) => t.id === tabId)
      if (!moving) return { tabs }
      const rest = tabs.filter((t) => t.id !== tabId)
      let lastIdx = -1
      rest.forEach((t, i) => {
        if (t.groupId === groupId) lastIdx = i
      })
      if (lastIdx < 0) return { tabs } // first member → leave in place
      rest.splice(lastIdx + 1, 0, moving)
      return { tabs: rest }
    }),

  renameTabGroup: (groupId, name) =>
    set((st) => ({
      tabGroups: st.tabGroups.map((g) => (g.id === groupId ? { ...g, name: name.trim() || g.name } : g))
    })),

  deleteTabGroup: (groupId) =>
    set((st) => ({
      tabGroups: st.tabGroups.filter((g) => g.id !== groupId),
      tabs: st.tabs.map((t) => (t.groupId === groupId ? { ...t, groupId: undefined } : t))
    })),

  setTabRightScroll: (tabId, scrollTop) =>
    set((st) => ({ tabs: st.tabs.map((t) => (t.id === tabId ? { ...t, rightScrollTop: scrollTop } : t)) })),

  closingTabs: [],
  requestCloseTab: (tabId) => {
    if (get().closingTabs.includes(tabId)) return
    const st = get()
    // Closing the active tab: switch content to the neighbor NOW so the reader
    // updates immediately, while the closing tab element collapses over the same
    // duration (content + tab finish together — Chrome-like).
    if (st.activeTabId === tabId) {
      const idx = st.tabs.findIndex((t) => t.id === tabId)
      const mode = st.tabs[idx]?.mode ?? 'doujin'
      const sameMode = (t: Tab): boolean => (t.mode ?? 'doujin') === mode && t.id !== tabId
      const next = st.tabs.slice(idx + 1).find(sameMode) ?? [...st.tabs.slice(0, idx)].reverse().find(sameMode)
      // Last tab closed → back to where it came from: the online list for an
      // online tab, the library otherwise.
      const back: View = readerFrom ?? (st.tabs[idx]?.online ? 'browse' : 'home')
      set({
        activeTabId: next?.id ?? null,
        libraryMode: mode,
        view: st.view === 'reader' ? (next ? 'reader' : back) : st.view
      })
    }
    set((s) => ({ closingTabs: [...s.closingTabs, tabId] }))
    setTimeout(() => {
      get().closeTab(tabId)
      set((s) => ({ closingTabs: s.closingTabs.filter((x) => x !== tabId) }))
    }, 180)
  },
  closeTab: (tabId) =>
    set((st) => {
      const idx = st.tabs.findIndex((t) => t.id === tabId)
      const closing = st.tabs[idx]
      const mode = closing?.mode ?? 'doujin'
      const tabs = st.tabs.filter((t) => t.id !== tabId)
      // Remember it for Ctrl+Shift+T (most-recent-first, cap 15).
      const closedTabs = closing ? [closing, ...st.closedTabs].slice(0, 15) : st.closedTabs
      let activeTabId = st.activeTabId
      let view = st.view
      let libraryMode = st.libraryMode
      if (st.activeTabId === tabId) {
        // Pick the nearest remaining tab of the SAME library mode — doujin and
        // general manga are separate, so closing the last normal tab must not
        // jump into a doujin tab (and vice versa). None left → go home in that
        // mode instead of yanking into the other library.
        const sameMode = (t: Tab): boolean => (t.mode ?? 'doujin') === mode
        const after = tabs.slice(idx).find(sameMode)
        const before = [...tabs.slice(0, idx)].reverse().find(sameMode)
        const next = after ?? before
        activeTabId = next?.id ?? null
        libraryMode = mode
        // Only switch the view when we're actually reading that tab. If the user
        // is on the online browse (or any non-reader) screen, closing a tab must
        // not yank them back to the library home.
        if (st.view === 'reader') view = next ? 'reader' : readerFrom ?? (closing?.online ? 'browse' : 'home')
      }
      return { tabs, activeTabId, view, libraryMode, closedTabs }
    }),

  reopenClosedTab: () =>
    guardLeave(get, set, () =>
      set((st) => {
        const [tab, ...rest] = st.closedTabs
        if (!tab) return {}
        const mode = tab.mode ?? 'doujin'
        // If somehow still open, just re-focus it; otherwise re-add.
        const tabs = st.tabs.some((t) => t.id === tab.id) ? st.tabs : [...st.tabs, tab]
        return { tabs, closedTabs: rest, activeTabId: tab.id, view: 'reader', libraryMode: mode }
      })
    ),

  activateTab: (tabId) =>
    guardLeave(get, set, () =>
      set((st) => {
        const t = st.tabs.find((x) => x.id === tabId)
        return { activeTabId: tabId, view: 'reader', libraryMode: t?.mode ?? st.libraryMode }
      })
    ),

  openGlance: (src) =>
    set((st) => {
      const id = `glance${newTabId()}`
      const mode: 'doujin' | 'normal' =
        'online' in src ? (src.online.kind === 'comic' ? 'normal' : 'doujin') : ((st.works.find((w) => w.id === src.workId)?.library ?? 'doujin') as 'doujin' | 'normal')
      const tab: Tab =
        'online' in src
          ? { id, workId: '', online: src.online, scrollTop: 0, mode, glance: true, ...inheritReader(st, mode) }
          : { id, workId: src.workId, scrollTop: 0, mode, glance: true, ...inheritReader(st, mode) }
      // Only one glance at a time — drop any previous peek tab.
      const tabs = [...st.tabs.filter((t) => !t.glance), tab]
      return { tabs, glanceTabId: id }
    }),
  closeGlance: () =>
    set((st) => ({ tabs: st.tabs.filter((t) => t.id !== st.glanceTabId), glanceTabId: null })),
  promoteGlance: () =>
    set((st) => {
      const g = st.tabs.find((t) => t.id === st.glanceTabId)
      if (!g) return { glanceTabId: null }
      return {
        tabs: st.tabs.map((t) => (t.id === g.id ? { ...t, glance: false } : t)),
        glanceTabId: null,
        activeTabId: g.id,
        view: 'reader',
        libraryMode: g.mode ?? st.libraryMode
      }
    }),
  setTabScroll: (tabId, scrollTop) =>
    set((st) => ({ tabs: st.tabs.map((t) => (t.id === tabId ? { ...t, scrollTop } : t)) })),

  setTabPage: (tabId, side, pos) =>
    set((st) => ({
      tabs: st.tabs.map((t) => (t.id !== tabId ? t : side === 'right' ? { ...t, rightPagePos: pos } : { ...t, pagePos: pos }))
    })),

  setTabReader: (tabId, side, patch) =>
    set((st) => ({
      tabs: st.tabs.map((t) => {
        if (t.id !== tabId) return t
        if (side === 'right') {
          return {
            ...t,
            ...(patch.zoom !== undefined && { rightZoom: patch.zoom }),
            ...(patch.readerMode !== undefined && { rightReaderMode: patch.readerMode }),
            ...(patch.fit !== undefined && { rightFit: patch.fit })
          }
        }
        return {
          ...t,
          ...(patch.zoom !== undefined && { zoom: patch.zoom }),
          ...(patch.readerMode !== undefined && { readerMode: patch.readerMode }),
          ...(patch.fit !== undefined && { fit: patch.fit })
        }
      })
    })),

  restoreSession: (s) =>
    set((st) => {
      const modeOf = (id: string): 'doujin' | 'normal' =>
        (st.works.find((w) => w.id === id)?.library ?? 'doujin') as 'doujin' | 'normal'
      // A session saved by an older build may hold one id twice → new id for the copy.
      const seen = new Set<string>()
      const tabs: Tab[] = s.tabs.map((t) => ({
        id: seen.has(t.id) ? newTabId() : (seen.add(t.id), t.id),
        workId: t.workId,
        scrollTop: t.scrollTop,
        mode: modeOf(t.workId)
      }))
      const active = tabs.find((t) => t.id === s.activeTabId)
      return {
        tabs,
        activeTabId: active?.id ?? null,
        view: active ? 'reader' : 'home',
        libraryMode: active?.mode ?? st.libraryMode
      }
    }),


  // ---------- home list controls: search, sort, filters, groups ----------
  setSearch: (search) => set({ search }),
  // Seed the home search input with a clicked tag (view→home so it's visible);
  // Home consumes the nonce and appends the token without auto-searching.
  addSearchToken: (tok) =>
    set((st) => ({
      view: 'home',
      searchSeed: { tok, nonce: (st.searchSeed?.nonce ?? 0) + 1 }
    })),
  // The chosen sort / direction is remembered for the next start (this library
  // mode's overlay: defaultSort / homeSortDir are split keys).
  setSort: (sort) => {
    set({ sort })
    saveModeSetting(get, set, { defaultSort: sort })
  },
  toggleSortDir: () => {
    const sortDir = get().sortDir === 'asc' ? 'desc' : 'asc'
    set({ sortDir })
    saveModeSetting(get, set, { homeSortDir: sortDir })
  },
  setFavSort: (favSort) => set({ favSort }),
  setFilter: (filter) => set({ filter, view: 'home' }),
  reshuffle: () => set({ randomSeed: Math.random() }),
  setPopularRanks: (r) => set({ popularRanks: r }),
  setShowCoded: (b) => set({ showCoded: b }),
  setShowUncoded: (b) => set({ showUncoded: b }),
  setLangFilter: (cat, on) => set((st) => ({ langFilter: { ...st.langFilter, [cat]: on } })),
  setGroupFilter: (id, on) => set((st) => ({ groupFilter: { ...st.groupFilter, [id]: on } })),
  setShowUngrouped: (b) => set({ showUngrouped: b }),
  setRootFilter: (root, on) => set((st) => ({ rootFilter: { ...st.rootFilter, [root]: on } })),
  resetCategoryFilters: () =>
    set({
      showCoded: true,
      showUncoded: true,
      langFilter: { korean: true, english: true, japanese: true, other: true, self: true, none: true },
      groupFilter: {},
      showUngrouped: true,
      rootFilter: {}
    }),
  createGroup: async (name) => {
    const n = name.trim()
    if (!n) return null
    const id = 'g' + Date.now().toString(36)
    // Scope the group to the current library mode (doujin vs general manga).
    const mode = get().libraryMode
    const s = { ...get().settings, groups: [...get().settings.groups, { id, name: n, mode }] }
    set({ settings: s })
    await window.api.saveSettings(s)
    return id
  },
  pushSearchHistory: async (q) => {
    const cur = get().settings
    if (!cur.searchHistoryEnabled) return
    const query = q.trim()
    if (!query) return
    const max = cur.searchHistoryMax || 20
    const searchHistory = [query, ...(cur.searchHistory ?? []).filter((x) => x !== query)].slice(0, max)
    const s = { ...cur, searchHistory }
    set({ settings: s })
    await window.api.saveSettings(s)
  },
  setSeriesTags: async (key, tags) => {
    const seriesTags = { ...(get().settings.seriesTags ?? {}) }
    if (tags.length) seriesTags[key] = tags
    else delete seriesTags[key]
    const s = { ...get().settings, seriesTags }
    set({ settings: s })
    await window.api.saveSettings(s)
  },
  renameGroup: async (id, name) => {
    const { settings, works } = await window.api.renameGroup(id, name)
    set({ settings, works })
  },
  deleteGroup: async (id) => {
    const { settings, works } = await window.api.deleteGroup(id)
    set((st) => {
      const groupFilter = { ...st.groupFilter }
      delete groupFilter[id]
      return { settings, works, groupFilter }
    })
  },

  // ---------- downloads (queue, stop / retry, progress) ----------
  pushDownloadProgress: (p) =>
    set((st) => {
      // Only download-flow events carry a gallery code; enrich emits code:''.
      if (!p.code) return {}
      const i = st.downloads.findIndex((d) => d.code === p.code)
      const prev = i >= 0 ? st.downloads[i] : null
      const item: DownloadItem = {
        code: p.code,
        title: p.title || prev?.title || p.code,
        done: p.done,
        total: p.total || prev?.total || 0,
        phase: p.phase,
        // Clear the old error once a fresh (re)start moves past the error state.
        error: p.message ?? (p.phase === 'error' ? prev?.error : undefined),
        spec: prev?.spec,
        page: p.page,
        pages: p.pages
      }
      const downloads =
        i >= 0
          ? st.downloads.map((d, j) => (j === i ? item : d))
          : [item, ...st.downloads]
      saveDlQueue(downloads)
      return { downloads }
    }),
  startDownload: async (spec) => {
    // No destination folder configured → surface a styled prompt (with a jump to
    // settings) instead of letting the download fail with a raw alert.
    const s = get().settings
    const destReady =
      spec.kind === 'doujin'
        ? !!(s.downloadDir || s.libraryRoots[0])
        : !!(s.normalDownloadDir || s.normalRoots?.[0])
    if (!destReady) {
      set({ needDownloadDir: true })
      return null
    }
    const code = specCode(spec)
    // Seed/refresh the list entry immediately so it shows as 대기 중 and carries
    // the spec for later stop/retry. Progress events then drive the phase.
    set((st) => {
      const i = st.downloads.findIndex((d) => d.code === code)
      const prev = i >= 0 ? st.downloads[i] : null
      const item: DownloadItem = {
        code,
        title: ('title' in spec && spec.title) || prev?.title || code,
        done: 0,
        total: prev?.total ?? 0,
        phase: 'queued',
        spec
      }
      const downloads = i >= 0 ? st.downloads.map((d, j) => (j === i ? item : d)) : [item, ...st.downloads]
      saveDlQueue(downloads)
      return { downloads }
    })
    if (spec.kind !== 'doujin' && s.comicDownloadPip === undefined) set({ pipAsk: true })
    try {
      let works: Work[]
      if (spec.kind === 'doujin') {
        works = [await window.api.doujinDownload(spec.input)]
      } else if (spec.kind === 'comic') {
        works = spec.chapterUrls?.length
          ? await window.api.comicDownloadChapters(spec.seriesUrl, spec.title, spec.chapterUrls)
          : await window.api.comicDownload(spec.seriesUrl, spec.title)
      } else {
        works = await window.api.comicDownloadGeneric(spec.title, spec.chapters, spec.only)
      }
      works.forEach((w) => get().addWork(w))
      // doujin often ships avif only; if the user picked webp, convert the pages
      // right on THIS download's item (phase 'converting') — one row per work, no
      // separate job. (Pupil compatibility.)
      if (spec.kind === 'doujin' && get().settings.downloadImageFormat === 'webp') {
        const patchItem = (p: Partial<DownloadItem>): void =>
          set((st) => ({ downloads: st.downloads.map((d) => (d.code === code ? { ...d, ...p } : d)) }))
        patchItem({ phase: 'converting', done: 0, total: 0 })
        try {
          for (const w of works) {
            await convertWorkToWebp(w.id, 0.92, (done, total) => patchItem({ done, total }))
          }
          patchItem({ phase: 'done' })
        } catch {
          // Conversion failed but the (avif) download itself is fine — mark done.
          patchItem({ phase: 'done' })
        }
      }
      return works
    } catch (e: any) {
      // Stopped by the user — not a failure; the 'stopped' progress event already
      // updated the item, so swallow it.
      if (String(e?.message ?? e).includes('DOWNLOAD_STOPPED')) return null
      if (e && typeof e === 'object' && get().downloads.find((d) => d.code === code)?.phase === 'error') e.inList = true
      throw e
    }
  },
  stopDownload: (code) => {
    void window.api.downloadStop(code)
  },
  retryDownload: (code) => {
    const item = get().downloads.find((d) => d.code === code)
    if (item?.spec) void get().startDownload(item.spec)
  },
  // Cancel + remove a download from the list (aborts first if it's still running).
  removeDownload: (code) => {
    const active = new Set(['queued', 'fetching', 'downloading', 'enriching', 'converting'])
    const item = get().downloads.find((d) => d.code === code)
    if (item && active.has(item.phase)) void window.api.downloadStop(code)
    set((st) => {
      const downloads = st.downloads.filter((d) => d.code !== code)
      saveDlQueue(downloads)
      return { downloads }
    })
  },
  stopAllDownloads: (mode) => {
    const active = new Set(['queued', 'fetching', 'downloading', 'enriching'])
    for (const d of get().downloads) {
      if (downloadMode(d.code) === mode && active.has(d.phase)) void window.api.downloadStop(d.code)
    }
  },
  startAllDownloads: (mode) => {
    for (const d of get().downloads) {
      if (downloadMode(d.code) === mode && (d.phase === 'stopped' || d.phase === 'error') && d.spec) {
        void get().startDownload(d.spec)
      }
    }
  },

  // ---------- activity bar: background jobs, auto-update, misc toggles ----------
  toggleActivity: (open) =>
    set((st) => ({ activityOpen: open === undefined ? !st.activityOpen : open })),
  setUpdate: (s) => set({ update: s }),
  installUpdate: () => window.api.installUpdate(),
  setNeedDownloadDir: (v) => set({ needDownloadDir: v }),
  setFavDownloadedOnly: (v) => set({ favDownloadedOnly: v }),
  setFavOnlineOnly: (v) => set({ favOnlineOnly: v }),
  setOnlineListFav: (v) => set({ onlineListFav: v }),
  clearDoneJobs: () =>
    set((st) => ({
      jobs: st.jobs.filter((j) => j.status === 'running'),
      // Finished downloads live in their own slice — drop those too so the bar clears.
      downloads: st.downloads.filter((d) => d.phase !== 'done' && d.phase !== 'error')
    })),
  startJob: (kind, mode, title, detail, onCancel) => {
    const id = `${kind}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`
    if (onCancel) jobCancels.set(id, onCancel)
    set((st) => ({
      jobs: [
        { id, kind, mode, title, status: 'running', done: 0, total: 0, detail, startedAt: Date.now(), canCancel: !!onCancel },
        ...st.jobs
      ]
    }))
    return id
  },
  // Stop a running job: its onCancel runs, the row ends as 중단됨 at once (the
  // job's own late updates / end are ignored).
  cancelJob: (id) => {
    const fn = jobCancels.get(id)
    jobCancels.delete(id)
    set((st) => ({
      jobs: st.jobs.map((j) =>
        j.id === id && j.status === 'running'
          ? { ...j, status: 'cancelled', endedAt: Date.now(), canCancel: false, detail: j.total > 0 ? `중단됨 · ${j.done}/${j.total}` : '중단됨' }
          : j
      )
    }))
    try {
      fn?.()
    } catch {
      /* stopping is best effort */
    }
  },
  updateJob: (id, patch) =>
    set((st) => ({ jobs: st.jobs.map((j) => (j.id === id && j.status === 'running' ? { ...j, ...patch } : j)) })),
  endJob: (id, patch) => {
    jobCancels.delete(id)
    set((st) => ({
      jobs: st.jobs.map((j) =>
        j.id === id && j.status === 'running' ? { ...j, endedAt: Date.now(), canCancel: false, ...patch } : j
      )
    }))
  },
  scanFolderJob: async (path, mode) => {
    const { startJob, endJob } = get()
    const id = startJob('scan', mode, `폴더 갱신 · ${path}`)
    try {
      const works = await window.api.scanFolder(path)
      set({ works })
      endJob(id, { status: 'done', detail: `${works.length}개` })
    } catch (e: any) {
      endJob(id, { status: 'error', error: String(e?.message ?? e) })
    }
  },
  // Full library scan (triggered from Settings). Rescans every root, then warms
  // thumbnails for the current library mode. Progress shows in the activity bar.
  // quick = 새 폴더만 (folders already in the library are not re-read).
  // Progress: folders listed / works found while walking, then work info
  // read n / total. Cancel (activity ×) frees the buttons at once.
  scanLibraryJob: async (quick) => {
    const { startJob, endJob, updateJob, libraryMode } = get()
    const run = ++scanRun
    set({ loading: true })
    const jobId = startJob('scan', libraryMode, quick ? '라이브러리 갱신 (새 폴더)' : '라이브러리 갱신', '폴더 확인 중…', () => {
      window.api.cancelScan()
      if (run === scanRun) set({ loading: false })
    })
    const off = window.api.onScanProgress((p) => {
      if (p.done) return
      if (p.phase === 'walk') updateJob(jobId, { detail: `폴더 ${p.folders ?? 0}개 확인 · 작품 ${p.scanned}개 발견` })
      else if (p.phase === 'read') updateJob(jobId, { done: p.scanned, total: p.total, detail: '작품 정보 읽는 중' })
    })
    const before = new Set(get().works.map((x) => x.id))
    let w: Work[] = []
    let ok = false
    try {
      w = await window.api.scanLibrary({ quick })
      set({ works: w })
      ok = true
      const added = w.filter((x) => !before.has(x.id)).length
      endJob(jobId, { status: 'done', detail: quick ? `새 작품 ${added}개` : `${w.length}개` })
    } catch (e: any) {
      endJob(jobId, { status: 'error', error: String(e?.message ?? e) })
    } finally {
      off()
    }
    if (run === scanRun) set({ loading: false })
    if (!ok) return
    const s = get().settings
    const ids = thumbTargetIds(quick ? w.filter((x) => !before.has(x.id)) : w, libraryMode, seriesRoots(s))
    if (ids.length) {
      const token: WarmToken = { cancelled: false }
      const thumbJob = startJob('thumb', libraryMode, '썸네일 생성', undefined, () => cancelWarm(token))
      updateJob(thumbJob, { total: ids.length })
      warmThumbs(ids, (done, total) => updateJob(thumbJob, { done, total }), token)
        .then(() => endJob(thumbJob, { status: 'done', detail: `${ids.length}개` }))
        .catch((e: any) => endJob(thumbJob, { status: 'error', error: String(e?.message ?? e) }))
    }
    // Auto-fill doujin metadata for coded works.
    if (get().settings.autoEnrichOnScan && w.some((x) => x.code && !x.language)) {
      window.api.doujinEnrichAll().then(() => window.api.getWorks().then((ws) => set({ works: ws })))
    }
    // Auto-move works into their genre rule's folder.
    if (get().settings.autoMoveByGenre && get().settings.genreRules.some((r) => r.genre && r.moveDir)) {
      const gjob = startJob('organize', libraryMode, '장르별 폴더 이동')
      window.api
        .organizeByGenre()
        .then((r) => {
          set({ works: r.works })
          endJob(gjob, { status: 'done', detail: `${r.moved}개 이동` })
        })
        .catch((e: any) => endJob(gjob, { status: 'error', error: String(e?.message ?? e) }))
    }
  },

  // ---------- layout + reader preferences (persisted, per library where split) ----------
  setListWidth: (px, persist) => {
    const w = Math.max(200, Math.min(700, px))
    set({ listWidth: w })
    if (persist) {
      const s = { ...get().settings, listPaneWidth: w }
      set({ settings: s })
      window.api.saveSettings(s)
    }
  },
  setNormalListWidth: (px, persist) => {
    const w = Math.max(160, Math.min(600, px))
    set({ normalListWidth: w })
    if (persist) {
      const s = { ...get().settings, normalListPaneWidth: w }
      set({ settings: s })
      window.api.saveSettings(s)
    }
  },
  setReaderMode: (m) => {
    set({ readerMode: m })
    const s = { ...get().settings, readerMode: m }
    set({ settings: s })
    window.api.saveSettings(s)
  },
  // Remember the last-used reader mode per library (doujin/normal) and persist,
  // so a freshly opened tab restores that library's preferred view after a
  // restart or navigating home.
  setLastReaderMode: (lib, m) => {
    const cur = get().settings.lastReaderMode ?? { doujin: 'scroll', normal: 'scroll' }
    if (cur[lib] === m) return
    const s = { ...get().settings, lastReaderMode: { ...cur, [lib]: m } }
    set({ settings: s })
    window.api.saveSettings(s)
  },
  // Persist the fit mode / free zoom per library (same pattern as reader mode).
  patchSettings: (p) => {
    const s = { ...get().settings, ...p }
    set({ settings: s })
    window.api.saveSettings(s)
  },
  setTapFlip: (p) => {
    const cur = get().settings
    const mode = get().libraryMode
    const s = { ...cur, ...p, perMode: { ...(cur.perMode ?? {}), [mode]: { ...(cur.perMode?.[mode] ?? {}), ...p } } }
    set({ settings: s })
    window.api.saveSettings(s)
  },
  setLastFit: (lib, f) => {
    const cur = get().settings.lastFit ?? { doujin: 'contain', normal: 'width' }
    if (cur[lib] === f) return
    const s = { ...get().settings, lastFit: { ...cur, [lib]: f } }
    set({ settings: s })
    window.api.saveSettings(s)
  },
  setLastZoom: (lib, z) => {
    const cur = get().settings.lastZoom ?? { doujin: 1, normal: 1 }
    if (cur[lib] === z) return
    const s = { ...get().settings, lastZoom: { ...cur, [lib]: z } }
    set({ settings: s })
    window.api.saveSettings(s)
  },
  setHomeLayout: (l) => {
    set({ homeLayout: l })
    const s = { ...get().settings, homeLayout: l }
    set({ settings: s })
    window.api.saveSettings(s)
  },

  // ---------- online browsing, cross-search, online + unified favorites ----------
  setBrowseSource: (s) => set({ browseSource: s }),
  searchOnline: (query) =>
    guardLeave(get, set, () =>
      set({
        ...crossJump(get(), 'browse'),
        view: 'browse',
        libraryMode: 'doujin', // online browse is the doujin gallery index
        browsePage: 0,
        // keep the language picked in the online browse (null = all only if chosen)
        browseSource: { kind: 'search', query, language: get().browseSource.language ?? null, sort: 'date' }
      })
    ),
  searchLocal: (query) =>
    guardLeave(get, set, () => {
      set({ ...crossJump(get(), 'home'), view: 'home', libraryMode: 'doujin', activeTabId: null, filter: { kind: 'all' } })
      set({ search: query })
    }),
  addFavoriteTag: async (tag) => {
    const cur = get().settings
    const t = tag.trim()
    // each library has its own list (일반 만화 = normalFavoriteTags)
    const key = get().libraryMode === 'normal' ? 'normalFavoriteTags' : 'favoriteTags'
    const list = cur[key] ?? []
    if (!t || list.includes(t)) return
    const s = { ...cur, [key]: [...list, t] }
    set({ settings: s })
    await window.api.saveSettings(s)
  },
  toggleExcludeTag: (token) => {
    const cur = get().settings
    const t = token.trim()
    if (!t) return
    const list = cur.onlineExcludeTags ?? []
    const s = { ...cur, onlineExcludeTags: list.includes(t) ? list.filter((x) => x !== t) : [...list, t] }
    set({ settings: s })
    void window.api.saveSettings(s)
  },
  setBrowsePage: (p) => set({ browsePage: p }),
  // Jump to general-manga online browse and run an author search for `name`.
  searchComicAuthor: (name) =>
    set((st) => ({
      ...crossJump(st, 'browse'),
      view: 'browse',
      libraryMode: 'normal',
      comicAuthorSeed: { name, nonce: (st.comicAuthorSeed?.nonce ?? 0) + 1 }
    })),
  setOnlineProgress: (code, p) =>
    set((st) => ({ onlineProgress: { ...st.onlineProgress, [code]: p } })),
  setSideState: (tabId, key, v) =>
    set((st) => ({ sideState: { ...st.sideState, [tabId]: { ...st.sideState[tabId], [key]: v } } })),
  setReadProgressAll: (p) => set({ readProgress: p }),
  setOnlineHistory: (h) => set({ onlineHistory: h }),
  setTabSwitcherOpen: (b) => set({ tabSwitcherOpen: b }),
  markRead: (key) => {
    set((st) => ({ readProgress: { ...st.readProgress, [key]: { at: Date.now() } } }))
    void window.api.markRead(key)
  },

  setOnlineFavs: (list) =>
    set({ onlineFavs: Object.fromEntries(list.map((f) => [f.code, f])) }),
  toggleOnlineFav: async (code, meta) => {
    const cur = get().onlineFavs[code]
    const fav = await window.api.setOnlineFav(code, { favorite: !cur?.favorite }, meta)
    set((st) => ({ onlineFavs: applyFav(st.onlineFavs, fav) }))
  },
  toggleUnifiedFav: async (code, meta) => {
    const st = get()
    const on = !!st.onlineFavs[code]?.favorite || st.works.some((w) => w.code === code && w.favorite)
    // Main updates the favorites list AND every local copy (folder move per
    // settings) in the background; the heart flips now (folderOps.ts).
    favoriteByCode(code, !on, meta)
  },
  setWorkFavorite: async (work, fav) => {
    if (work.code && /^\d+$/.test(work.code) && (work.library ?? 'doujin') === 'doujin') {
      favoriteByCode(work.code, fav, {
        title: work.title,
        artist: work.artist,
        language: work.language,
        pageCount: work.pageCount
      })
    } else {
      favoriteWork(work, fav)
    }
  },
  toggleNormalUnifiedFav: async ({ title, localKey, url, meta }) => {
    const st = get()
    const k = titleKey(title)
    const s = st.settings
    const roots = seriesRoots(s)
    const localKeys = localKey
      ? [localKey]
      : k
        ? groupSeries(st.works.filter((w) => (w.library ?? 'doujin') === 'normal'), roots)
            .filter((g) => titleKey(g.title) === k)
            .map((g) => g.key)
        : []
    const urls = new Set<string>(url ? [url] : [])
    if (k) {
      for (const f of Object.values(st.onlineFavs)) {
        if (isComicCode(f.code) && titleKey(f.title) === k) urls.add(f.code)
      }
    }
    const favS = s.normalFavSeries ?? []
    const on = localKeys.some((x) => favS.includes(x)) || [...urls].some((u) => st.onlineFavs[u]?.favorite)
    const next = !on
    for (const x of localKeys) await get().toggleNormalFav('series', x, next)
    for (const u of urls) {
      const fav = await window.api.setOnlineFav(u, { favorite: next }, { title, ...meta })
      set((x) => ({ onlineFavs: applyFav(x.onlineFavs, fav) }))
    }
  },
  setOnlineRank: async (code, rank, meta) => {
    const fav = await window.api.setOnlineFav(code, { rank }, meta)
    set((st) => ({ onlineFavs: applyFav(st.onlineFavs, fav) }))
  }
}))

useStore.subscribe((st, prev) => {
  if (st.view === 'reader' && prev.view !== 'reader')
    readerFrom = prev.view === 'history' || prev.view === 'manage' ? prev.view : null
})

// Background thumbnail warm-up whenever the works list changes (boot, downloads,
// folder rescans, moves) — not only on a full library scan. Each id is checked
// once per session: existing thumbs just resolve from disk into the memory cache,
// missing ones are generated now instead of while the user scrolls.
const warmedIds = new Map<string, number>() // workId → pageCount when checked
let warmTimer: number | undefined
useStore.subscribe((st, prev) => {
  // Bulk cover regen → re-check every thumb (new raw covers get shrunk).
  if (st.thumbNonce !== prev.thumbNonce) warmedIds.clear()
  if (st.works === prev.works && st.settings === prev.settings && st.thumbNonce === prev.thumbNonce) return
  window.clearTimeout(warmTimer)
  warmTimer = window.setTimeout(() => {
    const { works, settings: s, startJob, updateJob, endJob } = useStore.getState()
    const normalRoots = seriesRoots(s)
    for (const mode of ['doujin', 'normal'] as const) {
      // Keyed by page count too: a work registered mid-download (no images yet →
      // "no cover" cached) gets re-checked once its pages land, without a restart.
      const pc = new Map(works.map((w) => [w.id, w.pageCount]))
      const ids = thumbTargetIds(works, mode, normalRoots).filter((id) => warmedIds.get(id) !== pc.get(id))
      if (!ids.length) continue
      for (const id of ids) {
        if (warmedIds.has(id)) invalidateThumb(id) // pages changed → re-resolve
        warmedIds.set(id, pc.get(id) ?? 0)
      }
      // Small batches (a finished download) run silently; big ones show progress.
      const token: WarmToken = { cancelled: false }
      const job = ids.length >= 20 ? startJob('thumb', mode, '썸네일 준비', undefined, () => cancelWarm(token)) : null
      if (job) updateJob(job, { total: ids.length })
      warmThumbs(ids, job ? (done, total) => updateJob(job, { done, total }) : undefined, token)
        .then(() => job && endJob(job, { status: 'done', detail: `${ids.length}개` }))
        .catch((e: any) => job && endJob(job, { status: 'error', error: String(e?.message ?? e) }))
    }
  }, 500)
})

// seriesRoots() for components, memoized on the setting it reads.
export function useSeriesRoots(): string[] {
  const roots = useStore((s) => s.settings.normalRoots)
  return useMemo(() => seriesRoots({ normalRoots: roots }), [roots])
}

// Lookups from doujin gallery code to the local library, for online views:
//   libCodes      — codes already in the library (card shows "downloaded")
//   codeWorkId    — code → local work id (show the local cover thumbnail)
//   localFavCodes — codes favorited locally (heart is on if favorited in
//                   EITHER the library or online)
export function useLibraryCodes(): {
  libCodes: Set<string>
  codeWorkId: Map<string, string>
  localFavCodes: Set<string>
} {
  const works = useStore((s) => s.works)
  return useMemo(() => {
    const libCodes = new Set<string>()
    const codeWorkId = new Map<string, string>()
    const localFavCodes = new Set<string>()
    for (const w of works) {
      for (const code of workCodes(w)) {
        libCodes.add(code)
        if (!codeWorkId.has(code) || w.code === code) codeWorkId.set(code, w.id)
        if (w.favorite) localFavCodes.add(code)
      }
    }
    return { libCodes, codeWorkId, localFavCodes }
  }, [works])
}

// Of `keys` (chapter work ids / manga-site chapter urls), the one read most recently —
// "read up to here" in a series list, and where 이어보기 reopens a series.
export function lastReadKey(progress: Record<string, ReadProgress>, keys: string[]): string | null {
  let best: string | null = null
  let at = 0
  for (const k of keys) {
    const p = progress[k]
    if (p && p.at > at) {
      at = p.at
      best = k
    }
  }
  return best
}

// The current library's 즐겨찾는 태그 (doujin and 일반 만화 keep separate lists).
const NO_TAGS: string[] = []
export const useFavoriteTags = (): string[] =>
  useStore((s) => (s.libraryMode === 'normal' ? s.settings.normalFavoriteTags ?? NO_TAGS : s.settings.favoriteTags))
