/* ===========================================================
   Erbium Exclusive: backend  (worker/premium.js)
   Cloudflare Worker + D1.  Saare routes: /api/premium/...
   =========================================================== */

/* ---------- 1. CONFIG: apne table / column naam yahan badlo ---------- */
const T = {
  expenses: {
    table: 'expenses',
    user: 'user_id',
    group: 'group_id',      // personal expense = group_id NULL
    category: 'category',
    amount: 'amount',
    paidBy: 'paid_by',
    title: 'title',
    date: 'created_at',     // epoch milliseconds (INTEGER)
    trip: 'trip_id',        // naya column (schema.sql ke aakhri step mein)
  },
  members: { table: 'group_members', group: 'group_id', user: 'user_id' },
};

const PLANS = {
  monthly: { price: 49, days: 30 },    // prices tum decide karo
  yearly: { price: 399, days: 365 },
};
const FREE_RECEIPTS = 2;               // free user: mahine ki receipts
const BOOST_DAYS = 7;
const BOOSTS_PER_MONTH = 2;            // ek premium user mahine mein kitne boost de sakta hai
const SCAN_PER_DAY = 20;               // AI scanner ka daily cap (cost control)
const FREE_THEMES = ['default', 'dark'];
const EXCLUSIVE_THEMES = ['doomsday', 'neon', 'midnight', 'sakura'];
const SCAN_MODEL = 'claude-haiku-5-5'; // accuracy kam lage to 'claude-sonnet-5-5' try karo
const CRON_WRAPPED = '30 0 1-3 * *';   // wrangler.toml ke cron se exact match hona chahiye

const DAY = 86400000;
const IST = 5.5 * 3600 * 1000;

/* ---------- 2. LOGIN: yahan apna auth jodo ---------- */
async function getUser(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const idToken = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!idToken) return null;

  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_API_KEY}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken }),
    }
  );
  if (!res.ok) return null;
  const data = await res.json();
  const user = data.users?.[0];
  return user ? { id: user.localId } : null;
}
const isAdmin = (env, id) => (env.ADMIN_USER_IDS || '').split(',').map((s) => s.trim()).includes(String(id));

/* ---------- 3. Chhote helpers ---------- */
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const err = (msg, status = 400, extra = {}) => json({ error: msg, ...extra }, status);
const round2 = (n) => Math.round(n * 100) / 100;
const monthKey = (t = Date.now()) => new Date(t + IST).toISOString().slice(0, 7);
const dayKey = (t = Date.now()) => new Date(t + IST).toISOString().slice(0, 10);
function monthRange(key) {
  const [y, m] = key.split('-').map(Number);
  return [Date.UTC(y, m - 1, 1) - IST, Date.UTC(y, m, 1) - IST];
}
function prevMonthKey(now) {
  const d = new Date(now + IST);
  return monthKey(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - IST - DAY);
}
const meter = (spent, budget) => {
  const percent = budget > 0 ? Math.round((spent / budget) * 100) : 0;
  return { percent, level: percent >= 100 ? 'over' : percent >= 80 ? 'red' : percent >= 50 ? 'yellow' : 'green' };
};

const notifyStmt = (env, uid, type, title, body = '', data = null) =>
  env.DB.prepare('INSERT INTO notifications(user_id,type,title,body,data,created_at) VALUES(?,?,?,?,?,?)')
    .bind(String(uid), type, title, body, data ? JSON.stringify(data) : null, Date.now());

async function notifyGroup(env, gid, exceptUid, type, title, body) {
  const M = T.members;
  const mem = await env.DB.prepare(`SELECT ${M.user} AS u FROM ${M.table} WHERE ${M.group}=?`).bind(gid).all();
  const st = mem.results.filter((r) => String(r.u) !== String(exceptUid)).map((r) => notifyStmt(env, r.u, type, title, body, { groupId: gid }));
  if (st.length) await env.DB.batch(st);
}

/* ---------- 4. Premium checks (sab server par) ---------- */
async function premiumUntil(env, uid) {
  const r = await env.DB.prepare('SELECT premium_until AS u FROM premium WHERE user_id=?').bind(uid).first();
  return r ? r.u : 0;
}
const hasPremium = async (env, uid) => (await premiumUntil(env, uid)) > Date.now();

async function isMember(env, uid, gid) {
  const M = T.members;
  return !!(await env.DB.prepare(`SELECT 1 AS x FROM ${M.table} WHERE ${M.group}=? AND ${M.user}=?`).bind(gid, uid).first());
}
async function sharesGroup(env, a, b) {
  const M = T.members;
  return !!(await env.DB.prepare(
    `SELECT 1 AS x FROM ${M.table} x JOIN ${M.table} y ON x.${M.group}=y.${M.group} WHERE x.${M.user}=? AND y.${M.user}=? LIMIT 1`
  ).bind(a, b).first());
}
async function groupBoosted(env, gid) {
  return !!(await env.DB.prepare('SELECT 1 AS x FROM boosts WHERE group_id=? AND ends_at>? LIMIT 1').bind(gid, Date.now()).first());
}
// Group features: user member ho AND (user premium ho YA group boosted ho)
async function hasAccess(env, uid, gid) {
  if (!(await isMember(env, uid, gid))) return false;
  return (await hasPremium(env, uid)) || (await groupBoosted(env, gid));
}

