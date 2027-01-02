// Lớp đồng bộ Firestore (2026-12-28). Thiết kế: docs/DONG_BO.md. Thử: node scripts/check_sync.mjs
// localStorage vẫn là nơi app đọc và vẽ. File này chỉ so bản trên máy với bản đã khớp máy chủ (sh) rồi gửi / nhận phần khác nhau.
// Nửa trên: hàm thuần (chạy được trong node). Nửa dưới: nối Firebase. Không đụng giao diện; app nối vào qua object `h`.
const CONFIG = {
  "apiKey": "AIzaSyCWTiXYS0dR_pvtfqVE62cP1Nr531ECaew",
  "authDomain": "tripsheet-plan.firebaseapp.com",
  "projectId": "tripsheet-plan",
  "storageBucket": "tripsheet-plan.firebasestorage.app",
  "messagingSenderId": "643498738723",
  "appId": "1:643498738723:web:b902e794b88efc0bc91d96"
};
const SDK = "https://www.gstatic.com/firebasejs/13.5.1/firebase-";
const OVERLAP = 60e3, CHUNK = 200, MAX_D = 6000, MAX_LOG = 30000;

// ---------- hàm thuần ----------
export function hash(s) {   // cyrb53 → chữ, đủ để so khác nhau, không phải để bảo mật
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}
// JSON có thứ tự khóa cố định, bỏ ô trống → 2 máy cùng nội dung thì ra cùng 1 chuỗi
export const canon = v => JSON.stringify(v, (_, x) => x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).filter(k => x[k] != null).sort().map(k => [k, x[k]])) : x);
const KIND = { e: "exp", p: "prep", l: "place", d: "done", t: "trip", m: "member", u: "person", n: "name", g: "log" };
const DEL_WINS = new Set(["exp", "prep", "place"]);   // máy khác đã xóa mà máy này sửa dở → xóa thắng
const DATA_KINDS = new Set(["place", "trip", "member"]);
export const expItem = e => `e_${e.at || 0}_${e.u || ""}`;
const goneKey = id => id.slice(2).replace("_", "|");   // e_<at>_<u> → khóa trong gone
export const prepItem = x => "p_" + (/^[\w-]{1,60}$/.test(x.id) ? x.id : "~" + hash(String(x.id)));
const tripItem = k => "t_" + hash(k), memItem = n => "m_" + hash(n);
export const nameItem = n => "n_" + hash(String(n).trim().toLowerCase());
const sig = it => it.x ? "x" : it.s || hash(it.k + it.d);
// mục trong Lịch sử trỏ tới (ô i của dòng Lịch sử, chỉ có trên máy)
const logRef = (k, v) => k === "exp" ? expItem(v) : (k === "prep" ? "p_" : "l_") + v.id;
// bản gốc để gộp từng ô: nội dung lần khớp máy chủ gần nhất (b); việc có sẵn chưa gửi lần nào thì gốc là danh sách có sẵn
const isDef = (id, c) => id[0] === "p" && c.prepDefault().some(x => prepItem(x) === id);
function baseOf(id, mine, c) {
  if (c.b?.[id] !== undefined) return c.b[id];
  if (id[0] !== "p" || c.sh[id] !== undefined) return undefined;
  const d = c.prepDefault().find(x => prepItem(x) === id);
  return d && canon(c.prepBase ? c.prepBase(d, mine) : d);
}

// Lịch sử của 1 máy để gửi: 100 dòng cuối + các dòng cũ hơn còn giữ bản cũ (o) để khôi phục. Quá dài thì bỏ bản cũ của lần SỬA lâu nhất trước,
// rồi tới của lần XÓA lâu nhất, cuối cùng mới bỏ dòng (31/12)
export function packLog(log, uid) {
  const own = log.filter(l => l.uid === uid), from = own.length - 100;
  let l = own.filter((x, n) => n >= from || x.o).slice(-160).map(({ i, ...x }) => x), size = canon(l).length;
  for (const cut of [x => x.o?.a, x => x.o]) for (let n = 0; size > MAX_LOG && n < l.length; n++) if (cut(l[n])) { const { o, ...x } = l[n]; size -= canon(o).length + 5; l[n] = x; }
  while (l.length && canon(l).length > MAX_LOG) l = l.slice(10);
  return l;
}
// các ô của chuyến: {khóa: giá trị}; khóa bắt đầu bằng $ = không nằm trong data.trip
function tripCells(s) {
  const o = {};
  if (s.data) {
    for (const [k, v] of Object.entries(s.data.trip || {})) if (v != null) o[k] = v;
    for (const k of ["arrive", "depart"]) if (s.data.ends?.[k]) o["$end." + k] = s.data.ends[k];
    o.$base = s.data.base || "";
  }
  if (s.budget != null) o.$budget = s.budget;
  if (s.dest) o.$dest = s.dest;
  if (s.name) o.$name = s.name;
  return o;
}
// c = {uid, sh, prepDefault(), prepPristine(x)}
export function toItems(s, c) {
  const m = new Map(), put = (id, k, v, extra) => m.set(id, { k, d: canon(v), x: false, ...extra }), sh = c.sh || {};
  s.exp.forEach(e => put(expItem(e), "exp", e));
  if (s.prep) {
    const has = new Set(s.prep.map(x => x.id));
    // mục mặc định chưa ai đụng tới thì không gửi: nếu không, máy vào sau sẽ đè dấu tích của máy trước
    s.prep.forEach(x => { const id = prepItem(x); if (sh[id] !== undefined || !c.prepPristine(x)) put(id, "prep", x); });
    c.prepDefault().forEach(x => { if (!has.has(x.id)) m.set(prepItem(x), { k: "prep", d: "", x: true }); });
  }
  if (s.data) {
    s.data.places.forEach(p => put("l_" + p.id, "place", p));
    s.data.members.forEach((n, i) => put(memItem(n), "member", { n, i }, { s: hash(n) }));   // i chỉ để máy mới xếp đúng thứ tự
  }
  s.done.forEach(id => put("d_" + id, "done", 1));
  for (const [k, v] of Object.entries(tripCells(s))) put(tripItem(k), "trip", [k, v]);
  s.people.forEach(p => p.uid && put("u_" + p.uid, "person", p));
  const mine = packLog(s.log, c.uid);
  if (mine.length) put("g_" + c.uid, "log", mine);
  return m;
}
// phần trên máy khác bản đã khớp máy chủ → danh sách cần gửi; lost = mất trên máy mà không có dấu xóa (phải tải lại, không được xóa của cả nhóm)
export function diff(s, c) {
  const items = toItems(s, c), out = [], lost = [];
  for (const [id, it] of items) if (c.sh[id] !== sig(it) && (it.k !== "person" || id === "u_" + c.uid)) out.push({ id, ...it, keep: true, seen: c.sh[id] ? c.sh[id] !== "x" : isDef(id, c) });
  for (const id in c.sh) {
    const k = KIND[id[0]];
    if (items.has(id) || c.sh[id] === "x" || k === "log" || k === "person") continue;
    if (k === "exp" ? !s.gone[goneKey(id)] : k === "prep" ? !s.prep : DATA_KINDS.has(k) && !s.data) { lost.push(id); continue; }
    out.push({ id, k, d: "", x: true });
  }
  return { out, lost };
}

