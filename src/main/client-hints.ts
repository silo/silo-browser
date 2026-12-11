/**
 * User-Agent Client Hints that agree with the user agent string.
 *
 * Electron reports itself as plain "Chromium" in `navigator.userAgentData` and `Sec-CH-UA`, while
 * the UA string says Chrome (or whatever preset a silo or tab uses). It also sends no client hints
 * at all on navigations and ignores `Accept-CH`, because Electron has no client hints controller.
 * Sites can see both mismatches; Google sign-in has rejected Silo for less (#3).
 *
 * This module makes every webview tell one consistent story, derived from the UA string it uses:
 * - Request headers (`installClientHintHeaders`): the low-entropy hints on every secure request,
 *   navigations included, and the high-entropy ones the way Chrome sends them (`Accept-CH`,
 *   Permissions-Policy delegation, `Critical-CH`, `Clear-Site-Data`).
 * - `navigator.userAgentData` (`applyClientHintsToPage`): a DevTools user agent override sent
 *   through the webview's own debugger, which also reaches the page's cross-origin iframes and
 *   workers. It outlives the page's DevTools target, which an external CDP client's override
 *   doesn't: the target is replaced whenever the webview is recreated (Silo's window reloading,
 *   for one).
 *
 * A UA that isn't Chromium-based (the Safari and Firefox presets) gets no client hints, like the
 * real browsers.
 */
import { webContents, type Session, type WebContents } from 'electron'

interface Brand {
  brand: string
  version: string
}

export interface UserAgentMetadata {
  brands: Brand[]
  fullVersionList: Brand[]
  platform: string
  platformVersion: string
  architecture: string
  model: string
  mobile: boolean
  bitness: string
  wow64: boolean
  formFactors: string[]
}

type BaseMetadata = Omit<UserAgentMetadata, 'brands' | 'fullVersionList'>

// Chromium's brand GREASE (components/embedder_support/user_agent_utils.cc), seeded by the major
// version. For Chrome 156 it gives "Not:A-Brand";v="8", "Chromium";v="156", "Google Chrome";v="156".
const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_']
const GREASE_VERSIONS = ['8', '99', '24']
const ORDERS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0]
]

// Until the app window reports the engine's real values (platform version above all)
let base: BaseMetadata = {
  platform:
    process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux',
  platformVersion: '',
  architecture: process.arch.startsWith('arm') ? 'arm' : 'x86',
  model: '',
  mobile: false,
  bitness: process.arch.endsWith('64') ? '64' : '32',
  wow64: false,
  formFactors: ['Desktop']
}
let markBaseReady: () => void = () => {}
let baseKnown = false
const baseReady = new Promise<void>((resolve) => (markBaseReady = resolve))

/** Reads the engine's own client hint values once, from Silo's window (a plain Chromium page). */
export async function learnBaseMetadata(contents: WebContents): Promise<void> {
  try {
    const json: string = await contents.executeJavaScript(
      `navigator.userAgentData.getHighEntropyValues(['platformVersion', 'architecture', 'bitness',
        'model', 'wow64', 'formFactors']).then((h) => JSON.stringify({ platform:
        navigator.userAgentData.platform, mobile: navigator.userAgentData.mobile, ...h }))`
    )
    const v = JSON.parse(json) as Partial<BaseMetadata>
    base = {
      platform: v.platform || base.platform,
      platformVersion: v.platformVersion ?? base.platformVersion,
      architecture: v.architecture ?? base.architecture,
      model: v.model ?? '',
      mobile: v.mobile ?? false,
      bitness: v.bitness ?? base.bitness,
      wow64: v.wow64 ?? false,
      formFactors: v.formFactors?.length ? v.formFactors : base.formFactors
    }
  } catch {
    // Keep the defaults; still better than the bare "Chromium" brand
  } finally {
    baseKnown = true
    markBaseReady()
  }
}

