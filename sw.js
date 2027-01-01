const META = "pokoroll-meta-v1";
const POINTER = new URL("./current", self.registration.scope).href;
let changing = Promise.resolve();

function allowed(request) {
  const url = new URL(request.url);
  return (
    request.method === "GET" &&
    !request.headers.has("range") &&
    url.protocol !== "blob:" &&
    url.href.startsWith(self.registration.scope) &&
    url.pathname.split("/").pop() !== "version.json"
  );
}

// 絵などを直接開いた時に、それをポコロールのページとして控えない。
const english = new URL("en/", self.registration.scope).href;
function pageKey(url) {
  return url.split("?")[0].replace(/index\.html$/, "") === english
    ? english
    : self.registration.scope;
}
function isPage(request) {
  const { origin, pathname } = new URL(request.url);
  const scope = new URL(self.registration.scope);
  return (
    request.mode === "navigate" &&
    origin === scope.origin &&
    ["", "index.html", "en/", "en/index.html"].some(
      (path) => scope.pathname + path === pathname,
    )
  );
}

async function currentName() {
  const response = await (await caches.open(META)).match(POINTER);
  return response?.text();
}

async function fallback(request) {
  const name = await currentName();
  return name
    ? (await caches.open(name)).match(request, {
        ignoreSearch: true,
        ignoreVary: true,
      })
    : undefined;
}

function references(text, base) {
  const urls = new Set();
  for (const match of text.matchAll(/(?:src|href)=["']([^"'#]+)["']/gi))
    urls.add(new URL(match[1], base).href);
  return urls;
}

function cssReferences(text, base) {
  const urls = new Set();
  for (const match of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) {
    const url = new URL(match[1], base).href;
    if (!/\.(?:woff2?|ttf|otf)(?:\?|$)/i.test(url)) urls.add(url);
  }
  return urls;
}

async function fill(cache, response) {
  const pageUrl = response.url || self.registration.scope;
  const html = await response.clone().text();
  const queue = [...references(html, pageUrl)];
  const key = pageKey(pageUrl);
  const other = key === english ? self.registration.scope : english;
  const second = await fetch(other, { cache: "no-store" });
  if (!second.ok) throw Error("ページを取得できませんでした");
  const pair = await second.clone().text();
  // 公開の途中で新しい版と古い版が混ざった時は、控えずに次の機会を待つ
  if (pair.split("</head>")[1] !== html.split("</head>")[1])
    throw Error("2つのページの版が違います");
  queue.push(...references(pair, other));
  const seen = new Set([key, other, pageUrl]);
  await cache.put(key, response.clone());
  await cache.put(other, second);
  while (queue.length) {
    const url = queue.shift();
    if (seen.has(url) || !url.startsWith(self.registration.scope)) continue;
    seen.add(url);
    const item = await fetch(url, { cache: "no-store" });
    if (!item.ok) throw new Error("必要なファイルを取得できませんでした");
    await cache.put(url, item.clone());
    if (/\.css(?:\?|$)/i.test(url)) {
      const css = await item.text();
      queue.push(...cssReferences(css, url));
    }
  }
}

function stage(response) {
  changing = changing
    .then(async () => {
      // 両方のページで同じ版の控えを使う。
      const page = await response.clone().text();
      const assets = [...references(page, response.url)].filter((url) =>
        url.includes("/assets/"),
      );
      const html = page.split("</head>")[1] + assets.join();
      let hash = 2166136261;
      for (let i = 0; i < html.length; i++)
        hash = Math.imul(hash ^ html.charCodeAt(i), 16777619);
      const name = `pokoroll-page-${hash >>> 0}`;
      if (name === (await currentName())) return;
      const cache = await caches.open(name);
      try {
        await fill(cache, response);
        await (await caches.open(META)).put(POINTER, new Response(name));
        for (const old of await caches.keys())
          if (old.startsWith("pokoroll-page-") && old !== name)
            await caches.delete(old);
      } catch (error) {
        await caches.delete(name);
        throw error;
      }
    })
    .catch(() => {});
  return changing;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const response = await fetch(self.registration.scope, {
        cache: "no-store",
      });
      if (response.ok) await stage(response);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (!allowed(request)) return;
  if (isPage(request)) {
    event.respondWith(
      (async () => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3000);
        let response;
        try {
          response = await fetch(request, { signal: controller.signal });
          if (!response.ok) throw new Error("ページを取得できませんでした");
          event.waitUntil(stage(response.clone()));
          return response;
        } catch {
          // 控えも無い時は、届いた返事(お知らせのページなど)をそのまま見せる。
          return (
            (await fallback(pageKey(request.url))) ||
            response ||
            Response.error()
          );
        } finally {
          clearTimeout(timeout);
        }
      })(),
    );
    return;
  }
  const path = new URL(request.url).pathname;
  if (
    path.includes("/assets/") ||
    /\/(icon-\d+\.png|manifest(-en)?\.webmanifest)$/.test(path)
  )
    event.respondWith(fallback(request).then((hit) => hit || fetch(request)));
});

self.addEventListener("message", (event) => {
  if (event.data?.type !== "fonts" || !Array.isArray(event.data.urls)) return;
  event.waitUntil(
    (async () => {
      // ページの入れ替えが済んでから、新しい控えに入れる。
      await changing;
      const name = await currentName();
      if (!name) return;
      const cache = await caches.open(name);
      await Promise.all(
        event.data.urls.map(async (url) => {
          if (
            !url.startsWith(self.registration.scope) ||
            (await cache.match(url, { ignoreVary: true }))
          )
            return;
          const response = await fetch(url);
          if (response.ok) await cache.put(url, response);
        }),
      );
    })().catch(() => {}),
  );
});
