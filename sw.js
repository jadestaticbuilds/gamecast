// GameCast Stage 2 — split-file stitch worker (pattern from pocket-posse-2d).
const PARTS = { "index.wasm": 3 };
const TYPES = { "index.wasm": "application/wasm" };

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const path = new URL(event.request.url).pathname;
  for (const name of Object.keys(PARTS)) {
    if (path.endsWith("/" + name)) {
      event.respondWith(stitch(name, PARTS[name]));
      return;
    }
  }
});

async function stitch(name, count) {
  const bufs = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    const res = await fetch(name + "." + i);
    if (!res.ok) throw new Error("missing part " + name + "." + i);
    const b = await res.arrayBuffer();
    bufs.push(new Uint8Array(b));
    total += b.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of bufs) { out.set(b, off); off += b.byteLength; }
  return new Response(out, { headers: { "Content-Type": TYPES[name] || "application/octet-stream" } });
}
// deploy re-trigger 2026-12-30 (no functional change)
