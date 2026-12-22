import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { JSX } from 'react'
import { useLibraryCodes, useStore, alertDownloadError } from '../store'
import type { DoujinListSource, GallerySummary, OnlineSort, SearchSort } from '../../../shared/ipc'
import Pager from './Pager'
import TagSearchInput from './TagSearchInput'
import FloatSearch from './FloatSearch'
import OnlineThumb from './OnlineThumb'
import TagList from './TagList'
import { getOnlineImages } from '../images'
import CopyCode from './CopyCode'
import ContextMenu from './ContextMenu'
import { useTagMenu } from './useTagMenu'
import Stars from './Stars'
import { favMeta, tagTokens, tagToken, tokenLabel, FAV_BASE } from '../util'
import { useFavSummaries, getFavSummary } from '../favSummaries'
import Caret from './Caret'
import Dropdown from './Dropdown'
import { CheckIcon, PauseIcon, PlayIcon, SyncIcon, GridIcon, MenuIcon, FavoriteIcon, DownloadIcon, FilterAltIcon, SortIcon } from './icons'
import { OnlineOnlyToggle, FavSortSelect } from './FavDlToggle'
import { doujinFavGalleries, FAV_SORTS, type FavSort } from '../favorites'
import type { OnlineGallery } from '../store'
import MoreClamp from './MoreClamp'
import { ArtistLinks } from './ArtistLinks'
import TileBar, { CompactBar } from './TileBar'
import CardMore from './CardMore'
import { useSelection, SelBox, SelectBar, usePullRefresh, LibraryFab, useSwipeNav, useBackHandler, openDoujinCode } from './libraryTools'
import { captureAnchor, restoreAnchor, useKeepAliveScroll, type ListAnchor } from '../scrollRestore'
import { showCrossSearch, toLocalQuery } from '../crossToast'
import { isNarrow } from '../mobile'

const LANGS = [
  ['all', '전체'],
  ['korean', '한국어'],
  ['japanese', '日本語'],
  ['english', 'English'],
  ['chinese', '中文']
] as const

const SORTS: [OnlineSort, string][] = [
  ['date', '최신순'],
  ['today', '인기-오늘'],
  ['week', '인기-주간'],
  ['month', '인기-월간'],
  ['year', '인기-연간']
]