// Free limit ka atomic counter: limit se upar jaye to false
async function bump(env, table, keyCol, uid, key, limit) {
  const r = await env.DB.prepare(
    `INSERT INTO ${table}(user_id,${keyCol},count) VALUES(?,?,1) ON CONFLICT(user_id,${keyCol}) DO UPDATE SET count=count+1 WHERE count<?`
  ).bind(uid, key, limit).run();
  return r.meta.changes > 0;
}

/* ---------- 5. Router ---------- */
export async function handlePremium(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/premium/')) return null;
  const path = url.pathname.slice('/api/premium'.length);
  const m = request.method;
  const user = await getUser(request, env);
  if (!user) return err('Pehle login karo', 401);
  const uid = String(user.id);
  let body = {};
  if (m === 'POST' || m === 'PUT') {
    try { body = await request.json(); } catch { body = {}; }
  }
  let r;
  try {
    if (m === 'GET' && path === '/me') return await me(env, uid);

    // payments
    if (m === 'POST' && path === '/pay/create') return await payCreate(env, uid, body);
    if (m === 'POST' && path === '/pay/submit') return await paySubmit(env, uid, body);
    if (m === 'GET' && path === '/admin/payments') {
      if (!isAdmin(env, uid)) return err('Sirf admin', 403);
      return await adminList(env, url.searchParams.get('status') || 'pending');
    }
    if (m === 'POST' && (r = path.match(/^\/admin\/payments\/(\d+)\/(approve|reject)$/))) {
      if (!isAdmin(env, uid)) return err('Sirf admin', 403);
      return await adminDecide(env, Number(r[1]), r[2], body);
    }

    // receipts, themes, badge
    if (m === 'POST' && path === '/receipt/consume') return await receiptConsume(env, uid);
    if (m === 'PUT' && path === '/theme') return await setTheme(env, uid, body);
    if (m === 'GET' && path === '/badges') return await badges(env, url);

    // AI scanner
    if (m === 'POST' && path === '/scan') return await scan(env, uid, body);

    // squad boost + trips
    if ((r = path.match(/^\/groups\/([^/]+)\/(boost|status|trips)$/))) {
      const gid = decodeURIComponent(r[1]);
      if (r[2] === 'boost' && m === 'POST') return await boost(env, uid, gid);
      if (r[2] === 'status' && m === 'GET') return await groupStatus(env, uid, gid);
      if (r[2] === 'trips' && m === 'POST') return await tripCreate(env, uid, gid, body);
      if (r[2] === 'trips' && m === 'GET') return await tripList(env, uid, gid);
    }
    if (m === 'POST' && (r = path.match(/^\/groups\/([^/]+)\/trips\/(\d+)\/check$/))) {
      return await tripCheck(env, uid, decodeURIComponent(r[1]), Number(r[2]));
    }

    // spending guard
    if (m === 'GET' && path === '/limits') return await limitsGet(env, uid);
    if (m === 'PUT' && path === '/limits') return await limitsSet(env, uid, body);
    if (m === 'POST' && path === '/guard/check') return await guardCheck(env, uid, body);

    // reminders + notifications
    if (m === 'GET' && path === '/reminders') return await remindersList(env, uid);
    if (m === 'POST' && path === '/reminders') return await reminderCreate(env, uid, body);
    if (m === 'POST' && (r = path.match(/^\/reminders\/(\d+)\/(done|snooze)$/))) {
      return await reminderAct(env, uid, Number(r[1]), r[2], body);
    }
    if (m === 'GET' && path === '/notifications') return await notifList(env, uid);
    if (m === 'POST' && path === '/notifications/read') return await notifRead(env, uid);

    // wrapped
    if (m === 'GET' && path === '/wrapped') return await wrappedList(env, uid);
    if (m === 'GET' && (r = path.match(/^\/wrapped\/(\d+)$/))) return await wrappedGet(env, uid, Number(r[1]));
  } catch (e) {
    console.error(e);
    return err('Server error, thodi der baad try karo', 500);
  }
  return err('Not found', 404);
}

