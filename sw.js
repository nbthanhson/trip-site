// Service worker: cho app cài lên màn hình chính và mở được khi mạng yếu / mất mạng.
// 675875f038 được build_app.py thay bằng mã bản build → mỗi lần deploy là 1 cache mới, cache cũ tự xóa.
const SHELL_CACHE = "trip-shell-675875f038";
const RT_CACHE = "trip-rt";        // thư viện bản đồ, font, dự báo thời tiết
const TILE_CACHE = "trip-tiles";   // ô bản đồ đã xem
const TILE_MAX = 800;              // ~ vài chục MB; quá thì xóa ô cũ nhất
const SHELL = ["./", "./manifest.webmanifest", "./icon.svg", "./icon-192.png", "./icon-512.png",
  "./icon-512-maskable.png", "./icon-180.png", "./trip_template.xlsx", "./sync.js"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(SHELL_CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith("trip-shell-") && k !== SHELL_CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

async function networkFirst(req, cacheName, fallbackUrl) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(fallbackUrl || req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(fallbackUrl || req);
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(req, cacheName, max) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok || res.type === "opaque") {
    await cache.put(req, res.clone());
    if (max) trim(cache, max);
  }
  return res;
}

async function staleWhileRevalidate(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  const fresh = fetch(req).then(res => { if (res.ok || res.type === "opaque") cache.put(req, res.clone()); return res; }).catch(() => hit);
  return hit || fresh;
}

let trimming = false;
async function trim(cache, max) {
  if (trimming) return;
  trimming = true;
  try {
    const keys = await cache.keys();
    for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);
  } finally { trimming = false; }
}

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // trang app: lấy bản mới nếu có mạng (để thấy lịch đã sửa), mất mạng thì dùng bản đã lưu
  if (req.mode === "navigate") { e.respondWith(networkFirst(req, SHELL_CACHE, "./")); return; }
  if (url.origin === location.origin) { e.respondWith(cacheFirst(req, SHELL_CACHE)); return; }
  if (url.hostname === "server.arcgisonline.com") { e.respondWith(cacheFirst(req, TILE_CACHE, TILE_MAX)); return; }
  if (url.hostname === "api.open-meteo.com") { e.respondWith(networkFirst(req, RT_CACHE)); return; }
  // thư viện Firebase: địa chỉ có số phiên bản nên không đổi nội dung → giữ lại để mở khi mất mạng
  if (url.hostname === "www.gstatic.com" && url.pathname.startsWith("/firebasejs/")) { e.respondWith(cacheFirst(req, RT_CACHE)); return; }
  if (["unpkg.com", "fonts.googleapis.com", "fonts.gstatic.com"].includes(url.hostname)) {
    e.respondWith(staleWhileRevalidate(req, RT_CACHE)); return;
  }
  // còn lại (Google Maps, ảnh review…): để trình duyệt tự xử lý
});
