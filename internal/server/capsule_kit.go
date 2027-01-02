package server

import "net/http"

// capsuleKitJS is the tiny zero-dependency browser helper served at /__ihub/capsule-kit.js.
// It stays strictly inside the capsule CSP sandbox:
//   - Theme sync reads only the read-only /__ihub/theme endpoint (never /api/*).
//   - State persistence uses the capsule's own /capsules/<dir>/data/<file> GET/PUT routes
//     with ETag If-Match conflict detection, atomic rename, and .bak recovery.
const capsuleKitJS = `(function () {
  if (window.ihubCapsule) return;

  function resolveDataPath(filename) {
    var clean = String(filename || 'state.json').replace(/^\/+/, '');
    if (clean.indexOf('..') !== -1) throw new Error('invalid capsule state filename');
    var pathname = window.location.pathname || '/capsules/';
    var dir = pathname.endsWith('/') ? pathname : pathname.slice(0, pathname.lastIndexOf('/') + 1);
    if (!dir.startsWith('/capsules/')) {
      throw new Error('ihubCapsule.state requires running inside /capsules/');
    }
    return dir + 'data/' + clean;
  }

  async function syncTheme() {
    try {
      var res = await fetch('/__ihub/theme', { cache: 'no-store' });
      if (!res.ok) return null;
      var data = await res.json();
      if (data && data.theme) {
        document.documentElement.dataset.theme = data.theme;
      }
      if (data && data.skin) {
        document.documentElement.dataset.skin = data.skin;
      }
      if (data && data.css) {
        var el = document.getElementById('ihub-theme-tokens');
        if (!el) {
          el = document.createElement('style');
          el.id = 'ihub-theme-tokens';
          document.head.appendChild(el);
        }
        el.textContent = data.css;
      }
      return data;
    } catch (_) {
      return null;
    }
  }

  var etags = Object.create(null);

  async function loadJSON(defaultValue, filename) {
    var url = resolveDataPath(filename || 'state.json');
    var res = await fetch(url, { cache: 'no-store' });
    if (res.status === 404) {
      etags[url] = '';
      return defaultValue;
    }
    if (!res.ok) throw new Error('capsule state load failed: HTTP ' + res.status);
    etags[url] = res.headers.get('ETag') || '';
    var text = await res.text();
    if (!text.trim()) return defaultValue;
    return JSON.parse(text);
  }

  async function saveJSON(value, filename) {
    var url = resolveDataPath(filename || 'state.json');
    var headers = { 'Content-Type': 'application/json; charset=utf-8' };
    if (etags[url]) headers['If-Match'] = etags[url];
    var body = JSON.stringify(value, null, 2) + '\n';
    var res = await fetch(url, { method: 'PUT', headers: headers, body: body });
    if (res.status === 412) {
      var err = new Error('Conflict: capsule state changed on disk (ETag mismatch)');
      err.code = 'CONFLICT';
      throw err;
    }
    if (!res.ok) throw new Error('capsule state save failed: HTTP ' + res.status);
    etags[url] = res.headers.get('ETag') || '';
    return res.json();
  }

  async function copy(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(String(text));
      return true;
    }
    var ta = document.createElement('textarea');
    ta.value = String(text);
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  }

  window.ihubCapsule = {
    version: '1',
    syncTheme: syncTheme,
    copy: copy,
    state: {
      load: loadJSON,
      save: saveJSON,
      etag: function (filename) { return etags[resolveDataPath(filename || 'state.json')] || ''; },
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { void syncTheme(); }, { once: true });
  } else {
    void syncTheme();
  }
})();
`

func serveCapsuleKitJS(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(capsuleKitJS))
	}
}
