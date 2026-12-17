// Permite abrir la pantalla del celular sin conexión para guardar registros alternativos.
const CACHE = 'checador-v1';
const ARCHIVOS = ['/r', '/static/estilos.css'];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ARCHIVOS)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const ruta = new URL(e.request.url).pathname;
  if (e.request.method !== 'GET' || !ARCHIVOS.includes(ruta)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const r = await fetch(e.request, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error('servidor no disponible');
      await cache.put(ruta, r.clone());   // se guarda sin el token del QR
      return r;
    } catch (err) {
      const guardado = await cache.match(ruta);
      if (guardado) return guardado;
      throw err;
    }
  })());
});
