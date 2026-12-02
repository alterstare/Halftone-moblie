import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { useStore, resumeDownloads } from './store'
import type { OnlineSort } from '../../shared/ipc'
import { isNarrow, isTouch, sidebarBtnMode } from './mobile'
import MobileTabBar from './components/MobileTabBar'
import { popBack, swipeSlide, useSwipeClose } from './components/libraryTools'
import Home from './components/Home'
import Reader from './components/Reader'
import SplitReader from './components/SplitReader'
import Settings from './components/Settings'
import Download from './components/Download'
import Browse from './components/Browse'
import ComicBrowse from './components/ComicBrowse'
import Manage from './components/Manage'
import LibraryList from './components/LibraryList'
import OnlineList from './components/OnlineList'
import ComicChapterList from './components/ComicChapterList'
import MenuDrawer from './components/MenuDrawer'
import ActivityBar from './components/ActivityBar'
import GlanceOverlay from './components/GlanceOverlay'
import ConfirmModal from './components/ConfirmModal'
import Tooltip from './components/Tooltip'
import EditContextMenu from './components/EditContextMenu'
import { startExitAnimations } from './exitAnimations'
import { setExcluded } from './exclude'
import { startLockGuard, markLockReady, useLock, decoyHiddenTabs } from './lock'
import LockPrompt from './components/LockPrompt'
import { dropBackground, restoreBackground, restoreSoftReload, saveBackground } from './softReload'
import { resumeSummaryJobs } from './summaryJob'
import Caret from './components/Caret'

