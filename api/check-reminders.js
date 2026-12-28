// Olympus — scheduled evening reminder. Triggered by Vercel Cron (see vercel.json), runs
// with nobody logged in, so it reads/writes the shared Drive JSON directly via a service
// account rather than going through the client's normal OAuth flow.
//
// ASSUMES IST (UTC+5:30) — see IST_OFFSET_MINUTES below and the cron schedule in vercel.json.
// If that's wrong, both need updating together.
//
// REQUIRES the service account's Drive share upgraded from Viewer to Editor. As configured
// today (Viewer-only), the download below will succeed but the write-back at the end will
// fail with a 403 — this endpoint needs write access to dedupe reminders via
// lastReminderSentDate (see the "already reminded today" skip reason).
//
// Requires (already set): VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY,
// GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY, CRON_SECRET (see the
// auth check below — Vercel sends it automatically as a Bearer token on cron-triggered
// requests once the env var exists).
//
// What it sends (v268 -- see buildReminderReasons() below): ONE combined push a night with whatever is about tonight -- today's target (not while a timer
// is running), today's diary, open challenges (Meditation included) -- plus, only on Sundays, the standing backlog (overdue lectures, chapters awaiting
// revision) and, only at milestone days, the exam countdown. notifPrefs (the in-app banner toggles) lives in S.local, which never syncs to Drive, so this
// job cannot see it; the switches it CAN honour are pushPrefs entries (eveningReminder, diaryReminder, challengeReminder).
import crypto from 'crypto';
import webpush from 'web-push';

