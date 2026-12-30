// Transport-layer errors and hints raised by the frontend API/bridge modules (api.ts, desktopBridge.ts).
// Only errors the frontend itself constructs live here; text handed back by the backend is passed
// through verbatim and is never translated.
export const en = {
  // api.ts — request() transport classification
  'api.timeout.title': 'The local backend did not respond within {seconds} seconds ({path})',
  'api.timeout.hint':
    'The backend may be busy or stuck: retry in a moment. On desktop, check the status and logs under Settings → General → Backend bridge.',
  'api.network.title': 'Cannot reach the local backend ({path})',
  'api.network.hint.browser':
    'The backend may not be up yet or has already exited. Start the local server first with ./bin/ihub serve (or launch the desktop app)',
  'api.badResponse.title': 'Unexpected API response (HTTP {status}, the body is not JSON)',
  'api.badResponse.hint':
    'The backend may have crashed; on desktop, check the stack traces in the backend log under Settings → General → Backend bridge.',
  'api.requestFailed': 'Request failed (HTTP {status})',

  // api.ts — endpoints that read a non-envelope body

  // desktopBridge.ts — commands that only exist in the desktop shell
}

export const zhCN = {
  // api.ts — request() transport categories
  'api.timeout.title': '本地后端 {seconds} 秒没有响应（{path}）',
  'api.timeout.hint': '后端可能在忙或卡住了：稍后重试；桌面端可在「设置 → 通用 → 后端桥接」看状态与日志',
  'api.network.title': '连不上本地后端（{path}）',
  'api.network.hint.browser':
    '后端可能还没起来或已经退出。浏览器访问请先运行 ./bin/ihub serve（或直接打开桌面 App）',
  'api.badResponse.title': '接口返回异常（HTTP {status}，响应不是 JSON）',
  'api.badResponse.hint': '后端可能崩了；桌面端可在「设置 → 通用 → 后端桥接」看后端日志里的堆栈',
  'api.requestFailed': '请求失败（HTTP {status}）',

  // api.ts — endpoints that read the raw body

  // desktopBridge.ts — commands available only in the desktop shell
}
