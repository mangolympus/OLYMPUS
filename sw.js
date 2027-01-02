// Olympus service worker — app shell caching + update handling.
//
// Bump CACHE_VERSION on every deploy that changes index.html (or any other cached file).
// The activate handler deletes any cache that doesn't match this string, so bumping it is
// what makes the "new version available" flow in index.html actually pick up the change —
// forgetting to bump it means devices keep serving the old cached copy indefinitely.
//
// Bumped for v117 — comprehensive audit pass (18 bugs fixed):
//
// CRITICAL
//   1. FAB Quick Log logged to the wrong person: openQuickLog() used viewingProfile instead
//      of myProfile. On the Timer page you can be viewing the other person, so tapping the
//      FAB would silently add hours to their record. Fixed to always log for myProfile.
//   2. chaptersFor/lecturesFor/mockScoresFor/stats crashed on migrated data: all four did a
//      raw double-bracket access with no null guard. Converted to optional chaining + ?? [].
//   3. migrateShared created top-level keys but never filled per-profile/per-paper buckets:
//      a device migrating old data got an empty shell that chaptersFor() crashed on. Added a
//      full PROFILES×PAPERS initialisation loop that populates every missing bucket safely.
//   4. viewWorkspace crashed when S.workspacePaper was null/stale: paperById(null) returns
//      undefined, then paper.id throws immediately. Falls back to PAPERS[0].
//
// SERIOUS
//   5. No Escape key handling anywhere: added a global keydown listener that dispatches
//      Escape to whichever lightweight modal is currently open (search, quicklog, AI info,
//      profile picker). Full-screen overlays already handle Escape via history.back().
//   6. search-modal-root shared by Search and Quick Log with no mode tracking: added
//      _activeSearchModal = 'search' | 'quicklog' | null so the Escape handler and close
//      functions always know which modal is active.
//   7. Timer tick interval firing on Chat and Money pages: the stop guard only checked for
//      timer and home views. Extended to stop on all non-timer views (except Strict Countdown
//      which still needs to fire for completion/nag regardless of current page).
//
// MEDIUM
//   8. uid() collision in same millisecond: two addLogEntry() calls in one synchronous block
//      both read the same Date.now(). Added a monotonic _uidSeq counter as a third component.
//   9. plannerDateFilter not reset on profile switch: Umang's Tuesday filter silently carried
//      over to Chetna's planner. setViewingProfile() now resets to todayStr() on change.
//  10. deleteLog archive duplication bug: deleteLog used logsFor() (which returns merged
//      live+archive), then wrote the filtered result back to the live array — pulling all
//      archive entries into live logs while they were still in S.sharedArchive, causing
//      duplication. Fixed to filter only the live array; archive entries handled separately.
//  11. Note link href XSS via javascript: protocol: escChat() escapes HTML but not JS
//      schemes. Added safeUrl() that only passes http/https/mailto through, so a note
//      with content="javascript:..." renders as inert href="#" instead.
//  12. notesFor() null-deref: same raw bracket access as chaptersFor. Fixed with ?. + ?? [].
//      addNote/deleteNote updated to write back to S.shared.notes directly (not the [] copy).
//  13. habitPerfectDayStreak while(true): bounded with a 1095-day (3-year) safety ceiling.
//  14. saveEditLog/addLog form elements: all getElementById calls now use optional chaining.
//  15. mtc-unit-toggle, lec-edit-topic/dur/section, et-priority, et-notes: all form element
//      accesses guarded with optional chaining to prevent crash if form not in DOM.
//  16. migrateShared tasks/logs per-profile init: added PROFILES.forEach bucket creation
//      matching the chapters/lectures fix above.
//
// MINOR
//  17. brand-logo src assignment without null guard: wrapped in if(brandLogo) check.
//  18. alert() → showToast(): replaced all 36 operational alert() calls with showToast()
//      for consistent non-blocking UX. loadShared/loadLocal silent catch blocks now
//      console.warn so data failures are visible during debugging.
//
// Bumped for v116 — performance pass (6 improvements):
//
// 1. NON-BLOCKING GOOGLE FONTS: The @import inside <style> was render-blocking — the
//    browser couldn't discover the font URL until the entire CSS block was parsed and
//    the @import network request completed, holding up the first paint. Replaced with
//    <link rel="preload" as="style" onload="this.rel='stylesheet'"> placed before the
//    <style> block, converting font loading from a blocking serial step to a parallel
//    one. Added a <noscript> fallback for the rare no-JS case.
//
// 2. PRECONNECT HINTS: Added <link rel="preconnect"> for fonts.googleapis.com,
//    fonts.gstatic.com (crossorigin), and cdnjs.cloudflare.com. DNS resolution + TCP
//    handshake + TLS negotiation for all three origins now happens speculatively while
//    HTML is still being parsed, shaving 100–400ms off the first requests to each.
//
// 3. LAZY-LOADED html2canvas + jsPDF (~2 MB combined): Both were <script src> tags
//    that loaded synchronously on every page load for every user — including Chetna,
//    who can never reach the Money module, and sessions that never export a PDF. They
//    are now fetched in parallel only when exportInvoicePdf() is first called, via
//    ensurePdfLibsLoaded() in the money IIFE. The preconnect for cdnjs (change 2)
//    means the first export doesn't pay a full connection-setup cost. Every subsequent
//    export is instant (libraries are already in the page).
//
// 4. CACHED prefersReducedMotion(): The helper was calling matchMedia() on every
//    invocation and it is called ~10 times per render cycle (animateCountUps,
//    triggerChartAnimations, scrollToTimerCard, etc.), each call causing a style
//    recalculation. The result is now cached after the first query and a 'change'
//    listener invalidates the cache if the OS accessibility preference actually changes.
//
// 5. will-change + contain:strict on #bg-canvas: The animated RAF canvas is now
//    promoted to its own GPU compositor layer (will-change:transform) so per-frame
//    repaints don't trigger main-thread document repaint. contain:strict tells the
//    browser the canvas can never affect or be affected by the rest of the document
//    layout — a safe assertion for a purely decorative position:fixed element.
//
// 6. contain:strict on all 8 full-screen overlay roots (#stats-root, #habits-root,
//    #diary-root, #targets-root, #games-root, #daily-challenges-root,
//    #fullscreen-timer-root, and the chat page): They are all position:fixed;inset:0
//    and completely isolated from document flow. Strict containment tells the browser
//    their internal layout/paint/style changes can never affect the main document tree,
//    skipping cross-tree recalculations whenever an overlay opens or closes.
//
// Bumped for v115 — fullscreen timer overhaul (8 bugs fixed):
//
// 1. ROTATION DOUBLE-ROTATION BUG (critical): toggleFullscreenOrientation() was applying
//    the fs-rotated CSS class (a 90° software rotation) even when screen.orientation.lock()
//    SUCCEEDED and the screen physically rotated to landscape — meaning content was rotated
//    twice (physically + CSS), appearing completely wrong. fs-rotated is now ONLY applied in
//    the catch branch (API unavailable/denied), never after a successful physical lock.
//
// 2. ORIENTATION STATE TRACKING: The old code used the presence of the fs-rotated CSS class
//    as the orientation-intent signal. Since the success path no longer adds that class, a
//    second Rotate tap couldn't know which direction to go. A new _fsWantsLandscape boolean
//    tracks intent independently of how (API vs CSS) we got there.
//
// 3. FULLSCREEN OVERLAY NOT UPDATING ON STATE CHANGES: timerPause/timerResume/timerStop all
//    call renderApp() but renderFullscreenTimer() was never wired into it, so the overlay's
//    buttons, status text, and subject line stayed permanently stale after the first open.
//    renderApp() now calls renderFullscreenTimer() whenever the fullscreen overlay is open.
//
// 4. NO PAUSE/RESUME/STOP IN FULLSCREEN: The overlay had only "Rotate" and "Exit" — users
//    had to exit fullscreen to pause or resume their session. The overlay now renders full
//    action buttons (Pause while running; Resume + Stop while on break) matching the main
//    timer card, so the session can be managed entirely in fullscreen.
//
// 5. BREAK STATE NOT SHOWN IN FULLSCREEN: During a break the overlay's clock kept showing
//    study elapsed time with no visual indication of the break. Now the primary clock shows
//    break time ("how long have I been resting?"), a secondary "STUDY SO FAR: hh:mm:ss" line
//    shows study progress, and the subject line appends "· On Break".
//
// 6. TICK LOOP SHOWED WRONG TIME IN FULLSCREEN DURING BREAK: The interval that patches
//    #fs-time-display was using the same displayText as the running state (study elapsed),
//    even during a break. It now uses break time when in break mode, matching fix #5.
//
// 7. CSS TRANSITION ONLY WORKED ONE WAY: The transition on the transform was only declared
//    on #fullscreen-timer-root.fs-rotated, so adding the class animated smoothly but
//    removing it snapped back instantly. The transition is now on the base rule so both
//    directions animate (adding and removing fs-rotated).
//
// 8. FONT SIZE WRONG IN CSS-ROTATED MODE: In the software-rotation fallback, the element
//    is physically portrait but visually "landscape" after the CSS 90° transform. The font-
//    size used min(20vw,96px) where vw = portrait width (narrow), but the visual "width"
//    after rotation is the portrait HEIGHT. An fs-rotated-specific rule now uses
//    clamp(40px,18vh,96px) so the clock fills the rotated visual width correctly.
// v118: Money top block no longer frozen/mismatched (compact, only search pinned); new Settings → Display
// (Home cards on/off + order, Lecture Completion paper picker).
// v119: Audit (Paper 3) lecture tracker; Targets/Needs Attention cards now show pending lectures/chapters.
// v120: Money page top section (Inflow/Outflow, balances, Dashboard/Invoices, search) fully frozen; bigger Inflow/Outflow; removed balances hint.
// v121: 5 AM study-day audit -- exam countdown, this-month lecture count, planner calendar default month, habit start dates, Money invoice month keys, backup filename.
// v122: partner live-timer visibility -- stays visible until the owner stops it, explicit stop signal, push-triggered refresh,
// verified timer saves (re-writes if the partner's upload clobbered it).
// v123: today's hours / KPIs / Head-to-Head / Home target + weekly bars + comparison / trends / sessions list all read ONE live-aware
// source (logs + the running session, for both profiles) and tick every second; Home timer cards (own + partner) are live, appear/disappear
// on their own and link to the right Timer page; partner KPI card added; partner log changes now redraw; study-day rollover redraw.
// v124: Home motivation rebuilt from scratch -- one partner-voice, uplifting message per profile per study day (no more hold-to-refresh),
// real-numbers context + anti-repeat history, warm offline fallback with quiet AI retries, 'dailyQuote' now single-owner synced, regenerates at 5 AM rollover.
// v125: motivation card simplified -- removed the sparkle icon and the "For <name> · <weekday>" line; just the message.
// v126: Targets -- press and hold a target card (Targets list, History, detail page, or the Home "Needs Attention" card) to EDIT it
// (name, paper, type, goal + unit, start/deadline, priority; finished targets re-open if the goal is raised); Edit button on the detail page;
// the Type dropdown no longer spills out of the form; the Targets back arrow no longer collapses to 0 px.
// v127: Targets simplified -- one compact card (status, bar, "N to go · N days left", one line), a create/edit form with goal + deadline quick-picks and a live
// "what it takes" line (items per day vs your recent lecture pace) plus ready-made ideas from your weakest papers, a plain detail page (days left / need per day /
// your pace + a sentence + projected finish), Mark complete / Reopen / +3d +1w +2w more time, Add-to-Planner now spreads tasks evenly until the deadline (and no
// longer adds one too many). Removed: priority + start date fields, pace bars, history list, KPI grid, At Risk/Critical jargon. Data is unchanged.
// v128: CHAT -- notifications, saving, refreshing, links.
//  * Push: the sender now ALWAYS sends the push (high urgency, so Android's Doze mode doesn't hold it back) and THIS worker decides whether to show it:
//    suppressed only when the chat is open on screen right now (index.html reports that through VIEW_STATE messages, see below). The old sender-side
//    rule ("skip if the partner was active in the last 90 s") swallowed pushes for ~90 s after she left chat or locked her phone mid-conversation.
//  * Chat notifications collapse into ONE ("3 new messages · latest text") that re-alerts on every message, carry the unread count as the app badge,
//    are cleared when the chat is opened, and tapping one opens the chat itself (OPEN_CHAT message / ./?open=chat on a cold start).
//  * Pushes also wake any open window (PUSH_RECEIVED) so it can fetch the new message at once, even when the app is on another tab.
//  * index.html: save pipeline (serialised uploads, retry with back-off, "not on Drive yet" flag that survives a reload, lost-write repair), chat refresh
//    from every screen / on return to the foreground, unsynced messages survive a reload, push subscription self-repair + Settings "Send test",
//    delivered tick reflects Drive, tappable links in chat bubbles, unsent draft kept across reloads.
// v129: MONEY -- saved transactions no longer vanish. Chinnu's phone re-uploaded the whole shared file (including its OLD copy of Money) on every chat /
// timer save, and Umang's next app open adopted that old copy. Now Chinnu's phone always takes Drive's Money before uploading; Umang's phone merges Money
// with Drive record by record (later edit wins, deletes leave a tombstone so they stay deleted), folds its own Money back in when the app opens, and a few
// seconds after each Money change checks Drive again and re-uploads if another phone's save overwrote it. Index.html only; no backend change.
// v130: SPEED -- saving and opening.
//  * Opening: the app now draws straight from the copy saved on the phone and compares with Drive in the background (same rules as before, applied a
//    moment later; Drive's newer data is adopted and redrawn unless something was changed in the meantime). Daily-quote / rollover / target snapshots wait
//    for that comparison. A phone with nothing saved yet still waits for Drive.
//  * Saving: the upload starts 400 ms after the last change (was 900) and no longer waits up to 200 ms for an idle moment.
//  * api/sync.js: reuses Google's access token and the file id between requests and reads content + modifiedTime in parallel -- one Google call per read /
//    write instead of three in a row (POST now also returns modifiedTime). Needs the api/sync.js redeploy to take effect.
//  * Money tab: one shared number / date formatter (was rebuilt for every row), string-based sort, only the first screenful of rows animates, one click handler.
// v131: SPEED -- network traffic. Reads ask "only if changed since <time>" (one tiny call when nothing changed); uploads are gzip-compressed (~178 KB -> ~23 KB;
//   plain upload is used automatically against an older api/sync.js); the archive / MCQ-bank files are cached on the phone and loaded after the first screen;
//   opening the app no longer uploads anything, and phones sitting idle no longer re-upload the whole file every ~15 s (a partner-timer comparison treated an
//   unchanged idle state as new on every poll; background merges are now saved locally only and no longer mark this phone "ahead of Drive").
//   Needs api/sync.js redeployed for the since/gzip parts (the app works against the old one, just without those savings).
// v132: HOME -- Lecture Completion shows both of you (each person's own chosen paper): the same paper = one merged card (two-lane race track, two rings,
//   who-leads line, a lectures button each); different papers = a card each. Her progress / paper choice redraws his Home by itself when it arrives.
//   Also: a simultaneous save by the partner's phone can no longer roll back my own lectures/logs/targets etc. on Drive -- a few seconds after each upload
//   the phone checks and uploads again if Drive holds an older copy of its own part (chat, Money and the timer already did this).
// v133: the merged Lecture Completion card draws both of you on ONE race track (each in your own colour, Mangu's avatar above the bar, Chinnu's below).
// v134: TARGETS -- (1) the Targets page has a "Mangu | Chinnu" switch: the other person's targets (and their Home "Needs Attention") are visible, read-only,
//   and refresh when their phone changes them; (2) every target's page now has Performance: work-vs-time bars, 9 KPIs (schedule gap, finish forecast,
//   7-day trend, best day, study hours, hours per lecture, consistency, streak), a target chart (actual vs plan vs pace), daily-progress bars and study-hour
//   bars; the Targets page also has a summary strip. Lecture targets now take their pace from each lecture's completion date (a fresh target no longer looks idle).
//   Nothing was added to Home. Index.html only.
// v135: Targets follow the Mangu | Chinnu switch at the top of the app, like Diary / Timer / Planner: view the other profile, then Features -> Targets shows THEIR
//   targets (read-only). The extra switch inside the Targets page from v134 is removed. Index.html only.
// v136: TARGETS + DIARY. Targets: new target types (study hours, mock-score average); "Today's plan" (what to do today per target, plus a Sunday checkpoint);
//   cards with a 14-day sparkline; finish forecasts with a likely range and a risk level; exact day-by-day history for lecture / hours / mock targets;
//   You-vs-partner comparison when you both have the same target on the same paper; an Exam readiness page (every paper against the exam date, with a
//   revision-window setting). Diary: 5-week heatmap with closed-day streak, a Mistakes & learnings log with a revisit list (send to the Planner / mark fixed),
//   and auto-drafted "went well / went wrong" suggestions from the day's data. The Diary's reflections and the daily-challenge records are now protected from a
//   partner's simultaneous save like the other per-person data, and her Diary refreshes on your phone by itself. Index.html only.
// v137: DIARY rebuilt around writing about the day. One page per day: a one-tap mood row, a big writing box (autosaves), a short Mistakes & learnings list.
//   Removed the cards that repeated the Timer / Planner / Targets (Daily Summary, Study Timeline, Planned vs Actual, Tomorrow, the 3 sliders, the Close-Day wizard):
//   at most one quiet line of facts under the date, and tappable drafts built from the day's data that go into the writing box. "Close day" is one tap.
//   New History view: streak, a 5-week "did I write" map and every past entry, searchable. Stored entries are unchanged; days that have the older prompt answers
//   still show them. Index.html only.
// v138: yesterday's Diary must be closed before today's timer can start. Every way of starting a session (Start Studying, a Planner / Home quick start,
//   Strict Countdown) shows a "Close yesterday's diary first" popup with a button that opens yesterday's page, and the Timer page shows a notice above the Start
//   button. Closing the day unlocks it straight away. Running sessions, pause / resume / stop and manual logging are untouched; an account with no history is never
//   blocked. Index.html only.
// v139: notifications + celebrations + statistics.
//   * Reminders arrived late because the app only evaluated them when Home happened to redraw, and the server pushed just once a day (9 PM) at normal urgency (Android Doze delays those).
//     The open app now re-checks every minute / on return to the foreground; server reminder pushes are high-urgency with a TTL; new api/check-morning.js (Vercel's own daily cron, ~8 AM IST, replaces the midnight
//     diary cron) sends the Monday weekly review and "close yesterday's diary to unlock your timer"; today's diary joins the 9 PM reminder. No external scheduler. Reminder pushes carry a tag (replace, not stack) and stay until tapped;
//     tapping the weekly review opens Statistics (OPEN_GO message / ?go=stats).
//   * Celebration glitches: daily target + minimum hours celebrated twice at once; boot celebrated the PARTNER's finished targets on your screen; celebrations fired under the splash
//     screen or in a background tab; a reopened target never celebrated again; stale shared stamps could repeat a celebration. One queue, owner-only, device-local stamps now.
//   * Statistics overview rebuilt in plain language (week vs last week, what needs attention, per-paper status, time use, mocks); the old detailed page is folded underneath.
// v140: chat notifications are now one per message (tag olympus-chat-<message id>) instead of a single replace-in-place notification, so several
// messages in a row leave several notifications on the phone (newest 12 kept, badge = how many are showing). Chat code in index.html also gained
// press-and-hold edit/delete on Money rows, a durable "Clear chat", and timer fixes (forgotten-timer prompt, wake lock, no overwriting a running session).
// v141: Money entries (transactions and invoices) no longer react to a plain tap -- press and hold is the only way to edit/delete -- and the on-page tips are gone.
// v143: Snow background fixed (canvas was 0x0 on screen) and kept BEHIND all content; bigger/brighter flakes, fill the screen at once, also fall in Day mode, no freeze under reduce-motion.
// v144: Money for both profiles, each strictly private. Everyone's Money now lives in their own Drive file (olympus-money-umang.json / olympus-money-chetna.json) that api/sync.js
// only serves to its owner, and is no longer part of the shared file (Chinnu's copy of Umang's Money is purged from her phone). Chinnu's Money has SBI + Cash only. The Money
// Dashboard shows money going out only (Inflow / Net cards, money-in line and the Sales tab are gone). Needs the new api/sync.js deployed with this index.html.
// v145: Money audit. Backup import repaired (settings import always failed after already adding entries in memory; broken entries are skipped; Chinnu's import skips HDFC),
// invoice save no longer breaks when the PDF tools cannot load offline (no duplicate invoice on a second tap), "Avg. daily spend" counts whole study days, Chinnu's own saved Money is no
// longer discarded on reopening, the private Money file retries after a failed write.
// v146: Money Dashboard (outflow only). New: Last 30 Days range; On Pace For / Entries / Highest Day / Top Category cards; Spend by Account; Biggest Expenses; % share on the
// category breakdown; an even-pace tick on Budget Burn. Fixed: radar labels clipped at the edges, 15-day axis repeated the month on every bar. Index.html only.
// v147: Money Dashboard redesign -- range chips, hero summary (count-up, change chip, time-vs-spend bars, spend curve with finger-scrub), plain-words insights, new KPI tiles
// (no-spend days, weekend share), donut with tap-to-focus, weekday pattern, swipe gestures. Index.html only.
// v148: Dashboard performance and details. Charts no longer rescan every entry once per day shown (a refresh with 12,000 entries went from ~240 ms to ~16 ms); change chip shows
// an arrow without a double sign; new categories are described as new; screen readers no longer announce every frame of the count-up. Index.html only.
// v149: Money Dashboard: "What Stands Out" card removed. Fixes: a category outside the fixed list (older data) can be focused from the donut without the selector blanking, the 30-day
// scrub highlight no longer vanishes during a second drag, All-time chip no longer keeps a stale screen-reader label or says "since your first entry" with nothing spent, compact
// rupee amounts round correctly at 1k / 1L. Index.html only.
// v150 — Paper 1 (FR) chapters replaced by the Ind AS-wise list (36 chapters) with a one-time progress-preserving migration
//        (old list backed up in shared.frChaptersLegacy), plus a pen button + drag/keyboard reorder for the chapter sequence
//        on every paper's Chapters tab. index.html only.
// v151 — AFM (Paper 2) chapter sequence set to the user's list (Advanced Capital Budgeting Decisions moved to last; one-time, only for
//        lists still in the old default order, progress untouched); frChaptersLegacy registered as a per-profile synced key. index.html only.
// v152 — paper workspace: real heading (paper name large, paper code + prep score alongside), on-screen Back button removed and the
//        phone/browser back button returns to the Timer page instead. index.html only.
// v153 — removed the 'close yesterday's diary before the timer can start' rule (v138): the timer always starts; Close day stays optional.
//        index.html only.
// v154 — chat audit: reactions/stars no longer lost when both phones touch a message at once; an archive read failure can no longer wipe
//        the saved older history (sweep / Clear chat); edit-of-a-deleted-message feedback; phone-back after opening Chat from a paper.
//        Also api/send-push.js now requires a signed-in session.
// v155 — grand celebration (fireworks, confetti cannons, medal, haptics) for reaching the daily target and for clearing the day's Planner.
//        index.html only.
// v156 — celebration polish: no card any more, just fireworks/confetti/sound/haptics over the app (touches pass through) plus the small toast line;
//        synthesized fanfare/cheer/firework sound (per-device toggle + previews in Settings → Display); the target is celebrated live the moment a
//        running session crosses it. index.html only.
// v157 — Challenges rebuilt from scratch: 3/7/14/21-day runs with a finish line and trophy; study-based ones track themselves (hours, daily target,
//        planner, sessions), the rest are a one-tap check-in; built-in rest days; run the same challenge as the partner and see each other's progress;
//        fireworks + sound on a win. XP/levels/'perfect day' removed (old records stay untouched in the data). index.html only.
// v158 — Challenges audit: past-day figures bucketed once (no repeated log scans per render/tick), no more card/sheet re-animation on every tap,
//        two-step Quit instead of a browser confirm popup, 'Try again' clears the old card, level-up steps up goal at 21 days, no duplicate
//        challenges, decline a partner invite, Esc closes, open screen's ring/bar update live while the timer runs. index.html only.
// v159 — Challenge notifications: morning kick-off push + evening nudge (server crons), in-app evening banner/device notification, Settings switches,
//        tapping one opens Challenges (?go=challenges / OPEN_GO). index.html only (api/check-morning.js + api/check-reminders.js also changed).
// v171 — Audit lecture schedule (85 lectures/parts, hh:mm durations, "Audit EOB") seeded for both profiles; the lecture list hides the Section column when a paper has none.
//        index.html + sw.js.
// v170 — page swipe fix: closed (display:none) Money modals were counted as open overlays, which switched swiping off on every page once Money/Chat had been
//        visited; only visible overlays block now. Easier diagonal swipes, lower distance/flick thresholds. index.html + sw.js.
// v169 — Chat upgrade: incremental updates (no more whole-page rebuilds), double-tap ❤️, swipe-to-reply arrow, draggable action sheet, "N new messages" divider,
//        big-emoji messages, quick share tray, wallpapers, send-button state, scroll-to-latest button fixed. index.html + sw.js.
// v168 — Chat is now a normal tab (app header + bottom nav stay, no separate full-screen window, no Back button, no keyboard pop on open) and pages can be
//        swiped between (live drag, edge tab, flick, rubber-band at the ends). index.html + sw.js.
// v167 — snow engine stops while the opaque full-screen timer is up (no hours of invisible animation / battery drain) and resumes when it closes. index.html + sw.js.
// v166 — snow polish: tap puffs, tilt leans the wind, tumbling crystals + glints, wind-smeared dust, northern glow (toggle), celebration gust, calmer while the study timer runs,
//        low-battery mode. index.html + sw.js.
// v165 — snow background rebuilt from scratch: 4 depth layers (dust / flakes / crystal flakes / soft bokeh), wind + gusts, swipe & scroll interaction, fog, self-throttling;
//        Settings: snowfall intensity + wind-follows-you toggle. index.html + sw.js.
// v164 — audit: Early Bird started after its window no longer begins with a lapsed day 1; Challenges live refresh can't freeze after a mid-press redraw and stops itself
//        when the screen closes; SW messaging fallback can't pile up when no worker is registered; wake stepper locked once today lapsed. index.html + sw.js.
// v163 — Early Bird is time-locked (check in before your wake-up time, 9:00 AM by default, +10 min buffer, then the day lapses); study challenges and the Challenges
//        screen update live from the running timer on their own clock. index.html + sw.js (+ api/check-morning.js, api/check-reminders.js).
// v162 — challenge rules editor hardening: click-swallow after a long press ends at the next touch (phones may never deliver the lift), buttons inside a card
//        aren't press targets, "✎ Edit rules" button on each card, strict only when it differs from the default. index.html + sw.js.
// v161 — challenges: hold a challenge card (or a template) to edit its rules — goal, length, rest days, rule text; running challenges can be extended. index.html + sw.js.
// v160 — timer-start notifications: own running-timer notification now also works when the page has no SW controller (first visit / hard refresh)
//        and is shown via waitUntil; partner's "started studying" push only for a session still running, throttled, says what is studied, replaces
//        instead of stacking, is skipped while the app is visible and is cleared when the session ends. index.html + sw.js.
// v172 — Road to 1 May: 15 ten-day sprints (1 Dec → exam) on Home + new Journey tab (goals, paper deadlines, even split, review, catch-up, rest day, grades, milestones, partner board); Targets+Statistics merged into a Progress section; Settings moved to a button at the bottom of Home; exam date 1 May 2027; go=journey deep link.
// v173 — Daily AI motivation removed (both profiles). Home re-ordered: date → War Countdown → Papers → Challenges → Journey graph → Progress → Study hours → Lecture Completion → Features → Inter-Profile Comparison → Settings. Inter-Profile Comparison rebuilt as a head-to-head (period switch, diverging bars with named deltas, 14-day grouped trend, per-paper grouped bars, sprint-grade strip).
// v174 — Consolidated audit of the Journey additions: sprint chips, goal fields, toggles and Home graph now refresh in place (no whole-app re-render, keyboard focus and scroll kept, bars no longer re-grow on every tap); ←/→ move between sprint chips; empty goal fields no longer create stray records.
// v175 — Home Lecture Completion gains duration-based KPIs beside the lecture-count ones: hours watched vs total, hours left, 14-day pace (hours + lectures/day), projected finish date, needed/day and on-track status against the Journey lecture deadline, a 14-day hours chart, and a plain-language count-vs-duration insight (single and both-of-you cards).
// v176 — INFERNO background theme (flames + fire flakes, Gentle/Intense/Inferno intensity) added to the motion-background picker; the Snow-only lock is lifted (Snow stays everyone's starting theme).
// v177 — Home audit & premium polish: section titles left-aligned (was pushed right/centre), even block spacing, refined cards/feature tiles, fade-out on scrolling chip rows, race-track 100% label fix, tidier comparison wording, empty-state for lecture KPI chart.
// v178 — Timer page audit: even block spacing (titles no longer stick to cards), premium cards, bottom clearance above the + button; Study Hours comparison rebuilt as grouped bars with totals, averages, best day, who-led-more-days, target line, tap/keyboard detail and in-place refresh; 320px header overflow fixed.
// v179 — Study Hours comparison is now a linear two-line chart: 10 days by default plus a 30-day Month view, shared scale, target line, drag/tap/arrow-key day readout, momentum and active-day stats.
// v180 — Study Hours comparison lines are now smooth monotone curves (never dip below 0h or overshoot a real peak).
// v181 — Planner audit & premium polish: day stepper + progress, ⋯ task actions, readable calendar heatmap (+Today chip, stats, task dots), cleaner forms, AI plan/chat cards; AI text escaped; closing a calendar day no longer blanks the To-Do list.
// v182 — Money page audit: filters, grouped/windowed list, quick-add, undo, CSV, narrow-phone fixes.
// v183 — Journey: calendar sprints (1–10 / 11–20 / 21–end) with fixed rest days, new graph, plan sheet, Together + Milestones redesign.
// v184 — Journey graph rebuilt: six sprints at a time with a draggable slider, bars show what is done AND still to go, plus days/study-days left and "needs x a day".
// v185 — Journey tidy-up (calmer graph header, shorter sprint card/Together/Milestones, no-op catch-up hidden, drag-safe refresh) + Home Lecture Completion rebuilt as a DT vs Audit two-lane comparison with an in-card switch.
// v186 — Home Lecture Completion: one shared path for both of you (overlapping fills, runner above/below), lectures-or-hours basis switch, hours shown in the tiles.
// v187 — Home Lecture Completion: pace, projected finish date and daily need per person, who-finishes-first sentence, 14-day activity chart.
// v188 — Journey: slider box removed (swipe the graph, ‹ › arrows for far jumps), solo legend, duplicate sprint-card row and future medals removed.
// v189 — Journey motion: staggered scroll-reveal, count-ups, ring tip + live flame, goal-met shimmer/confetti, animated Together bars and medals.
// v190 — Home: decluttered (no repeated today/sprint bars, no Timer/Planner tiles, no duplicate charts or footnote; page ~22% shorter) + scroll-reveal motion, ring sweeps, runners, growing bars, target-hit state.
// v191 — Revision planner (calendar dates, linked to Planner & Timer); Chapters tab is a status list; changes made on a second device of the same person are now picked up; Practice and scored mock tests retired.
// v192 — automatic 3/7-day revision removed; compact Chapters status list; second-device sync fix; revision calendar picker.
// v193 — history protection: archive never overwritten by a smaller one, sweep only removes after the archive is saved; Settings → Data → Scan Drive for missing history.
// v200 — Planner calendar sessions: 3 at a time in a scroller, what was studied leads, press-and-hold to edit.
// v199 — calendar day sessions look like the Timer's (clock times, length), tap to edit, live-aware totals.
// v198 — August and early-September sessions recovered from a 5 Sep backup are added once on each phone (own person only).
// v197 — the 30-day archive is retired: nothing moves out of the main data file; old archive contents are copied back into it once.
// v196 — Inferno theme upgrade: layered flames with a white-hot core, smoke, ash, glowing coals, streaking sparks with glints, firelight on cards.
// v195 — Planner calendar shows lectures and tasks you completed on days with no saved study hours (July–Sept recovery from data that is intact).
// v194 — older sessions are never dropped when another device's copy is taken in; safety copies on the phone; recovery scan also reads those and Export files; month-by-month hours in Settings → Data.
// v201 — Journey sprint graph: hours only, taller chart, today's-milestone gap, motion graphics, fling/double-tap gestures.
// v202 — Planner: AI Daily Plan removed. Sprint graph: hatched ghosts, bar shine/cap/%, live glow, pause-off-screen & drag perf.
// v203 — Comparison graph: grouped bars with crowns, +lead per sprint, share bar, day-by-day race chart.
// v204 — Challenges rebuilt from scratch: 6 fixed strict daily challenges (Wake Up auto-tick, Exercise, Meditation, Daily Hours auto, Detox Junk, private No Fap), streaks, progress + together analysis.
// v206 — Challenges on ONE page: profile-theme colour for every challenge (green once done), streak in each list row, My progress | Compare switch, only essential graphs.
// v205 — Challenges Today screen: compact numbered list with a tick circle on the right (was large cards).
// v207 — Challenges quality pass: segmented hero ring, progress ring around each icon, streak tiers, drawn tick + burst, sliding sticky switch, staged entrance; only changed rows redraw (no flicker, scroll kept).
// v208 — Journey: catch-up box and Milestones section removed; motion pass (aurora + orbit hero, popping stat tiles, section-title reveal, sprung card entrance, plan chips, Together avatars, All-sprints open animation, live dot).
// v213 — Audit pass: target titles are escaped in the alert banners (a "<" or quote could break the page), the Planner's endless today-pulse is now two soft pulses.
// v212 — Challenges analytics rebuilt as two simple graphs: one 30-day bar graph (My progress) and one 7-day-average comparison graph (Compare); everything else removed.
// v211 — Saving is faster: the screen updates before the local write, which now happens once per moment (several saves in a row = one write) and is flushed straight away when the app goes to the background.
// v210 — Motion across the app: Timer, Workspace, Planner and Settings get scroll-in reveals, count-ups, ring sweep, planner day cascade (replays on month change), chapter-tick pop, settings row glide, nav icon hop; reduced-motion safe.
// v209 — Challenges: Daily Bath, "did you do these?" prompt for unticked days, partner's challenges visible read-only, analytics rebuilt (consistency score, calendar, scorecards, deep dive, compare duel/radar/momentum).
// v214 — Inferno upgrade: Hellfire level, live fire (grows with today's progress, hotter while the timer runs, erupts at the daily target), touch/tilt, light shafts, shockwaves, adaptive quality ladder.
// v215 — Study Timer: live dial (today's-target arc + seconds sweep), hold-to-start / hold-for-full-screen / double-tap pause gestures, ripple buttons, new Today's Study Hours card, glowing full-screen clock.
// v216 — Timer page now holds only the Study Timer and a rebuilt Head-to-Head (Today/Week/Month switch + swipe, tug-of-war bar, mirrored rows, 7-day race); KPI box, plan, sessions and trend removed from it.
// v217 — Head-to-Head shows names only (no photos); "Strict Countdown" renamed "Countdown" everywhere; new "End countdown" button + sheet (save time studied / end without saving / keep going).
// v218 — Dial audit: Countdown dial drains like a real countdown (head dot, amber under 10%, red in the last minute, today's progress on the inner ring); lap ring past target; true % beyond 100; press feedback no longer lost after page entry; double-tap pause also in Countdown.
// v219 — Countdown audit: End button in full screen, an open "End countdown?" sheet now closes itself if the countdown finishes or ends elsewhere.
// v220 — Timer page: Today's Plan, Today's Sessions and the Study Hours 10-day comparison restored exactly as before (below Head-to-Head); KPI box stays removed.
// v221 — Chat & saving speed: repeat saves skip re-merging an unchanged Drive copy, the 3 s chat poll no longer parses/merges when nothing changed, chat sends/reactions upload ~330 ms sooner, cheaper message sort.
// v222 — Chat: an edit or delete can no longer be undone by the partner reacting to the old copy at the same moment; equal-timestamp messages keep one order on both phones; Money: one continuous transaction list with a date column, month in/out moved from the Money home screen to the Dashboard.
// v223 — Money: sync/save refreshes redraw only the page on screen (refresh 81→24 ms), dashboard chips measured after redraw; chat & money re-audited (two-phone concurrency, outage recovery, reload persistence, add/edit/delete/search/filters).
// v224 — Chat notifications: push retries + keepalive, fresh partner address from Drive when the old one is dead, address repaired on every return to the app and on pushsubscriptionchange, "Notifications are off" banner in Chat.
// v225 — Paper completion = chapters+lectures 40 : Revision 1 25 : Revision 2 15 : Written Mock Test 10 : ICAI MOCK 5 : PYQ 5; per-chapter Mock column removed, three paper-level mocks added under the chapters and planned like revisions.
// v226 — Six mocks per paper (Written Mock Test 1/2 = 6+4, ICAI Mock 1/2 = 3+2, PYQ Nov26/May26 = 3+2 of the 20 mock points); Home paper cards redesigned (paper number, progress strip, due badge).
// v227 — Chetnasya (meditation page under Features, themed per profile) linked to the Meditation challenge; hold the challenge card to change its minutes (counts from tomorrow).
// v228 — Announcements published from Settings always notify the other phone; Home paper buttons simplified (ring + name only).
// v229 — One-time Chetnasya release gift: a floating gift on app open that reveals the feature with party poppers, fireworks and a synthesized fanfare.
// v230 — Audit gets a third revision: Revision 3 column in the Revision tab, Chapters tab, Planner, Timer and stats; Audit's 40 revision points split 20 / 12 / 8.
// v231 — Audit and Direct Tax: the whole 40-point lecture share comes from the Lectures tab (no chapter-tick fallback); their chapters are tracked by revisions only.
// v232 — AI study chat: longer wait + Try again button, failed replies kept out of the conversation; Trataka: fixed the grey box (Pause-button gloss anchored to the button).
// v233 — Chetnasya's recorded music (trk-om / trk-flute / trk-sitar .mp3) is cached in its own long-lived cache, best-effort and offline-ready.
// v234 — The Chetnasya release gift runs once more (new release id); the first run's seen-marks are removed.
// v235 — Paper 6 (IBS) keeps only its six mock tests: chapters removed, the mocks carry the whole 100 (30/20/15/10/15/10).
// v236 — Papers: removed the "Add chapter" box and the AI Summary Generator from the Chapters tab.
// v237 — Settings > Admin Tools: Umang can switch the Chat feature off/on for both phones (hidden, never deleted).
// v238 — Journey plan: Sprints 3-6 = study hours + a paper table (rows FR..IDT, columns Lectures + R1); Sprints 7+ add R2 + Mocks.
// v239 — Journey audit: Back button closes plan/review sheets, rest-day "to go today" chip + TODAY label overlap fixed, goal inputs capped.
// v240 — Back button audit: sheets, modals, forms and pickers close on Back instead of exiting the app; Targets/Stats "Open in workspace" fixed.
// v241 — Back button: from Timer / Planner / Journey / Money, Back now goes to Home first; a second Back leaves the app.
// v242 — Home: reminder tray, countdown dial, hour-segmented target bar, week chart goal line, Features tidy-up; Planner: paper-order default + drag to reorder.
// v243 — Home: date hero, War Countdown card and today's target card put back exactly as in v241 (other v242 changes stay).
// v244 — Celebrations: new fireworks/confetti engine, richer synthesized sound, premium toast + banner; Timer "Today's Plan" follows Planner order.
// v245 — Planner Timeline (planned vs performed slots, Umang only); Targets get a start date + target date.
// v246 — Timeline: filled colour slot bars, zoom, copy day, move slot to another day, add task to slot, faster redraw; page-swipe switching removed.
// v247 — Chat on/off switch: the other phone now drops/restores the Chat tab (and leaves Chat) the moment the change syncs; no chat push while off.
// v248 — Timeline: single column (translucent plan, solid studied time over it), pinch ↕ zoom hours / pinch ↔ change days, working-hours setting.
// v249 — Timeline: slots open for editing only on a double tap; Split option removed.
// v250 — Timeline: a new slot needs a double tap on the empty grid (single tap shows a marker only).
// v251 — Timeline: a slot moved onto other slots replaces them (trimmed / removed) with Undo.
// v252 — Timeline slot reminders: heads-up 10 min before a slot and a nudge if it has started, only while the timer is off (Home banner + device notification; tap opens Timer).
// v253 — Timeline audit: day-rollover redraw, delete with Undo, malformed-data guard, per-frame pinch, cached drag preview, 7-day compact labels, dark-mode tint, past shading + now-time pill
// v254 — Timeline is its own page: new bottom-bar tab right after Planner (Planner no longer has the List/Timeline switch)
// v255 — Timeline re-audit: a slot sheet / in-progress drag no longer outlive the Timeline page (tab switch, profile switch, notification tap)
// v256 — Paper 4 (DT) chapters replaced by the 30-chapter list; progress carried over where a chapter is clearly the same; long chapter names wrap
// v257 — Timeline: no vertical zoom, chosen hours always fill the screen; one-row top bar; column headings "Dec 25, Fri" + planned hours
// v258 — Timeline opens for Chinnu too; slot sheet "Also copy to" = the next six dates as chips (no weekday / weeks repeat)
// v259 — Timeline: Planned / On plan / Extra summary is a visible one-liner under the top bar (was below the grid, hidden behind the nav); Stats week verdict no longer says "level" when last week had nothing
// v260 — Home Progress: overall stats (today / 7 days / streak / overall %, week chart) and targets shown together, no Targets | Stats switch
// v261 — Stats popup no longer blank: Activity-mix line crashed when no Mock hours existed; Stats now shows a fallback instead of an empty page
// v262 — Home: Journey box and Study Hours removed; Statistics its own card (apart from Targets); shorter Challenges and Lecture Completion (performance path only); Features as four equal 2×2 tiles
// v263 — Home: Needs Attention rebuilt as one compact list (title, what is left, days to deadline; max 3) inside a single Targets card
// v264 — Home audit: Inter-Profile Comparison period chips no longer cut off the first chip on narrow phones
// v265 — Full-screen timer redesigned: pure black, thin white digits, no glow; two-line subject, hairline progress, white primary button, controls fade when idle
// v266 — Full-screen timer line now fills over an hour; Chetnasya Features tile is just its logo
// v267 — Timeline: each of you can open the other's (view-only), "By paper" removed, one fixed page with nothing to scroll; Meditation one-way (Umang sees Chetna's)
// v268 — quieter notifications (standing backlog no longer buzzes daily, several due at once = one digest), Meditation breaks 11:30/3:00/6:30, Chetnasya tile restyled like the others
// v269 — Planner list + Timer's Today's Plan default to the order of today's Timeline slots
// v270 — the other profile's Challenges card (incl. Meditation) is on their Home; one-way Meditation / private No Fap / blocked switch kept
// v271 — Chetnasya tile on the other profile opens THEIR page view-only (sessions, performance, progress); Umang's Chetnasya is hidden from Chetna
// v272 — one slot-order rule for Planner / Today's Plan / Timeline sheets (pins honoured, stale hand order ignored); slot line on Planner tasks; version tag in Settings
// v273 — Planner rows: slot in its own column ("Slot 1 · 3 pm"), reorder grip removed (hold & drag stays), titles start with the paper name
// v274 — audit: a task's "No slot" pin only counts on the day it was set; Today's Plan + Timeline sheet use the paper-first wording and Today's Plan shows each item's slot
// v275 — Timeline hours are per profile (synced; the other profile's Timeline shows their hours, view-only); a revision planned on several days is numbered (1/3), (2/3)…
// v276 — Timer: Mangu vs Chinnu chart 1.5x taller, dashed lines = each person's average; hang hardening (sync download now time-limited, login time-limited, day-walk loops capped)
// v277 — Planner calendar: the "active days" tile is now the average hours studied per day, counted over the days elapsed so far in the month
// v278 — Timer chart: full-width plot, 20% shorter, average lines robust on phones
// v279 — Home: Lecture Completion card has its "My lectures →" / "Chinnu's lectures →" buttons back
const CACHE_VERSION = 'olympus-v279';

