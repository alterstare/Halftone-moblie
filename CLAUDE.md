# MangaManagerMobile — handoff for a new session

Read this first. It is written for a Claude session that has NOT seen the
desktop project's history (memory is per working folder, so nothing carries
over automatically).

## 1. What this is

**Goal:** a mobile version of **MangaManager**, the user's desktop manga
library manager. The desktop app is the reference implementation:

- Desktop source: `C:\Users\noth2\Desktop\code\manga-viewer-2`
  (GitHub `alterstare/Manga_Manager`, latest release **v0.5.4**).
- Its architecture/conventions doc: `manga-viewer-2\DEV_NOTES.md` — up to date
  as of 2026-10-02. Read it before porting anything.

**App name (2026-10-06): Halftone** (launcher label / strings.xml / capacitor appName; package id and the `Download/MangaManager` folder unchanged).

**Decided (2026-10-02):** Android only (sideload APK, no store), Capacitor,
translation removed, main purpose = online reading + downloads (doujin + comic).
Repo: **`alterstare/Halftone-moblie`** (git `origin`; the old `Manga_Manager-moblie-` is remote `old-mangamanager`); code was rebuilt from desktop
v0.4.1, then (2026-10-05) brought to **desktop v0.5.4 parity**: renderer +
shared replaced with v0.5.4 (translation removed again — translate/ocr/
inpaint/export, TransEditor/TransWork/WorkTransEditor/CharacterMemo,
TranslateSection, transProjects/transMemos settings), backend got the 0.5.x
main changes (ratings files, editions finder, group rename, read progress,
random/excluded browse, comic status/stall/ad-filter), app version 0.5.4.
Electron is gone. When the desktop moves on, diff `vA..vB` in manga-viewer-2
and port the same way (renderer copied, main changes hand-ported to src/backend).

## 2. Architecture (this folder)

