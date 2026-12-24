// ==UserScript==
// @name         Booru Pool Downloader
// @version      1.3.0
// @description  Bulk-download a booru pool as one ZIP, in post order. Danbooru, Safebooru, Konachan, yande.re, e621, Derpibooru galleries and tags. Works with Violentmonkey and Tampermonkey.
// @author       run0
// @match        https://danbooru.donmai.us/pools/*
// @match        https://safebooru.donmai.us/pools/*
// @match        https://konachan.com/pool/show/*
// @match        https://konachan.net/pool/show/*
// @match        https://yande.re/pool/show/*
// @match        https://behoimi.org/pool/show/*
// @match        https://lolibooru.moe/pool/show/*
// @match        https://e621.net/pools/*
// @match        https://e926.net/pools/*
// @match        https://derpibooru.org/galleries/*
// @match        https://derpibooru.org/tags/*
// @match        https://derpibooru.org/search*
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  const POOL_ID =
    (location.pathname.match(/\/pools\/(\d+)/) ||
      location.pathname.match(/\/pool\/show\/(\d+)/) ||
      location.pathname.match(/\/galleries\/(\d+)/) ||
      [])[1];
  const ADAPTER = getAdapter();
  // Derpibooru tag/search pages: the "pool" is a search query.
  const TARGET_Q = derpiSearchQuery();
  if ((!POOL_ID && !TARGET_Q) || !ADAPTER) return; // not a supported page
  const PREFIX = POOL_ID || sanitizeName(TARGET_Q.label);

  const DELAY_MS = 500; // between API calls and file downloads

  const state = {
    running: false,
    paused: false,
    cancelled: false,
    done: 0,
    failed: 0,
    total: 0,
    note: '',
    packed: false,
    zipBlob: null,
    zipName: '',
    lastFail: '',
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const pad = (n) => String(n).padStart(4, '0');

  // Credentials are stored per site: creds:<hostname> -> {user, key}.
  function siteCreds() {
    return GM_getValue('creds:' + location.hostname, { user: '', key: '' });
  }

  // one-time migration from the old global username/api_key storage
  (function migrateCreds() {
    const oldUser = GM_getValue('username');
    const oldKey = GM_getValue('api_key');
    if (oldUser === undefined && oldKey === undefined) return;
    if ((oldUser || oldKey) && !(siteCreds().user || siteCreds().key)) {
      GM_setValue('creds:' + location.hostname, { user: oldUser || '', key: oldKey || '' });
    }
    GM_deleteValue('username');
    GM_deleteValue('api_key');
  })();

  function appendAuth(url) {
    const c = siteCreds();
    if (!(c.user && c.key)) return url;
    return (
      url + (url.includes('?') ? '&' : '?') +
      'login=' + encodeURIComponent(c.user) + '&api_key=' + encodeURIComponent(c.key)
    );
  }

  // /search?q=... is used verbatim; /tags/<slug> is decoded with philomena's
  // slug scheme (space->+, -colon-, -slash-, -dash-).
  function derpiSearchQuery() {
    if (location.hostname !== 'derpibooru.org') return null;
    const q = new URLSearchParams(location.search).get('q');
    if (location.pathname.startsWith('/search') && q) return { label: q, q };
    const m = location.pathname.match(/^\/tags\/([^/]+)/);
    if (m) {
      const name = decodeURIComponent(m[1]).replace(/\+/g, ' ')
        .replace(/-colon-/g, ':')
        .replace(/-slash-/g, '/')
        .replace(/-dash-/g, '-');
      return { label: name, q: name.includes(' ') ? '"' + name + '"' : name };
    }
    return null;
  }

  function getAdapter() {
    const host = location.hostname;
    if (host.endsWith('.donmai.us')) return idsAdapter(host, danbooruPages);
    if (/^(konachan\.com|konachan\.net|yande\.re|behoimi\.org|lolibooru\.moe)$/.test(host)) {
      return moebooruAdapter(host);
    }
    if (/^(e621\.net|e926\.net)$/.test(host)) return idsAdapter(host, e621Pages);
    if (host === 'derpibooru.org') return philomenaAdapter(host);
    return null;
  }

  // Danbooru and e621 list post ids in the pool JSON; post data pages in
  // afterwards and posts come back in pool order.
  function idsAdapter(host, fetchPages) {
    const base = 'https://' + host;
    return {
      async loadPool(id) {
        const pool = await api(appendAuth(base + '/pools/' + id + '.json'));
        const ids = pool.post_ids || [];
        if (!ids.length) throw new Error('pool has no posts');
        const byId = {};
        await fetchPages(base, id, ids, byId);
        return { name: pool.name, posts: ids.map((i) => byId[i]).filter(Boolean) };
      },
    };
  }

  async function danbooruPages(base, _id, ids, byId) {
    const size = siteCreds().key ? 100 : 20; // anonymous page cap
    for (let i = 0; i < ids.length; i += size) {
      const chunk = ids.slice(i, i + size);
      state.note =
        'Fetching post data ' + (i + 1) + '-' + Math.min(i + size, ids.length) +
        ' of ' + ids.length;
      render();
      for (const p of await api(base + '/posts.json?tags=id:' + chunk.join(',') + '&limit=' + chunk.length)) {
        byId[p.id] = p;
      }
      await sleep(DELAY_MS);
    }
  }

  async function e621Pages(base, id, _ids, byId) {
    for (let page = 1; ; page++) {
      state.note = 'Fetching post data page ' + page;
      render();
      const res = await api(base + '/posts.json?tags=pool:' + id + '&limit=320&page=' + page);
      const posts = Array.isArray(res) ? res : res.posts || [];
      if (!posts.length) break;
      for (const p of posts) byId[p.id] = p;
      if (posts.length < 320) break;
      await sleep(DELAY_MS);
    }
  }

  // moebooru: pool JSON includes all posts in one call
  function moebooruAdapter(host) {
    const base = 'https://' + host;
    return {
      async loadPool(id) {
        const pool = await api(base + '/pool/show.json?id=' + id);
        const posts = pool.posts || [];
        if (!posts.length) throw new Error('pool has no posts (login may be required)');
        return { name: pool.name || 'pool ' + id, posts };
      },
    };
  }

  // Derpibooru (philomena): no single-gallery endpoint, so images come from
  // search; sf=gallery_id sorts by the curator's position, which matches the
  // order shown on the gallery page. The key goes in a `key` param.
  function philomenaAdapter(host) {
    const base = 'https://' + host;
    const auth = () => {
      const k = siteCreds().key;
      return k ? '&key=' + encodeURIComponent(k) : '';
    };
    return {
      async loadPool(id) {
        let label = 'search ' + id;
        let listQ;
        if (TARGET_Q) {
          // tag or search page: keep the site's default ordering
          label = TARGET_Q.label;
          listQ = encodeURIComponent(TARGET_Q.q);
        } else {
          // filter_id 560415 is the public "Everything" filter; without it the
        // anonymous default filter hides explicit images and the search is empty.
        const found = await api(
          base + '/api/v1/json/search/galleries?q=id:' + id + '&filter_id=560415' + auth()
        );
          const gal = (found.galleries || [])[0];
          if (!gal) throw new Error('gallery not found');
          label = gal.title || 'gallery ' + id;
          listQ = 'gallery_id:' + id;
        }
        const posts = [];
        for (let page = 1; ; page++) {
          state.note = 'Fetching images page ' + page;
          render();
          const res = await api(
            base + '/api/v1/json/search/images?q=' + listQ + '&per_page=50&page=' + page +
            '&filter_id=560415' + (TARGET_Q ? '' : '&sf=gallery_id:' + id + '&sd=asc') + auth()
          );
          for (const img of res.images || []) {
            posts.push({
              id: img.id,
              file_url: img.view_url || (img.representations && img.representations.full) || '',
              file_ext: img.format || 'bin',
            });
          }
          if (!res.images || res.images.length < 50) break;
          await sleep(DELAY_MS);
        }
        if (!posts.length) throw new Error('no images for query: ' + decodeURIComponent(listQ));
        return { name: label, posts };
      },
    };
  }

  // Same-origin JSON calls and CDN blobs go through GM_xmlhttpRequest: custom
  // headers and no CORS limits on CDN hosts.
  function gmXhr(opts) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        ...opts,
        onload: resolve,
        onerror: () => reject(new Error('network error')),
        ontimeout: () => reject(new Error('timeout')),
      });
    });
  }

  async function api(url, headers) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await gmXhr({ method: 'GET', url, headers, responseType: 'json', timeout: 30000 });
      if (res.status === 429) {
        state.note = 'Rate limited, waiting 5 s';
        render();
        await sleep(5000);
        continue;
      }
      if (res.status !== 200) throw new Error('API HTTP ' + res.status);
      return res.response;
    }
    throw new Error('rate limit persists');
  }

  // Media fetch: page-realm fetch first (CDNs send ACAO:*, and GM-realm blobs
  // are unreliable in every direction); GM fallback for hosts without CORS.
  async function gmBlob(url) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.blob();
    } catch (e) { /* CORS or network: fall through to GM */ }
    const r = await gmXhr({ method: 'GET', url, responseType: 'blob', timeout: 120000 });
    if (r.status !== 200) throw new Error('HTTP ' + r.status);
    return r.response;
  }

  function postFileUrl(post) {
    const u =
      post.file_url ||
      (post.file && post.file.url) ||
      (post.files && post.files.original && post.files.original.url) ||
      '';
    if (u.startsWith('//')) return 'https:' + u;
    if (u.startsWith('/')) return location.origin + u;
    if (u) return u;
    // e621's new API omits URLs for logged-out users; the CDN path is md5-derived
    const f = post.files && post.files.meta;
    if (f && f.md5)
      return (
        'https://static1.' + location.hostname + '/data/' +
        f.md5.slice(0, 2) + '/' + f.md5.slice(2, 4) + '/' + f.md5 + '.' + (f.ext || 'bin')
      );
    return '';
  }

  function postFileExt(post) {
    return (
      post.file_ext ||
      (post.file && post.file.ext) ||
      (post.files && post.files.meta && post.files.meta.ext) ||
      'bin'
    );
  }

  function filenameFor(index, post) {
    return PREFIX + '_' + pad(index + 1) + '.' + postFileExt(post);
  }

  async function waitWhilePaused() {
    while (state.paused && !state.cancelled) await sleep(200);
  }

  // Walks the pool's posts in order with throttle + pause + skip logic;
  // handle(post, i) does the work. Returns false when cancelled.
  async function iteratePosts(pool, handle) {
    for (let i = 0; i < pool.posts.length; i++) {
      await waitWhilePaused();
      if (state.cancelled) return false;

      const post = pool.posts[i];
      const url = postFileUrl(post);
      if (!post || !url) {
        state.failed++;
        state.lastFail = pad(i + 1) + ' has no file';
        state.note = 'Post ' + pad(i + 1) + ' has no file (deleted or restricted)';
        render();
        continue;
      }
      state.note = 'Downloading ' + pad(i + 1) + ': ' + (url.split('/').pop() || '');
      render();
      await handle(post, i);
      render();
      await sleep(DELAY_MS);
    }
    return true;
  }

  async function run() {
    if (state.running) return;
    Object.assign(state, {
      running: true,
      paused: false,
      cancelled: false,
      done: 0,
      failed: 0,
      total: 0,
      note: 'Loading pool',
      packed: false,
      zipBlob: null,
      zipName: '',
      lastFail: '',
    });
    render();

    let pool;
    try {
      pool = await ADAPTER.loadPool(POOL_ID);
    } catch (e) {
      state.note = 'Failed: ' + e.message;
      state.running = false;
      render();
      return;
    }

    state.total = pool.posts.length;
    try {
      await runZip(pool);
    } catch (e) {
      state.failed++;
      state.lastFail =
        'packing: ' + (e.message || e) + (state.lastFail ? ' (last post: ' + state.lastFail + ')' : '');
    }

    state.note = state.cancelled
      ? 'Cancelled'
      : state.lastFail
        ? 'Done. Failures: ' + state.lastFail
        : state.note; // keep the auto-save result note
    state.running = false;
    render();
  }

  async function runZip(pool) {
    const entries = [];
    let got = 0;
    const finished = await iteratePosts(pool, async (post, i) => {
      try {
        const blob = await gmBlob(postFileUrl(post));
        if (!(blob && blob.size > 0)) throw new Error('empty response from CDN');
        entries.push({ name: filenameFor(i, post), blob });
        state.done = ++got;
      } catch (e) {
        state.failed++;
        state.lastFail = pad(i + 1) + ': ' + e.message;
        state.note = 'Failed ' + pad(i + 1) + ': ' + e.message;
      }
    });
    if (!finished) return;
    if (!entries.length) throw new Error('nothing downloaded');

    state.note = 'Packing ZIP';
    render();
    state.zipBlob = await buildZip(entries);
    // Save happens on a fresh button click: Firefox needs user activation for
    // programmatic downloads and truncates GM_download of large blobs/data URLs.
    state.zipName = PREFIX + '_' + sanitizeName(pool.name) + '.zip';
    state.packed = true;
    // Auto-save now; the Save ZIP button stays as fallback for when the
    // manager refuses (Firefox needs a fresh user activation to save).
    state.note = 'Packed, saving ZIP';
    render();
    try {
      await saveBlobFile(state.zipBlob, state.zipName);
      state.note = 'Saved: ' + state.zipName;
    } catch (e) {
      state.note = 'Packed. Click "Save ZIP" to save (' + e.message + ').';
    }
  }

  // Anchor-click save: needs a fresh user gesture and a working file-chooser
  // portal (observed crash on kwin_wayland: xdg-desktop-portal-gtk exits 1),
  // so it is second choice; the manager save is primary.
  function saveZipAnchor() {
    const url = URL.createObjectURL(state.zipBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = state.zipName;
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  }

  function sanitizeName(name) {
    return String(name || '').replace(/[^\w- ]+/g, '_').trim().slice(0, 60) || 'pool';
  }

  // Firefox's downloads API cannot fetch page-created blob: URLs (truncates
  // them), so the zip is passed as a data: URL instead.
  function saveBlobFile(blob, filename) {
    const dataUrl = new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(new Error('could not read zip data'));
      fr.readAsDataURL(blob);
    });
    return dataUrl.then((url) =>
      new Promise((resolve, reject) => {
        if (typeof GM_download !== 'function') {
          return reject(new Error('GM_download unavailable: check Tampermonkey permissions'));
        }
        GM_download({
          url,
          name: filename,
          onload: resolve,
          onerror: (e) => reject(new Error((e && e.error) || 'download error')),
          ontimeout: () => reject(new Error('timeout')),
        });
      })
    );
  }

  // Minimal STORE zip writer (no compression, verified with unzip -t).
  const CRC_TABLE = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[n] = c;
  }
  function updateCrc(crc, u8) {
    let c = crc;
    for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
    return c;
  }
  function dosDateTime() {
    const d = new Date();
    return {
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
      date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    };
  }
  async function buildZip(entries) {
    const enc = new TextEncoder();
    const { time, date } = dosDateTime();
    const parts = [];
    const central = [];
    let offset = 0;

    for (const { name, blob } of entries) {
      const nameBytes = enc.encode(name);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.length !== blob.size) throw new Error('read mismatch on ' + name);
      const crcFinal = (updateCrc(-1, bytes) ^ -1) >>> 0;
      const size = blob.size;

      const lfh = new Uint8Array(30 + nameBytes.length);
      const dv = new DataView(lfh.buffer);
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true);
      dv.setUint16(8, 0, true); // method: STORE
      dv.setUint16(10, time, true);
      dv.setUint16(12, date, true);
      dv.setUint32(14, crcFinal, true);
      dv.setUint32(18, size, true);
      dv.setUint32(22, size, true);
      dv.setUint16(26, nameBytes.length, true);
      lfh.set(nameBytes, 30);
      // The raw blob goes into the output directly. Typed arrays built from
      // userscript-manager realm buffers get dropped by Firefox's Blob
      // constructor (the first data chunk vanished from every saved zip).
      parts.push(lfh, blob);
      central.push({ nameBytes, crcFinal, size, offset });
      offset += lfh.length + size;
    }

    const cdStart = offset;
    for (const e of central) {
      const h = new Uint8Array(46 + e.nameBytes.length);
      const dv = new DataView(h.buffer);
      dv.setUint32(0, 0x02014b50, true);
      dv.setUint16(4, 20, true);
      dv.setUint16(6, 20, true);
      dv.setUint16(12, time, true);
      dv.setUint16(14, date, true);
      dv.setUint32(16, e.crcFinal, true);
      dv.setUint32(20, e.size, true);
      dv.setUint32(24, e.size, true);
      dv.setUint16(28, e.nameBytes.length, true);
      dv.setUint32(42, e.offset, true);
      h.set(e.nameBytes, 46);
      parts.push(h);
      offset += h.length;
    }

    const eocd = new Uint8Array(22);
    const dv = new DataView(eocd.buffer);
    dv.setUint32(0, 0x06054b50, true);
    dv.setUint16(8, central.length, true);
    dv.setUint16(10, central.length, true);
    dv.setUint32(12, offset - cdStart, true);
    dv.setUint32(16, cdStart, true);
    parts.push(eocd);

    // structural self-check: parts must add up to the offsets we computed
    const total = parts.reduce((n, p) => n + (p.length || p.size), 0);
    if (total !== offset + 22) {
      throw new Error('zip assembly mismatch: ' + total + ' != ' + (offset + 22));
    }
    return new Blob(parts, { type: 'application/zip' });
  }

  // Panel lives in a shadow root with a constructed stylesheet: boorus like
  // Derpibooru send style-src without 'unsafe-inline', which would strip an
  // inline <style> element; CSSOM stylesheets are not subject to CSP.
  let PANEL_ROOT = null;
  function buildUI() {
    const panel = document.createElement('div');
    panel.id = 'dbr-pool-dl';
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
        :host {
          position: fixed; top: 12px; right: 12px; z-index: 99999;
          width: 280px; padding: 8px;
          background: rgba(24, 24, 32, 0.95); color: #dfe3ea;
          font: 12px/1.5 sans-serif;
          border: 1px solid #4a4a55; border-radius: 8px;
        }
        :host * { box-sizing: border-box; }
        .dbr-head { display: flex; align-items: center; gap: 6px; font-weight: bold; }
        .dbr-head span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
        #dbr-gear { flex: 0 0 auto; width: 20px; height: 20px; padding: 0; cursor: pointer; background: none; color: #9aa3b2; border: none; font: inherit; }
        #dbr-settings { margin-bottom: 4px; }
        #dbr-sethost { color: #7c8595; margin-bottom: 2px; }
        #dbr-toggle { flex: 0 0 auto; width: 20px; height: 20px; padding: 0; cursor: pointer; background: none; color: #9aa3b2; border: none; font: inherit; }
        .dbr-row { display: flex; gap: 6px; margin: 6px 0; }
        .dbr-row input { width: 100%; min-width: 0; padding: 2px 4px; background: #101018; color: #dfe3ea; border: 1px solid #4a4a55; border-radius: 4px; font: inherit; }
        #dbr-stats { margin-bottom: 4px; }
        #dbr-barwrap { height: 6px; background: #101018; border-radius: 3px; overflow: hidden; margin-bottom: 4px; }
        #dbr-bar { height: 100%; width: 0; background: #6ea8fe; transition: width .2s; }
        #dbr-note { color: #9aa3b2; min-height: 16px; margin-bottom: 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .dbr-btns { display: flex; gap: 6px; }
        button.dbr-btn { flex: 1; padding: 4px 6px; cursor: pointer; background: #2b2b36; color: #dfe3ea; border: 1px solid #4a4a55; border-radius: 4px; font: inherit; }
        button.dbr-btn:disabled { opacity: .45; cursor: default; }
        button.dbr-btn:not(:disabled):hover { background: #3a3a48; }
        .dbr-hint { margin-top: 6px; color: #7c8595; }
    `);
    const root = panel.attachShadow({ mode: 'open' });
    root.adoptedStyleSheets = [sheet];
    PANEL_ROOT = root;
    root.innerHTML = `
      <div class="dbr-head">
        <button id="dbr-toggle" title="Collapse">▾</button>
        <span>${POOL_ID ? 'Pool #' + POOL_ID : (TARGET_Q ? TARGET_Q.label : '')}</span>
        <button id="dbr-gear" title="Settings">⚙</button>
      </div>
      <div id="dbr-body">
        <div id="dbr-settings" hidden>
          <div id="dbr-sethost"></div>
          <div class="dbr-row">
            <input id="dbr-user" placeholder="Username (optional)">
          </div>
          <div class="dbr-row">
            <input id="dbr-key" placeholder="API key" type="password">
          </div>
        </div>
        <div id="dbr-stats">Idle</div>
        <div id="dbr-barwrap"><div id="dbr-bar"></div></div>
        <div id="dbr-note"></div>
        <div class="dbr-btns">
          <button class="dbr-btn" id="dbr-go">Download pool</button>
          <button class="dbr-btn" id="dbr-pause" disabled>Pause</button>
          <button class="dbr-btn" id="dbr-cancel" disabled>Cancel</button>
        </div>
        <div class="dbr-btns" id="dbr-fallback" hidden>
          <button class="dbr-btn" id="dbr-gmd">If nothing saved: save without the manager</button>
        </div>
        <div class="dbr-hint">Saves one ZIP: ${PREFIX}_name.zip, numbered in pool order.</div>
      </div>`;

    document.documentElement.appendChild(panel);

    // collapse toggle, persisted
    const body = PANEL_ROOT.querySelector('#dbr-body');
    const toggle = PANEL_ROOT.querySelector('#dbr-toggle');
    const applyCollapsed = () => {
      body.style.display = GM_getValue('collapsed', false) ? 'none' : '';
      toggle.textContent = GM_getValue('collapsed', false) ? '▸' : '▾';
    };
    toggle.addEventListener('click', () => {
      GM_setValue('collapsed', !GM_getValue('collapsed', false));
      applyCollapsed();
    });
    applyCollapsed();

    // settings: per-site credentials, opened from the gear button
    const settingsBox = PANEL_ROOT.querySelector('#dbr-settings');
    const gear = PANEL_ROOT.querySelector('#dbr-gear');
    PANEL_ROOT.querySelector('#dbr-sethost').textContent = 'Credentials for ' + location.hostname;
    const userInput = PANEL_ROOT.querySelector('#dbr-user');
    const keyInput = PANEL_ROOT.querySelector('#dbr-key');
    const creds = siteCreds();
    userInput.value = creds.user || '';
    keyInput.value = creds.key || '';
    const saveCreds = () => {
      GM_setValue('creds:' + location.hostname, {
        user: userInput.value.trim(),
        key: keyInput.value.trim(),
      });
    };
    userInput.addEventListener('change', saveCreds);
    keyInput.addEventListener('change', saveCreds);
    gear.addEventListener('click', () => {
      settingsBox.hidden = !settingsBox.hidden;
    });
    // philomena sites have global keyboard shortcuts that would swallow
    // keystrokes aimed at these fields
    for (const input of [userInput, keyInput]) {
      input.addEventListener('keydown', (e) => e.stopPropagation());
    }

    PANEL_ROOT.querySelector('#dbr-go').addEventListener('click', () => {
      saveCreds();
      if (state.packed && !state.running) {
        state.note = 'Saving ZIP';
        render();
        saveBlobFile(state.zipBlob, state.zipName)
          .then(() => {
            state.note = 'Saved: ' + state.zipName;
            render();
          })
          .catch((e) => {
            state.note = 'Save failed: ' + e.message;
            render();
          });
      } else {
        run();
      }
    });
    PANEL_ROOT.querySelector('#dbr-gmd').addEventListener('click', saveZipAnchor);
    PANEL_ROOT.querySelector('#dbr-pause').addEventListener('click', (e) => {
      state.paused = !state.paused;
      e.target.textContent = state.paused ? 'Resume' : 'Pause';
    });
    PANEL_ROOT.querySelector('#dbr-cancel').addEventListener('click', () => {
      state.cancelled = true;
    });
  }

  function render() {
    const el = (id) => PANEL_ROOT && PANEL_ROOT.querySelector('#' + id);
    if (!el('dbr-stats')) return;
    el('dbr-stats').textContent = state.total
      ? state.done + ' / ' + state.total + (state.failed ? ' (' + state.failed + ' failed)' : '')
      : 'Idle';
    el('dbr-bar').style.width = state.total ? 100 * (state.done / state.total) + '%' : '0%';
    el('dbr-note').textContent = state.note;
    el('dbr-go').disabled = state.running;
    el('dbr-pause').disabled = !state.running;
    el('dbr-cancel').disabled = !state.running;
    el('dbr-pause').textContent = state.paused ? 'Resume' : 'Pause';
    el('dbr-go').textContent = state.packed && !state.running ? 'Save ZIP' : 'Download pool';
    el('dbr-fallback').hidden = !(state.packed && !state.running);
  }

  buildUI();
  render();
})();