// NOTE: intro.mp4 is deliberately NOT in APP_SHELL below. It is ~1.7 MB and only ever
// played by the "Replay Intro" button in Settings > About, so precaching it would put the
// entire cost straight back into every install and every version bump. The runtime cache in
// the fetch handler still stores it after the first successful play, so offline replay
// keeps working from then on.

// Same-origin, always-available files only. Google Sign-In (accounts.google.com), Google
// Fonts, and any Drive/Gemini API calls are all cross-origin and deliberately never touched
// by this service worker (see the fetch handler below) — caching or intercepting those could
// interfere with login/sync, which is explicitly out of scope for this pass.
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './icon-512-maskable.png',
];

// v233: Chetnasya's recorded meditation music (Om chanting, flute, sitar: ~0.8 MB each) sits next to index.html. They live in their own cache that is NOT
// replaced on every app update, so a release never re-downloads them, and they are fetched best-effort: if a file is not there (not uploaded yet) the install
// still succeeds and Chetnasya simply plays its built-in synthesized sounds instead.
const AUDIO_CACHE = 'olympus-audio-v1';
const AUDIO_FILES = ['./trk-om.mp3', './trk-flute.mp3', './trk-sitar.mp3'];
const isTrack = (u) => /\/trk-(om|flute|sitar)\.mp3$/.test(u.pathname);
async function warmAudio() {
  try {
    const cache = await caches.open(AUDIO_CACHE);
    await Promise.all(AUDIO_FILES.map(async (f) => {
      try {
        if (await cache.match(f)) return;
        const res = await fetch(f);
        if (res && res.status === 200) await cache.put(f, res);
      } catch (e) { /* offline or not uploaded: fine */ }
    }));
  } catch (e) { /* ignore */ }
}
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => cache.addAll(APP_SHELL)).then(() => warmAudio())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_VERSION && key !== AUDIO_CACHE).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