export default function App(): JSX.Element {
  const view = useStore((s) => s.view)
  const focusMode = useStore((s) => !!s.settings.focusMode)
  // 즐겨찾기 정보 불러오기 jobs cut short last time pick up where they stopped.
  useEffect(() => {
    const t = setTimeout(() => void resumeSummaryJobs(), 3000)
    return () => clearTimeout(t)
  }, [])
  // Downloads cut off by closing / killing the app continue where they stopped.
  useEffect(() => {
    const t = setTimeout(resumeDownloads, 2000)
    return () => clearTimeout(t)
  }, [])
  const pipAsk = useStore((s) => s.pipAsk)
  // Tab bar height for the focus-mode overlay layout (reader title bar offset).
  useEffect(() => {
    const tb = document.querySelector<HTMLElement>('.mtabbar')
    if (tb) document.documentElement.style.setProperty('--mtabbar-h', `${tb.offsetHeight}px`)
  }, [])
  const libraryMode = useStore((s) => s.libraryMode)
  const needDownloadDir = useStore((s) => s.needDownloadDir)
  const setNeedDownloadDir = useStore((s) => s.setNeedDownloadDir)
  const activeTabId = useStore((s) => s.activeTabId)
  const manageMode = useStore((s) => s.manageMode)
  // Online browse position — recorded into nav history so back steps through
  // previous online pages/searches before leaving the online view.
  const browseSource = useStore((s) => s.browseSource)
  const browsePage = useStore((s) => s.browsePage)
  const setWorks = useStore((s) => s.setWorks)
  const setSettings = useStore((s) => s.setSettings)
  const restoreSession = useStore((s) => s.restoreSession)
  const theme = useStore((s) => s.settings.theme)
  // First-run: prompt to enter the doujin online address (online access is gated
  // on it). Shown once per session when the address hasn't been configured.
  const [askAddr, setAskAddr] = useState(false)

  // Apply the color theme to <html> so the CSS variable overrides take effect.
  useEffect(() => {
    const t = theme ?? 'light'
    document.documentElement.setAttribute('data-theme', t)
    // Remembered for the next start (index.html applies it before render; the
    // native side paints the WebView background with it).
    try {
      localStorage.setItem('mm-theme', t)
    } catch {
      /* private storage unavailable — falls back to light at start */
    }
    void window.api.setNativeTheme?.(t === 'dark')
  }, [theme])
  // Once the online browse view has been opened, keep it mounted (hidden) so
  // returning to it is instant and preserves its list/scroll — only an explicit
  // page change or reset refetches. Not mounted until first opened (avoids a
  // network hit on boot).
  const [browseSeen, setBrowseSeen] = useState(false)
  useEffect(() => {
    if (view === 'browse') setBrowseSeen(true)
    // Entering online without a site address set (per mode) → prompt to enter it.
    if (view === 'browse') {
      const st = useStore.getState()
      const missing =
        st.libraryMode === 'normal' ? !st.settings.comicBaseUrl : !st.settings.doujinBaseUrl
      if (missing) setAskAddr(true)
    }
  }, [view])

  // Mode switch (동인지 ⇄ 일반 만화): replay a brief focus-out/in on the content.
  // Re-adding the class (with a forced reflow) restarts the animation without
  // remounting anything, so readers / lists keep their state.
  const bodyRef = useRef<HTMLDivElement>(null)
  const firstMode = useRef(true)
  useEffect(() => {
    if (firstMode.current) {
      firstMode.current = false
      return
    }
    const el = bodyRef.current
    if (!el) return
    el.classList.remove('mode-switching')
    void el.offsetWidth
    el.classList.add('mode-switching')
  }, [libraryMode])
  // Same brief focus-out/in when opening the reader, 관리 or 작업 목록.
  const prevView = useRef(view)
  useEffect(() => {
    const was = prevView.current
    prevView.current = view
    // A swipe between 라이브러리 ⇄ 온라인: slide instead of the blur.
    const dir = swipeSlide.dir
    swipeSlide.dir = null
    if (dir && was !== view) {
      const el = bodyRef.current
      if (!el) return
      el.classList.remove('mode-switching', 'slide-from-left', 'slide-from-right')
      void el.offsetWidth
      el.classList.add(dir === 'left' ? 'slide-from-right' : 'slide-from-left')
      return
    }
    // (also when leaving the reader for any other screen)
    if (was === view || (!['reader', 'manage', 'download'].includes(view) && was !== 'reader')) return
    const el = bodyRef.current
    if (!el) return
    el.classList.remove('mode-switching')
    void el.offsetWidth
    el.classList.add('mode-switching')
  }, [view])

  // 동인지 잠금 guard (PIN prompt on every way into doujin mode).
  useEffect(() => startLockGuard(), [])
  const decoy = useLock((s) => s.decoy)

  // Popups fade out on close (see exitAnimations.ts).
  useEffect(() => startExitAnimations(), [])

  // Boot: load persisted settings, cached works, and the previous tab session.
  useEffect(() => {
    ;(async () => {
      const [settings, works, session, onlineFavs, progress, history] = await Promise.all([
        window.api.getSettings(),
        window.api.getWorks(),
        window.api.getSession(),
        window.api.getOnlineFavs(),
        window.api.getReadProgress(),
        window.api.getOnlineHistory()
      ])
      setSettings(settings)
      // The online (동인지) list opens as last left: language / sort.
      useStore.setState({
        browseSource: {
          kind: 'index',
          language: settings.browseLang === undefined ? 'korean' : settings.browseLang,
          ...(settings.browseSort ? { sort: settings.browseSort as OnlineSort } : {})
        }
      })
      setExcluded(settings.excludedImageHashes)
      setWorks(works)
      restoreSession(session)
      // F5 brings back the exact pre-reload screen; otherwise apply the start
      // screen (settings › 스타일) instead of the last tab.
      const start = settings.startScreen ?? 'last'
      if (restoreSoftReload() || restoreBackground()) {
        /* same screen as before the reload / the background kill */
      } else if (start !== 'last') {
        const [mode, where] = start.split('-') as ['doujin' | 'normal', 'home' | 'online']
        useStore.setState({ activeTabId: null, libraryMode: mode, view: where === 'online' ? 'browse' : 'home' })
      }
      markLockReady()
      useStore.getState().setOnlineFavs(onlineFavs)
      useStore.getState().setReadProgressAll(progress)
      useStore.getState().setOnlineHistory(history)
    })()
  }, [setWorks, setSettings, restoreSession])

  // Snapshot of the persistable tab session (online tabs are transient).
  const snapshot = (): { tabs: { id: string; workId: string; scrollTop: number }[]; activeTabId: string | null } => {
    const { tabs: shown, activeTabId } = useStore.getState()
    // Tabs the decoy library hid are still part of the real session.
    const tabs = [...shown, ...decoyHiddenTabs()]
    const local = tabs
      .filter((t): t is typeof t & { workId: string } => !!t.workId && !t.glance)
      .map((t) => ({ id: t.id, workId: t.workId, scrollTop: t.scrollTop }))
    return { tabs: local, activeTabId }
  }

  // Android back closes the topmost popup first: long-press menus, dialogs,
  // the + menu, the glance window, open dropdown lists / panels. Each is closed
  // the way an outside tap would close it.
  const closeTopPopup = (): boolean => {
    const overlays = [
      ...document.querySelectorAll<HTMLElement>('.ctx-overlay:not(.closing), .exit-backdrop, .modal-overlay, .glance-backdrop, .fab-scrim')
    ]
    const top = overlays[overlays.length - 1]
    if (top) {
      if (top.classList.contains('ctx-overlay')) {
        top.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
        top.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      } else if (top.classList.contains('glance-backdrop')) {
        top.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      } else if (top.classList.contains('fab-scrim')) {
        top.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      } else {
        top.click()
      }
      return true
    }
    if (document.querySelector('.dropdown-panel, .cat-panel, .grp-pop')) {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      return true
    }
    return false
  }
  // The library list (local home / online browse) last shown — where back leads.
  const lastLibView = useRef<'home' | 'browse'>('home')
  // A work opened from 관리 (열기) → closing it with back returns to 관리.
  const readerFromManage = useRef(false)
  const prevLibView = useRef(view)
  useEffect(() => {
    if (view === 'home' || view === 'browse') lastLibView.current = view
    if (view === 'reader' && prevLibView.current !== 'reader') readerFromManage.current = prevLibView.current === 'manage'
    prevLibView.current = view
  }, [view])
  // A cross-search's way back holds while its result list (or a work opened
  // from it) is on screen; any other screen or a mode switch drops it.
  const crossBack = useStore((s) => s.crossBack)
  const crossMode = useRef<{ nonce: number; mode: string } | null>(null)
  useEffect(() => {
    if (!crossBack) return
    if (crossMode.current?.nonce !== crossBack.nonce) crossMode.current = { nonce: crossBack.nonce, mode: libraryMode }
    if ((view !== crossBack.to && view !== 'reader') || crossMode.current.mode !== libraryMode)
      useStore.getState().clearCrossBack()
  }, [crossBack, view, libraryMode])
  // Exit = always save the session (open tabs) and close — no exit popup.
  const exitSaving = (): void => {
    dropBackground()
    void window.api.closeWindow('keep', snapshot())
  }

  // Android may kill the app while it's in the background (memory) → the
  // screen is saved on leaving and dropped on coming back (softReload.ts).
  useEffect(() => window.api.onAppState((active) => (active ? dropBackground() : saveBackground())), [])

  // Cloudflare auth: main pops its browser window and tells us to show a banner.
  const [cfChallenge, setCfChallenge] = useState(false)
  useEffect(() => window.api.onComicChallenge((active) => setCfChallenge(active)), [])

  // Auto-update progress → shown as a row in the activity bar.
  useEffect(() => window.api.onUpdateStatus((s) => useStore.getState().setUpdate(s)), [])

  // Record each location change into the nav history (deduped in the store), so
  // the mouse back/forward buttons can step through it browser-style.
  useEffect(() => {
    useStore.getState().recordNav()
  }, [view, activeTabId, libraryMode, manageMode, browseSource, browsePage])

  // Android back button (see the rules below). Debounced so a double-fired
  // event counts once.
  useEffect(() => {
    const lastAt = { back: 0 }
    const back = (): void => {
      const now = Date.now()
      if (now - lastAt.back < 250) return
      lastAt.back = now
      const st = useStore.getState()
      // Android back: close the ☰ drawer / tab grid first.
      if (st.menuOpen) {
        st.setMenuOpen(false)
        return
      }
      if (st.tabSwitcherOpen) {
        st.setTabSwitcherOpen(false)
        return
      }
      if (closeTopPopup()) return // a popup / menu / dropdown open → just close it
      if (popBack()) return // e.g. end 작품 선택, leave online 즐겨찾기
      // Back always leads to the full library list of the current mode (the
      // local or online one last shown), and from there exits the app.
      const toLibrary = (): void => (lastLibView.current === 'browse' ? st.goBrowse() : st.goHome())
      if (st.tabSwitcherOpen) {
        st.setTabSwitcherOpen(false)
        toLibrary()
        return
      }
      if (st.view === 'reader') {
        // Open list drawer → close it first.
        if (isNarrow() && !st.listCollapsed && st.settings.readerSidebar !== false) {
          st.toggleListCollapsed()
          return
        }
        // A work / gallery opened from the sidebar → the one it replaced in this tab.
        const tab = st.tabs.find((t) => t.id === st.activeTabId)
        if (tab && tab.back && tab.back.length) {
          st.navBack()
          return
        }
        if (tab && st.popOnlineBack(tab.id)) return
        // Otherwise close the tab and go to the library list (or back to 관리).
        if (readerFromManage.current) st.goManage(st.manageMode)
        else toLibrary()
        if (tab) useStore.setState((s) => ({ tabs: s.tabs.filter((t) => t.id !== tab.id), activeTabId: null }))
        return
      }
      // Came here by a cross-search (local ⇄ online) → back to where it started.
      if ((st.view === 'home' || st.view === 'browse') && st.crossBack?.to === st.view && st.crossGoBack()) return
      if (st.view === 'home') {
        // 즐겨찾기 / 목록 / artist / tag filter or a search → the full list first.
        if (st.filter.kind !== 'all' || st.search) {
          st.setSearch('')
          st.setFilter({ kind: 'all' })
          return
        }
        exitSaving()
        return
      }
      if (st.view === 'browse') {
        exitSaving()
        return
      }
      // 설정 · 기록 · 작업 목록 · 관리 · anything else → the library list.
      toLibrary()
    }
    const offB = window.api.onNavBack(back)
    return () => offB()
  }, [])

  // Feed every download-progress event into the store so the download manager
  // list stays live regardless of which view is open.
  useEffect(
    () => window.api.onDoujinProgress((p) => useStore.getState().pushDownloadProgress(p)),
    []
  )

  return (
    <div className={`app ${focusMode && view === 'reader' ? 'focus-reader' : ''}`}>
      <MobileTabBar />
      <MenuDrawer />
      <div className="body" ref={bodyRef}>
        {view === 'settings' ? (
          <Settings />
        ) : view === 'download' ? (
          <Download />
        ) : view === 'browse' ? null : view === 'manage' ? (
          <Manage />
        ) : view === 'reader' ? (
          <ReaderSplit />
        ) : (
          <Home />
        )}
        {/* Kept-alive online browse (hidden when another view is active). */}
        {browseSeen && (
          <div
            className="browse-keepalive"
            style={{ display: view === 'browse' ? 'block' : 'none' }}
          >
            {libraryMode === 'normal' ? <ComicBrowse /> : decoy ? <div className="empty">온라인 목록이 없습니다.</div> : <Browse />}
          </div>
        )}
      </div>
      <ActivityBar />
      <Tooltip />
      <EditContextMenu />
      <GlanceOverlay />
      <LockPrompt />
      {cfChallenge && (
        <div className="cf-banner">
          🔒 사이트 인증이 필요합니다. 방금 뜬 창에서 “사람인지 확인”을 완료해 주세요. 완료되면 자동으로 진행됩니다.
        </div>
      )}
      {askAddr && (
        <ConfirmModal
          icon="🌐"
          title={libraryMode === 'normal' ? '만화 사이트 온라인 주소를 입력하세요' : '동인지 온라인 주소를 입력하세요'}
          desc={
            libraryMode === 'normal'
              ? '온라인 둘러보기·검색·다운로드를 사용하려면 설정 → 네트워크에서 만화 사이트 온라인 주소를 입력해야 합니다. 지금 설정을 열까요?'
              : '온라인 둘러보기·검색·다운로드를 사용하려면 설정 → 네트워크에서 동인지 온라인 주소를 입력해야 합니다. 지금 설정을 열까요?'
          }
          confirmLabel="설정 열기"
          cancelLabel="나중에"
          onConfirm={() => {
            setAskAddr(false)
            useStore.getState().goSettings()
          }}
          onCancel={() => setAskAddr(false)}
        />
      )}
      {needDownloadDir && (
        <ConfirmModal
          icon="📁"
          title="저장 폴더가 없습니다"
          desc={
            libraryMode === 'normal'
              ? '다운로드를 저장하려면 설정 → 일반 만화에서 다운로드 폴더(또는 라이브러리 폴더)를 먼저 지정하세요.'
              : '다운로드를 저장하려면 설정 → 폴더에서 다운로드 폴더(또는 라이브러리 폴더)를 먼저 지정하세요.'
          }
          confirmLabel="설정 열기"
          cancelLabel="나중에"
          onConfirm={() => {
            setNeedDownloadDir(false)
            useStore.getState().goSettings()
          }}
          onCancel={() => setNeedDownloadDir(false)}
        />
      )}
      {pipAsk && (
        <ConfirmModal
          compact
          title="일반 만화 다운로드를 PIP로 계속할까요?"
          desc="일반 만화는 앱 화면이 보일 때만 받아집니다. 다운로드 중 홈 버튼으로 나가면 작은 PIP 창으로 띄워 계속 받습니다. 설정 › 네트워크에서 바꿀 수 있습니다."
          confirmLabel="사용"
          cancelLabel="사용 안 함"
          onConfirm={() => {
            useStore.setState({ pipAsk: false })
            useStore.getState().patchSettings({ comicDownloadPip: true })
          }}
          onCancel={() => {
            useStore.setState({ pipAsk: false })
            useStore.getState().patchSettings({ comicDownloadPip: false })
          }}
        />
      )}
    </div>
  )
}