/* ---------- 6. Me (status) ---------- */
async function me(env, uid) {
  const until = await premiumUntil(env, uid);
  const premium = until > Date.now();
  const month = monthKey();
  const ru = await env.DB.prepare('SELECT count AS c FROM receipt_usage WHERE user_id=? AND month=?').bind(uid, month).first();
  const st = await env.DB.prepare('SELECT theme FROM user_settings WHERE user_id=?').bind(uid).first();
  const bu = await env.DB.prepare('SELECT COUNT(*) AS c FROM boosts WHERE boosted_by=? AND starts_at>=?').bind(uid, monthRange(month)[0]).first();
  let theme = (st && st.theme) || 'default';
  if (!premium && !FREE_THEMES.includes(theme)) theme = 'default';
  return json({
    premium,
    premiumUntil: premium ? until : null,
    receipts: { used: ru ? ru.c : 0, limit: premium ? null : FREE_RECEIPTS },
    theme,
    boostsLeft: premium ? Math.max(0, BOOSTS_PER_MONTH - bu.c) : 0,
    isAdmin: isAdmin(env, uid),
    plans: PLANS,
  });
}

/* ---------- 7. Manual UPI payments ---------- */
async function payCreate(env, uid, b) {
  const plan = PLANS[b.plan];
  if (!plan) return err('Galat plan');
  const today = await env.DB.prepare('SELECT COUNT(*) AS c FROM payments WHERE user_id=? AND created_at>?').bind(uid, Date.now() - DAY).first();
  if (today.c >= 10) return err('Aaj ke liye bahut requests, kal try karo', 429);

  // unique amount: price + random paise (jaise 49.37), taaki payment pehchana ja sake
  let paise = 0;
  for (let i = 0; i < 20; i++) {
    const cand = plan.price * 100 + 1 + Math.floor(Math.random() * 99);
    const clash = await env.DB.prepare("SELECT 1 AS x FROM payments WHERE amount_paise=? AND status IN ('created','pending')").bind(cand).first();
    if (!clash) { paise = cand; break; }
  }
  if (!paise) return err('Abhi busy hai, thodi der baad try karo', 503);

  const res = await env.DB.prepare('INSERT INTO payments(user_id,plan,amount_paise,created_at) VALUES(?,?,?,?)').bind(uid, b.plan, paise, Date.now()).run();
  const id = res.meta.last_row_id;
  const amount = (paise / 100).toFixed(2);
  const upiLink =
    `upi://pay?pa=${encodeURIComponent(env.UPI_ID)}&pn=${encodeURIComponent(env.PAYEE_NAME || 'Erbium')}` +
    `&am=${amount}&cu=INR&tn=${encodeURIComponent('Erbium Exclusive ' + id)}`;
  return json({ id, amount: Number(amount), upiLink });
}