const isNum = v => Number.isFinite(+v) && v !== "" && v !== null && typeof v !== "object";
const spot = (o, keys) => o && typeof o === "object" ? Object.fromEntries(keys.map(k => [k, k === "lat" || k === "lng" ? (isNum(o[k]) ? +o[k] : null) : String(typeof o[k] === "object" ? "" : o[k] ?? "")])) : null;
function cleanCell(k, v) {   // undefined = bỏ qua
  if (k === "$budget") return isNum(v) ? +v : undefined;
  if (k === "$dest") return spot(v, ["q", "lat", "lng"]) || undefined;
  if (k === "$end.arrive" || k === "$end.depart") return spot(v, ["time", "url", "label", "lat", "lng"]) || undefined;
  if (k === "$base") return v === "build" ? "build" : "";
  if (k === "$name") return typeof v === "string" && v.trim() ? v.trim().slice(0, 40) : undefined;
  if (k === "_ll") return Array.isArray(v) && v.length === 2 && v.every(isNum) ? v.map(Number) : undefined;
  if (k === "_geo") return v ? 1 : undefined;
  if (k[0] === "$" || k[0] === "_" || k in Object.prototype) return undefined;
  return typeof v === "string" || typeof v === "number" ? String(v) : undefined;
}
const prepRank = x => { const m = /^d(\d+)$/.exec(x.id); return m ? [0, +m[1], ""] : [/^t:/.test(x.id) ? 1 : 2, 0, String(x.id)]; };
const byRank = (a, b) => { const x = prepRank(a), y = prepRank(b); return x[0] - y[0] || x[1] - y[1] || (x[2] < y[2] ? -1 : x[2] > y[2] ? 1 : 0); };