// Constant-time string comparison — prevents an attacker from learning the CRON_SECRET value
// one character at a time by measuring how quickly the comparison returns (timing attack).
// Matches the same helper used in auth.js / sync.js / ask.js / send-push.js for consistency.
function safeEqual(a, b) {
  const bufA = Buffer.from(a || '', 'utf8');
  const bufB = Buffer.from(b || '', 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const DRIVE_FOLDER_ID = '1Wr2t2KJUw5vEi0Vbi2290m09kacBdM0s'; // "Olympus CA Tracker"
const DATA_FILE_NAME = 'olympus-data.json';
const IST_OFFSET_MINUTES = 5 * 60 + 30;
const PROFILE_IDS = ['umang', 'chetna'];

webpush.setVapidDetails(
  process.env.VAPID_SUBJECT,
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY
);

function base64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input));
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Ports index.html's todayStr()/localDateStr() — same 5 AM→4:59 AM study-day boundary — but
// shifted for IST manually, since this runs on Vercel's server clock (UTC), not a phone's
// local time the way the client-side original does via plain getHours()/setDate().
function todayStrIST(nowUtc) {
  nowUtc = nowUtc || new Date();
  const shifted = new Date(nowUtc.getTime() + IST_OFFSET_MINUTES * 60000);
  if (shifted.getUTCHours() < 5) shifted.setUTCDate(shifted.getUTCDate() - 1);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// Ports effectiveTodayTarget() and hoursOnDate() from index.html exactly (same field names,
// same fallback-to-4 default), just reading from the downloaded JSON instead of S.shared.
function effectiveTodayTarget(data, profileId, todayStr) {
  const ov = data.dailyTargetOverride && data.dailyTargetOverride[profileId];
  if (ov && ov.date === todayStr && Number(ov.hours) > 0) return Number(ov.hours);
  return (data.targets && data.targets[profileId]) || 4;
}
function hoursOnDate(data, profileId, dateStr) {
  const logs = (data.logs && data.logs[profileId]) || [];
  return logs.filter((l) => l.date === dateStr).reduce((s, l) => s + Number(l.hours || 0), 0);
}
// Ports the other three branches of computeNotifications() in index.html (lectures/revision/
// examCountdown — dailyTarget itself is handled separately above, unchanged from before this
// feature). notifPrefs (the per-type on/off toggles) lives in S.local, which never syncs to
// Drive, so this CRON job has no way to see it — these three always run for every profile.
function lecturesOverdueCount(data, profileId, todayStr) {
  const lectures = (data.lectures && data.lectures[profileId]) || {};
  let n = 0;
  Object.keys(lectures).forEach((paperId) => {
    (lectures[paperId] || []).forEach((l) => {
      if (l.status === 'pending' && l.targetDate && l.targetDate <= todayStr) n++;
    });
  });
  return n;
}
function revisionAwaitingCounts(data, profileId) {
  const chapters = (data.chapters && data.chapters[profileId]) || {};
  let r1 = 0, r2 = 0;
  Object.keys(chapters).forEach((paperId) => {
    (chapters[paperId] || []).forEach((c) => {
      if (c.lecDone && !c.rev1) r1++;
      if (c.rev1 && !c.rev2) r2++;
    });
  });
  return { r1, r2 };
}
function daysUntilExam(data, todayStr) {
  if (!data.examDate) return null;
  const msPerDay = 24 * 60 * 60 * 1000;
  const today = new Date(todayStr + 'T00:00:00Z');
  const exam = new Date(data.examDate + 'T00:00:00Z');
  return Math.round((exam - today) / msPerDay);
}
// v268: a running study timer. The 9 PM "target not met" line is pointless (and a little annoying) when the person is studying right now.
// A timer that was simply left on overnight (started more than 14 hours ago) does not count, so it can never silence the reminder for good.
function timerLive(data, profileId, nowMs) {
  const ts = data.timerState && data.timerState[profileId];
  if (!ts || (ts.status !== 'running' && ts.status !== 'break')) return false;
  const st = Number(ts.startTime);
  return !(st > 0) || nowMs - st < 14 * 3600 * 1000;
}
// v268: the legacy Habits reminder ("N habits not checked off today") is gone -- the Habits screen no longer exists in the app (Challenges replaced it),
// so the old habits could be neither ticked nor switched off, and the push nagged about something nobody could act on.

// v204: Challenges (rebuilt, six fixed daily challenges -- see CHALLENGES in index.html). A trimmed port of the app's evaluation: what is still open today,
// what has lapsed (Wake Up window closed) and each challenge's running streak. Data: data.chl2[profileId]. A profile that has never opened the new
// Challenges screen has no record, so it gets no reminder. The private No Fap challenge (umang only) is named "Daily check-in" so a lock screen never shows it.
function fmtH(h) { return (Math.round(h * 10) / 10).toString().replace(/\.0$/, '') + 'h'; }
function challengeSnapshot(data, profileId, todayStr, hoursFn, targetToday) {
  const d = data.chl2 && data.chl2[profileId];
  if (!d || !d.since) return [];
  const addDays = (ds, n) => { const x = new Date(ds + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const baseTarget = Number((data.targets && data.targets[profileId]) || 4);
  const at = (arr, date, def) => { let v = def; if (Array.isArray(arr)) for (const e of arr) if (date >= e.from) v = e.v; return v; };
  const mins = (kind, day) => { const e = d[kind] && d[kind][day]; return Array.isArray(e) ? e.reduce((a, x) => a + (Number(x.m) || 0), 0) : 0; };
  const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
  const sinceMin = (((istNow.getUTCHours() * 60 + istNow.getUTCMinutes() - 300) % 1440) + 1440) % 1440;
  const wakeT = at(d.wk, todayStr, 420);
  const wakeClosed = sinceMin > (wakeT - 300) + 10;
  const clock = (m) => { const h = Math.floor(m / 60) % 24; return `${h % 12 || 12}:${String(m % 60).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`; };
  const hit = (id, day) => {
    if (id === 'wake') return !!(d.wl && d.wl[day] != null);
    if (id === 'ex') return mins('ex', day) >= at(d.et, day, 60);
    if (id === 'med') return mins('med', day) >= 30;
    if (id === 'hrs') return !!(d.hz && d.hz[day]) || hoursFn(day) >= (day === todayStr ? targetToday : baseTarget) - 0.005;
    if (id === 'dtx') return !!(d.dt && d.dt[day]);
    if (id === 'bth') return !!(d.bt && d.bt[day]);
    if (id === 'nf') return !!(d.nf && d.nf[day]) && !(d.sl && d.sl[day]);
    return false;
  };
  const defs = [
    { id: 'wake', icon: '🌅', name: 'Wake Up', goal: `be up by ${clock(wakeT)} — just open the app` },
    { id: 'ex', icon: '💪', name: 'Exercise', goal: `${at(d.et, todayStr, 60)} min of exercise` },
    { id: 'med', icon: '🧘', name: 'Meditation', goal: '30 min of meditation' },
    { id: 'hrs', icon: '🔥', name: 'Daily Hours', goal: `reach today's target (${fmtH(targetToday)})` },
    { id: 'dtx', icon: '🧹', name: 'Detox Junk', goal: 'tick Detox Junk' },
    { id: 'bth', icon: '🛁', name: 'Daily Bath', goal: 'tick Daily Bath' },
  ];
  if (profileId === 'umang') defs.push({ id: 'nf', icon: '🛡', name: 'Daily check-in', goal: 'tick your daily check-in' });
  return defs.filter((c) => !(c.id === 'wake' && todayStr < (d.wf || todayStr))).map((c) => {
    const todayHit = hit(c.id, todayStr) && !(c.id === 'nf' && d.sl && d.sl[todayStr]);
    const lapsed = !todayHit && ((c.id === 'wake' && wakeClosed) || (c.id === 'nf' && !!(d.sl && d.sl[todayStr])));
    let streak = todayHit ? 1 : 0;
    if (!lapsed) for (let i = 1, day = addDays(todayStr, -1); i < 400 && day >= d.since; i++, day = addDays(day, -1)) { if (hit(c.id, day)) streak++; else break; }
    // v209: yesterday missed + never answered ("count it / let it lapse" in the app) — only the items that can be confirmed after the fact; Daily Bath never judges days before it began.
    const yd = addDays(todayStr, -1), from = c.id === 'bth' ? (d.since > '2026-12-11' ? d.since : '2026-12-11') : d.since;
    const ask = ['dtx', 'bth', 'nf', 'ex', 'med'].includes(c.id) && yd >= from && !hit(c.id, yd) && !(d.rv && d.rv[yd] && d.rv[yd][c.id]) && !(c.id === 'nf' && d.sl && d.sl[yd]);
    return { id: c.id, name: c.name, icon: c.icon, goalText: c.goal, todayHit, lapsed, streak, askYesterday: ask };
  });
}

// Builds the full list of reasons a profile should be reminded today — same conditions as
// computeNotifications() client-side, so a device that never opens the PWA still gets
// pushed the same things an open tab would show as in-app banners.
// v268: what the 9 PM push is FOR. It used to repeat the same standing backlog every single night (81 chapters awaiting revision, lectures past their date,
// "27 days to the exam") next to the one thing that is actually about tonight. Now: tonight's target (unless a timer is running), the diary, open
// challenges -- and the standing backlog only on Sundays, the exam countdown only at milestones. Turn the study lines off with pushPrefs.eveningReminder.
const EXAM_PUSH_DAYS = [30, 21, 14, 10, 7, 5, 3, 2, 1, 0];
function buildReminderReasons(data, profileId, todayIST) {
  const reasons = [];
  const target = effectiveTodayTarget(data, profileId, todayIST);
  const done = hoursOnDate(data, profileId, todayIST);
  const studyOn = !(data.pushPrefs && data.pushPrefs[profileId] && data.pushPrefs[profileId].eveningReminder === false);
  if (studyOn) {
    if (done < target && !timerLive(data, profileId, Date.now())) {
      reasons.push({
        title: `⏰ ${done.toFixed(1)}h of ${target}h logged today`,
        body: "Today's target isn't met yet — still time to log a session.",
      });
    }
    if (new Date(todayIST + 'T00:00:00Z').getUTCDay() === 0) {   // Sunday: the weekly look at what is piling up
      const overdueLectures = lecturesOverdueCount(data, profileId, todayIST);
      if (overdueLectures > 0) {
        reasons.push({
          title: `${overdueLectures} lecture${overdueLectures > 1 ? 's' : ''} past target date`,
          body: 'Check the Planner tab to mark them done or reschedule.',
        });
      }
      const { r1, r2 } = revisionAwaitingCounts(data, profileId);
      if (r1 > 0) {
        reasons.push({
          title: `${r1} chapter${r1 > 1 ? 's' : ''} awaiting 1st revision`,
          body: 'Lecture done, revision not started yet.',
        });
      }
      if (r2 > 0) {
        reasons.push({
          title: `${r2} chapter${r2 > 1 ? 's' : ''} awaiting 2nd revision`,
          body: 'First revision done — keep the cycle going.',
        });
      }
    }
    const examDays = daysUntilExam(data, todayIST);
    if (examDays !== null && EXAM_PUSH_DAYS.includes(examDays)) {
      reasons.push({
        title: examDays === 0 ? 'Exam day' : `${examDays} day${examDays > 1 ? 's' : ''} to the exam`,
        body: 'Final stretch — prioritise revision and mocks.',
      });
    }
  }
  // v139: today's diary is reminded here (9 PM, while there's still time to write it) now that the midnight diary cron's slot is the
  // morning job (check-morning.js). Same strictness as the app: only a CLOSED day counts as filled; honours the diaryReminder switch.
  const diaryPrefOff = data.pushPrefs && data.pushPrefs[profileId] && data.pushPrefs[profileId].diaryReminder === false;
  const todayRefl = data.diaryReflections && data.diaryReflections[profileId] && data.diaryReflections[profileId][todayIST];
  if (!diaryPrefOff && !(todayRefl && todayRefl.closedAt) && hoursOnDate(data, profileId, todayIST) > 0) {
    reasons.push({ title: "Today's diary isn't filled yet", body: 'Close Day from the Diary tab before you sleep.' });
  }
  // v159: challenges still open today (evening nudge). Honours the challengeReminder switch (a pushPrefs entry, so it syncs to Drive).
  const chlPrefOff = data.pushPrefs && data.pushPrefs[profileId] && data.pushPrefs[profileId].challengeReminder === false;
  if (!chlPrefOff) {
    const open = challengeSnapshot(data, profileId, todayIST, (d) => hoursOnDate(data, profileId, d), target).filter((c) => !c.todayHit && !c.lapsed);
    if (open.length) {
      const manual = open.filter((c) => c.id === 'dtx' || c.id === 'bth');
      const detox = manual.length ? manual : null;
      const rest = open.filter((c) => !manual.includes(c));
      const risky = open.filter((c) => c.streak >= 2).sort((a, b) => b.streak - a.streak)[0];
      const warn = risky ? ` 🔥 ${risky.streak}-day ${risky.name} streak ends tonight if you skip it.` : '';
      reasons.push(detox
        ? { title: `${detox.map((c) => c.icon).join('')} Tick ${detox.map((c) => c.name).join(' & ')} before you sleep`, body: (rest.length ? `Still open: ${rest.map((c) => c.name).join(', ')}. ` : '') + 'The day closes at 5 AM — no extensions.' + warn }
        : { title: open.length === 1 ? `${open[0].icon} ${open[0].name} isn't done yet` : `🏁 ${open.length} challenges still open today`,
            body: open.map((c) => c.name).join(', ') + '. The day closes at 5 AM — no extensions.' + warn });
    }
  }
  return reasons;
}

async function getServiceAccountAccessToken(scope) {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const rawKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY || '';
  // Env vars store multi-line PEM keys with literal "\n" sequences rather than real
  // newlines — convert back, but only if that's actually how it was pasted in.
  const privateKey = rawKey.includes('\\n') ? rawKey.replace(/\\n/g, '\n') : rawKey;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({
    iss: email,
    scope,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })}`;
  const signature = crypto
    .createSign('RSA-SHA256')
    .update(unsigned)
    .sign(privateKey)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const jwt = `${unsigned}.${signature}`;

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  if (!resp.ok) {
    // A JWT/invalid_grant error here specifically means the private key needs re-checking —
    // see the note in olympus-handoff conventions about not re-pasting env vars otherwise.
    throw new Error(`Google token exchange failed: ${resp.status} ${await resp.text()}`);
  }
  return (await resp.json()).access_token;
}

async function findDataFileId(accessToken) {
  const q = encodeURIComponent(
    `'${DRIVE_FOLDER_ID}' in parents and name='${DATA_FILE_NAME}' and trashed=false`
  );
  // orderBy=modifiedTime desc — same reasoning as findFile() in api/sync.js (this is a
  // separate, independent implementation of the same lookup, so it needed the same fix
  // applied here too, not just there). Without it, a duplicate same-named file anywhere in
  // the folder means this cron could silently read from (and, worse, write back to) a stale
  // copy instead of the one the app actually uses.
  const resp = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=modifiedTime%20desc&fields=files(id,name,modifiedTime)`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!resp.ok) throw new Error(`Drive search failed: ${resp.status} ${await resp.text()}`);
  const { files } = await resp.json();
  if (!files || !files.length) throw new Error(`${DATA_FILE_NAME} not found in folder ${DRIVE_FOLDER_ID}`);
  if (files.length > 1) {
    console.warn(`Found ${files.length} files named '${DATA_FILE_NAME}' — using the most recently modified one (${files[0].modifiedTime}). Consider deleting the older duplicate(s) manually.`);
  }
  return files[0].id;
}

async function downloadData(accessToken, fileId) {
  const resp = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!resp.ok) throw new Error(`Drive download failed: ${resp.status} ${await resp.text()}`);
  return resp.json();
}