async function paySubmit(env, uid, b) {
  const utr = String(b.utr || '').trim();
  if (!/^\d{12}$/.test(utr)) return err('UTR 12 digit ka hona chahiye');
  const p = await env.DB.prepare('SELECT * FROM payments WHERE id=? AND user_id=?').bind(Number(b.payment_id), uid).first();
  if (!p || p.status !== 'created') return err('Payment nahi mila ya pehle hi submit ho chuka hai');
  const recent = await env.DB.prepare("SELECT COUNT(*) AS c FROM payments WHERE user_id=? AND status IN ('pending','rejected') AND created_at>?").bind(uid, Date.now() - DAY).first();
  if (recent.c >= 5) return err('Aaj bahut submissions ho gaye, kal try karo', 429);
  try {
    await env.DB.prepare("UPDATE payments SET utr=?, status='pending' WHERE id=? AND status='created'").bind(utr, p.id).run();
  } catch (e) {
    if (String(e).includes('UNIQUE')) return err('Ye UTR pehle use ho chuka hai');
    throw e;
  }
  const admins = (env.ADMIN_USER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (admins.length) {
    await env.DB.batch(admins.map((a) => notifyStmt(env, a, 'admin', 'Naya payment pending', `Rs ${(p.amount_paise / 100).toFixed(2)} (${p.plan})`)));
  }
  return json({ ok: true, status: 'pending' });
}

async function adminList(env, status) {
  const rows = await env.DB.prepare(
    'SELECT id,user_id,plan,amount_paise,utr,status,created_at FROM payments WHERE status=? ORDER BY created_at DESC LIMIT 100'
  ).bind(status).all();
  return json({ payments: rows.results });
}

async function adminDecide(env, id, action, b) {
  const p = await env.DB.prepare("SELECT * FROM payments WHERE id=? AND status='pending'").bind(id).first();
  if (!p) return err('Pending payment nahi mila', 404);
  const now = Date.now();
  if (action === 'reject') {
    await env.DB.batch([
      env.DB.prepare("UPDATE payments SET status='rejected', note=?, decided_at=? WHERE id=? AND status='pending'").bind(String(b.reason || '').slice(0, 200), now, id),
      notifyStmt(env, p.user_id, 'payment', 'Payment verify nahi hua', b.reason || 'UTR ya amount match nahi hua. Dobara try karo.'),
    ]);
    return json({ ok: true });
  }
  const plan = PLANS[p.plan];
  const until = Math.max(now, await premiumUntil(env, p.user_id)) + plan.days * DAY;
  await env.DB.batch([
    env.DB.prepare("UPDATE payments SET status='approved', decided_at=? WHERE id=? AND status='pending'").bind(now, id),
    env.DB.prepare('INSERT INTO premium(user_id,premium_until,created_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET premium_until=excluded.premium_until').bind(p.user_id, until, now),
    notifyStmt(env, p.user_id, 'payment', 'Erbium Exclusive on ho gaya', 'Saare premium features unlock ho gaye.'),
  ]);
  return json({ ok: true, premiumUntil: until });
}

/* ---------- 8. Receipts, themes, badge ---------- */
async function receiptConsume(env, uid) {
  if (await hasPremium(env, uid)) return json({ ok: true, unlimited: true });
  const ok = await bump(env, 'receipt_usage', 'month', uid, monthKey(), FREE_RECEIPTS);
  if (!ok) return err(`Free plan mein mahine ki ${FREE_RECEIPTS} receipts poori ho gayi. Unlimited ke liye Erbium Exclusive lo.`, 402, { upgrade: true });
  return json({ ok: true });
}

async function setTheme(env, uid, b) {
  const t = String(b.theme || '');
  if (![...FREE_THEMES, ...EXCLUSIVE_THEMES].includes(t)) return err('Galat theme');
  if (EXCLUSIVE_THEMES.includes(t) && !(await hasPremium(env, uid))) {
    return err('Ye theme Erbium Exclusive ke liye hai', 402, { upgrade: true });
  }
  await env.DB.prepare('INSERT INTO user_settings(user_id,theme) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET theme=excluded.theme').bind(uid, t).run();
  return json({ ok: true, theme: t });
}

async function badges(env, url) {
  const ids = (url.searchParams.get('ids') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 90); // D1 limit: 100 params
  if (!ids.length) return json({ premium: [] });
  const q = ids.map(() => '?').join(',');
  const r = await env.DB.prepare(`SELECT user_id FROM premium WHERE premium_until>? AND user_id IN (${q})`).bind(Date.now(), ...ids).all();
  return json({ premium: r.results.map((x) => x.user_id) });
}

/* ---------- 9. AI Bill Scanner ---------- */
const SCAN_PROMPT =
  'Ye ek bill ya receipt ki photo hai. Sirf valid JSON do, aur kuch nahi: ' +
  '{"merchant": string, "date": "YYYY-MM-DD" ya null, "items": [{"name": string, "qty": number, "price": number}], "tax": number, "total": number}. ' +
  'price = us item ki line total (rupees mein). Kuch padh na sako to items khaali rakho.';

async function scan(env, uid, b) {
  const { image, mediaType, groupId } = b;
  if (!image || String(image).length > 2000000) return err('Photo chhoti karo (max ~1.5 MB)');
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mediaType)) return err('Sirf jpg, png ya webp');
  const allowed = groupId ? await hasAccess(env, uid, String(groupId)) : await hasPremium(env, uid);
  if (!allowed) return err('AI Bill Scanner Erbium Exclusive ke liye hai', 402, { upgrade: true });
  if (!(await bump(env, 'scan_usage', 'day', uid, dayKey(), SCAN_PER_DAY))) return err('Aaj ke scans poore ho gaye, kal try karo', 429);

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: SCAN_MODEL,
      max_tokens: 1000,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: image } },
        { type: 'text', text: SCAN_PROMPT },
      ] }],
    }),
  });
  if (!res.ok) { console.error('scan api', res.status, await res.text()); return err('Scan fail hua, dobara try karo', 502); }
  const data = await res.json();
  const text = (data.content || []).map((c) => c.text || '').join('').replace(/```json|```/g, '').trim();
  let bill;
  try { bill = JSON.parse(text); } catch { return err('Bill clear nahi hai, dobara try karo', 422); }

  const items = (Array.isArray(bill.items) ? bill.items : []).slice(0, 100).map((i) => ({
    name: String(i.name || '').slice(0, 80), qty: Number(i.qty) || 1, price: round2(Number(i.price) || 0),
  }));
  const tax = round2(Number(bill.tax) || 0);
  const total = round2(Number(bill.total) || 0);
  const itemsSum = round2(items.reduce((s, i) => s + i.price, 0));
  return json({
    merchant: String(bill.merchant || '').slice(0, 80),
    date: /^\d{4}-\d{2}-\d{2}$/.test(bill.date || '') ? bill.date : null,
    items, tax, total, itemsSum,
    mismatch: Math.abs(itemsSum + tax - total) > 1,   // sum match na ho to user ko warn karo
  });
}