export default function Browse(): JSX.Element {
  const openOnline = useStore((s) => s.openOnline)
  const openOnlineBackground = useStore((s) => s.openOnlineBackground)
  const openGlance = useStore((s) => s.openGlance)
  const openSplitOnline = useStore((s) => s.openSplitOnline)
  const splitOpen = useStore((s) => !!s.tabs.find((t) => t.id === s.activeTabId)?.split)
  const onlineFavs = useStore((s) => s.onlineFavs)
  const toggleUnifiedFav = useStore((s) => s.toggleUnifiedFav)
  const setOnlineRank = useStore((s) => s.setOnlineRank)
  const startDownload = useStore((s) => s.startDownload)
  const stopDownload = useStore((s) => s.stopDownload)
  const retryDownload = useStore((s) => s.retryDownload)
  const pushSearchHistory = useStore((s) => s.pushSearchHistory)
  const searchHistory = useStore((s) => s.settings.searchHistory ?? [])
  const favoriteSearches = useStore((s) => s.settings.favoriteSearches ?? [])
  const favoriteTags = useStore((s) => s.settings.favoriteTags ?? [])
  const downloads = useStore((s) => s.downloads)
  const works = useStore((s) => s.works)
  const [favMode, setFavMode] = useState(false)
  const [favSort, setFavSort] = useState<FavSort>('recent')
  const onlineFavLists = useStore((s) => s.settings.onlineFavLists ?? [])
  const pageSize = useStore((s) => s.settings.pageSize || 50)
  const marginWidth = useStore((s) => s.settings.marginWidth)
  const [favPage, setFavPage] = useState(0)
  const [favPanel, setFavPanel] = useState(false)
  // Fav lists the user UNchecked in the drawer (all checked by default).
  const [favUnchecked, setFavUnchecked] = useState<string[]>([])
  const allFavNames = useMemo(() => [FAV_BASE, ...onlineFavLists.map((l) => l.name)], [onlineFavLists])
  const favSelected = useMemo(
    () => allFavNames.filter((n) => !favUnchecked.includes(n)),
    [allFavNames, favUnchecked]
  )
  const activeSource = useStore((s) => s.browseSource)
  const setBrowseSource = useStore((s) => s.setBrowseSource)
  const page = useStore((s) => s.browsePage)
  const setBrowsePage = useStore((s) => s.setBrowsePage)
  const browseTopNonce = useStore((s) => s.browseTopNonce)
  const rootRef = useRef<HTMLDivElement>(null)
  const searchRowRef = useRef<HTMLDivElement>(null)
  // Bumped to force a fresh fetch even when source/page are unchanged (used by
  // the 🌐 double-press reset when already on the first page).
  const [reloadKey, setReloadKey] = useState(0)
  const refreshWaiters = useRef<(() => void)[]>([]) // pull-to-refresh waits for the fetch
  // Tag autocomplete for the search box (replaces the old tag-builder row).
  const libTokens = useMemo(() => tagTokens(works), [works])
  const [lang, setLang] = useState<string>(activeSource.language ?? 'all')
  const [query, setQuery] = useState(activeSource.kind === 'search' ? activeSource.query : '')
  // A search started elsewhere (tag long-press → 온라인에서 검색) replaces the
  // source while this view stays mounted: mirror it in the box + language.
  useEffect(() => {
    if (activeSource.kind === 'search') setQuery(activeSource.query)
    setLang(activeSource.language ?? 'all')
  }, [activeSource])
  // One sort drives BOTH browse and search. Search only supports date/popular, so
  // any "인기-기간" maps to popular there.
  const [sort, setSort] = useState<OnlineSort>(
    activeSource.kind === 'index' ? activeSource.sort ?? 'date' : 'date'
  )
  const [reverse, setReverse] = useState(() => !!useStore.getState().settings.browseReverse)
  const browseLayout = useStore((s) => s.settings.browseLayout ?? 'grid')
  const [items, setItems] = useState<GallerySummary[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; g: OnlineGallery } | null>(null)
  // List view: which card's 다른 언어판 panel is open (like the local 한국어 ▾).
  const [edOpen, setEdOpen] = useState<string | null>(null)
  const { openTagMenu, tagMenu } = useTagMenu('local')

  // Descending sort must reverse the WHOLE list, not just the visible page, so
  // page N (user-facing) maps to the mirrored source page (lastPage - N) and its
  // items are reversed. Only for the online browse (favorites paginate locally).
  // total is 0 until the first fetch; then fetchPage recomputes and self-corrects.
  const lastSrcPage = Math.max(0, Math.ceil(total / pageSize) - 1)
  const fetchPage = !favMode && reverse && total > 0 ? Math.max(0, lastSrcPage - page) : page
  // Reset the known total when the source changes so the reverse page-mirror
  // doesn't briefly use the previous source's page count.
  useEffect(() => setTotal(0), [activeSource])

  // The browse view is kept mounted (hidden) once first opened, so this effect
  // only re-runs on an actual source/page change or a forced reload (🌐 double-
  // press / reloadKey) — returning to the view does NOT refetch.
  const lastReload = useRef(reloadKey)
  const prefetchTimer = useRef(0)

  // Back from a search returns to the list it was started from AS IT WAS —
  // same page, same items (no reload), same spot. Entering a search pushes the
  // screen being left; back pops it (up to 10 levels: search → search → …).
  type Snap = { source: DoujinListSource; page: number; items: GallerySummary[]; total: number; anchor: ListAnchor | null }
  const stack = useRef<Snap[]>([])
  const onScreen = useRef<Snap | null>(null) // what is on screen (last commit)
  const restoreSnap = useRef<Snap | null>(null) // a popped screen to show as-is
  const popping = useRef(false)
  const restoredKey = useRef('')
  const [anchorReq, setAnchorReq] = useState<ListAnchor | null>(null)
  useEffect(() => {
    onScreen.current = { source: activeSource, page, items, total, anchor: null }
  })
  const firstSource = useRef(true)
  const crossSeen = useRef(useStore.getState().crossBack?.nonce ?? 0)
  useLayoutEffect(() => {
    if (firstSource.current) {
      firstSource.current = false
      return
    }
    if (popping.current) {
      popping.current = false
      return
    }
    // A search brought from elsewhere (cross-search): back leads out, not to
    // the online list that was here before.
    const cross = useStore.getState().crossBack
    if (cross && cross.nonce !== crossSeen.current) {
      crossSeen.current = cross.nonce
      stack.current = []
      return
    }
    // A search just ran here → offer it in the library for a moment.
    if (activeSource.kind === 'search') {
      const q = toLocalQuery(activeSource.query)
      if (q) showCrossSearch('로컬에서 검색', () => useStore.getState().searchLocal(q))
    }
    const prev = onScreen.current
    if (activeSource.kind !== 'search' || favMode || !prev || !prev.items.length) return
    // (Layout effect: the DOM still shows the list being left.)
    const anchor = rootRef.current ? captureAnchor(rootRef.current) : null
    stack.current.push({ ...prev, anchor })
    if (stack.current.length > 10) stack.current.shift()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSource])

  useEffect(() => {
    let alive = true
    // A popped screen: show its items as they were, no fetch.
    const snap = restoreSnap.current
    const viewKey = `${JSON.stringify(activeSource)}|${page}|${reloadKey}`
    // Re-run for the restored screen itself (its total changes the reversed
    // page mirror) → keep it, no fetch.
    if (restoredKey.current === viewKey) return
    restoredKey.current = ''
    if (snap && lastReload.current === reloadKey && snap.page === page && JSON.stringify(snap.source) === JSON.stringify(activeSource)) {
      restoreSnap.current = null
      restoredKey.current = viewKey
      setItems(snap.items)
      setTotal(snap.total)
      setLoading(false)
      setError(null)
      setAnchorReq(snap.anchor)
      return
    }
    restoreSnap.current = null
    setLoading(true)
    setError(null)
    setItems([]) // drop the previous page so it doesn't linger under the loader
    // A pull-to-refresh (reloadKey changed) recomputes the search.
    const fresh = lastReload.current !== reloadKey
    lastReload.current = reloadKey
    window.api
      .doujinList(activeSource, fetchPage, fresh)
      .then((r) => {
        if (!alive) return
        setItems(r.items)
        setTotal(r.total)
        // Warm the pages around this one (their galleries are cached in the
        // backend; the next page's covers in the image cache), so flipping
        // pages doesn't wait for the whole fetch again. Random has no
        // neighbours.
        if (activeSource.kind === 'index' && activeSource.sort === 'random') return
        const last = Math.max(0, Math.ceil(r.total / (r.pageSize || 50)) - 1)
        prefetchTimer.current = window.setTimeout(() => {
          if (!alive) return
          for (const p of [fetchPage + 1, fetchPage - 1]) {
            if (p < 0 || p > last) continue
            window.api
              .doujinList(activeSource, p)
              .then((n) => {
                if (!alive || p !== fetchPage + 1) return
                for (const g of n.items) if (g.thumbUrl) new Image().src = g.thumbUrl
              })
              .catch(() => {})
          }
        }, 400)
      })
      .catch((e) => alive && setError(String(e?.message ?? e)))
      .finally(() => {
        if (alive) setLoading(false)
        refreshWaiters.current.splice(0).forEach((r) => r())
      })
    return () => {
      alive = false
      window.clearTimeout(prefetchTimer.current)
    }
  }, [activeSource, fetchPage, reloadKey])

  // Comma-separated tokens so multi-word tags (e.g. "female:sole female") survive.
  // A lone multi-word token (no comma to separate it) is quoted so the backend
  // keeps it whole.
  const tokens = query.split(',').map((t) => t.trim()).filter(Boolean)
  const addToken = (raw: string): void => {
    const tok = raw.includes(' ') ? `"${raw.replace(/"/g, '')}"` : raw
    // The box still holds the search that ran → the first clicked tag starts
    // a new one (replaces it); later clicks add to it.
    const ran = activeSource.kind === 'search' ? activeSource.query.split(',').map((t) => t.trim()).filter(Boolean) : []
    if (ran.length && tokens.join(',') === ran.join(',')) return setQuery(tok)
    if (!tokens.includes(tok)) setQuery([...tokens, tok].join(', '))
  }

  const runIndex = (): void => {
    setBrowsePage(0)
    setBrowseSource({ kind: 'index', language: lang === 'all' ? null : lang, sort })
  }
  const runSearch = (q = query): void => {
    const t = q.trim()
    if (!t) return runIndex()
    pushSearchHistory(t)
    setBrowsePage(0)
    const ss: SearchSort = sort === 'date' ? 'date' : 'popular'
    setBrowseSource({ kind: 'search', query: t, language: lang === 'all' ? null : lang, sort: ss })
  }
  // Individual chips for the current search's tokens (comma-separated), shown above
  // the results like the local library's active-filter chip. Removing a chip
  // re-runs the search without it.
  const searchTokens =
    activeSource.kind === 'search'
      ? activeSource.query.split(',').map((s) => s.trim()).filter(Boolean)
      : []
  const removeToken = (tok: string): void => {
    const rest = searchTokens.filter((t) => t !== tok)
    const q = rest.join(', ')
    setQuery(q)
    if (rest.length) runSearch(q)
    else runIndex()
  }
  // Pressing the 🌐 online button while already here bumps browseTopNonce →
  // return to the initial listing: KEEP the language + browse sort, but CLEAR
  // the search query/tags. First page + scroll top. Skip the initial mount.
  const mountNonce = useRef(browseTopNonce)
  useEffect(() => {
    if (browseTopNonce === mountNonce.current) return
    mountNonce.current = browseTopNonce
    setFavMode(false)
    setFavPanel(false)
    stack.current = [] // back no longer returns to the searches left behind
    setQuery('')
    setSort('date')
    setBrowsePage(0)
    const keepSort: OnlineSort = activeSource.kind === 'index' ? activeSource.sort ?? 'date' : 'date'
    setBrowseSource({ kind: 'index', language: lang === 'all' ? null : lang, sort: keepSort })
    setReloadKey((k) => k + 1) // force a fresh fetch even if the source is unchanged
    if (rootRef.current) rootRef.current.scrollTop = 0
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browseTopNonce])

  // Changing page (pager / 🎲 / source switch resets to 0) → scroll to the top,
  // same as the library home does.
  useEffect(() => {
    if (rootRef.current) rootRef.current.scrollTop = 0
  }, [page])
  // …then a popped screen goes back to its spot (after the reset above).
  useEffect(() => {
    const el = rootRef.current
    if (!anchorReq || !el) return
    return restoreAnchor(el, anchorReq, () => true, () => setAnchorReq(null))
  }, [anchorReq])

  // Language applies at once to whatever is showing (list or search), and is
  // what a tag search from elsewhere keeps (store.searchOnline).
  // 언어 is multi-select: 전체 clears the rest, a language toggles in / out
  // (comma-joined in the source; none left = 전체).
  const langSet = lang === 'all' ? [] : lang.split(',')
  const changeLang = (pick: string): void => {
    const next =
      pick === 'all' ? [] : langSet.includes(pick) ? langSet.filter((x) => x !== pick) : [...langSet, pick]
    const l = next.length ? LANGS.map(([v]) => v).filter((v) => next.includes(v)).join(',') : 'all'
    setLang(l)
    useStore.getState().patchSettings({ browseLang: l === 'all' ? null : l })
    setBrowsePage(0)
    setBrowseSource({ ...activeSource, language: l === 'all' ? null : l })
  }

  // Change the single sort; re-run whichever view is active (search vs browse).
  const changeSort = (s: OnlineSort): void => {
    setSort(s)
    useStore.getState().patchSettings({ browseSort: s })
    setBrowsePage(0)
    if (query.trim()) {
      setBrowseSource({
        kind: 'search',
        query: query.trim(),
        language: lang === 'all' ? null : lang,
        sort: s === 'date' ? 'date' : 'popular'
      })
    } else {
      setBrowseSource({ kind: 'index', language: lang === 'all' ? null : lang, sort: s })
    }
  }

  const lastPage = Math.max(0, Math.ceil(total / pageSize) - 1)

  // "내 즐겨찾기" view: render the persisted online favorites instead of doujin
  // results, sorted by rank or recency.
  // Favorites are stored without tags → fetch their gallery summaries (cached).
  // Summaries are requested only for the pages around the one shown (see
  // favWindow below) — asking for all of a 7000-entry list at once fetched /
  // parsed everything up front and made opening 즐겨찾기 lag.
  const [favWindow, setFavWindow] = useState<string[]>([])
  const sumVer = useFavSummaries(favMode ? favWindow : [])
  // Unified favorites (online + locally favorited coded works), sorted by
  // favorite time or rating. sumVer re-runs it as summaries (tags) arrive.
  const favGalleries = useMemo(
    () => doujinFavGalleries(onlineFavs, works, favSort),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onlineFavs, favSort, works, sumVer]
  )
  // Checked online lists → fetch their gallery summaries (union of codes). '기본'
  // has no codes (it's the app's own online favorites), so it isn't fetched.
  // Checked lists: every code as a card at once (a placeholder until its
  // summary is fetched — only around the shown page, like the hearts).
  const listGallery = useMemo<GallerySummary[]>(() => {
    if (!favMode) return []
    const codes = [...new Set(onlineFavLists.filter((l) => favSelected.includes(l.name)).flatMap((l) => l.codes))]
    return codes.map(
      (c) =>
        getFavSummary(c) ?? { code: c, title: c, artists: [], tags: [], language: null, type: null, pageCount: 0, thumbUrl: null }
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [favMode, favSelected, onlineFavLists, sumVer])
  const listLoading = false

  const gallery = useMemo<GallerySummary[]>(() => {
    if (!favMode) return items
    // Union of the checked lists: '기본' contributes the app's own online favorites,
    // each imported list contributes its fetched summaries.
    const base = favSelected.includes(FAV_BASE) ? favGalleries : []
    const seen = new Set<string>()
    // the 언어 filter applies to the favorites too (unknown language = hidden)
    const want = lang === 'all' ? null : lang.split(',')
    return [...base, ...listGallery].filter(
      (g) => !seen.has(g.code) && !!seen.add(g.code) && (!want || (!!g.language && want.includes(g.language)))
    )
  }, [favMode, favSelected, items, favGalleries, listGallery, lang])
  // Library lookups by gallery code (downloaded? local cover? local heart?).
  const { libCodes, codeWorkId, localFavCodes } = useLibraryCodes()

  // Online favorites view: "ALL" (unified: online favs + local favorites) vs
  // "온라인만" (only actual online favorites, hiding local-only merged entries).
  const favOnlineOnly = useStore((s) => s.favOnlineOnly)
  const setOnlineListFav = useStore((s) => s.setOnlineListFav)
  // Remember whether the reader's left online list should show favorites: it
  // mirrors the view the user opened a work from (favorites vs plain browse).
  useEffect(() => setOnlineListFav(favMode), [favMode, setOnlineListFav])
  const base = favMode
    ? favOnlineOnly
      ? gallery.filter((g) => !libCodes.has(g.code)) // not downloaded yet
      : gallery
    : items
  const favLastPage = Math.max(0, Math.ceil(base.length / pageSize) - 1)
  useEffect(() => setFavPage(0), [favMode, favSort, favSelected, base.length])
  const ordered = reverse ? [...base].reverse() : base
  const shown = favMode ? ordered.slice(favPage * pageSize, favPage * pageSize + pageSize) : ordered
  // The shown page first, then 2 pages either side (likely next moves).
  const windowKey = favMode
    ? ordered.slice(Math.max(0, (favPage - 2) * pageSize), (favPage + 3) * pageSize).map((g) => g.code)
    : []
  const windowSig = windowKey.join(',')
  useEffect(() => {
    if (!favMode) return
    const cur = shown.map((g) => g.code)
    setFavWindow([...cur, ...windowKey.filter((c) => !cur.includes(c))])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [favMode, windowSig])

  // Direct download from a card (feature 10). Progress shows in the shared
  // download manager (fed by the doujinProgress channel).
  const dlOf = (code: string): (typeof downloads)[number] | undefined =>
    downloads.find((d) => d.code === code)
  const download = async (code: string, title?: string): Promise<void> => {
    try {
      await startDownload({ kind: 'doujin', input: code, title })
    } catch (e: any) {
      alertDownloadError(e)
    }
  }

  // Phone tools: pull-to-refresh / + 새로고침 (page 1, fresh fetch) and
  // 작품 선택 (download the picked galleries, one after another).
  const browseView = useStore((s) => s.view === 'browse')
  // Android back: the 즐겨찾기 list panel, then the 즐겨찾기 view, then a
  // search → the full online list first (only then does back exit).
  const thisMode = useStore((s) => (s.libraryMode === 'normal') === false)
  const searching = activeSource.kind === 'search'
  useBackHandler(browseView && thisMode && (favPanel || favMode || searching), () => {
    if (favPanel) return setFavPanel(false)
    if (favMode) return setFavMode(false)
    // Searches made here pop first; the one a cross-search brought → back there.
    if (!stack.current.length && useStore.getState().crossBack?.to === 'browse' && useStore.getState().crossGoBack()) return
    const prev = stack.current.pop()
    if (prev) {
      popping.current = true
      restoreSnap.current = prev
      setQuery(prev.source.kind === 'search' ? prev.source.query : '')
      setLang(prev.source.language ?? 'all')
      setBrowsePage(prev.page)
      setBrowseSource(prev.source)
      return
    }
    setQuery('')
    runIndex()
  })
  const sel = useSelection()
  const refresh = (): Promise<void> =>
    new Promise((res) => {
      refreshWaiters.current.push(res)
      if (rootRef.current) rootRef.current.scrollTop = 0
      setBrowsePage(0)
      setReloadKey((k) => k + 1)
      setTimeout(res, 15000) // never spin forever
    })
  const pager = favMode
    ? { page: favPage, lastPage: favLastPage, onPage: setFavPage }
    : { page, lastPage, onPage: setBrowsePage }
  const ptrSpinner = usePullRefresh(rootRef, refresh, browseView, pager)
  // Back from the reader → the same card at the same spot.
  useKeepAliveScroll(rootRef, browseView)
  // Swipe right → back to 라이브러리.
  useSwipeNav(rootRef, null, () => useStore.getState().goHome(), browseView && !sel.selecting)
  const downloadSelected = (): void => {
    const picked = shown.filter((g) => sel.selected.has(g.code))
    sel.stop()
    void (async () => {
      for (const g of picked) await download(g.code, g.title)
    })()
  }

  return (
    <div className="browse" ref={rootRef} style={{ ['--mw' as string]: `${marginWidth}px` }} onClickCapture={sel.capture}>
      {ptrSpinner}
      {sel.selecting && (
        <SelectBar
          count={sel.selected.size}
          onAll={() => sel.setAll(shown.map((g) => g.code))}
          onNone={sel.clear}
          onClose={sel.stop}
          action={
            <button className="sel-btn" title="다운로드" disabled={sel.selected.size === 0} onClick={downloadSelected}>
              <DownloadIcon />
            </button>
          }
        />
      )}
      <LibraryFab
        active={browseView && !sel.selecting}
        scrollRef={rootRef}
        onRefresh={() => void refresh()}
        onSelect={sel.start}
        pager={pager}
        onCode={(c) => void openDoujinCode(c, false)}
      />
      <FloatSearch
        scroller={rootRef}
        anchor={searchRowRef}
        value={query}
        onChange={setQuery}
        onEnter={() => runSearch()}
        placeholder="검색"
        off={sel.selecting}
      />
      <div className="browse-head">
        {/* Phone: full-width search box (Enter searches) — 언어 filter icon at its
            left end, sort icon at its right end. */}
        <div className="search-row" ref={searchRowRef}>
          <TagSearchInput
            leading={
              <Dropdown<string>
                icon={<FilterAltIcon />}
                title="언어"
                align="left"
                value={lang}
                onChange={changeLang}
                options={LANGS}
                isSel={(v) => (v === 'all' ? lang === 'all' : langSet.includes(v))}
                stayOpen
              />
            }
            trailing={
              // 즐겨찾기 view: the icon sorts the favorites (the online sorts don't apply)
              favMode ? (
                <Dropdown<FavSort> icon={<SortIcon />} title="정렬" value={favSort} onChange={setFavSort} options={FAV_SORTS} />
              ) : (
                <Dropdown<OnlineSort> icon={<SortIcon />} title="정렬" value={sort} onChange={changeSort} options={SORTS} />
              )
            }
            value={query}
            onChange={setQuery}
            onEnter={() => runSearch()}
            tokens={libTokens}
            fetchTokens={(q) => window.api.doujinSuggest(q)}
            history={searchHistory}
            onPickHistory={(q) => {
              setQuery(q)
              runSearch(q)
            }}
            favorites={[
              ...favoriteSearches,
              // Highlighted tags (favoriteTags) double as one-tap favorite searches.
              ...favoriteTags.map((t) => tagToken(t)).filter((t) => !favoriteSearches.includes(t))
            ]}
            onPickFavorite={(fav) => {
              // Append to the search box (comma-joined) so the user can compose a
              // combo from several favorites, then search when ready.
              setQuery((prev) => {
                const p = prev.trim().replace(/,\s*$/, '')
                return p ? `${p}, ${fav}` : fav
              })
            }}
            placeholder="검색"
          />
        </div>

        <div className="chips">
          <button
            className="chip layout-toggle"
            onClick={() => useStore.getState().patchSettings({ browseLayout: browseLayout === 'grid' ? 'list' : 'grid' })}
            title={browseLayout === 'grid' ? '격자형' : '목록형'}
          >
            {browseLayout === 'grid' ? <GridIcon /> : <MenuIcon />}
          </button>
          <button
            className="chip layout-toggle"
            onClick={() => {
              setReverse(!reverse)
              useStore.getState().patchSettings({ browseReverse: !reverse })
            }}
            title={reverse ? '오름차순' : '내림차순'}
          >
            <Caret up={reverse} />
          </button>
          <button
            className={`chip ${!favMode ? 'active' : ''}`}
            onClick={() => {
              setFavUnchecked([])
              setFavMode(false)
            }}
          >
            전체
          </button>
          <div className="cat-wrap">
            <span className={`chip fav-chip ${favMode ? 'active' : ''}`}>
              <span
                className="fav-label"
                onClick={() => {
                  setFavUnchecked([])
                  setFavMode(true)
                }}
                title="즐겨찾기"
              >
                <FavoriteIcon filled className="fav-ico" /> 즐겨찾기 {favGalleries.length}
              </span>
              <span className="fav-caret" onClick={() => setFavPanel((v) => !v)} title="즐겨찾기 목록">
                <Caret up={favPanel} sm />
              </span>
            </span>
            {favPanel && (
              <div className="cat-panel" onMouseLeave={() => setFavPanel(false)}>
                {[{ name: FAV_BASE, codes: [] as string[] }, ...onlineFavLists].map((l) => (
                  <label key={l.name}>
                    <input
                      type="checkbox"
                      checked={!favUnchecked.includes(l.name)}
                      onChange={() => {
                        setFavUnchecked((cur) =>
                          cur.includes(l.name) ? cur.filter((x) => x !== l.name) : [...cur, l.name]
                        )
                        setFavMode(true)
                      }}
                    />
                    ★ {l.name}
                    {l.name !== FAV_BASE && ` · ${l.codes.length}`}
                  </label>
                ))}
              </div>
            )}
          </div>
          {/* 즐겨찾기 view controls: own row on a phone, inline on a tablet. */}
          {favMode && (
            <span className="chips-extra">
              <OnlineOnlyToggle />
              <FavSortSelect<FavSort> value={favSort} onChange={setFavSort} options={FAV_SORTS} />
            </span>
          )}
        </div>
        {favMode && (
          <div className="chips chips-extra-row">
            <OnlineOnlyToggle />
            <FavSortSelect<FavSort> value={favSort} onChange={setFavSort} options={FAV_SORTS} />
          </div>
        )}
      </div>

      {searchTokens.length > 0 && (
        <div className="search-chips">
          {searchTokens.map((tok) => (
            <button
              key={tok}
              className="chip active search-tok"
              title="검색에서 제거"
              onClick={() => removeToken(tok)}
            >
              {tokenLabel(tok)} ✕
            </button>
          ))}
        </div>
      )}

      {error && !favMode && <div className="warn err">{error} — 온라인 접속/태그 경로를 확인하세요.</div>}
      {loading && !favMode && <div className="reader-loading">불러오는 중…</div>}
      {favMode && listLoading && <div className="reader-loading">목록 불러오는 중…</div>}
      {favMode && !listLoading && gallery.length === 0 && (
        <div className="empty">
          {favUnchecked.length ? '이 목록에서 불러온 작품이 없습니다.' : '즐겨찾기한 온라인 작품이 없습니다.'}
        </div>
      )}

      {/* Phone: 목록형 = wide cards (cover + text, 더보기 preview); 격자형 =
          2-column compact cards. */}
      <div className={`browse-grid ${browseLayout === 'grid' ? 'compact-grid' : ''}`}>
        {shown.map((g) => {
          const f = onlineFavs[g.code]
          const d = dlOf(g.code)
          const phase = d?.phase
          // In flight (can pause) vs user-paused (can resume) vs failed.
          const dlActive =
            phase === 'queued' || phase === 'fetching' || phase === 'downloading' || phase === 'enriching'
          const dlPaused = phase === 'stopped'
          const dlErr = phase === 'error'
          const dlPct = d?.total ? Math.round((d.done / d.total) * 100) : 0
          const have = libCodes.has(g.code) || phase === 'done'
          const thumb = (
            <OnlineThumb thumbUrl={g.thumbUrl} localWorkId={codeWorkId.get(g.code)} />
          )
          // Download progress: a thin bar along the card's top edge.
          const dlBar = (dlActive || dlPaused || have) && (
            <div className="gcard-dlbar">
              <div
                className={`gcard-dlbar-fill ${have ? 'done' : ''} ${dlPaused ? 'paused' : ''}`}
                style={{ width: have ? '100%' : `${dlPct}%` }}
              />
            </div>
          )
          const stars = (size?: number): JSX.Element => (
            <Stars rank={f?.rank ?? 0} onChange={(r) => setOnlineRank(g.code, r, favMeta(g))} size={size} />
          )
          const heart = (
            <span
              className={`seg-heart ${f?.favorite || localFavCodes.has(g.code) ? 'on' : ''}`}
              title="즐겨찾기"
              onClick={() => toggleUnifiedFav(g.code, favMeta(g))}
            >
              <FavoriteIcon filled={!!f?.favorite || localFavCodes.has(g.code)} />
            </span>
          )
          const dlBtn = (
            <span
              className={`seg-dl ${have ? 'ok' : ''} ${dlErr ? 'err' : ''} ${dlPaused ? 'paused' : ''}`}
              title={
                dlActive
                  ? `다운로드 중 ${dlPct}% — 클릭 시 일시정지`
                  : dlPaused
                    ? `일시정지됨 (${dlPct}%) — 클릭 시 이어받기`
                    : dlErr
                      ? '실패 — 클릭 시 다시 시도'
                      : have
                        ? '이미 라이브러리에 있음 (다시 받기)'
                        : '이 작품 다운로드'
              }
              onClick={() => {
                if (dlActive) stopDownload(g.code)
                else if (dlPaused || dlErr) retryDownload(g.code)
                else download(g.code, g.title)
              }}
            >
              {dlActive ? <PauseIcon /> : dlPaused ? <PlayIcon /> : have ? <CheckIcon /> : dlErr ? <SyncIcon /> : <DownloadIcon />}
            </span>
          )
          const title = <div className="gcard-title selectable">{g.title}</div>
          const tagList = (grid: boolean): JSX.Element => (
            <TagList
              tags={g.tags.filter((t) => !t.startsWith('language:'))}
              favoriteTags={favoriteTags}
              onTagClick={(t) => addToken(tagToken(t))}
              onTagContext={(t, e) => openTagMenu(e, tagToken(t), t)}
              lines={grid ? 4 : undefined}
              fluid={grid}
            />
          )
          return (
          <Fragment key={g.code}>
          <div
            className={`gcard${browseLayout === 'grid' ? ' ctile' : ''}${sel.selecting ? (sel.selected.has(g.code) ? ' sel-mode sel-on' : ' sel-mode') : ''}`}
            data-sel={g.code}
            onClickCapture={(e) => {
              if (window.getSelection()?.toString()) return e.stopPropagation()
              if (e.altKey) {
                e.preventDefault()
                e.stopPropagation()
                openGlance({ online: { code: g.code, title: g.title, artist: g.artists.join(', ') || null } })
              }
            }}
            onClick={() => openOnline({ code: g.code, title: g.title, artist: g.artists.join(', ') || null })}
            onMouseDown={(e) => {
              if (e.button === 1) e.preventDefault() // block middle-click autoscroll
            }}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault()
                openOnlineBackground({ code: g.code, title: g.title, artist: g.artists.join(', ') || null })
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              setMenu({
                x: e.clientX,
                y: e.clientY,
                g: { code: g.code, title: g.title, artist: g.artists.join(', ') || null }
              })
            }}
          >
            {sel.selecting && <SelBox on={sel.selected.has(g.code)} />}
            {dlBar}
            {browseLayout === 'grid' ? (
              // 격자형: cover, title, [code] · artist, 즐겨찾기 | 다운로드.
              <>
                <div className="ctile-thumb">{thumb}</div>
                <div className="ctile-title">{g.title}</div>
                <div className="ctile-artist">
                  {g.artists.length > 0 && (
                    <ArtistLinks
                      artist={g.artists.join(', ')}
                      onPick={(a) => runSearch(a.includes(' ') ? `artist:"${a}"` : `artist:${a}`)}
                      onMenu={(a, e) => openTagMenu(e, tagToken(`artist:${a}`), a)}
                    />
                  )}
                </div>
                <div className="ctile-meta">
                  <CopyCode code={g.code} /> · {g.pageCount}p
                </div>
                <CompactBar fav={heart} action={dlBtn} />
              </>
            ) : (
              // 목록형: thumb left, text right, rating | 더보기 | favorite · download bar.
              <>
                <div className="tile-body">
                  {thumb}
                  <div className="tile-info">
                    {title}
                    <div className="gcard-meta">
                      {g.pageCount}p · <CopyCode code={g.code} />
                      {g.language && ` · ${g.language}`}
                    </div>
                    {g.artists.length > 0 && (
                      <MoreClamp className="gcard-meta gcard-artist-line">
                        <ArtistLinks
                          artist={g.artists.join(', ')}
                          onPick={(a) => runSearch(a.includes(' ') ? `artist:"${a}"` : `artist:${a}`)}
                          onMenu={(a, e) => openTagMenu(e, tagToken(`artist:${a}`), a)}
                        />
                      </MoreClamp>
                    )}
                    <div className="gcard-tags">{tagList(true)}</div>
                  </div>
                </div>
                <TileBar
                  fav={heart}
                  rating={stars()}
                  action={dlBtn}
                  more={{ open: edOpen === g.code, onToggle: () => setEdOpen((c) => (c === g.code ? null : g.code)) }}
                />
                {edOpen === g.code && (
                  <CardMore
                    getImgs={() => getOnlineImages(g.code)}
                    editions={{ code: g.code, artist: g.artists[0] ?? null, title: g.title, language: g.language }}
                  />
                )}
              </>
            )}
          </div>
          </Fragment>
          )
        })}
      </div>

      {!favMode && total > 0 && <Pager page={page} lastPage={lastPage} onPage={setBrowsePage} />}
      {favMode && gallery.length > pageSize && (
        <Pager page={favPage} lastPage={favLastPage} onPage={setFavPage} />
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={[
            { label: '새 탭에서 열기', onClick: () => openOnline(menu.g) },
            { label: '백그라운드에서 열기', onClick: () => openOnlineBackground(menu.g) },
            // Split view = tablet only (no room on a phone).
            ...(isNarrow() ? [] : [{ label: splitOpen ? '오른쪽 뷰에서 열기' : '분할 뷰에서 열기', onClick: () => openSplitOnline(menu.g) }]),
            { label: '다운로드', onClick: () => download(menu.g.code, menu.g.title) },
            { label: '제목 복사', onClick: () => void window.api.clipboardWriteText(menu.g.title) }
          ]}
          onClose={() => setMenu(null)}
        />
      )}
      {tagMenu}
    </div>
  )
}