function fullVersion(major: string, rest: string | undefined): string {
  if (rest && rest !== '.0.0.0') return major + rest
  // A reduced UA says "Chrome/156.0.0.0": take the build number from the engine when it matches
  const engine = process.versions.chrome
  return engine.split('.')[0] === major ? engine : `${major}.0.0.0`
}

/** The metadata a real browser with this UA string reports, or null for a non-Chromium UA. */
export function metadataForUserAgent(ua: string): UserAgentMetadata | null {
  const chrome = /\bChrome\/(\d+)((?:\.\d+)*)/.exec(ua)
  if (!chrome || /\b(Firefox|FxiOS)\//.test(ua)) return null
  const edge = /\bEdg\/(\d+)((?:\.\d+)*)/.exec(ua)
  const seed = Number(chrome[1])
  const chromiumFull = fullVersion(chrome[1], chrome[2])
  const brand = edge ? 'Microsoft Edge' : 'Google Chrome'
  const brandMajor = edge ? edge[1] : chrome[1]
  const brandFull = edge ? fullVersion(edge[1], edge[2]) : chromiumFull

  const grease = `Not${GREASE_CHARS[seed % 11]}A${GREASE_CHARS[(seed + 1) % 11]}Brand`
  const greaseVersion = GREASE_VERSIONS[seed % 3]
  const order = ORDERS[seed % 6]
  const brands: Brand[] = []
  const fullVersionList: Brand[] = []
  const entries: [string, string, string][] = [
    [grease, greaseVersion, `${greaseVersion}.0.0.0`],
    ['Chromium', chrome[1], chromiumFull],
    [brand, brandMajor, brandFull]
  ]
  entries.forEach(([name, major, full], i) => {
    brands[order[i]] = { brand: name, version: major }
    fullVersionList[order[i]] = { brand: name, version: full }
  })

  const platform = /Windows/.test(ua)
    ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua)
      ? 'macOS'
      : /Android/.test(ua)
        ? 'Android'
        : /Linux|X11/.test(ua)
          ? 'Linux'
          : base.platform
  // A UA for another OS must not report this machine's hardware: what the UA string says, if anything
  const native = platform === base.platform
  const mobile = /\bMobile\b/.test(ua)
  return {
    platform,
    platformVersion: native ? base.platformVersion : '',
    architecture: native ? base.architecture : uaArchitecture(ua),
    bitness: native ? base.bitness : uaBitness(ua),
    wow64: native ? base.wow64 : /\bWOW64\b/.test(ua),
    model: native ? base.model : androidModel(ua),
    mobile,
    formFactors: mobile
      ? ['Mobile']
      : platform === 'Android'
        ? ['Tablet']
        : native
          ? base.formFactors
          : ['Desktop'],
    brands,
    fullVersionList
  }
}

function uaArchitecture(ua: string): string {
  if (/\b(arm64|aarch64|armv\w+)\b/i.test(ua)) return 'arm'
  if (/\b(Win64|WOW64|x64|x86_64|amd64|i[3-6]86|Intel)\b/i.test(ua)) return 'x86'
  return ''
}

function uaBitness(ua: string): string {
  if (/\b(WOW64|i[3-6]86|armv[67]\w*)\b/i.test(ua)) return '32'
  if (/\b(Win64|x64|x86_64|amd64|arm64|aarch64|Intel Mac OS X)\b/i.test(ua)) return '64'
  return ''
}

// "Android 14; Pixel 8 Build/...)" names the device; a reduced UA says "Android 10; K" and hides it
function androidModel(ua: string): string {
  const m = /Android [^;)]*; ([^;)]+?)(?: Build\/[^;)]*)?\)/.exec(ua)
  return m && m[1] !== 'K' ? m[1] : ''
}

const brandList = (list: Brand[]): string =>
  list.map((b) => `"${b.brand}";v="${b.version}"`).join(', ')
const sfString = (s: string): string => `"${s}"`
const sfBool = (b: boolean): string => (b ? '?1' : '?0')