// index.html posts this once it's shown the "Updating…" toast and waited out the delay —
// see registerServiceWorker() there for the other half of this handshake.
//
// TIMER_NOTIFY / TIMER_NOTIFY_CLEAR: the persistent "session active" notification for the
// Study Timer. Deliberately NOT live-ticking — checked this first, not just assumed it:
// there is no web-notification equivalent of Android's native chronometer notification
// (Notification.Builder.setUsesChronometer(), which only native apps can use), and updating
// a shown notification every second from here would mean waking this worker every second,
// which Chrome throttles hard in the background — the exact failure mode already flagged in
// the brief. So this shows static status text ("Session Active — Started at 10:00 AM" / "On
// Break") that only changes on real state transitions (start/pause/resume), same tag every
// time so it replaces in place rather than stacking.
// v128: which of this origin's windows has the chat open on screen right now -- reported by index.html (VIEW_STATE) whenever the
// view/visibility changes and every 25 s while chat is open. In memory only: if this worker was restarted the map is empty, which
// safely means "not watching" and the notification is shown.
const CHAT_TAG = 'olympus-chat';
const viewStates = new Map(); // client id -> { inChat, ts }
// v140: every chat message is its OWN notification (tag olympus-chat-<message id>). Before, all chat pushes shared one tag and replaced each other
// ("2 new messages · latest"), so a burst of messages left a single notification on the phone. The app badge now counts the chat notifications
// that are actually showing.
const CHAT_KEEP = 12; // at most this many chat notifications stay in the shade; older ones are closed so a long burst can't flood it
async function chatNotifications() {
  try { return (await self.registration.getNotifications()).filter((n) => n.data && n.data.kind === 'chat'); } catch (e) { return []; }
}
async function clearChatNotifications() {
  (await chatNotifications()).forEach((n) => { try { n.close(); } catch (e) { /* ignore */ } });
  try { if (self.navigator && self.navigator.clearAppBadge) await self.navigator.clearAppBadge(); } catch (e) { /* ignore */ }
}
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (event.data && event.data.type === 'VIEW_STATE') {
    const id = event.source && event.source.id;
    if (id) viewStates.set(id, { inChat: !!event.data.inChat, ts: Date.now() });
    if (event.data.inChat) event.waitUntil(clearChatNotifications()); // she is looking at the chat: the notification has done its job
  } else if (event.data && event.data.type === 'TIMER_NOTIFY') {
    const { title, body } = event.data;
    // v160: without waitUntil the browser is free to shut this worker down before showNotification() has actually run -- one reason the
    // running-timer notification sometimes just didn't appear.
    event.waitUntil(self.registration.showNotification(title, {
      body,
      tag: 'olympus-active-timer',
      silent: true,
      requireInteraction: true,
      icon: './icon-192.png',
      badge: './icon-192.png',
      actions: [
        { action: 'pause', title: 'Pause' },
        { action: 'stop', title: 'End' },
      ],
    }));
  } else if (event.data && event.data.type === 'TIMER_NOTIFY_CLEAR') {
    event.waitUntil(self.registration.getNotifications({ tag: 'olympus-active-timer' }).then((notifs) => {
      notifs.forEach((n) => n.close());
    }));
  } else if (event.data && event.data.type === 'CLOSE_TAG' && typeof event.data.tag === 'string' && event.data.tag.startsWith('olympus-session-start-')) {
    event.waitUntil(self.registration.getNotifications({ tag: event.data.tag }).then((notifs) => { notifs.forEach((n) => n.close()); }));
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // never intercept cross-origin requests

  // API routes (/api/sync, /api/ask, etc.) are dynamic — sync data, AI responses — and must
  // never go through the cache-first strategy below, which exists for the static app shell
  // (HTML/JS/CSS/icons) so it works offline. Serving these from cache is exactly what broke
  // chat/timer sync: the main /api/sync GET always hits the same URL, so the very first
  // successful poll got cached, and every poll after that — no matter how many times
  // driveSyncLoad() ran, or that it explicitly passed cache:'no-store' — returned that one
  // frozen snapshot straight from here, never touching the network again. Push notifications
  // still worked fine since those go through a separate mechanism (the service worker's own
  // 'push' event, below) that never passes through this fetch handler at all.
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(fetch(req));
    return;
  }

  // v233: recorded meditation tracks — cache first from their own long-lived cache, otherwise fetch once and keep (only a complete 200 is stored).
  if (isTrack(url)) {
    event.respondWith(
      caches.open(AUDIO_CACHE).then((cache) =>
        cache.match(url.pathname.replace(/^.*\//, './')).then((hit) => hit || fetch(req).then((res) => {
          if (res && res.status === 200) cache.put(url.pathname.replace(/^.*\//, './'), res.clone());
          return res;
        }))
      )
    );
    return;
  }

  // Navigations are matched with ignoreSearch, so a query string on the URL still resolves
  // to the cached shell. This is exactly the notificationclick path below: tapping Pause/End
  // when no tab is open calls openWindow('./?timerAction=pause'), and a plain caches.match()
  // treats that as a different URL from './' — so it missed the cache entirely and went to
  // the network, making a notification tap slow on a bad connection and doing nothing at all
  // offline, even though the shell was sitting right there. index.html reads the parameter
  // off location.search (applyPendingTimerActionFromUrl) and the server never varies the
  // response by query string, so the cached shell is always the correct thing to return.
  const isNavigation = req.mode === 'navigate';
  event.respondWith(
    caches.match(req, isNavigation ? { ignoreSearch: true } : undefined).then((cached) => {
      if (cached) return cached;
      return fetch(req)
        .then((res) => {
          // Cache same-origin GETs as they're seen, so anything not pre-listed in APP_SHELL
          // still becomes available offline after the first successful load. Navigations are
          // skipped here on purpose — they're already served from the shell entry above, and
          // storing them would add a separate near-duplicate copy of index.html per distinct
          // query string (./?timerAction=pause, ./?timerAction=stop, …) that nothing reads.
          if (res && res.ok && !isNavigation) {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => {
          // Offline and not cached — for a page navigation, fall back to the shell rather
          // than showing the browser's default offline error page.
          if (isNavigation) return caches.match('./index.html');
        });
    })
  );
});

// ── Push notifications ──────────────────────────────────────────
// The payload is whatever /api/send-push passed through to web-push's sendNotification() —
// see sendPush() in index.html: {title, body, data:{url, kind, from, ts}}.
self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch (e) { /* non-JSON payload, ignore */ }
  const data = payload.data || {};
  const isChat = data.kind === 'chat';
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // Wake every open window so it fetches the new message right now instead of at its next poll.
    wins.forEach((client) => client.postMessage({ type: 'PUSH_RECEIVED', payload }));
    const now = Date.now();
    // v160: "X started studying" -- if the app is open and visible the person is already looking at the live timer (the PUSH_RECEIVED message above
    // refreshes it), so a notification on top would only be noise.
    if (data.kind === 'session' && wins.some((c) => c.visibilityState === 'visible')) return;
    if (isChat) {
      // Chat open and visible (reported within the last 75 s) -> the message is already appearing on screen, no notification.
      const watching = wins.some((c) => {
        const st = viewStates.get(c.id);
        return c.visibilityState === 'visible' && st && st.inChat && now - st.ts < 75000;
      });
      if (watching) return;
    }
    const options = {
      body: payload.body || '',
      icon: './icon-192.png',
      badge: './icon-192.png',
      data,
      vibrate: [120, 60, 120],
    };
    // v139: reminder pushes (weekly review, nudges, diary...) carry their own tag so a re-send replaces rather than stacks, and stay on screen until tapped.
    if (!isChat) {
      if (payload.tag || data.tag) options.tag = payload.tag || data.tag;
      if (data.kind === 'reminder' || data.kind === 'weekly' || data.kind === 'announcement') { options.requireInteraction = true; options.renotify = !!options.tag; }
      if (data.kind === 'session') options.renotify = !!options.tag; // a newer start replaces the old one and buzzes again
    }
    if (isChat) {
      const mid = data.mid || data.ts || now;
      options.tag = CHAT_TAG + '-' + mid;   // one notification per message (a repeat delivery of the SAME message still just replaces itself)
      options.renotify = false;
      options.timestamp = data.ts || now;
      options.data = Object.assign({}, data);
      const existing = (await chatNotifications()).filter((n) => n.tag !== options.tag);
      // keep the newest CHAT_KEEP-1 old ones + this one; close the rest
      existing.sort((a, b) => ((a.timestamp || (a.data && a.data.ts) || 0) - (b.timestamp || (b.data && b.data.ts) || 0)));
      existing.slice(0, Math.max(0, existing.length - (CHAT_KEEP - 1))).forEach((n) => { try { n.close(); } catch (e) { /* ignore */ } });
      const visible = Math.min(CHAT_KEEP, existing.length + 1);
      try { if (self.navigator && self.navigator.setAppBadge) await self.navigator.setAppBadge(visible); } catch (e) { /* ignore */ }
    }
    await self.registration.showNotification(payload.title || 'Olympus', options);
  })());
});

