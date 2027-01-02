const DEFAULT_URL = 'http://127.0.0.1:8790/'

async function loadTarget() {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const res = await chrome.storage.local.get(['ihubUrl'])
    return res.ihubUrl || DEFAULT_URL
  }
  return localStorage.getItem('ihub.newtab.url') || DEFAULT_URL
}

async function saveTarget(url) {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ ihubUrl: url })
  } else {
    localStorage.setItem('ihub.newtab.url', url)
  }
}

async function boot() {
  const target = await loadTarget()
  const input = document.getElementById('url-input')
  const card = document.getElementById('fallback')
  const form = document.getElementById('cfg-form')
  input.value = target

  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    const next = input.value.trim()
    if (!/^https?:\/\//i.test(next)) return
    await saveTarget(next)
    window.location.replace(next)
  })

  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 900)
    await fetch(new URL('/api/health', target).toString(), { mode: 'no-cors', signal: ctrl.signal })
    clearTimeout(timer)
    window.location.replace(target)
  } catch {
    card.classList.add('is-visible')
  }
}

void boot()