/** Header name (lowercase) → value, for every UA client hint this metadata can answer. */
function hintHeaders(m: UserAgentMetadata): Record<string, string> {
  return {
    'sec-ch-ua': brandList(m.brands),
    'sec-ch-ua-mobile': sfBool(m.mobile),
    'sec-ch-ua-platform': sfString(m.platform),
    'sec-ch-ua-full-version-list': brandList(m.fullVersionList),
    'sec-ch-ua-platform-version': sfString(m.platformVersion),
    'sec-ch-ua-arch': sfString(m.architecture),
    'sec-ch-ua-bitness': sfString(m.bitness),
    'sec-ch-ua-model': sfString(m.model),
    'sec-ch-ua-wow64': sfBool(m.wow64),
    'sec-ch-ua-form-factors': m.formFactors.map(sfString).join(', ')
  }
}

const LOW_ENTROPY = new Set(['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'])

function isPotentiallyTrustworthy(url: URL): boolean {
  if (url.protocol === 'https:' || url.protocol === 'wss:') return true
  return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname)
}

// Per webview: the user agent override last sent to its page, until DevTools confirms it
const pendingOverride = new Map<number, Promise<unknown>>()

interface Allowlist {
  all: boolean
  self: boolean
  origins: Set<string>
}

interface SessionHints {
  // Top-level origins that asked for high-entropy hints (Accept-CH), for the rest of the session
  requested: Map<string, Set<string>>
  // What each top-level origin's document delegates to other origins (Permissions-Policy ch-ua-*)
  delegated: Map<string, Map<string, Allowlist>>
  // Navigations already retried for Critical-CH, so a server that never gets enough can't loop
  retried: Set<string>
}
const sessionHints = new WeakMap<Session, SessionHints>()

const headerValue = (headers: Record<string, string[]>, name: string): string | undefined => {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name)
  return key ? headers[key].join(',') : undefined
}

const hintNames = (value: string): Set<string> =>
  new Set(
    value
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  )

function originOf(url: string): string | undefined {
  try {
    const origin = new URL(url).origin
    return origin === 'null' ? undefined : origin
  } catch {
    return undefined
  }
}

/** The `ch-ua-*` features of a Permissions-Policy header and who they're delegated to. */
function delegations(value: string): Map<string, Allowlist> {
  const out = new Map<string, Allowlist>()
  for (const [, feature, list] of value.matchAll(
    /(ch-ua[a-z0-9-]*)\s*=\s*(\*|self|\([^)]*\)|"[^"]*")/gi
  )) {
    const items = list.startsWith('(') ? list.slice(1, -1).trim().split(/\s+/) : [list]
    const origins = new Set<string>()
    for (const item of items) {
      const origin = item.startsWith('"') ? originOf(item.slice(1, -1)) : undefined
      if (origin) origins.add(origin)
    }
    out.set(feature.toLowerCase(), {
      all: items.includes('*'),
      self: items.includes('self'),
      origins
    })
  }
  return out
}

/** Forgets every origin's Accept-CH, delegation and Critical-CH retry, as when the silo's data is cleared. */
export function clearClientHintPreferences(ses: Session): void {
  const hints = sessionHints.get(ses)
  hints?.requested.clear()
  hints?.delegated.clear()
  hints?.retried.clear()
}

/**
 * Rewrites the UA client hint headers of every request in a silo's session so they match the
 * request's own User-Agent. One listener per session: Electron keeps only the last one registered.
 *
 * High-entropy hints follow Chrome: an origin asks for them with Accept-CH on a top-level
 * navigation, its own requests get them, and a third party only gets the ones the top-level
 * document delegates to it with Permissions-Policy (`<iframe allow>` and `delegate-ch` aren't read,
 * so those send fewer hints than Chrome would). Critical-CH retries the navigation once, and
 * Clear-Site-Data ("clientHints", "cookies" or "*") forgets the origin's choice.
 */