// Reader with an always-visible, resizable list pane on the left (noa6 layout).
function ReaderSplit(): JSX.Element {
  const listWidth = useStore((s) => s.listWidth)
  const normalListWidth = useStore((s) => s.normalListWidth)
  const listCollapsed = useStore((s) => s.listCollapsed)
  const toggleListCollapsed = useStore((s) => s.toggleListCollapsed)
  const activeTab = useStore((s) => s.tabs.find((t) => t.id === s.activeTabId))
  const activeOnline = !!activeTab?.online
  const activeComic = activeTab?.online?.kind === 'comic'
  const activeNormal = activeTab?.mode === 'normal'
  const paneRef = useRef<HTMLDivElement>(null)
  // Drag left on the open list (phone drawer / tablet docked pane) closes it.
  useSwipeClose(paneRef, () => !useStore.getState().listCollapsed && useStore.getState().toggleListCollapsed(), isTouch(), {
    follow: () => [splitRef.current?.querySelector<HTMLElement>(':scope > .divider') ?? null],
    fade: () => splitRef.current?.querySelector<HTMLElement>(':scope > .list-scrim') ?? null
  })
  // General-manga list keeps its own (narrower) width.
  // Tablet (docked list beside the pages): ~78% of the drawer width.
  const paneWidth = Math.round((activeNormal ? normalListWidth : listWidth) * (isTouch() && !isNarrow() ? 0.78 : 1))
  // Phone: the drawer can be turned off entirely (설정 · 뷰어 스타일).
  const sidebarOn = useStore((s) => s.settings.readerSidebar !== false)
  const sidebarToggleMode = useStore((s) => sidebarBtnMode(s.settings))
  // The edge toggle: long-press, then drag it up / down; the spot is saved.
  const toggleTop = useStore((s) => s.settings.listToggleTop ?? 60)
  const [dragTop, setDragTop] = useState<number | null>(null)
  const splitRef = useRef<HTMLDivElement>(null)
  const tDrag = useRef<{ timer: number; y0: number; top0: number; active: boolean; moved: boolean } | null>(null)
  const clampTop = (y: number): number => {
    const h = splitRef.current?.clientHeight ?? 600
    return Math.max(0, Math.min(h - 64, Math.round(y)))
  }
  const onTogglePointerDown = (e: React.PointerEvent): void => {
    const el = e.currentTarget as HTMLElement
    const id = e.pointerId
    const st = { timer: 0, y0: e.clientY, top0: toggleTop, active: false, moved: false }
    st.timer = window.setTimeout(() => {
      st.active = true
      el.setPointerCapture?.(id)
      setDragTop(st.top0)
      navigator.vibrate?.(15)
    }, 350)
    tDrag.current = st
  }
  const onTogglePointerMove = (e: React.PointerEvent): void => {
    const st = tDrag.current
    if (!st) return
    const dy = e.clientY - st.y0
    if (!st.active) {
      if (Math.abs(dy) > 8) {
        window.clearTimeout(st.timer) // a plain swipe, not a long-press drag
        tDrag.current = null
      }
      return
    }
    st.moved = true
    setDragTop(clampTop(st.top0 + dy))
  }
  const onTogglePointerUp = (): void => {
    const st = tDrag.current
    tDrag.current = null
    if (!st) return
    window.clearTimeout(st.timer)
    if (st.active) {
      if (dragTop !== null) useStore.getState().patchSettings({ listToggleTop: dragTop })
      setDragTop(null)
      suppressToggleClick.current = Date.now()
    }
  }
  const suppressToggleClick = useRef(0)

  // Phone: the list is an overlay drawer over the reader — close it whenever a
  // work is opened (from the list or elsewhere) so the page is visible.
  const openedKey = activeTab ? `${activeTab.id}|${activeTab.workId ?? ''}|${activeTab.online?.code ?? ''}` : ''
  useEffect(() => {
    if (isNarrow() && !useStore.getState().listCollapsed) useStore.getState().toggleListCollapsed()
  }, [openedKey])


  return (
    <div className={`reader-split ${sidebarOn ? '' : 'no-sidebar'} ${sidebarToggleMode === 'bar' && isTouch() ? 'toggle-bar' : ''}`} ref={splitRef}>
      {/* Kept mounted so the collapse/expand width animation can play (mirrors the
          tab open/close animation); collapsed drives width → 0 via CSS. */}
      <div
        className={`list-pane ${listCollapsed ? 'collapsed' : ''}`}
        ref={paneRef}
        style={{ width: listCollapsed ? 0 : paneWidth }}
      >
        {activeComic ? <ComicChapterList /> : activeOnline ? <OnlineList /> : <LibraryList />}
      </div>
      {/* Phone drawer open: touching the reader (tap / swipe) closes it. */}
      {isNarrow() && (
        <div
          className={`list-scrim ${listCollapsed ? '' : 'open'}`}
          onTouchStart={() => !useStore.getState().listCollapsed && toggleListCollapsed()}
          onMouseDown={() => !useStore.getState().listCollapsed && toggleListCollapsed()}
        />
      )}
      <div
        className={`divider ${listCollapsed ? 'collapsed' : ''}`}
        style={{
          ['--pane-w' as string]: `${listCollapsed ? 0 : paneWidth}px`,
          ['--toggle-top' as string]: `${dragTop ?? toggleTop}px`
        }}
      >
        <button
          className={`list-toggle ${dragTop !== null ? 'dragging' : ''}`}
          onPointerDown={onTogglePointerDown}
          onPointerMove={onTogglePointerMove}
          onPointerUp={onTogglePointerUp}
          onPointerCancel={onTogglePointerUp}
          onContextMenu={(e) => e.preventDefault()}
          onClick={() => Date.now() - suppressToggleClick.current > 400 && toggleListCollapsed()}
          title={listCollapsed ? '목록 펼치기' : '목록 접기'}
        >
          <Caret side open={false} className={`list-toggle-arrow ${listCollapsed ? '' : 'back'}`} />
        </button>
      </div>
      <div className="reader-pane">
        {!activeTab ? (
          <div className="reader empty">탭이 없습니다.</div>
        ) : activeTab.split ? (
          <SplitReader tab={activeTab} />
        ) : (
          // Key by tab so each tab keeps its own zoom/mode; prev/next reuse the
          // same tab id (same instance) so the view carries over.
          <Reader key={activeTab.id} tabId={activeTab.id} side="left" />
        )}
      </div>
    </div>
  )
}