// Chuyến vừa bị bớt ngày (máy khác / tab khác) mà bản này còn mục ở ngày đã bớt, vd ghi lúc đang mở bảng: điểm vào Dự phòng, khoản chi và hạn việc
// dồn về ngày cuối, như khi tự bớt ngày. Chỉ làm đúng lúc số ngày GIẢM; điểm đã đi thì để nguyên. Máy gửi luôn gửi điểm trước số ngày (thứ tự toItems) (31/12)
export function trimDays(s, was) {
  const num = x => parseInt(x?.data?.trip?.["Số ngày"]) || 0, N = num(s), late = d => /^\d+$/.test(String(d ?? "")) && +d > N;
  if (!N || num(was) <= N) return s;
  const done = new Set(s.done || []);
  s.data.places.forEach(p => { if (late(p.day) && !done.has(p.id)) p.day = "Dự phòng"; });
  (s.exp || []).forEach(e => { if (late(e.day)) e.day = N; });
  (s.prep || []).forEach(x => { const m = /^d(\d+)$/.exec(x.due || ""); if (m && +m[1] > N) x.due = "d" + N; });
  return s;
}
// Áp các mục từ máy chủ vào bản trên máy. docs = [{id, k, d, x}]; c thêm: clean = cleanGroup của app, first = máy mới vào (máy chủ thắng hết), now,
// b = nội dung đã khớp của điểm / khoản / việc, merge = mergeRec của app (gộp từng ô khi 2 máy cùng sửa 1 mục).
// Trả về {state, sh, b, changed, conflicts, dups}; không sửa state gốc.
export function applyDocs(s0, docs, c) {
  const s = JSON.parse(JSON.stringify(s0)), before = toItems(s0, c), now = c.now || Date.now(), conflicts = [], dups = [];
  const got = [], rm = [], back = [], lostEdit = new Set(); let mix = [];
  for (const doc of docs) {
    const { id, k } = doc, loc = before.get(id), base = c.sh[id];
    if (k === "name" || KIND[id[0]] !== k) continue;
    if (!c.first && !(k === "person" && doc.x)) {   // người đã rời / bị nhận lại tên: máy chủ luôn đúng
      if (loc && sig(loc) !== base) {   // máy này có thay đổi chưa gửi
        const same = doc.x ? loc.x : !loc.x && (loc.d === doc.d);
        if (!same && doc.x) {
          if (!DEL_WINS.has(k) || base === "x" || (base === undefined && !isDef(id, c))) continue;   // "x": mình vừa lấy lại mục đã xóa → giữ
          conflicts.push({ k, d: loc.d }); lostEdit.add(logRef(k, JSON.parse(loc.d)));
        } else if (!same) {   // 2 máy cùng sửa: có bản gốc thì gộp từng ô, không thì giữ bản của mình (sẽ tới máy chủ sau)
          const b = !loc.x && c.merge && DEL_WINS.has(k) ? baseOf(id, JSON.parse(loc.d), c) : undefined;
          if (b === undefined) continue;
          mix.push({ id, k, b: JSON.parse(b), m: JSON.parse(loc.d) });
        }
      } else if (!loc && base !== undefined && base !== "x" && k !== "person" && k !== "log"
        && (k === "exp" ? s.gone[goneKey(id)] : k === "prep" ? s.prep : !DATA_KINDS.has(k) || s.data)) continue;   // máy này đã xóa, chưa kịp gửi → vẫn xóa
    }
    if (doc.x) { rm.push(doc); got.push(id); continue; }
    let v; try { v = JSON.parse(doc.d); } catch { continue; }
    got.push(id); doc.v = v;
  }
  const inc = k => docs.filter(d => d.k === k && d.v !== undefined), dead = k => new Set(rm.filter(d => d.k === k).map(d => d.id));
  const g = c.clean({ exp: inc("exp").map(d => d.v), prep: inc("prep").map(d => d.v), people: inc("person").map(d => d.v),
    log: inc("log").flatMap(d => Array.isArray(d.v) ? d.v.filter(l => l && typeof l === "object").map(l => ({ ...l, uid: d.id.slice(2) })) : []),
    data: { trip: {}, members: [], places: inc("place").map(d => d.v) } });
  if (mix.length) {   // bản của máy kia không hợp lệ thì coi như chưa nhận
    const fine = new Set([...g.exp.filter(e => e.amount).map(expItem), ...g.prep.map(prepItem), ...(g.data?.places || []).map(p => "l_" + p.id)]);
    mix = mix.filter(m => fine.has(m.id) || (got.splice(got.indexOf(m.id), 1), docs.forEach(d => { if (d.id === m.id) delete d.v; }), false));
  }
  const idsOf = k => new Set(inc(k).map(d => d.id));   // id tài liệu phải khớp nội dung, không thì bỏ
  const upsert = (list, x, key) => { const i = list.findIndex(y => key(y) === key(x)); i < 0 ? list.push(x) : list[i] = x; };

  { const ok = idsOf("exp"), del = dead("exp"), used = new Set();
    g.exp.forEach(e => {
      if (!e.amount || !ok.has(expItem(e))) return;
      if (!c.first && e.kind && (e.u || "") !== c.uid && !s.exp.some(x => expItem(x) === expItem(e))) {   // 2 máy cùng ghi 1 lần chuyển tiền: máy ghi sau sẽ hỏi
        const o = s.exp.find(x => !used.has(x) && x.u === c.uid && x.kind === e.kind && x.by === e.by && (x.to || "") === (e.to || "") && x.amount === e.amount && x.at >= e.at && !del.has(expItem(x)));
        if (o) { used.add(o); dups.push({ o, e }); }
      }
      upsert(s.exp, e, expItem); delete s.gone[(e.at || 0) + "|" + (e.u || "")];
    });
    del.forEach(id => { s.gone[goneKey(id)] ??= now; });
    s.exp = s.exp.filter(e => !del.has(expItem(e)));
    if (ok.size) s.exp.sort((a, b) => (a.at || 0) - (b.at || 0)); }

  { const ok = idsOf("prep"), del = dead("prep");
    if (ok.size || del.size) {
      s.prep ||= c.prepDefault();
      g.prep.forEach(x => { if (ok.has(prepItem(x))) upsert(s.prep, x, prepItem); });
      s.prep = s.prep.filter(x => !del.has(prepItem(x))).sort(byRank);
    } }

  if ([...inc("place"), ...inc("trip"), ...inc("member")].length) s.data ||= { schema: 2, trip: {}, members: [], places: [], ends: {} };
  if (s.data) {
    const D = s.data, ok = idsOf("place"), del = dead("place"), dm = dead("member"), dt = dead("trip");
    D.ends ||= {}; D.trip ||= {};
    (g.data?.places || []).forEach(p => { if (ok.has("l_" + p.id)) upsert(D.places, p, x => x.id); });
    D.places = D.places.filter(p => !del.has("l_" + p.id));
    inc("member").map(d => [d.id, d.v]).filter(([id, v]) => v && typeof v.n === "string" && v.n && memItem(v.n) === id)
      .sort((a, b) => (+a[1].i || 0) - (+b[1].i || 0)).forEach(([, v]) => { if (!D.members.includes(v.n)) D.members.push(v.n); });
    // người bị xóa nhưng khoản máy này ghi (vd lúc mất mạng) có dính tên họ: có tiền thì không xóa được → giữ lại và gửi lên lại
    const paid = new Set(s.exp.filter(e => (e.u || "") === c.uid).flatMap(e => [e.by, e.to, ...(e.split || []), ...Object.keys(e.shares || {})]));
    D.members = D.members.filter(n => !dm.has(memItem(n)) || (paid.has(n) && back.push(memItem(n))));
    Object.keys(D.trip).forEach(k => { if (dt.has(tripItem(k))) delete D.trip[k]; });
    for (const k of ["arrive", "depart"]) if (dt.has(tripItem("$end." + k))) delete D.ends[k];
  }
  { const dt = dead("trip"); if (dt.has(tripItem("$budget"))) s.budget = null; if (dt.has(tripItem("$dest"))) s.dest = null; }
  inc("trip").forEach(({ id, v }) => {
    if (!Array.isArray(v) || typeof v[0] !== "string" || tripItem(v[0]) !== id) return;
    const k = v[0], x = cleanCell(k, v[1]); if (x === undefined) return;
    if (k === "$budget") s.budget = x; else if (k === "$dest") s.dest = x; else if (k === "$name") s.name = x;
    else if (k === "$base") { if (x) s.data.base = x; else delete s.data.base; }
    else if (k.startsWith("$end.")) s.data.ends[k.slice(5)] = x; else s.data.trip[k] = x;
  });

  { const del = dead("done"), set = new Set(s.done);
    inc("done").forEach(d => { const n = +d.id.slice(2); if (Number.isSafeInteger(n)) set.add(n); });
    s.done = [...set].filter(n => !del.has("d_" + n)); }

  { const ok = idsOf("person"), del = dead("person"); if (del.size) s.people = s.people.filter(p => !del.has("u_" + p.uid)); g.people.forEach(p => { if (p.uid && ok.has("u_" + p.uid)) upsert(s.people, p, x => x.uid); }); }

  if (g.log.length) {
    const key = l => l.at + "|" + l.uid + "|" + l.k + "|" + l.x, has = new Set(s.log.map(key));
    g.log.forEach(l => { if (l.at && !has.has(key(l))) { has.add(key(l)); s.log.push(l); } });
    s.log = s.log.sort((a, b) => a.at - b.at).slice(-500);
  }

  if (lostEdit.size) {   // sửa mục đã bị xóa = không có gì được sửa: bỏ dòng Lịch sử chưa gửi của lần sửa đó
    const sent = +c.b?.["g_" + c.uid] || 0;
    s.log = s.log.filter(l => !(l.uid === c.uid && lostEdit.has(l.i) && l.at > sent));
  }

  // bản đã khớp = nội dung sau khi lọc trên máy này, để 2 máy không gửi qua gửi lại
  const sh = { ...c.sh }, b = { ...c.b }, after = toItems(s, { ...c, sh: { ...c.sh, ...Object.fromEntries(got.map(id => [id, "?"])) } });
  got.forEach(id => { const it = after.get(id); if (it) sh[id] = sig(it); else delete sh[id]; keepBase(b, id, it); });
  back.forEach(id => sh[id] = "x");
  for (const { id, k, b: from, m } of mix) {   // gộp phần chưa gửi của máy này lên bản vừa nhận; còn khác thì lượt gửi sau sẽ gửi
    const it = after.get(id); if (!it || it.x) continue;
    const v = c.merge(k, from, m, JSON.parse(it.d));
    k === "exp" ? upsert(s.exp, v, expItem) : k === "prep" ? upsert(s.prep, v, prepItem) : upsert(s.data.places, v, x => x.id);
  }
  trimDays(s, s0);
  const changed = new Set(Object.keys(s).filter(k => canon(s[k] ?? null) !== canon(s0[k] ?? null)));
  if (changed.has("data")) s.data.at = now;
  return { state: s, sh, b, changed, conflicts, dups };
}
// nhớ nội dung đã khớp: điểm / khoản / việc để gộp, Lịch sử của máy này thì chỉ nhớ giờ của dòng cuối đã gửi
function keepBase(b, id, it) {
  if (it && !it.x && DEL_WINS.has(it.k)) b[id] = it.d;
  else if (it && !it.x && it.k === "log") { try { b[id] = JSON.parse(it.d).at(-1)?.at || 0; } catch {} }
  else delete b[id];
}