async function uploadData(accessToken, fileId, data) {
  const resp = await fetch(
    `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media`,
    {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }
  );
  if (!resp.ok) throw new Error(`Drive write failed: ${resp.status} ${await resp.text()}`);
  return resp.json();
}

export default async function handler(req, res) {
  // Fail CLOSED, not open — if CRON_SECRET were ever unset (a future config slip, a fresh
  // deploy missing an env var), that's a misconfiguration to surface loudly, not a reason to
  // leave an endpoint that sends real push notifications and writes to the shared Drive file
  // reachable by anyone who finds the URL with no protection at all. Matches the same
  // "always require the token, no if-configured escape hatch" principle now applied
  // consistently across every other endpoint in this app (api/ask.js, api/send-push.js,
  // api/sync.js).
  if (!process.env.CRON_SECRET) {
    res.status(500).json({ error: 'CRON_SECRET is not set on the server' });
    return;
  }
  if (!safeEqual(req.headers.authorization, `Bearer ${process.env.CRON_SECRET}`)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = { today: null, sent: [], skipped: [], errors: [] };
  try {
    const todayIST = todayStrIST();
    result.today = todayIST;

    const accessToken = await getServiceAccountAccessToken('https://www.googleapis.com/auth/drive');
    const fileId = await findDataFileId(accessToken);
    const data = await downloadData(accessToken, fileId);

    // Same spirit as sharedDataHasContent() client-side — refuse to write back anything that
    // doesn't look like real Olympus data, rather than risk clobbering the file with garbage.
    if (!data || typeof data !== 'object' || !data.logs || !data.targets) {
      throw new Error('Downloaded file did not look like valid Olympus data — aborting without writing back.');
    }
    if (!data.pushState) data.pushState = { targetHitDate: {} };
    if (!data.pushState.lastReminderSentDate) data.pushState.lastReminderSentDate = {};
    if (!data.pushSubscriptions) data.pushSubscriptions = {};

    let dirty = false;
    // Track WHICH specific mutations this run makes, rather than mutating `data` in place
    // and writing it back wholesale — see the re-fetch-before-write block below for why.
    const remindedToday = []; // profileIds to stamp with today's date
    const expiredSubProfiles = []; // profileIds whose subscription should be dropped

    for (const profileId of PROFILE_IDS) {
      const reasons = buildReminderReasons(data, profileId, todayIST);

      if (reasons.length === 0) {
        result.skipped.push({ profileId, reason: 'nothing due' });
        continue;
      }
      if (data.pushState.lastReminderSentDate[profileId] === todayIST) {
        result.skipped.push({ profileId, reason: 'already reminded today' });
        continue;
      }
      const subscription = data.pushSubscriptions[profileId];
      if (!subscription) {
        result.skipped.push({ profileId, reason: 'not subscribed' });
        continue;
      }

      // One reason: keep its own specific title/body (unchanged from before this feature).
      // Multiple: a single combined notification listing all of them, rather than sending
      // several pushes back to back — same one-per-profile-per-day cadence as always.
      const { title, body } = reasons.length === 1
        ? reasons[0]
        : { title: 'Olympus Reminder', body: reasons.map((r) => `• ${r.title}`).join('\n') };

      const payload = JSON.stringify({
        title,
        body,
        data: { url: './' },
      });
      try {
        // v139: urgency 'high' + a TTL -- with the default (normal) Android's Doze mode can hold a push back for a long time, which was the
        // "reminder came late" symptom; the TTL makes a stale one expire instead of arriving hours later.
        await webpush.sendNotification(subscription, payload, { urgency: 'high', TTL: 14400 });
        remindedToday.push(profileId);
        dirty = true;
        result.sent.push({ profileId, reasons: reasons.map((r) => r.title) });
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          expiredSubProfiles.push(profileId);
          dirty = true;
          result.skipped.push({ profileId, reason: 'subscription expired, cleared' });
        } else {
          result.errors.push({ profileId, error: err.message });
        }
      }
    }

    // Re-fetch and patch onto a FRESH copy rather than writing back `data` (downloaded at the
    // very start of this run, before the webpush round-trips above — each one a chance for
    // either profile's device to have saved a real change via the normal app path in the
    // meantime). Writing back the original stale snapshot would silently discard anything that
    // landed in that window — and reminders fire in the evening, exactly when study sessions
    // are actively being logged, so this window mattering in practice isn't a remote edge case.
    // Only the two fields this cron actually owns get patched in; everything else comes from
    // whatever is currently on Drive right now, not from the start-of-run snapshot.
    if (dirty) {
      let writeTarget = data;
      try {
        const fresh = await downloadData(accessToken, fileId);
        if (fresh && typeof fresh === 'object' && fresh.logs && fresh.targets) {
          if (!fresh.pushState) fresh.pushState = { targetHitDate: {} };
          if (!fresh.pushState.lastReminderSentDate) fresh.pushState.lastReminderSentDate = {};
          if (!fresh.pushSubscriptions) fresh.pushSubscriptions = {};
          remindedToday.forEach((profileId) => { fresh.pushState.lastReminderSentDate[profileId] = todayIST; });
          expiredSubProfiles.forEach((profileId) => { delete fresh.pushSubscriptions[profileId]; });
          writeTarget = fresh;
        } else {
          console.warn('Re-fetch before write looked invalid — falling back to the start-of-run snapshot (small risk of clobbering a concurrent change).');
        }
      } catch (err) {
        console.warn('Re-fetch before write failed — falling back to the start-of-run snapshot:', err.message);
      }
      await uploadData(accessToken, fileId, writeTarget);
    }

    res.status(200).json(result);
  } catch (err) {
    console.error('check-reminders failed:', err);
    res.status(500).json({ error: err.message, partial: result });
  }
}