- `src/renderer/` — the desktop React UI, nearly unchanged. Talks only to
  `window.api` (type `Api` in `src/shared/ipc.ts`). Phone tweaks:
  `mobile.ts` (isTouch/isNarrow — narrow = < 600px), `mobile.css`, reader list
  pane = overlay drawer, tooltips off on touch. Desktop leftovers are removed
  (hover preview, mouse side buttons / Alt+←→ / forward nav, global keyboard
  shortcuts + 설정 › 단축키, window-close signal, divider mouse resize, the
  desktop TabBar / WorkCard / ExitModal); `shared/shortcuts.ts` keeps only the
  reader's page keys (Bluetooth keyboards / page turners). Android back
  (App.tsx `back`): ☰ menu → topmost popup (`closeTopPopup`: long-press menu,
  dialogs, + menu, glance, open dropdown lists) → `useBackHandler` stack
  (selection; online 즐겨찾기 panel / view, search, genre/day/platform filters)
  → tab grid, 설정 · 기록 · 작업 목록 · 관리 → the full library list last shown
  (`lastLibView`: local home or online browse, current mode); reader: open list
  drawer closes first, a work / gallery picked from the sidebar rewinds to the
  one it replaced (`tab.back` / `tab.onlineBack`; chapter prev/next, sidebar
  chapter picks and continuous reading pass `noBack`), else the tab closes → library list; home
  with a filter / search → cleared; full home / browse → save session + exit,
  no exit popup (`exitSaving`).
  Library cards are phone-specific (diverge from desktop — re-apply when
  porting a newer desktop renderer). 목록형 (list) = the wide tile: cover left
  (134×190 — 1.2× since 2026-10-15, side spaces 2.5px / 3px; vertically centered) / text right (full title, artist 1 line +
  `MoreClamp`, tags ≤5 rows `TagList lines fluid`), bar = stars | 더보기 |
  즐겨찾기·다운로드(그룹) (`TileBar more`), 더보기 opens `CardMore` under the
  card (다른 언어 작품 찾기 button → `EditionsPanel`, 3×3 page preview paged by
  swipe; on a phone `EditionsPanel` shows each hit as cover (tap = read) +
  `CompactBar` 즐겨찾기 | 다운로드 only). 격자형 (grid) = 2-column compact `.ctile` (cover 3:4, title 2 lines,
  [code] · artist, `CompactBar` 즐겨찾기 | 다운로드(그룹), no rating) in
  `.compact-grid`. Same components, `compact` prop: WorkGridCard,
  SeriesGridCard, OnlineFavCard (layout), Browse inline. (SeriesCard only
  provides `ChapterRow`.) Folder / 메타 채우기 / 삭제 live in the
  long-press menu (useWorkCard / useSeriesCard). ComicBrowse has no layout
  toggle (wide tiles, no 더보기); its 인증창 / 주소 / 비상용 fold out (as a row
  above the filter row) from a + at the right end of the chips row (× while
  open, like Home's 분류 +); filters fold into centered short buttons
  (만화: 장르; 웹툰: 분류 · 요일 · 장르 · 플랫폼 — `cat` (all / bl / adult, none =
  the site default 일반) / `day` / `plat` URL params, platform
  list scraped from the page's 플랫폼 row, genre chips from the 장르 row).
  Genres are multi-select (comma-joined `source.genre`; 만화 `g=a,b`, webtoon
  `tag=<id>,<id>` with ids learned from in-page clicks → `webtoonTags`); day /
  platform stay single. Chosen filters show as removable `.search-chips` under
  the dropdowns. (Genre/platform tags on download: postponed — `comicSeriesMeta`
  scrapes them but nothing uses it yet.) `ConfirmModal` portals to body (`compact` =
  text-only dialog).
  Thumbnails (phone): every cover box uses `--thumb-ratio` (338/480, a typical
  cover, gallery 4224126) and the image fills the box WIDTH (taller → cropped
  top/bottom, wider → letterboxed top/bottom) — end of mobile.css.
  Settings rows with several buttons use `SettingRow stack`.
  관리 (phone): no ← 홈, tabs = `.chips` divider row, actions / card actions =
  `flat-group` text buttons, groups split by lines, cards 2 per row; a card tap = select / deselect (열기 · 폴더 · 삭제 are
  its buttons), back from a work opened there returns to 관리. 작업 목록
  (Download.tsx) = the list only (manual 동인지 다운로드 pane removed), head
  icon buttons 전체 정지 · 전체 시작 · 완료 지우기, rows split by lines, row icons = ActivityBar `KIND_ICON`.
  Chips-row dividers: each button has equal room on both sides (round
  toggles 4px to a divider, text chips 8px). Home's 분류 popup is portaled to
  body (inside the list its touches hit pull-to-refresh). Online Browse /
  ComicBrowse (kept alive, display:none) restore their top card on return
  (`useKeepAliveScroll`).
  Tab bar = `MobileTabBar.tsx`: ☰ · 라이브러리 · 온라인 (pressed again while on that list = reset: `scrollHomeTop` → Home clears search / filter / 분류 (`resetCategoryFilters`), sort kept; `scrollBrowseTop` → Browse clears search + back stack (language / sort kept), ComicBrowse clears search + genre / 분류 / 요일 / 플랫폼 (type / sort kept); page 1, top), a one-tab-at-a-time swipe strip
  (scroll-snap, swiping never switches tabs), Chrome-style tab-count button →
  2-column tab grid (`tabSwitcherOpen`). Mode switch / 작업 목록 / 설정 are in
  the ☰ menu only. 기록 (menu, view `history`) = Home in history mode: local
  works by `lastViewedAt` + online works from `onlineHistory` (backend
  `history.json`, recorded in store.openOnline/openComic), newest first.
  Reader (phone): title/bottom bars overlay the pages (`.overlay-bars`), hide
  on a drag / tap-flip, a tap toggles them in the center (paged: middle third × middle 40%; scroll: anywhere with 넘김 OFF, the middle third band with 하단 넘김 — bottom third scrolls, top third idle); bars also come back on a drag starting in the top / bottom 32px of the pages moving inward (`edgeSwipe`), on the last page (paged/spread), and on reaching the bottom in scroll mode (a drag there doesn't re-hide them); no artist in the title bar
  (online = globe icon; local works get a favorite heart instead of 폴더 열기; the heart = that work / chapter); bottom bar = slider + ⋮, which (or a swipe up) expands
  mode · fit · 넘김 (paged: `pagedFlipSide`, scroll: `scrollTapFlip` 하단/OFF).
  Scroll-mode fits: 폭 맞춤 → 여백 맞춤 (`fit: 'margin'`, page width = pane ×
  (1 − 2·`settings.scrollMargin`), global; fit button steps 10% → 25%
  (`MARGIN_STEPS`) then 길이 맞춤; label "여백 N%") → 길이 맞춤. In 여백 맞춤 a
  pinch ending with the page no wider than the pane becomes the new margin
  (0–40%, `pendingMargin` + layout effect on `margin` swap the visual zoom for
  the relayout, anchor kept); wider = normal visual zoom.
  Pinch zoom = visual only (`vz` ref in Reader): `.zoom-layer` (scroll: the page
  column; paged/spread: a wrapper) is CSS-scaled from 0,0, anchored at the
  content point mid-pane (= page center at fit), NOT under the fingers; moving
  both fingers drags that anchor (2026-10-25). Below fit rubber-bands then
  springs back to 1. While fingers are down only the transform changes
  (`vzSet(..., live)`) — scroll writes during a real pinch were dropped on
  devices (page slid right / zoom grew from the top-left); scroll mode turns
  the translate into scroll on release, then pans with the pane's scroll;
  paged/spread use translate only (`vzPut`, page kept covering the pane,
  one-finger drag = `pan`, pane overflow hidden while zoomed). Layer offset
  (padding / centering) comes from rects (`layerBase` / `vzPoint`). Layout `zoom` (fit button / Ctrl+wheel) is separate; scroll-mode page
  math divides scrollTop by `vz.s`. Double tap (taps wait 260ms for a second
  one) toggles fit ⇄ fill (`toggleZoomAt`, same vz) around the page center
  (scroll: its horizontal center at mid-screen). Page slider = custom
  track (`.page-slider-wrap`): online pages already decoded (ratioRef) show as
  light-purple bands (`--page-loaded`), progress purple, native range = thumb.
  Reader list drawer: toggle rides the drawer edge (`--pane-w`), `.list-scrim`
  closes it on any touch outside; sidebar search has no 🔍 button, sort icon
  dropdown inside (library + online lists); sidebar cards (`.lib-tile`) = grid
  tile build (centered cover + `TileBar`). Search boxes are pill-shaped
  (concentric with the round icon buttons). Page zoom is off (viewport
  user-scalable=no, `touch-action: pan-x pan-y`, WebView setSupportZoom(false)).
  Long-press menus (`ContextMenu`) on touch = centered popup over a dimmed
  backdrop; an outside touch closes it on touch END with a fade (the backdrop
  must outlive the tap's click, or the click hits what's underneath).
  Reader: swipe flips in paged/spread (direction from `pagedFlipSide`), title
  long-press = 제목 / 작품 번호 복사, page long-press = 이미지 저장
  (`saveImageToDownloads` → MMPlugin, MediaStore Downloads). TileBar empty
  space falls through to the card's click.
  Library screens (Home incl. 기록, Browse, ComicBrowse) use
  `components/libraryTools.tsx`: `usePullRefresh` (children slide by --ptr,
  spinner above the search box; Home = page 1 + list reload (no scan), online = page
  1 + reloadKey fetch), `LibraryFab` (portaled round +, hides on scroll down,
  drop-up 새로고침 / 작품 선택 / 페이지 이동 / 작품 번호로 검색 (doujin Home + Browse, `onCode` → `openDoujinCode`: Home opens the library copy if one has that code, else the online reader; unknown code → toast) — `pager` prop, a number dialog that jumps the screen's list page; 일반 만화 online has no total, so any number, overshoot lands on the last), `useSelection` + `SelectBar` (fixed to the bottom edge, portaled; 전체
  선택 · 해제 | 삭제(local) / 다운로드(online, sequential) | ×) — cards carry
  `data-sel` + checkbox via `useSel`/`SelBox`; Android back ends selection
  (`popBack`).
  Pull paging (`usePullRefresh(ref, refresh, on, pager)`): pull down at the top
  = 새로고침 on page 1, previous page (↑) after; pull up past the bottom = next
  page (↓, icon fixed to the list's bottom edge). 작품 통합 (`merge.ts`):
  SelectBar Merge icon (Home) → a manual collection (`settings.manualCollections`,
  folders untouched, scanner folds them into one Work with `sources`); long-press
  → 통합 해제. Both run as an activity-bar job (`작품 통합 · <title>`) via
  `window.api.setCollections(collections, dirs)`: saves the setting and rebuilds
  only the works of those folders (`scanner.scanDirs`; full scan only when
  artist-folder auto collections cover them); the name dialog's 진행 closes the
  selection at once with a "작품 통합을 시작했습니다" toast. A merged work carries
  `codes` (its sources' gallery codes; `workCodes(w)` in shared/types) — code
  lookups (`useLibraryCodes`, online-only favorites / 기록, favorite ↔ local,
  dead-favorite cleanup) use it, so merged galleries count as downloaded.
  Re-merging merged works (verified 2026-10-14): their folders join the new
  entry and the old entries are dropped (one entry, all sources, codes
  united); 통합 해제 then gives back the single works, not the earlier groups. deleteWork on a collection removes only its `sources` (its `path`
  is their parent). `toast.ts` showToast = small bottom pill ("코드 복사 완료").
  Folder names are capped by `backend/lib/nameFit.ts` (80 chars / 180 UTF-8
  bytes; doujin names shorten the title first, never the code) — ext4 255-byte
  limit + Windows MAX_PATH when copied to a PC / NAS. 분할 뷰 menu items are
  tablet-only (`isNarrow()`).
  Swipe left on 라이브러리 → 온라인, right on 온라인 → 라이브러리 (`useSwipeNav`).
  The new screen slides in from that side (`swipeSlide` → `.slide-from-*`).
  The open ☰ menu / reader list drawer follows a leftward drag (`useSwipeClose`:
  drawer + its toggle move, backdrop fades); past 1/3 of its width or a flick
  closes it, otherwise it springs back.
  격자형 cards: cover in a 6px `--bg-1` frame (card background), fixed text rows
  (title 2 lines, artist 1, meta 1 — rendered even when empty) → equal heights.
  Toolbar extras (즐겨찾기 view toggle + sort, home artist/tag filter chips) are
  rendered twice: `.chips-extra` inline (tablet; the row may wrap) and a
  `.chips-extra-row` under the toolbar (phone). Theme: `localStorage['mm-theme']`
  is applied by index.html before render and `MM.setTheme` stores it natively
  (MainActivity paints the WebView background) — no light flash at start.
  Every work in the reader (phone storage, NAS, online — online since
  2026-11-02: its <img>-per-page flood got 503'd by the doujin CDN, 100+ page
  galleries stayed black for seconds): pages load
  nearest-first around the current page (2 ahead : 1 behind), 6 at a time (NAS
  / online 4) (`nasPump`, `pumpKey` = work / online code + reloadNonce, re-aimed on page moves, keyed by url, kept decoded for the
  whole time the work is open); scroll mode gives a page its <img> only once
  loaded — all <img>s at once made the browser load from page 1 in order, so
  the page on screen waited behind every earlier page — and mounts every page
  (no ±30 window); the slider shows loaded pages as bands.
  Reader page <img>s use decoding="sync" (PageImage): the WebView drops the
  decoded pixels of pages far off screen, and with "async" a page scrolled
  back into view was painted black until decoded again.
  Reader scroll mode keeps the whole work mounted (online: ≤ 400 pages, else a
  ±30 window in steps of 10; `scrollWin` / memoized `scrollPages`, PageSlot
  holds the estimated height until its image loads) — slider drags never wait
  for reloads. Pull past the ends shows a
  round arrow button whose ring fills purple (`.edge-pull`, --p 0..1).
  Toolbar rows (home / online `.chips`, filter buttons, reader ⋮ row) never
  wrap: fixed controls keep size + place (분류 / site-tools + pinned right), only the
  즐겨찾기 chip ellipsizes, and below 400px the rows step down in zoom (to 0.9×
  at ≤340px). Online list grid columns are `minmax(min(320px, 100%), 1fr)`.
  Tablet (≥ 600px, end of mobile.css): list tiles = one full-width column,
  grid cards keep 189px and auto-fill (leftover = side margins), several tabs
  side by side (`--tab-w` from MobileTabBar: 150–260px, shrinking Chrome-style
  with more tabs down to 2/3, animated, then the strip scrolls), reader list
  docked beside the pages at 78% of the drawer width (no scrim / outside-tap
  close; drag-left still closes it; list button defaults to the floating
  toggle — `sidebarBtnMode`: `settings.sidebarBtn` else phone 'bar' / tablet
  'float'). Phone (< 600px) unchanged.
  Focus mode in the reader (`.app.focus-reader`): the tab bar is position:
  fixed over the top (slides up when hidden) so the reader never resizes;
  the title bar sits at `--mtabbar-h`, scroll mode pads the top by it.
  Library side padding 12px; phone hides scrollbars (the desktop 12px custom
  scrollbar took layout room → uneven margins); reader pages 4px each side.
  Online download progress = thin bar on the card's top edge (`.gcard > .gcard-dlbar`).
  Reader taps: single tap fires after 130ms (a finger-down in that window
  waits for a double tap); no ‹ › page hints. Sidebar toggle: long-press +
  drag moves it, saved as `settings.listToggleTop` (px from the reader top,
  default 60); `settings.readerSidebar` off hides drawer + toggle.
  `settings.sidebarBtn` (`sidebarBtnMode`; unset = phone 'bar' / tablet
  'float'): 'bar' = ☰ at the left of the reader bottom bar opens the list,
  floating edge toggle hidden (`.reader-split.toggle-bar`); 'float' = the
  draggable edge toggle. `settings.focusMode`: hiding the reader
  bars also folds the tab bar away (`body.focus-hide-tabs`, margin-top =
  -measured height). Both switch from the ⋮ row (left end: 버튼/플로팅, right
  end: 포커스) and 설정 › 뷰어 스타일. Sidebar chapter rows: title (ellipsis) +
  heart/group on line 1, rating bottom-right (online `.chapter-sub`, local end
  of the tags row); rows are `flex-shrink: 0` (overflow:hidden otherwise let
  the column squeeze them). Scroll-mode
  slider follows scroll fractionally (`syncSliderRef`, DOM writes, re-applied
  in a layout effect after each render). Both it and the page number read the
  position through `scrollProbe` (Reader.tsx): the probe point slides from the
  viewport top (slider) / top third (page) to its bottom over the last
  screenful, so the end of the scroll = the last page even when that page is
  shorter than the screen.
  Reader chapter navigation (`chNav`: online comic siblings or local series):
  bottom bar = slider · page · ⋮, then a centered row ‹ 현재 화 (n / total) ›;
  ⋮ opens mode / fit / 넘김. Scroll mode, touch: pulling 130px past the
  bottom / top (`trackEdgePull`, round `.edge-pull` button) → next / previous chapter
  (`continueRef`; going back sets `startAtBottom` → lands on the last page);
  paged past the ends does the same.
  Online comic sidebar head = the local one: full-width 시리즈 · N화 label with
  the series heart at the right end (`toggleNormalUnifiedFav`), no ← 홈.
  Favorite / 기록 cards (`OnlineFavCard`) open a comic series by fetching its
  chapters → last-read (or first) chapter with `seriesUrl` attached.
  Chapter lists (online comic sidebar `ComicChapterList`, local `ChapterRow`):
  every chapter opened before (`readProgress`) gets `.read` = light purple
  tint; the last read keeps `.last-read` (purple outline); open = `.active`.
  Opening / leaving the reader, opening 관리 / 작업 목록 replays the mode-switch blur (App.tsx,
  `.mode-switching`).
  Tab strip: new tabs animate in (held 'pre-enter' two frames so the reader's
  mount frame doesn't eat it); tab grid has open/close animations.
  Popups: no frame, no top icon (`.exit-modal .exit-icon` hidden), left text,
  flat text action buttons bottom-right (primary purple / danger red); dialog
  buttons in `.dl-modal` / `.grp-pop` are flat too (mobile.css end).
  `pressGuard.ts`: a press on a control inside a card (tag, +N, star, button)
  marks the card `no-press` so only the control shows press feedback.
  Every CSS `:hover` rule is moved into `@media (hover: hover)` at build time
  (PostCSS plugin in vite.config.ts) — no stuck hover tint after a tap.
- `src/backend/` — the desktop main process ported to run IN the WebView and
  implement `window.api` (`index.ts` installBackend, `api/*.ts` = old
  `ipc/*.ts`, `lib/*.ts` = old `lib/*.ts`). Node APIs are shimmed:
  `node/fs.ts`, `node/path.ts`, `node/bytes.ts` → native plugin (files > 1MB
  cross the bridge in 512KB pieces: fsRead offset/length, fsWrite part=new/
  append + commit renames `<path>.part` over — one 5MB string OOM-crashed the
  Java side with 7000 favorite summaries). Events
  (`sendToRenderer`) are an in-process bus (`context.ts`).
- `android/app/src/main/java/com/noth2/mangamanager/` — native side:
  - `MMPlugin.java` (`MM`): fs, httpGet/httpDownload, DoH, pickers (SAF
    folder → real path, file open/save), storage permission (MANAGE_EXTERNAL_STORAGE),
    comic WebView control, toast/exit.
  - `Net.java`: OkHttp. kind `doujin` = DoH (1.1.1.1 by IP) + UA/Referer;
    `comic` = WebView cookies + UA + site Referer; disk image cache (budget = `settings.imageCacheGB`, default 0.5 GB, set via
    `setImageCache` from applyNetwork; LRU by mtime, touched on hit, trimmed
    to 90% in the background every ~16MB written; 0 = no cache). 설정 › 관리 ›
    이미지 캐시 shows usage + 캐시 비우기.
  - `MMWebViewClient.java`: serves `https://localhost/_mm/{img|web|comic}/<b64url>`
    (local file / doujin image / comic image) — replaces desktop `mangaimg://`.
  - NAS (WebDAV / SMB): a NAS folder is the path `/nas/<connId>/<rel>`; every
    fs method (and `httpDownload` / `imageToFile` / the `/_mm/img/` server)
    goes through `Vfs.java`, which sends those to `WebDavFs` (OkHttp,
    PROPFIND/GET/PUT/MKCOL/DELETE/MOVE, Basic auth, optional trust-all TLS) or
    `SmbFs` (smbj). Connections + passwords live in `NasStore`
    (EncryptedSharedPreferences; excluded from device backup — res/xml
    backup_rules / data_extraction_rules — because a reinstall restored the
    file without its keystore key and the init exception failed the whole MM
    plugin: '"MM" plugin is not implemented on android', 2026-10-25; init now
    drops an undecryptable file); JS sees them without passwords
    (`nasList/nasTest/nasSave/nasRemove`, `listDirs`). Remote reads are cached
    in the 400MB image cache (`Net.cachedNas`); downloads to a NAS go to a
    local temp file, then upload. Settings: 폴더 · NAS 연결 list; "+ 폴더 추가"
    asks 이 기기 / NAS · <name> / + NAS 연결 (`NasDialogs.tsx`, `nas.ts`
    displayPath). App allows cleartext http (LAN NAS). Each NAS connection can
    have its own favorites folder (`settings.nasFavoritesDirs[connId]`, 설정 ›
    태그·검색 under 즐겨찾기 폴더, picked by browsing that NAS): hearting a work on
    that NAS moves it there; `favoritesDirFor(path)` picks the folder (NAS work
    without one → not moved; never across phone ⇄ NAS), `allFavoritesDirs` =
    scan roots / "inside favorites" checks. `ensureStorage(paths)`
    skips the storage permission when all paths are NAS.
  - `Tunnel.java`: SNI-bypass local CONNECT proxy (desktop green-tunnel
    equivalent: DoH + ClientHello split into 40-byte TLS records). On when
    `settings.bypassTunnel`; comic OkHttp client + every WebView (ProxyController)
    go through it.
    WebViews start DIRECT even with it on (`MMPlugin.webTunnel`); ComicWeb
    switches them to the tunnel only after a main-frame connect error
    (`webTunnelFallback`, once per setNetwork). OkHttp comic client always uses it.
    Cloudflare's challenge fails through it (2026-10-09, toki33): the
    fragmented ClientHello gets the verify widget stuck / looping. Direct
    (tunnel off) the WebView uses ECH (encrypted SNI) on Cloudflare sites, so it
    connects even where the SNI is blocked and passes the challenge. A
    one-record TCP split was tried: the ISP's DPI reassembles it (connection
    closed). challenges.cloudflare.com bypasses the tunnel.
  - `ComicWeb.java`: hidden scraper WebView kept BEHIND the app WebView;
    brought to front for Cloudflare / manual browsing (title bar + 닫기).
    Plain WebView UA, no doc-start overrides (Cloudflare blocks a UA / client-hint
    mismatch or a patched navigator). JS drives it via
    comicLoad/comicState/comicEval (`backend/lib/comic.ts`).
    Challenge loop fix (2026-12-23, like the desktop's): `comicState().challenge`
    is known natively (main document `cf-mitigated` via onReceivedHttpError,
    or the page title) and `probe()` never evals script in a challenge page —
    300ms JS polling got the fresh cf_clearance rejected on the next load.
    `ensure()` shows the overlay when there is no clearance OR the challenge
    lingers > 5s (a stale cookie used to keep it hidden while the content-stall
    reload re-armed it), never reloads during it, and skips `checkpoint()` so
    no newer task navigates the page away mid-challenge.
- Data: app-private files dir (settings/works/online json, thumbs). First run
  sets download dirs to `Download/MangaManager/{doujin,manga}`.
  `settings.hideFromGallery` (default on, 설정 › 폴더): `backend/gallery.ts` keeps a
  `.nomedia` in both download dirs (startup, settings save, each download) and
  `MM.mediaScan` rescans them so the phone gallery drops / regains the pages.

Background downloads: they run in WebView JS; while any is queued / running
`downloads.ts` keeps `DownloadService.java` up (foreground service, type
dataSync, progress notification, partial wake + Wi-Fi lock, both WebView
renderers kept IMPORTANT when invisible) via `MM.downloadService`. Leaving
with the home button keeps them running; exit / back-exit closes the app and
stops them, unless `settings.keepDownloadsOnExit` (설정 › 네트워크 · 종료 후에도
다운로드 유지) — then it only moves the task to the back (`MMPlugin.exit`).
Closing (exit, swipe from recents, activity finishing) stops the service and
its notification (`MMPlugin.closing` ignores late progress calls). Queued /
running download specs are kept in localStorage `mm-dl-queue` (store.ts
`saveDlQueue`) and restarted 2s after launch (`resumeDownloads`); files on
disk are skipped, so they continue. 일반 만화 needs the scraper page on screen:
with `settings.comicDownloadPip` (asked at the first 일반 만화 download —
`pipAsk` dialog; 설정 › 네트워크) the app enters picture-in-picture on home
(Android 12+ auto-enter, older via onUserLeaveHint); MainActivity covers the
PIP window with a native progress card and `ComicWeb.freezeSize` keeps the
scraper page at its full-screen size. Notification icon = `ic_stat_download`:
app.png's dark dots re-screened coarse, clipped to a circle like the
launcher icon (vector; a plain downscale of the fine dots blurs; the system
download icon animates).
Android 15 caps dataSync at ~6h/day (`onTimeout` stops it).
Background timers (2026-11-14): a hidden page gets its timers throttled by
Chromium (emulator: 250ms chain → 1s, then 35s gaps within ~1 min), which
stalled the download pacer. The app WebView is `MMWebView`
(res/layout/capacitor_bridge_layout_main.xml overrides Capacitor's): while
`DownloadService.running` it reports its window as visible
(`onWindowVisibilityChanged`, re-applied on service start / stop via
`onDownloadService` → `refreshVisibility`). So `document.visibilityState`
is no "app in background" signal — use `window.api.onAppState`
(MMPlugin handleOnStart / handleOnStop → `appState`).
Killed in the background: on `appState` false the renderer writes the
soft-reload snapshot (softReload.ts) to localStorage `mm-bg-resume`
(no lock state — the PIN is asked again), dropped on coming back / exit;
boot restores it (`restoreBackground`, beats the start screen). A killed
WebView renderer no longer crashes the app (Capacitor returns false from
onRenderProcessGone): MainActivity / ComicWeb return true and
`rendererGone` recreates the activity once — process and download service
stay, the page boots again (snapshot + `resumeDownloads`).
Update notice = `src/backend/update.ts` (GitHub releases/latest): startup
check only; 업데이트 in the activity bar opens the release page in the browser
(`MM.openUrl`, https only). NO in-app APK download / install: no
REQUEST_INSTALL_PACKAGES, no FileProvider. Verified 2026-10-25: Play Protect
blocked every new build ("유해한 앱", OPPO "risk of information collection")
while the app could download + install APKs; the same build without it
passed (test package .t2). Don't add it back.

일반 만화 PIP downloads confirmed working on a device (2026-10-10). Resumed
일반 만화 downloads skip chapters saved in full: `downloads.ts` `chapterRecord`
(<data>/dlChapters.json, chapter urls per progress code; a chapter is recorded
only when every image saved — `saveChapterImages` → true — and is skipped only
if its folder still has files; cleared on any end of the download, so only a
killed / closed run leaves one). App reset also drops `mm-dl-queue`; backend
start stops a leftover service (WebView reload).

Library scan (2026-10-10): `scanner.ts` gets each root's folder tree from
`MM.scanTree` in one call (Java walks it — sibling folders in parallel on
local storage, NAS sequential; images counted by extension, no per-file stat;
meta.<x>.json names listed) and reads the doujin sidecars via `MM.readTexts`
in batches of 200. 2000 works × 40 pages on the emulator: 44–50s → ~2.8s.
Pull-to-refresh / + 새로고침 on Home no longer scans (reloads the list only —
folders change only through in-app downloads, which register themselves);
the full scan is 설정 › 라이브러리 갱신.
Quick scan (2026-11-02, 설정 › 관리 › 라이브러리 스캔 › 새 폴더만): `scanNew`
passes every known work folder as `scanTree` `skip` (Java returns them as
`{known}` without listing), builds only the new folders, removes works whose
folder vanished from a root that was read (unreadable root / NAS offline keeps
them); pages changed inside a known folder need the full scan; new folders
under artist-folder auto collections fall back to the full scan.
Scan progress / cancel (2026-11-02): `scanTree` sends `scanProgress` events
{folders, works} (≤ 4/s) while walking → ScanProgress phase 'walk', then
'read' (sidecar batches n / total); the scan job row shows them.
`window.api.cancelScan` = generation bump (JS `scanGen` + Java `scanGen` via
`MM.scanCancel`) → running scans reject 'cancelled'. Jobs started with
`startJob(…, onCancel)` show × in the activity list / 작업 목록
(`cancelJob` → status 'cancelled', later updates / endJob ignored): library
scan, thumb warm-ups (`WarmToken` / `cancelWarm` drops queued jobs, ones
generating finish), 썸네일 재생성 / 생성, 작가 채우기, 메타 채우기.

Heart / group folder moves (2026-10-22, `folderOps.ts`): the UI flips at
once; `setFavoriteByCode` / `setFavorite` / `setWorkGroups` run in a serial
background queue (activity-bar job after 600ms); results adopted only by the
newest op per work / code, failure → earlier state back + toast. Go through
`favoriteByCode` / `favoriteWork` / `setWorkGroups` there, not window.api.
`settings.groupMoveToFolder` (설정 › 태그·검색, under 즐겨찾기 폴더 이동): off =
group membership only, no folder move; reconcile then keeps the stored groups.
Folder-name patterns without -id- (parser.ts) never give a code; they split a
번호 없는 folder name into title + `group:` / `artist:` tags (coded patterns
are tried first).

Thumbnails (2026-10-22): made natively — `MM.makeThumb` (Java: page read via
Vfs, not the image cache; bounds → inSampleSize decode, tall strips decode only
the top region; ≤480px WEBP 72 → thumb file) via `window.api.makeThumb`. Source
= `work.coverFile` (first image name in natural order, recorded by
`scanTree` / `scanOne` — no folder listing, one NAS read), else the first
listed page; a page Java can't decode comes back as `{ src }` for the old
canvas path (thumbs.ts `encodeFrom`). Queue (thumbs.ts): cards on screen
first, newest first (`urgentQ`, a pending warm-up job is promoted), then the
background warm-up (`bgQ`); 4 at once.

Hand-typed artist ("artist:…" in a tag input): `work.manualArtist` wins over
scans and fetched meta (reconcile / enrich / comic artist fill skip it),
`autoArtist` keeps the scanned one; the × after the artist on work / series
cards (`removeManualArtist`) restores it. Tag add inputs on cards = `TagAddInput`
(local + online-index suggestions, portaled list).

Home list position on return (`scrollRestore.ts`): saved as the top card
(data-sel) + its offset (`homeAnchor`, with scrollTop as fallback) and
re-applied for a few frames after remount, saving paused meanwhile — a plain
scrollTop got clamped while the list was still laying out and that clamped
value was saved (the opened work ended up far below the screen).

Back to the list you came from (2026-10-15): Home keeps page + anchor per
list state (`listPositions` keyed by resetKey, ≤30) — leaving a list (artist /
tag filter, search) remembers it, coming back restores it (🏠 still goes to the
top: `toTop`). Online Browse pushes the screen being left (source, page,
items, total, anchor; ≤10) when a search starts; back pops it and shows those
items as-is — no fetch (`restoreSnap`, `restoredKey` stops the reversed-page
mirror re-run from refetching) — then restores the spot.

Cross-search (2026-10-15): the tag / artist long-press menu (`useTagMenu`)
always offers 로컬에서 검색 + 온라인에서 검색 (the card's other side first). A
search that runs here (Home: search / artist·tag filter change, not on mount;
Browse: a new search source, not a back-pop) shows `crossToast.ts`
`showCrossSearch` — a translucent bottom bar "<other side>에서 검색 · 승인"
for ~2.2s, only 승인 (purple) is a button; 일반 만화 local offers the comic
author search for artist filters only. Searches that came from the other side
(승인 / the menu) call `suppressCross()` so no way-back offer follows. Online →
local converts the query with `toLocalQuery` (quotes off, spaces → _).
Tag clicks into the search box: if the box still equals the search that ran,
the first click replaces it, later clicks append (Home searchSeed / Browse
addToken) — tag1 searched, then tag2, tag3 → "tag2, tag3".
Way back of a cross-search (2026-11-29): searchOnline / searchComicAuthor /
searchLocal record `store.crossBack` (where it came from); Android back on the
result list (or after its own searches popped) goes there as it was, not to the
full list (`crossGoBack`; Browse also drops its back stack for such a jump).
Dropped on any other screen (reader excepted), a mode switch or the tab reset.

Remembered view state: home 목록형/격자형 = `settings.homeLayout`, online
(동인지) list = `settings.browseLayout`; library sort = `defaultSort` (now the
last chosen one) + `homeSortDir`, both per mode (split keys, `saveModeSetting`
in store.ts); online 언어 / 정렬 / 오름차순 = `browseLang` (null = 전체, unset =
korean) / `browseSort` / `browseReverse`, applied to `browseSource` at boot
(App.tsx); tablet reader list open / closed =
localStorage `mm-list-collapsed` (phone drawer always starts closed).

Known gaps / TODO: UI still
desktop-shaped in places (home/browse toolbars, tab bar, settings); app icon = `app.png` (repo root) rendered into the mipmap
folders (adaptive foreground full-bleed, white background, + legacy square/round);
comic online not tested against the live site (needs the user's address).

## Build / test

Toolchain (installed 2026-10-02, user-local): JDK 21 `~/.jdks/jdk-21.0.12.1+1`,
Android SDK `%LOCALAPPDATA%\Android\Sdk` (platform 36, build-tools, emulator,
AVD `mm_test` = Pixel 7 / API 35), jadx `~/.jdks/jadx`.

```
npm run typecheck
npm run sync                      # vite build + cap sync android
cd android && JAVA_HOME=<jdk> ./gradlew.bat assembleDebug
# → android/app/build/outputs/apk/debug/app-debug.apk
```
Emulator debugging: `adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>`
then CDP `Runtime.evaluate` (e.g. call `window.api.*`). Git Bash mangles
`/storage/...` adb paths — set `MSYS_NO_PATHCONV=1`.

Reference apps for Android behavior: `C:\Users\noth2\Desktop\code\mangaview\`
— `MangaViewAndroid-2112240502.zip` (source of a manacomic viewer: WebView
captcha → cookies → OkHttp) and `Pupil-v5.3.23.apk` (doujin client; decompile
with jadx; same gg.js logic as desktop `doujin.ts`).

## 3. Domain knowledge to carry over (from the desktop app)

**Naming (2026-10-06):** this repo never spells the online sources' site
names in identifiers / class names / file names / comments: the doujin source
is `doujin` (`DoujinMeta`, `api/doujin.ts`, `isDoujin`…), the general-manga
source is `comic` (`ComicBrowse`, `comicBaseUrl`, `ComicWeb.java`…). The
desktop app is being renamed the same way; no more code is ported from it.
Data saved by ≤0.5.4 is migrated on load
(`backend/lib/legacyNames.ts`). No site string is in the source at all: names
the app must recognise are 64-bit FNV-1a fingerprints (`backend/lib/fp.ts`)
compared against what it sees — the typed doujin address (→ CDN host + the
site origin, passed as `doujinSite` to `MM.setNetwork` for Net.java's
Referer/Origin; the CDN 404s without it, so a CDN-only address errors), old
`meta.<site>.json` sidecars (new ones are `meta.doujin.json`), and pre-0.5.5
setting keys / values. Compute a fingerprint in a shell, never in a file.

Two library modes:

- **doujin** — doujinshi galleries identified by a numeric gallery code.
  Online: index/search via nozomi files + gallery JS; image URLs come from
  the site's `gg.js` (desktop: the doujin-site lib under `src/main/lib/`).
  The domain is DNS-blocked in Korea → the desktop resolves hosts via DoH
  (Cloudflare 1.1.1.1 by IP) and connects to the IP directly. Requests need a
  doujin Referer. The site address is user-entered (`doujinBaseUrl`).
- **normal (general manga / webtoon)** — a "comic"-family site (React SPA,
  domain changes often; user-entered `comicBaseUrl`). Behind a
  Cloudflare-style check the user clears once in a visible browser window;
  the desktop scrapes it with a hidden Chromium window (its comic-site lib).
  List state is in the URL: `/manhwa|/ing ?g=<genre>&sort=<fresh|hot|views|rating|episodes>&page=N`,
  search `/search?q=&field=title|author&match=contains|exact&page=N`, chapter
  list paged by `?epage=N` (100 per page; `comicChapters` checks the page's
  address and re-reads a page that added nothing — ComicWeb ignores a late
  onPageFinished of the previous page, which made whole pages go missing),
  viewer images = `img.viewer-lazy-img[data-src]`.
  (2026-10: the viewer is a VIRTUAL list of `img.viewer-ratio-img alt="page N"`
  fed by POST /api/manhwa-images — only pages near the scroll position are in
  the DOM, so `comicReadUrls` scrolls the hidden page top→bottom collecting
  them (`COLLECT_STEP`, ~1.2s slices). Progressive: the API call resolves with
  the first pages, the rest come as `comicPages` events ('more' / 'done' /
  'cut' — cut = another scraper task queued, list partial; `images.ts` re-queues the collect after it while a reader still shows the chapter, ≤3 times, keeping the longest list, else the cache is dropped);
  Reader appends (`onOnlinePages`, growRef keeps the scroll) and blocks the
  next-chapter flow while `pagesCollecting`. Downloads still await the whole
  list. Reader title bar ⟳ / title long-press 다시 불러오기
  = `reloadOnlineImages` → comicReadUrls(url, fresh) reloads the page.)
  Scraper queue (comic.ts `queue`, 2026-10-11): user first — lane 'user'
  (chapter / list / chapter list) runs before 'bg' (downloads: `bgQueue`,
  re-run after giving way — a running bg task YIELDs at its next
  `checkpoint()` when a user task waits); a reader's chapter load is cancelled
  when no reader shows it any more (images.ts `onOnlinePages` unsubscribe →
  300ms later `comicCancelRead`), so rapid chapter flips load only the last
  and leaving to the list stops it; ComicBrowse lists use slot 'browse'
  (latest wins). Checkpoints: navigate / ensure / waitPageImages / collect /
  chapter-page loops.
  Comic OkHttp client is HTTP/1.1 only (Net.java, 2026-11-14): over HTTP/2
  (one shared connection) the image CDN stalled parallel requests — emulator,
  8 at once: 58s + 3 timeouts vs 4.3s on HTTP/1.1 (Chromium fetch of the same
  8: 4.3s); a 2-chapter download 705s → 126s. Prefetching the next chapter's
  list while saving images was tried: no gain (they share the bandwidth).
  Download progress: `DoujinProgress.page / pages` = pages of the chapter being
  saved (0 pages = list being collected) → "3/54화 · 12/83쪽" in 작업 목록,
  activity bar and notification (`chapterPages` in ActivityBar.tsx); the bar
  moves page by page.
  Some ISPs reset TLS by SNI for the site domain; its DNS CNAME (a BunnyCDN
  host) serves the same site unblocked. (Desktop 0.4.1
  tried switching to it automatically; reverted in 0.4.2 — not used now.)
- A "backup" gnuboard-style site can be scraped by hand (user navigates, app
  reads the chapter list) — `ComicBackupModal`.

Favorites import (mobile, 2026-10): `importFavorites` batches
(`setFavoritesByCodes`, one works.json write; `store.setOnlineFav` coalesces
online.json saves — a per-call save OOM-crashed the WebView on a 7000-entry
Pupil backup). After an import / list file add, `summaryJob` (renderer) runs
`preloadSummaries` as an activity-bar job with progress; the job is recorded in
`<data>/summaryJobs.json` until done and resumed at app start
(`resumeSummaryJobs`); summaries are saved every 100 and in-flight fetches are
shared. Imported favorites get title / thumb / artist backfilled from the
summaries; `OnlineFavCard` also falls back to the summary. 설정 › 즐겨찾기 파일 ›
초기화 (two confirms) = `resetFavorites` (all doujin hearts off; ranks / lists kept).
404s while fetching summaries go to `<data>/deadGalleries.json` (not refetched);
설정 › 삭제된 작품 정리 = `removeDeadFavorites` (dead + not downloaded → unheart).
Home's 분류 modal (작품 / 언어 / 폴더 / 그룹; 폴더 = the mode's scan roots holding works, a work counted under its deepest root, store `rootFilter` (`rootFilter.ts` useLibraryRoots; the reader's doujin sidebar list follows it too), shown with ≥2 folders; narrowed → online-only favorite cards hidden) also filters the online favorite cards
(`passesCategory`: coded, language from entry or summary, no group).
Settings `SettingRow stack` buttons = one line of flat text buttons with dividers.
Tag lists per library: doujin = `favoriteTags` / `onlineExcludeTags`; 일반 만화 =
`normalFavoriteTags` / `comicExcludeGenres` (설정 › 태그·검색 binds by mode;
cards read `useFavoriteTags()`; `addFavoriteTag` writes the current mode's).
즐겨찾는 태그 › 전체 삭제 saves that key immediately. The tag list inputs
(`TagPickInput`) also suggest from the online tag index (`doujinSuggest`,
doujin mode) — local works may carry no male:… tags; a picked favorite is
stored in the works' form ("male:sole male", no tag:/underscores). Text inputs
that commit on Enter set `enterKeyHint` (+ a form in TagPickInput): without it
the phone keyboard shows 다음 when another field follows, which only moves focus.
Doujin list speed (2026-10-14): a search's matched id list is cached 10 min
(`searchNozomi` → `cachedIds('search:…')`; pull-to-refresh passes `fresh` →
`dropSearchCache`), gallery summaries are memoized (`summary`, ≤3000, shared
in flight), and Browse prefetches page ±1 400ms after a page shows (+ the next
page's covers via `new Image()`), random excluded. Emulator, a 37k-hit tag
search: first page 5.1s, uncached next page 2.0s, prefetched page ~0ms.
Reader / thumbnail images (Net.cachedImage, 2026-10-25): a 503 / 429 is
retried ≤5× and sets a shared cool-down, then doujin requests start 200ms
apart for 10s (no pacing otherwise) — before, a 503 left a broken page that
collapsed to 0 height (black gap, page number off).
Doujin image CDN rate limit (2026-10-16): nginx limit_req ≈ 5 req/s + small
burst per IP, excess → instant 503, recovers < 1s (gg.js `b` rotates hourly,
old values keep working). `downloadGallery` → `fetchPage`: one pacer for all
downloads (`pace`: request starts ≥ `paceGap` apart, 220ms min, ×1.5 on a
503, ×0.97 back per success); 503/429 also set a
shared cool-down (`cdnCoolUntil`, all downloads wait) and retry ≤15×; 404
refreshes gg.js once; pages still failing are retried after the rest, only
then the gallery errors. Download errors already on the 작업 목록 row are not
alerted (`alertDownloadError`, `inList`). Emulator: before the pacer, 6
galleries unlimited parallel = 373 × 503 (all saved); with it, 3 galleries
at 동시 2 = 747 pages, 0 × 503 (~4.5 pages/s total).
Big favorites: Browse 즐겨찾기 requests summaries only for the shown page ± 2
pages (`favWindow`; list entries are placeholders until fetched); the reader's
online list renders favorites in 60-item steps around the open gallery
(`favRange`, append near the end / prepend near the top) — all 7000 at once
froze the reader (657ms task).

Favorites model (desktop, 2026-10): one heart per gallery — the favorites list
keyed by doujin code; local copies mirror it; general-manga series favorites
are linked to online ones by normalized title. Favorites file = Pupil-compatible
JSON `{favorites:[ids], favorite_tags:[{area,tag}], ranks:{code:n}}` — the
natural format for desktop ⇄ mobile sync.

## 4. Working with this user

- Korean, terse ("caveman") replies. UI strings are Korean.
- **Commits only when asked**; messages are subject-only, **no
  `Co-Authored-By` / Claude trailers** (the user removed them from history).
  Git identity: `alterstare <alterstare03@gmail.com>`.
- Release flow (mobile): bump `version` in package.json + `versionCode` /
  `versionName` in android/app/build.gradle → `npm run sync` → `gradlew
  assembleRelease` (signing from `~/.halftone/keystore.properties`. Since
  v0.6.15 (2026-10-25, Play Protect "harmful app" on the debug-key builds) the
  key is rotated: the build is unsigned, then the `signRelease` task (app
  build.gradle) runs apksigner — v3 only (minSdk 28), new key
  `halftone-2026.jks` (CN=Halftone, SHA-256 18c4cafa…605e) + `halftone.lineage`
  signed by the old key (`halftone-release.keystore` = a copy of this PC's
  debug keystore, still needed for the lineage). Installed debug-key builds
  update over it (verified on the emulator, data kept). A local
  `assembleDebug` build is debug-key signed and won't install over a
  release-key app (uninstall first). Keep `~/.halftone` backed up — losing
  the new key = no more updates) →
  copy to `Halftone-vX.Y.Z.apk` (repo root, git-ignored) → commit → push → tag
  `vX.Y.Z` → GitHub release with the APK attached (no `gh` here: REST API with
  the git credential token). The app's update notice (`src/backend/update.ts`)
  reads `releases/latest` (skipped when `settings.autoUpdate` is off — 설정 · 관리 · 업데이트) and needs a published (non-draft) release with an
  `.apk` asset whose tag is newer than the installed versionName.
- Release flow (desktop): bump version → commit → push → tag `vX.Y.Z` → CI
  builds a draft release → the user publishes on GitHub.
- Never add a default/bundled site address; the user enters URLs themselves
  (a hard-coded backup-site URL was scrubbed from desktop history).
- The user tests on their own device; verify what you can yourself and say
  plainly what you could not verify.
- **UI design rule:** buttons, control groups and panel sections get NO
  outline/box — neighbors are separated by divider lines only (vertical between
  inline buttons, horizontal between stacked sections). Close = borderless X
  icon (`.icon-close` + `CloseIcon`), never a "닫기" text button.