// ---------- nối Firebase ----------
let conn = null;
export function connect() {
  return conn ||= (async () => {
    if (!CONFIG) throw new Error("Chưa có cấu hình Firebase (chạy scripts/build_app.py)");
    const [A, U, F] = await Promise.all(["app", "auth", "firestore"].map(x => import(SDK + x + ".js")));
    const app = A.initializeApp(CONFIG), auth = U.initializeAuth(app, { persistence: [U.indexedDBLocalPersistence, U.browserLocalPersistence] });
    await auth.authStateReady();
    if (!auth.currentUser) await U.signInAnonymously(auth);
    const db = F.getFirestore(app), me = auth.currentUser.uid;
    const head = id => F.doc(db, "plans", id.replace("-", "")), items = id => F.collection(head(id), "items");
    return { F, db, me, auth, head, items, rec: (k, d, x) => ({ k, d, x, at: F.serverTimestamp(), by: me }) };
  })().catch(e => { conn = null; throw e; });
}
const toDoc = d => { const v = d.data(); return { id: d.id, k: v.k, d: v.d, x: v.x, by: v.by, at: v.at?.toMillis?.() || 0 }; };
const uidIn = d => { try { return JSON.parse(d.d).uid || ""; } catch { return ""; } };
const holderOf = d => { if (!d.exists() || d.data().x) return null; try { const v = JSON.parse(d.data().d); return v.uid ? { uid: v.uid, by: d.data().by } : null; } catch { return null; } };
const alive = d => d.exists() && !d.data().dead;
const pinRef = (c, id, n) => c.F.doc(c.head(id), "pins", nameItem(n)), accRef = (c, id, u = c.me) => c.F.doc(c.head(id), "access", u);
const newPin = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, "0");
const isDenied = e => e?.code === "permission-denied";
// tải cả plan để vào từ máy mới; null = mã không tồn tại
export async function fetchPlan(id) {
  const { F, head, items } = await connect();
  if (!alive(await F.getDocFromServer(head(id)))) return null;
  return (await F.getDocsFromServer(F.query(items(id), F.orderBy("at")))).docs.map(toDoc);
}
// xem trước plan khi chưa chắc được vào: tên plan, người trong plan, mình đang ở trạng thái nào. null = mã không tồn tại
export async function peekPlan(id) {
  const c = await connect(), { F, me, head, items } = c, h = await F.getDocFromServer(head(id));
  if (!alive(h)) return null;
  const { owner, gate } = h.data(), a = (await F.getDocFromServer(accRef(c, id))).data() || null, inside = !gate || owner === me || a?.s === "ok";
  if (inside) return { inside, owner, gate: !!gate, me };
  const [p, m, ...nm] = await Promise.all([...["person", "member"].map(k => F.getDocsFromServer(F.query(items(id), F.where("k", "==", k)))), ...["$name", "Tên chuyến"].map(k => F.getDocFromServer(F.doc(items(id), tripItem(k))))]);
  const val = d => { try { return d.exists() && !d.data().x ? JSON.parse(d.data().d) : null; } catch { return null; } }, docs = l => l.docs.filter(d => !d.data().x && val(d));   // 2 truy vấn riêng: luật không chứng minh được "k in [...]"
  return { inside, owner, gate: true, me, s: a?.s || "", ask: a, name: nm.map(d => val(d)?.[1]).find(x => typeof x === "string" && x) || "",
    people: docs(p).map(d => ({ ...val(d), fb: d.data().by })),
    members: docs(m).map(val).sort((x, y) => (+x.i || 0) - (+y.i || 0)).map(x => x.n).filter(x => typeof x === "string" && x) };
}
// xin vào plan / thôi xin / chờ kết quả. ask = {u, name, ava, dev, msg}
export async function askJoin(id, ask) { const c = await connect(), { F } = c; await F.setDoc(accRef(c, id), { ...ask, s: "wait", at: F.serverTimestamp() }); }
export async function cancelJoin(id) { const c = await connect(); await c.F.deleteDoc(accRef(c, id)); }
export async function watchJoin(id, cb) {   // cb("ok" | "no" | "wait" | "" | "missing"); trả về hàm ngừng nghe
  const c = await connect(), { F, head, me } = c; let s, open = false, off = false; const l = [], all = { includeMetadataChanges: true }; let last; const tell = x => { if (!off && x !== last) cb(last = x); };
  const fail = e => { console.warn("sync:", e?.code || e); };
  l.push(F.onSnapshot(head(id), all, d => { if (d.metadata.fromCache) return; if (!alive(d)) return tell("missing"); open = !d.data().gate || d.data().owner === me; if (open) tell("ok"); }, fail));
  l.push(F.onSnapshot(accRef(c, id), all, d => { if (d.metadata.fromCache || d.metadata.hasPendingWrites) return; s = d.exists() ? d.data().s : ""; if (!open) tell(s); }, fail));
  return () => { off = true; l.forEach(f => f()); };
}
// xóa plan cho cả nhóm: chỉ chủ plan (luật truy cập chặn máy khác). Đánh dấu trước để không máy nào ghi chen vào lúc đang xóa
export async function removePlan(id) {
  const { F, db, head, items } = await connect(), h = await F.getDocFromServer(head(id)); if (!h.exists()) return;
  if (!h.data().dead) await F.runTransaction(db, async t => { t.update(head(id), { dead: true }); });
  for (const col of [items(id), F.collection(head(id), "pins"), F.collection(head(id), "access")]) {
    const l = (await F.getDocsFromServer(col)).docs;
    for (let i = 0; i < l.length; i += CHUNK) await F.runTransaction(db, async t => { l.slice(i, i + CHUNK).forEach(d => t.delete(d.ref)); });
  }
  await F.runTransaction(db, async t => { t.delete(head(id)); });
}
// giữ chỗ tên + mã xác nhận: 2 máy chọn cùng lúc thì chỉ 1 máy được. Trả về {by: máy đang giữ} hoặc {pin} = đã nhận được tên
export async function claimName(...a) {   // 2 máy giành nhau: máy sau bị luật từ chối (tên đã có chủ), đọc lại 1 lần để biết ai giữ
  try { return await claimOnce(...a); } catch (e) { if (!isDenied(e)) throw e; return claimOnce(...a); }
}
async function claimOnce(id, uid, name, prev) {
  const c = await connect(), { F, db, me, items, rec } = c, ref = n => F.doc(items(id), nameItem(n));
  return F.runTransaction(db, async t => {
    const cur = holderOf(await t.get(ref(name))), old = prev && nameItem(prev) !== nameItem(name) ? holderOf(await t.get(ref(prev))) : null;
    if (cur && cur.uid !== uid) return { by: cur.uid };
    if (cur && cur.by !== me) return { pin: "" };   // tên của máy này nhưng tài khoản Firebase đã đổi: không đặt được mã
    const from = cur ? name : old?.by === me ? prev : null, had = from && await t.get(pinRef(c, id, from));   // đổi tên thì mang mã cũ theo
    const pin = had?.exists() ? had.data().p : newPin();
    if (!cur) t.set(ref(name), rec("name", canon({ uid, name }), false));
    if (!cur || !had?.exists()) t.set(pinRef(c, id, name), { p: pin, at: F.serverTimestamp() });
    if (old?.by === me) t.set(ref(prev), rec("name", "", true));
    return { pin };
  });
}
// nhận lại tên từ máy khác bằng mã xác nhận: máy chủ so mã, app không đọc được mã. me = bản ghi người của máy này
// Trả về {ok, from: người ở máy cũ, owner: có nhận luôn quyền chủ plan} | {bad: sai mã} | {free: tên không còn ai giữ}
export async function reclaimName(id, uid, name, pin, person, prev) {
  const c = await connect(), { F, db, me, head, items, rec } = c, it = x => F.doc(items(id), x);
  try {
    return await F.runTransaction(db, async t => {
      const cur = holderOf(await t.get(it(nameItem(name)))); if (!cur || cur.uid === uid) return { free: true };
      const h = await t.get(head(id)), o = await t.get(it("u_" + cur.uid)), old = prev && nameItem(prev) !== nameItem(name) ? holderOf(await t.get(it(nameItem(prev)))) : null;
      let from = {}; try { from = JSON.parse(o.data().d); } catch {}
      const mine = { ...person, name, ava: from.ava || person.ava, since: from.since ?? person.since }, owner = h.data().owner === cur.by;
      t.set(accRef(c, id), { s: "ok", p: pin, nid: nameItem(name), at: F.serverTimestamp() });
      t.set(it(nameItem(name)), rec("name", canon({ uid, name }), false));
      if (o.exists() && !o.data().x && o.data().by === cur.by) t.set(o.ref, rec("person", "", true));
      t.set(it("u_" + uid), rec("person", canon(mine), false));
      if (old?.by === me) t.set(it(nameItem(prev)), rec("name", "", true));
      if (owner) t.update(head(id), { owner: me });
      return { ok: true, from: { ...from, uid: cur.uid }, me: mine, owner };
    });
  } catch (e) { if (isDenied(e)) return { bad: true }; throw e; }
}
export async function getPin(id, name) { const c = await connect(); return (await c.F.getDocFromServer(pinRef(c, id, name))).data()?.p || ""; }
// chủ plan: cấp mã mới, duyệt / từ chối, bật tắt duyệt
export async function resetPin(id, name) { const c = await connect(), p = newPin(); await c.F.runTransaction(c.db, async t => { t.set(pinRef(c, id, name), { p, at: c.F.serverTimestamp() }); }); return p; }
export async function answerJoin(id, fb, yes) { const c = await connect(); await c.F.runTransaction(c.db, async t => { t.set(accRef(c, id, fb), { s: yes ? "ok" : "no", at: c.F.serverTimestamp() }); }); }
export async function setGate(id, on) {   // bật: máy đang có tên coi như đã duyệt; tắt: người đang chờ vào luôn
  const c = await connect(), { F, db, me, head, items } = c;
  const l = (await F.getDocsFromServer(on ? F.query(items(id), F.where("k", "==", "person")) : F.query(F.collection(head(id), "access"), F.where("s", "==", "wait")))).docs;
  const who = new Set(l.filter(d => !on || !d.data().x).map(d => on ? d.data().by : d.id)); who.delete(me);
  await F.runTransaction(db, async t => { t.update(head(id), { gate: on }); who.forEach(u => t.set(accRef(c, id, u), { s: "ok", at: F.serverTimestamp() })); });
}
// rời plan: nhả tên, bỏ mình khỏi danh sách; chủ plan thì chuyển quyền cho to ({uid, name}) trong cùng 1 lượt ghi.
// Trả về "ok" | "gone" (plan không còn trên máy chủ) | "owner" (mình là chủ plan, phải chọn người nhận) | "left" (người nhận vừa rời)
export async function leavePlan(id, uid, name, to, log) {
  const c = await connect(), { F, db, me, head, items, rec } = c, it = x => F.doc(items(id), x);
  return F.runTransaction(db, async t => {
    const h = await t.get(head(id)); if (!alive(h)) return "gone";
    const own = h.data().owner === me; if (own && !to) return "owner";
    const mine = name ? await t.get(it(nameItem(name))) : null, per = own || mine ? await t.get(it("u_" + uid)) : null, next = own ? holderOf(await t.get(it(nameItem(to.name)))) : null;
    if (own && (!next || next.uid !== to.uid)) return "left";
    if (own) {
      t.update(head(id), { owner: next.by }); t.set(accRef(c, id, next.by), { s: "ok", at: F.serverTimestamp() });
      if (log?.length) { t.set(it("g_" + uid), rec("log", canon(packLog(log, uid)), false)); }
    }
    if (mine && holderOf(mine)?.by === me) t.set(mine.ref, rec("name", "", true));
    if (per?.exists() && per.data().by === me) t.set(per.ref, rec("person", "", true));
    t.delete(accRef(c, id));
    return "ok";
  }).catch(e => { if (isDenied(e)) return "gone"; throw e; });   // máy này đã hết quyền vào plan: chỉ còn việc xóa bản trên máy
}
// số thay đổi trên máy chưa gửi (không tính Lịch sử)
export const unsent = h => { const s = h.load(); return !s?.on ? 0 : diff(h.read(), { ...h.ctx, uid: h.uid, sh: s.sh || {}, b: s.b || {} }).out.filter(o => o.k !== "log").length; };