export function installClientHintHeaders(ses: Session): void {
  const hints: SessionHints = { requested: new Map(), delegated: new Map(), retried: new Set() }
  sessionHints.set(ses, hints)
  const { requested, delegated, retried } = hints

  ses.webRequest.onHeadersReceived((details, callback) => {
    const headers = details.responseHeaders ?? {}
    const origin = originOf(details.url)
    // What the request went out with: a Clear-Site-Data in this same response doesn't change that
    const before = origin ? requested.get(origin) : undefined
    const clear = headerValue(headers, 'clear-site-data')
    if (origin && clear && /"(clientHints|cookies|\*)"/.test(clear)) {
      requested.delete(origin)
      delegated.delete(origin)
      // A later visit starts over, Critical-CH retry included
      for (const key of retried) {
        if (originOf(key.slice(key.indexOf(' ') + 1)) === origin) retried.delete(key)
      }
    }
    if (origin && details.resourceType === 'mainFrame') {
      const accept = headerValue(headers, 'accept-ch')
      if (accept !== undefined) requested.set(origin, hintNames(accept))
      delegated.set(origin, delegations(headerValue(headers, 'permissions-policy') ?? ''))

      // Critical-CH: a hint the server needs but didn't get yet makes the browser ask again, once
      const critical = headerValue(headers, 'critical-ch')
      const asked = requested.get(origin)
      const key = `${details.webContentsId} ${details.url}`
      const ua =
        details.webContentsId !== undefined
          ? webContents.fromId(details.webContentsId)?.getUserAgent()
          : undefined
      const metadata = metadataForUserAgent(ua ?? ses.getUserAgent())
      if (
        critical &&
        asked &&
        metadata &&
        details.method === 'GET' &&
        isPotentiallyTrustworthy(new URL(details.url)) &&
        !retried.has(key) &&
        [...hintNames(critical)].some(
          (name) =>
            name in hintHeaders(metadata) &&
            asked.has(name) &&
            !LOW_ENTROPY.has(name) &&
            !before?.has(name)
        )
      ) {
        retried.add(key)
        setTimeout(() => retried.delete(key), 30_000)
        // A synthetic redirect to the same URL: the network stack asks again with the new hints
        const redirect = Object.fromEntries(
          Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'location')
        )
        return callback({
          statusLine: 'HTTP/1.1 307 Temporary Redirect',
          responseHeaders: { ...redirect, Location: [details.url] }
        })
      }
    }
    const pending =
      details.resourceType === 'mainFrame' && details.webContentsId !== undefined
        ? pendingOverride.get(details.webContentsId)
        : undefined
    if (!pending) return callback({})
    // The page's new DevTools target may not carry the UA override yet (applyClientHintsToPage):
    // the document commits once this returns, so wait for it, ~0.1 s at most in practice
    const release = (): void => callback({})
    void Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 300))]).then(
      release,
      release
    )
  })

  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    let url: URL
    try {
      url = new URL(details.url)
    } catch {
      return callback({})
    }
    const headers = details.requestHeaders
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase().startsWith('sec-ch-ua')) delete headers[name]
    }
    const uaKey = Object.keys(headers).find((k) => k.toLowerCase() === 'user-agent')
    const metadata = metadataForUserAgent(uaKey ? headers[uaKey] : ses.getUserAgent())
    if (metadata && isPotentiallyTrustworthy(url)) {
      const asked = askedFor(details.resourceType, details.webContentsId, url.origin)
      for (const [name, value] of Object.entries(hintHeaders(metadata))) {
        if (LOW_ENTROPY.has(name) || asked(name)) headers[name] = value
      }
    }
    callback({ requestHeaders: headers })
  })

  /** Whether a request to `origin` may carry a high-entropy hint. */
  function askedFor(
    resourceType: string,
    contentsId: number | undefined,
    origin: string
  ): (name: string) => boolean {
    const top =
      resourceType === 'mainFrame' || contentsId === undefined
        ? origin
        : (originOf(webContents.fromId(contentsId)?.getURL() ?? '') ?? origin)
    const asked = requested.get(top)
    if (!asked) return () => false
    // The navigation itself only goes by Accept-CH; the document's policy covers what it loads
    if (resourceType === 'mainFrame' || contentsId === undefined) return (name) => asked.has(name)
    const policy = delegated.get(top)
    return (name) => {
      const allow = policy?.get(name.replace(/^sec-/, ''))
      // Without a policy for the hint its default allowlist is self
      if (top === origin) {
        return asked.has(name) && (!allow || allow.all || allow.self || allow.origins.has(origin))
      }
      return asked.has(name) && !!allow && (allow.all || allow.origins.has(origin))
    }
  }
}