/* ---------- 10. Squad Boost, Trips, Budget Meter ---------- */
async function boost(env, uid, gid) {
  if (!(await hasPremium(env, uid))) return err('Boost sirf premium user kar sakta hai', 402, { upgrade: true });
  if (!(await isMember(env, uid, gid))) return err('Tum is group ke member nahi ho', 403);
  const now = Date.now();
  const active = await env.DB.prepare('SELECT ends_at FROM boosts WHERE group_id=? AND ends_at>? ORDER BY ends_at DESC LIMIT 1').bind(gid, now).first();
  if (active) return err('Ye group pehle se boosted hai', 409, { endsAt: active.ends_at });
  const used = await env.DB.prepare('SELECT COUNT(*) AS c FROM boosts WHERE boosted_by=? AND starts_at>=?').bind(uid, monthRange(monthKey())[0]).first();
  if (used.c >= BOOSTS_PER_MONTH) return err('Is mahine ke boosts khatam ho gaye', 429);
  const ends = now + BOOST_DAYS * DAY;
  await env.DB.prepare('INSERT INTO boosts(group_id,boosted_by,starts_at,ends_at) VALUES(?,?,?,?)').bind(gid, uid, now, ends).run();
  await notifyGroup(env, gid, uid, 'boost', 'Group boost ho gaya', `Agle ${BOOST_DAYS} din AI scanner, trips aur budget meter sabke liye on hain.`);
  return json({ ok: true, endsAt: ends });
}

async function groupStatus(env, uid, gid) {
  if (!(await isMember(env, uid, gid))) return err('Tum is group ke member nahi ho', 403);
  const b = await env.DB.prepare('SELECT ends_at FROM boosts WHERE group_id=? AND ends_at>? ORDER BY ends_at DESC LIMIT 1').bind(gid, Date.now()).first();
  return json({ boosted: !!b, endsAt: b ? b.ends_at : null, access: await hasAccess(env, uid, gid) });
}