// v224: the browser / push service can silently replace a device's push address. Re-subscribe right away (so the NEW address exists at once) and
// tell any open window to store it in Drive; with no window open, the app's next start does the same (reconcilePushSubscription).
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      const key = event.oldSubscription && event.oldSubscription.options && event.oldSubscription.options.applicationServerKey;
      if (key && !(await self.registration.pushManager.getSubscription())) await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    } catch (e) { /* the app repairs it on its next start */ }
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    wins.forEach((c) => c.postMessage({ type: 'PUSH_SUB_CHANGED' }));
  })());
});

// Focuses an already-open Olympus tab/window if one exists, otherwise opens a new one —
// rather than always opening a fresh tab regardless of what's already running.
self.addEventListener('notificationclick', (event) => {
  // Pause/End tapped on the persistent timer notification — hand off to index.html to run
  // the actual timerPause()/timerStop() so shared state and Drive sync fire exactly as if
  // the button had been tapped in the UI (see the message listener there). Deliberately
  // doesn't close the notification here: index.html updates or clears it once the state
  // change is actually applied, via TIMER_NOTIFY/TIMER_NOTIFY_CLEAR above, so the shade
  // never shows a stale status for the instant before that round-trip completes.
  if (event.notification.tag === 'olympus-active-timer' && (event.action === 'pause' || event.action === 'stop')) {
    event.waitUntil(
      clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
        if (windowClients.length > 0) {
          windowClients.forEach((client) => client.postMessage({ type: 'TIMER_ACTION', action: event.action }));
          return;
        }
        // No open tab to postMessage to — Android had fully killed it, not just backgrounded
        // it, which is common for a PWA tab left alone for a while. Open one instead of
        // silently dropping the tap; index.html checks for ?timerAction= on load and applies
        // it once app state is actually ready, then cleans the URL up.
        if (clients.openWindow) return clients.openWindow(`./?timerAction=${event.action}`);
      })
    );
    return;
  }
  event.notification.close();
  const nData = event.notification.data || {};
  const targetUrl = nData.url || './';
  const isChat = nData.kind === 'chat';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url.includes(self.registration.scope) && 'focus' in client) {
          // A chat notification lands in the chat itself, not on whatever screen was open.
          if (isChat) client.postMessage({ type: 'OPEN_CHAT' });
          else if (nData.go) client.postMessage({ type: 'OPEN_GO', go: nData.go });
          return client.focus();
        }
      }
      if (clients.openWindow) return clients.openWindow(targetUrl); // cold start: ./?open=chat is read by index.html once it has loaded
    })
  );
});