/* h = { id, uid, ctx: {clean, prepDefault, prepPristine}, read() → state, write(state, changed) → lưu được không,
         load() / save(sy), materialize(), hold(kind) → đang mở bảng thì hoãn, applied(kết quả), status(chữ), myName(),
         nameTaken(tên, máy giữ, "first" | "taken"), pin(mã, tên) → vừa có mã, head(cũ, mới) → đổi chủ plan / công tắc duyệt, asks(danh sách đang xin vào) }
   sy = {on, first, cur, sh, b, nm}: on = đã nối với máy chủ, first = lần tải đầu của máy mới, cur = mốc đã nhận, nm = tên đã giữ chỗ, pin = mã xác nhận,
        me = uid Firebase của máy, head = {owner, gate}, fb = {uid máy: uid Firebase} của từng người */
export function startSync(h) {
  let stopped = false, sess = null, timer = 0, tries = 0, fulls = 0, pokeTm = 0, state = "";
  const say = s => { if (s !== state) h.status(state = s); };
  const ctx = sy => ({ ...h.ctx, uid: h.uid, sh: sy.sh, b: sy.b, first: !!sy.first });
  const load = () => { const s = h.load() || {}; return { cur: 0, ...s, sh: s.sh || {}, b: s.b || {} }; };

  async function ensureHead({ F, db, me, head }) {
    if (load().on) return;
    const owner = await F.runTransaction(db, async t => {
      const d = await t.get(head(h.id)); if (d.exists()) return d.data().owner;
      t.set(head(h.id), { v: 1, owner: me, at: F.serverTimestamp(), gate: true }); return me;   // plan mới: bật duyệt người mới
    });
    if (owner === me) h.materialize();   // plan của máy này: chép lịch của bản build vào plan để mọi máy thấy cùng 1 lịch
    h.save({ ...load(), on: 1, first: owner === me ? 0 : 1, cur: 0, sh: {}, b: {} });
  }
  function fillBase() {   // máy đang chạy bản trước (chưa có b): mục đang khớp thì chính bản trên máy là bản gốc
    const sy = load(); let n = 0;
    for (const [id, it] of toItems(h.read(), ctx(sy))) if (DEL_WINS.has(it.k) && !it.x && sy.b[id] === undefined && sy.sh[id] === sig(it)) { sy.b[id] = it.d; n++; }
    if (n) h.save(sy);
  }

  async function session(my) {
    const fb = await connect(), { F, db, me, head, items, rec } = fb;
    await ensureHead(fb);
    if (my.over) return;
    fillBase();
    if (load().me !== me) h.save({ ...load(), me });
    const gone = () => { stopped = true; say("missing"); my.end(); };   // plan đã bị xóa trên máy chủ: giữ bản trên máy, ngừng gửi
    const person = d => { if (d.k !== "person") return; const sy = load(), m = { ...sy.fb }; if (d.x) delete m[d.id.slice(2)]; else m[d.id.slice(2)] = d.by; h.save({ ...sy, fb: m }); };
    const inbox = new Map(), bad = new Set(); let online = false, maxAt = 0, chain = Promise.resolve(), unsub = null, unHead = null, holdTm = 0;
    const known = new Map(), floor = new Map();   // known: nội dung máy chủ đã áp dụng / đã gửi; floor: giờ của bản mà mình vừa ghi đè, bản cũ hơn về trễ thì bỏ
    // gửi và nhận chạy lần lượt: đang gửi thì chưa áp dụng mục mới về
    const serial = fn => (chain = chain.then(() => my.over ? null : fn()).catch(e => my.end(e)));
    function drain() {
      clearTimeout(holdTm);
      const take = [...inbox.values()].filter(d => !h.hold(d.k));
      if (inbox.size > take.length) holdTm = setTimeout(() => serial(drainPush), 700);
      const sy = load();
      if (take.length) {
        const nm = h.myName(), lost = nm && sy.nm === nm && take.find(d => d.id === nameItem(nm) && !d.x && uidIn(d) && uidIn(d) !== h.uid);   // máy khác vừa nhận lại tên này bằng mã
        const r = applyDocs(h.read(), take, ctx(sy));
        if (!h.write(r.state, r.changed)) { say("storage"); clearTimeout(holdTm); holdTm = setTimeout(() => serial(drainPush), 30e3); return false; }   // bộ nhớ máy đầy: chưa coi là đã nhận
        take.forEach(d => { inbox.delete(d.id); known.set(d.id, d.d); }); sy.sh = r.sh; sy.b = r.b;
        if (!inbox.size) { sy.cur = Math.max(sy.cur, maxAt); sy.first = 0; }
        if (lost) { delete sy.nm; delete sy.pin; }
        h.save(sy); take.forEach(person); if (lost) h.nameTaken?.(nm, uidIn(lost), "taken"); h.applied(r);
      } else if (!inbox.size && (maxAt > sy.cur || sy.first)) { sy.cur = Math.max(sy.cur, maxAt); sy.first = 0; h.save(sy); }
      return true;
    }
    async function push() {
      const tried = new Set();
      for (;;) {
        const sy = load(); if (my.over || !online || sy.first) return;
        const { out, lost: gone } = diff(h.read(), ctx(sy)), lost = gone.filter(id => !inbox.has(id) && !tried.has(id));
        if (lost.length) {   // mục biến mất khỏi máy mà không có dấu xóa → tải lại từ máy chủ
          lost.forEach(id => tried.add(id));
          const docs = (lost.length > 20 ? (await F.getDocsFromServer(items(h.id))).docs : (await Promise.all(lost.map(id => F.getDocFromServer(F.doc(items(h.id), id))))).filter(d => d.exists())).map(toDoc).filter(d => lost.includes(d.id));
          docs.forEach(d => inbox.set(d.id, d));
          const no = lost.filter(id => !inbox.has(id)); if (no.length) { const now = load(); no.forEach(id => { delete now.sh[id]; delete now.b[id]; }); h.save(now); }
          if (!drain()) return; continue;
        }
        const waits = o => !o.x && DEL_WINS.has(o.k) && inbox.has(o.id), late = out.some(waits);   // đang hoãn nhận bản mới của mục này: gộp xong mới gửi, Lịch sử cũng chờ theo
        const todo = out.filter(o => {
          if (bad.has(o.id) || waits(o) || (late && o.k === "log")) return false;
          if (o.d.length <= (o.k === "log" ? MAX_LOG : MAX_D)) return true;
          bad.add(o.id); console.warn("sync: mục quá dài, không gửi", o.id); return false;
        }).slice(0, CHUNK);
        if (!todo.length) return say(inbox.size ? "wait" : "ok");
        say("sending");
        await send(todo.map(o => ({ ...o, base: o.seen && !o.x && DEL_WINS.has(o.k) ? baseOf(o.id, JSON.parse(o.d), ctx(sy)) : undefined }))); fulls = 0;
        if (!drain()) return;
      }
    }
    async function send(list, held = false) {
      let back, read; const skip = o => back.has(o.id) || (o.k === "log" && (back.size || held));   // Lịch sử gửi sau cùng, khi biết chắc lần sửa có được nhận không
      // back: mục máy khác vừa xóa / vừa sửa mà máy này chưa nhận → không ghi đè, đưa vào hàng nhận để gộp
      try {
        await F.runTransaction(db, async t => {
          back = new Map(); read = new Map();
          const chk = list.filter(o => o.seen && !o.x && DEL_WINS.has(o.k)), got = await Promise.all(chk.map(o => t.get(F.doc(items(h.id), o.id))));
          chk.forEach((o, i) => {
            if (!got[i].exists()) return;
            const d = toDoc(got[i]);
            if (d.x || (o.base !== undefined && d.d !== o.base && d.d !== o.d && d.d !== known.get(o.id))) back.set(o.id, d); else read.set(o.id, d.at);
          });
          list.forEach(o => { if (!skip(o)) t.set(F.doc(items(h.id), o.id), rec(o.k, o.d, o.x)); });
        });
      } catch (e) {
        if (e.code !== "permission-denied") throw e;
        if (list.length > 1) { const n = list.length >> 1; const b = await send(list.slice(0, n), held); return await send(list.slice(n), held || b) || b; }
        if (!alive(await F.getDocFromServer(head(h.id)))) { gone(); return false; }
        bad.add(list[0].id); console.warn("sync: máy chủ từ chối", list[0].id); return false;
      }
      const sy = load();
      list.forEach(o => {
        const d = back.get(o.id);
        if (d) { if (!(inbox.get(o.id)?.at > d.at)) inbox.set(o.id, d); return; }
        if (skip(o)) return;
        if (o.x && !o.keep) delete sy.sh[o.id]; else sy.sh[o.id] = sig(o);
        keepBase(sy.b, o.id, o); known.set(o.id, o.d);
        if (read.has(o.id)) { floor.set(o.id, read.get(o.id)); if (inbox.get(o.id)?.at <= read.get(o.id)) inbox.delete(o.id); }
      });
      h.save(sy);
      return back.size > 0;
    }
    async function claim() {
      const nm = h.myName(), sy = load(); if (!nm || (sy.nm === nm && sy.pin != null)) return;
      const r = await claimName(h.id, h.uid, nm, sy.nm).catch(e => { if (!isDenied(e)) throw e; console.warn("sync: không giữ được tên", nm); return { pin: "" }; });
      if (r.by) h.nameTaken?.(nm, r.by, "first"); else { h.save({ ...load(), nm, pin: r.pin }); if (r.pin) h.pin?.(r.pin, nm); }
    }
    const drainPush = async () => { if (!online || !drain()) return; await claim(); await push(); };   // giữ tên trước khi gửi: tên đã có người thì không gửi mình lên với tên đó
    // chủ plan: nghe người xin vào
    let unAsk = null;
    const watchAsks = on => {
      if (on === !!unAsk) return; if (!on) { unAsk(); unAsk = null; return h.asks?.([]); }
      unAsk = F.onSnapshot(F.query(F.collection(head(h.id), "access"), F.where("s", "==", "wait")), q => h.asks?.(q.docs.map(d => { const v = d.data(); return { fb: d.id, uid: v.u, name: v.name, ava: v.ava, dev: v.dev, msg: v.msg || "", at: v.at?.toMillis?.() || 0 }; }).sort((a, b) => (a.at || Infinity) - (b.at || Infinity) || 0)), () => { unAsk = null; });   // người mới xếp cuối: chèn lên đầu thì nút Duyệt đang nhắm tới bị thay bằng của người khác
    };
    my.poke = () => serial(drainPush);
    my.flush = () => serial(drainPush);
    my.removed = n => !!inbox.get(memItem(n))?.x;
    try {
      const err = await new Promise(res => {
        my.end = res; if (my.over) return res();
        say("connecting");
        unHead = F.onSnapshot(head(h.id), { includeMetadataChanges: true }, d => {   // thiếu cờ này thì ẩn / hiện app xong chỉ có lần báo từ bộ nhớ đệm, không nghe lại người xin vào (31/12)
          if (d.metadata.fromCache || my.over) return; if (!alive(d)) return gone();
          const sy = load(), now = { owner: d.data().owner, gate: !!d.data().gate }, was = sy.head;
          if (!was || was.owner !== now.owner || was.gate !== now.gate) { h.save({ ...sy, head: now }); h.head?.(was, now); }
          watchAsks(now.owner === me && now.gate);
        }, () => {});
        if (!load().fb) serial(async () => { const l = (await F.getDocsFromServer(F.query(items(h.id), F.where("k", "==", "person")))).docs.map(toDoc); h.save({ ...load(), fb: {} }); l.forEach(person); h.head?.(load().head, load().head); });
        unsub = F.onSnapshot(F.query(items(h.id), F.where("at", ">", F.Timestamp.fromMillis(Math.max(0, load().cur - OVERLAP)))), { includeMetadataChanges: true }, snap => {
          snap.docChanges().forEach(c => { if (c.type === "removed") return; const d = toDoc(c.doc); maxAt = Math.max(maxAt, d.at); if (!(d.at <= floor.get(d.id))) inbox.set(d.id, d); });
          const was = online; online = !snap.metadata.fromCache;
          if (!online) return say("offline");
          tries = 0; serial(drainPush);
        }, res);
      });
      if (err) throw err;
    } catch (e) {
      if (!isDenied(e)) throw e;
      const d = await F.getDocFromServer(head(h.id)); if (!alive(d)) return gone();
      if (d.data().gate && d.data().owner !== me && (await F.getDocFromServer(accRef(fb, h.id))).data()?.s !== "ok") { stopped = true; return say("denied"); }   // chủ plan bật duyệt mà máy này chưa được duyệt
      throw e;
    } finally { clearTimeout(holdTm); my.over = true; unsub?.(); unHead?.(); unAsk?.(); }
  }

  async function wake() {
    clearTimeout(timer);
    if (stopped || sess || document.hidden) return;
    const my = sess = { ac: new AbortController() }; let wait = 0;
    my.end = () => { my.over = true; };
    try {   // nhiều tab cùng mở: chỉ 1 tab nói chuyện với máy chủ, tab khác nhận qua localStorage
      const run = () => my.over ? null : session(my);
      await (navigator.locks ? navigator.locks.request("tp-sync:" + h.id, { signal: my.ac.signal }, run) : run());
    } catch (e) {
      if (e?.name !== "AbortError") {
        const full = e?.code === "resource-exhausted"; say(full ? "quota" : "offline"); console.warn("sync:", e?.code || e?.message || e);
        wait = full ? Math.min(15 * 60e3, 30e3 * 2 ** fulls++) :   // máy chủ báo quá tải có khi chỉ thoáng qua: 30 giây, 1, 2, 4… phút rồi mới 15 phút (30/12)
          Math.min(5 * 60e3, 5e3 * 2 ** tries++);
      }
    }
    sess = null;
    if (!stopped && !document.hidden) timer = setTimeout(wake, wait);
  }
  async function sleep() {   // ẩn app: gửi nốt rồi ngừng nghe
    clearTimeout(timer); const my = sess; if (!my) return;
    my.ac.abort(); await my.flush?.(); if (document.hidden || stopped) { my.over = true; my.end(); }
  }
  const vis = () => document.hidden ? sleep() : wake(), net = () => { tries = 0; if (!sess) wake(); };
  document.addEventListener("visibilitychange", vis); addEventListener("online", net);
  wake();
  return {
    poke() { clearTimeout(pokeTm); pokeTm = setTimeout(() => sess?.poke?.(), 300); },
    stop() { stopped = true; clearTimeout(timer); clearTimeout(pokeTm); document.removeEventListener("visibilitychange", vis); removeEventListener("online", net); if (sess) { sess.over = true; sess.ac.abort(); sess.end(); } },
    get state() { return state; },
    removed: n => !!sess?.removed?.(n),   // người này vừa bị máy khác xóa, tin đã tới nhưng đang hoãn vì máy này mở bảng
  };
}