async function tripCreate(env, uid, gid, b) {
  if (!(await hasAccess(env, uid, gid))) return err('Trips ke liye premium ya group boost chahiye', 402, { upgrade: true });
  const name = String(b.name || '').trim().slice(0, 60);
  const budget = Number(b.budget);
  if (!name || !(budget > 0)) return err('Trip ka naam aur budget (0 se zyada) chahiye');
  const res = await env.DB.prepare('INSERT INTO trips(group_id,name,start_date,end_date,budget,created_by,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(gid, name, b.startDate || null, b.endDate || null, budget, uid, Date.now()).run();
  return json({ ok: true, id: res.meta.last_row_id });
}

async function tripSpent(env, gid, tid) {
  const E = T.expenses;
  const r = await env.DB.prepare(`SELECT COALESCE(SUM(${E.amount}),0) AS s FROM ${E.table} WHERE ${E.trip}=? AND ${E.group}=?`).bind(tid, gid).first();
  return round2(r.s);
}

async function tripList(env, uid, gid) {
  if (!(await hasAccess(env, uid, gid))) return err('Trips ke liye premium ya group boost chahiye', 402, { upgrade: true });
  const E = T.expenses;
  const trips = await env.DB.prepare('SELECT id,name,start_date,end_date,budget FROM trips WHERE group_id=? ORDER BY id DESC LIMIT 50').bind(gid).all();
  const sums = await env.DB.prepare(`SELECT ${E.trip} AS t, COALESCE(SUM(${E.amount}),0) AS s FROM ${E.table} WHERE ${E.group}=? AND ${E.trip} IS NOT NULL GROUP BY ${E.trip}`).bind(gid).all();
  const map = Object.fromEntries(sums.results.map((x) => [x.t, x.s]));
  return json({ trips: trips.results.map((t) => { const spent = round2(map[t.id] || 0); return { ...t, spent, ...meter(spent, t.budget) }; }) });
}

// Trip mein expense add hone ke baad client ye call kare: 80% aur 100% par group ko notification (ek baar)
async function tripCheck(env, uid, gid, tid) {
  if (!(await hasAccess(env, uid, gid))) return err('Access nahi hai', 402, { upgrade: true });
  const trip = await env.DB.prepare('SELECT * FROM trips WHERE id=? AND group_id=?').bind(tid, gid).first();
  if (!trip) return err('Trip nahi mila', 404);
  const spent = await tripSpent(env, gid, tid);
  const mt = meter(spent, trip.budget);
  for (const [lvl, min] of [['warn80', 80], ['over100', 100]]) {
    if (mt.percent < min) continue;
    const r = await env.DB.prepare('INSERT OR IGNORE INTO trip_alerts(trip_id,level) VALUES(?,?)').bind(tid, lvl).run();
    if (r.meta.changes > 0) {
      await notifyGroup(env, gid, null, 'trip_budget',
        lvl === 'over100' ? `${trip.name}: budget poora ho gaya` : `${trip.name}: budget ka 80% use ho gaya`,
        `${spent} / ${trip.budget}`);
    }
  }
  return json({ spent, budget: trip.budget, ...mt });
}

/* ---------- 11. Personal Spending Guard ---------- */
async function spentByCategory(env, uid, month) {
  const E = T.expenses;
  const [from, to] = monthRange(month);
  const r = await env.DB.prepare(
    `SELECT ${E.category} AS c, COALESCE(SUM(${E.amount}),0) AS s FROM ${E.table} WHERE ${E.user}=? AND ${E.group} IS NULL AND ${E.date}>=? AND ${E.date}<? GROUP BY ${E.category}`
  ).bind(uid, from, to).all();
  return Object.fromEntries(r.results.map((x) => [x.c, x.s]));
}

async function limitsGet(env, uid) {
  if (!(await hasPremium(env, uid))) return err('Spending Guard Erbium Exclusive ke liye hai', 402, { upgrade: true });
  const rows = await env.DB.prepare('SELECT category, monthly_limit FROM spending_limits WHERE user_id=? ORDER BY category').bind(uid).all();
  const spent = await spentByCategory(env, uid, monthKey());
  return json({ limits: rows.results.map((l) => {
    const s = round2(spent[l.category] || 0);
    const percent = Math.round((s / l.monthly_limit) * 100);
    return { category: l.category, limit: l.monthly_limit, spent: s, percent, level: percent >= 100 ? 'over' : percent >= 80 ? 'warn' : 'ok' };
  }) });
}

async function limitsSet(env, uid, b) {
  if (!(await hasPremium(env, uid))) return err('Spending Guard Erbium Exclusive ke liye hai', 402, { upgrade: true });
  const category = String(b.category || '').trim().slice(0, 40);
  const limit = Number(b.limit);
  if (!category) return err('Category chahiye');
  if (!(limit > 0)) {   // 0 ya khaali = limit hata do
    await env.DB.prepare('DELETE FROM spending_limits WHERE user_id=? AND category=?').bind(uid, category).run();
    return json({ ok: true, removed: true });
  }
  await env.DB.prepare('INSERT INTO spending_limits(user_id,category,monthly_limit) VALUES(?,?,?) ON CONFLICT(user_id,category) DO UPDATE SET monthly_limit=excluded.monthly_limit').bind(uid, category, limit).run();
  return json({ ok: true });
}

// Personal expense add hone ke baad client ye call kare
async function guardCheck(env, uid, b) {
  if (!(await hasPremium(env, uid))) return json({ status: 'off' });
  const category = String(b.category || '').trim();
  const lim = await env.DB.prepare('SELECT monthly_limit AS l FROM spending_limits WHERE user_id=? AND category=?').bind(uid, category).first();
  if (!lim) return json({ status: 'none' });
  const month = monthKey();
  const spent = round2((await spentByCategory(env, uid, month))[category] || 0);
  const percent = Math.round((spent / lim.l) * 100);
  const status = percent >= 100 ? 'over' : percent >= 80 ? 'warn' : 'ok';
  if (status !== 'ok') {
    const r = await env.DB.prepare('INSERT OR IGNORE INTO guard_alerts(user_id,category,month,level) VALUES(?,?,?,?)').bind(uid, category, month, status).run();
    if (r.meta.changes > 0) {
      await notifyStmt(env, uid, 'guard',
        status === 'over' ? `${category}: monthly limit cross ho gayi` : `${category}: limit ka ${percent}% use ho gaya`,
        `${spent} / ${lim.l}`).run();
    }
  }
  return json({ status, spent, limit: lim.l, percent });
}

/* ---------- 12. Reminder cards + notifications ---------- */
async function remindersList(env, uid) {
  const r = await env.DB.prepare("SELECT id,target_user_id,type,text,due_at,repeat,status FROM reminders WHERE user_id=? AND status IN ('pending','sent') ORDER BY due_at LIMIT 100").bind(uid).all();
  return json({ reminders: r.results });
}

async function reminderCreate(env, uid, b) {
  if (!(await hasPremium(env, uid))) return err('Reminder cards Erbium Exclusive ke liye hain', 402, { upgrade: true });
  const text = String(b.text || '').trim().slice(0, 200);
  const due = Number(b.due_at);
  if (!text || !due || due < Date.now() - 60000) return err('Text aur aage ka time chahiye');
  const cnt = await env.DB.prepare("SELECT COUNT(*) AS c FROM reminders WHERE user_id=? AND status='pending'").bind(uid).first();
  if (cnt.c >= 50) return err('Max 50 pending reminders', 429);
  const type = ['custom', 'settle', 'bill'].includes(b.type) ? b.type : 'custom';
  const repeat = ['none', 'daily', 'weekly', 'monthly'].includes(b.repeat) ? b.repeat : 'none';
  let target = null;
  if (b.target_user_id && String(b.target_user_id) !== uid) {
    if (!(await sharesGroup(env, uid, String(b.target_user_id)))) return err('Is user ke saath koi common group nahi hai', 403);
    target = String(b.target_user_id);
  }
  const res = await env.DB.prepare('INSERT INTO reminders(user_id,target_user_id,type,text,due_at,repeat) VALUES(?,?,?,?,?,?)').bind(uid, target, type, text, due, repeat).run();
  return json({ ok: true, id: res.meta.last_row_id });
}

async function reminderAct(env, uid, id, action, b) {
  if (action === 'done') {
    await env.DB.prepare("UPDATE reminders SET status='done' WHERE id=? AND user_id=?").bind(id, uid).run();
  } else {
    const mins = Math.min(Math.max(Number(b.minutes) || 60, 5), 7 * 24 * 60);
    await env.DB.prepare("UPDATE reminders SET status='pending', due_at=? WHERE id=? AND user_id=?").bind(Date.now() + mins * 60000, id, uid).run();
  }
  return json({ ok: true });
}

async function notifList(env, uid) {
  const r = await env.DB.prepare('SELECT id,type,title,body,data,read,created_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 30').bind(uid).all();
  const u = await env.DB.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id=? AND read=0').bind(uid).first();
  return json({ items: r.results, unread: u.c });
}
async function notifRead(env, uid) {
  await env.DB.prepare('UPDATE notifications SET read=1 WHERE user_id=? AND read=0').bind(uid).run();
  return json({ ok: true });
}

/* ---------- 13. Wrapped: dekhna ---------- */
const WRAPPED_VISIBLE =
  "((w.scope='personal' AND w.owner_id=?1) OR (w.scope='group' AND w.owner_id IN (SELECT " + T.members.group + ' FROM ' + T.members.table + ' WHERE ' + T.members.user + '=?1)))';

async function wrappedList(env, uid) {
  const r = await env.DB.prepare(
    `SELECT w.id, w.scope, w.owner_id, w.period FROM wrapped w WHERE ${WRAPPED_VISIBLE} AND w.data != '{"empty":true}' ORDER BY w.created_at DESC, w.id DESC LIMIT 30`
  ).bind(uid).all();
  return json({ items: r.results });
}
async function wrappedGet(env, uid, id) {
  const w = await env.DB.prepare(`SELECT w.id, w.scope, w.owner_id, w.period, w.data FROM wrapped w WHERE w.id=?2 AND ${WRAPPED_VISIBLE}`).bind(uid, id).first();
  if (!w) return err('Wrapped nahi mila', 404);
  return json({ id: w.id, scope: w.scope, period: w.period, data: JSON.parse(w.data) });
}

/* ---------- 14. Cron jobs ---------- */
export async function scheduled(event, env) {
  const now = event.scheduledTime || Date.now();
  if (event.cron === CRON_WRAPPED) return generateWrapped(env, now);
  // har ghante: purane 'created' payments expire + due reminders bhejo
  await env.DB.prepare("UPDATE payments SET status='expired' WHERE status='created' AND created_at<?").bind(now - DAY).run();
  await fireReminders(env, now);
}

function nextDue(due, repeat, now) {
  const step = { daily: DAY, weekly: 7 * DAY, monthly: 30 * DAY }[repeat];
  if (!step) return null;
  let n = due;
  while (n <= now) n += step;
  return n;
}

async function fireReminders(env, now) {
  const rows = (await env.DB.prepare("SELECT * FROM reminders WHERE status='pending' AND due_at<=? LIMIT 200").bind(now).all()).results;
  if (!rows.length) return;
  const st = [];
  for (const r of rows) {
    const to = r.target_user_id || r.user_id;
    st.push(notifyStmt(env, to, 'reminder', r.type === 'settle' ? 'Settle-up reminder' : 'Reminder', r.text, { reminderId: r.id, from: r.user_id }));
    const nxt = nextDue(r.due_at, r.repeat, now);
    st.push(nxt
      ? env.DB.prepare('UPDATE reminders SET due_at=? WHERE id=?').bind(nxt, r.id)
      : env.DB.prepare("UPDATE reminders SET status='sent' WHERE id=?").bind(r.id));
  }
  await env.DB.batch(st);
}

/* ---------- 15. Wrapped: banana (har mahine group, har 3rd mahine personal) ---------- */
async function groupStats(env, g, from, to) {
  const E = T.expenses;
  const w = `${E.group}=? AND ${E.date}>=? AND ${E.date}<?`;
  const tot = await env.DB.prepare(`SELECT COALESCE(SUM(${E.amount}),0) AS total, COUNT(*) AS n FROM ${E.table} WHERE ${w}`).bind(g, from, to).first();
  if (!tot.n) return null;
  const cats = await env.DB.prepare(`SELECT ${E.category} AS category, SUM(${E.amount}) AS total FROM ${E.table} WHERE ${w} GROUP BY ${E.category} ORDER BY total DESC LIMIT 3`).bind(g, from, to).all();
  const big = await env.DB.prepare(`SELECT ${E.title} AS title, ${E.amount} AS amount FROM ${E.table} WHERE ${w} ORDER BY ${E.amount} DESC LIMIT 1`).bind(g, from, to).first();
  const payer = await env.DB.prepare(`SELECT ${E.paidBy} AS user, SUM(${E.amount}) AS total FROM ${E.table} WHERE ${w} GROUP BY ${E.paidBy} ORDER BY total DESC LIMIT 1`).bind(g, from, to).first();
  const day = await env.DB.prepare(`SELECT date(${E.date}/1000+19800,'unixepoch') AS day, SUM(${E.amount}) AS total FROM ${E.table} WHERE ${w} GROUP BY day ORDER BY total DESC LIMIT 1`).bind(g, from, to).first();
  return { total: round2(tot.total), count: tot.n, topCategories: cats.results, biggest: big, topPayer: payer, busiestDay: day };
}

async function personalStats(env, uid, from, to, prevFrom, months) {
  const E = T.expenses;
  const w = `${E.user}=? AND ${E.group} IS NULL AND ${E.date}>=? AND ${E.date}<?`;
  const tot = await env.DB.prepare(`SELECT COALESCE(SUM(${E.amount}),0) AS total, COUNT(*) AS n FROM ${E.table} WHERE ${w}`).bind(uid, from, to).first();
  if (!tot.n) return null;
  const cats = await env.DB.prepare(`SELECT ${E.category} AS category, SUM(${E.amount}) AS total FROM ${E.table} WHERE ${w} GROUP BY ${E.category} ORDER BY total DESC LIMIT 3`).bind(uid, from, to).all();
  const big = await env.DB.prepare(`SELECT ${E.title} AS title, ${E.amount} AS amount FROM ${E.table} WHERE ${w} ORDER BY ${E.amount} DESC LIMIT 1`).bind(uid, from, to).first();
  const day = await env.DB.prepare(`SELECT date(${E.date}/1000+19800,'unixepoch') AS day, SUM(${E.amount}) AS total FROM ${E.table} WHERE ${w} GROUP BY day ORDER BY total DESC LIMIT 1`).bind(uid, from, to).first();
  const prev = await env.DB.prepare(`SELECT COALESCE(SUM(${E.amount}),0) AS total FROM ${E.table} WHERE ${w}`).bind(uid, prevFrom, from).first();
  const over = await env.DB.prepare("SELECT COUNT(*) AS c FROM guard_alerts WHERE user_id=? AND level='over' AND month>=? AND month<=?").bind(uid, months[0], months[1]).first();
  return { total: round2(tot.total), count: tot.n, topCategories: cats.results, biggest: big, busiestDay: day, prevTotal: round2(prev.total), overLimit: over.c };
}

async function generateWrapped(env, now) {
  const M = T.members;
  const prev = prevMonthKey(now);
  const [from, to] = monthRange(prev);
  const ins = "INSERT OR IGNORE INTO wrapped(scope,owner_id,period,data,created_at) VALUES(?,?,?,?,?)";

  // Group wrapped: jis group mein koi premium member ho ya us mahine boost raha ho
  const groups = await env.DB.prepare(
    `SELECT g FROM (
       SELECT DISTINCT m.${M.group} AS g FROM ${M.table} m JOIN premium p ON p.user_id = m.${M.user} WHERE p.premium_until > ?
       UNION SELECT group_id AS g FROM boosts WHERE ends_at > ? AND starts_at < ?
     ) WHERE NOT EXISTS (SELECT 1 FROM wrapped w WHERE w.scope='group' AND w.owner_id = g AND w.period = ?) LIMIT 150`
  ).bind(now, from, to, prev).all();
  for (const { g } of groups.results) {
    const data = await groupStats(env, g, from, to);
    const res = await env.DB.prepare(ins).bind('group', String(g), prev, JSON.stringify(data || { empty: true }), now).run();
    if (data && res.meta.changes > 0) await notifyGroup(env, g, null, 'wrapped', 'Group Wrapped ready hai', prev);
  }

  // Personal wrapped: har 3 mahine (Jan, Apr, Jul, Oct ki 1 tarikh), pichle 3 mahine ka
  const d = new Date(now + IST);
  const mo = d.getUTCMonth();
  if ([0, 3, 6, 9].includes(mo)) {
    const y = d.getUTCFullYear();
    const startMs = Date.UTC(y, mo - 3, 1) - IST;
    const endMs = Date.UTC(y, mo, 1) - IST;
    const prevStart = Date.UTC(y, mo - 6, 1) - IST;
    const months = [monthKey(startMs), monthKey(endMs - DAY)];
    const period = `${months[0]}_${months[1]}`;
    const users = await env.DB.prepare(
      "SELECT user_id FROM premium WHERE premium_until>? AND NOT EXISTS (SELECT 1 FROM wrapped w WHERE w.scope='personal' AND w.owner_id=premium.user_id AND w.period=?) LIMIT 200"
    ).bind(now, period).all();
    for (const { user_id } of users.results) {
      const data = await personalStats(env, user_id, startMs, endMs, prevStart, months);
      const res = await env.DB.prepare(ins).bind('personal', String(user_id), period, JSON.stringify(data || { empty: true }), now).run();
      if (data && res.meta.changes > 0) await notifyStmt(env, user_id, 'wrapped', 'Tera 3-month Wrapped ready hai', period).run();
    }
  }
}