/**
 * Makes one webview, and everything it starts, use its UA string and matching client hints.
 *
 * Electron applies a webview's UA to the page alone: cross-origin iframes (which run in their own
 * process) and workers fall back to the session's UA, so a silo with an Edge or Firefox preset
 * would show two browsers at once. The webview's own debugger sets the override on the page and
 * auto-attaches to its iframes and workers, which wait until they carry the same override.
 *
 * A new webview's first document can commit before the override is in place, so the navigation's
 * response is held until it is confirmed (`installClientHintHeaders`).
 */
export function applyClientHintsToPage(contents: WebContents): void {
  const id = contents.id
  // UA whose override the current debugger session already carries, and its confirmation
  let sent: string | null = null
  let confirmed: Promise<unknown> = Promise.resolve()
  const override = (): Record<string, unknown> => {
    const userAgent = contents.getUserAgent()
    const metadata = metadataForUserAgent(userAgent)
    // Without metadata Chromium sends no client hints and reports no brands, as for Safari/Firefox
    return metadata ? { userAgent, userAgentMetadata: metadata } : { userAgent }
  }
  const send = (method: string, params: object, sessionId?: string): Promise<unknown> =>
    contents.debugger.sendCommand(method, params, sessionId).catch(() => undefined)
  // A paused child that only answers once it runs must still be released
  const settle = (reply: Promise<unknown>): Promise<unknown> =>
    Promise.race([reply, new Promise((resolve) => setTimeout(resolve, 1000))])
  const autoAttach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }

  const apply = (): Promise<unknown> => {
    if (contents.isDestroyed()) return confirmed
    try {
      if (!contents.debugger.isAttached()) {
        contents.debugger.attach('1.3')
        sent = null
      }
    } catch {
      return confirmed // DevTools of another kind already own the page
    }
    const ua = contents.getUserAgent()
    // A second override during a navigation is only confirmed once the document has committed
    if (ua !== sent) {
      sent = ua
      confirmed = send('Emulation.setUserAgentOverride', override())
      void send('Target.setAutoAttach', autoAttach)
    }
    return confirmed
  }
  // Until the app window reports the engine values, hold the page and send the override once after
  const applyWhenReady = (): void => {
    pendingOverride.set(id, baseKnown ? apply() : baseReady.then(apply))
  }

  contents.debugger.on('detach', (_event, reason) => {
    sent = null
    // The page's target went away while the webview lives on: hook the new one
    if (reason === 'target closed') setImmediate(applyWhenReady)
  })
  contents.debugger.on('message', (_event, method, params) => {
    if (method !== 'Target.attachedToTarget') return
    const { sessionId: child, targetInfo } = params as {
      sessionId: string
      targetInfo: { type: string }
    }
    if (targetInfo.type === 'service_worker') {
      // A paused service worker answers the override only once it runs: release it right after
      // (commands are handled in order, so its script is still fetched with the override)
      void send('Network.setUserAgentOverride', override(), child)
      void send('Runtime.runIfWaitingForDebugger', {}, child)
      return
    }
    void (async () => {
      try {
        await settle(send('Network.setUserAgentOverride', override(), child))
        await settle(send('Target.setAutoAttach', autoAttach, child)) // workers started by an iframe
      } finally {
        await send('Runtime.runIfWaitingForDebugger', {}, child)
      }
    })()
  })
  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) applyWhenReady()
  })
  contents.once('destroyed', () => pendingOverride.delete(id))
}
