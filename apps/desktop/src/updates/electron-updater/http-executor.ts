/** Electron-native inactivity deadlines for updater checks, full downloads, and blockmap requests. */
import { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor.js'
import type { RequestOptions } from 'node:http'
import type { ClientRequest, IncomingMessage } from 'electron'

function approvedRedirectTarget(targetUrl: string, base: RequestOptions, allowedOrigins: ReadonlySet<string>): boolean {
  let baseOrigin: string | undefined
  if (base.protocol && base.hostname) {
    const portSuffix = base.port ? ':' + String(base.port) : ''
    baseOrigin = `${base.protocol}//${base.hostname}${portSuffix}`
  }
  const parsed = baseOrigin ? URL.parse(targetUrl, baseOrigin) : URL.parse(targetUrl)
  if (!parsed || parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return false
  return allowedOrigins.has(parsed.origin)
}

/** Retains electron-updater transport and proxy handling while bounding silent connections. */
export class DesktopUpdateHttpExecutor extends ElectronHttpExecutor {
  /**
   * @param idleTimeoutMs - Maximum silence before headers or between response chunks, not a total download deadline.
   * @param proxyLogin - Existing updater login event forwarding.
   * @param allowRedirects - False for signed community URLs unless `allowedRedirectOrigins` explicitly approves CDN origins.
   * @param allowedRedirectOrigins - Optional allowlist of HTTPS origins permitted as CDN redirect targets.
   */
  constructor(
    private readonly idleTimeoutMs: number, proxyLogin?: ConstructorParameters<typeof ElectronHttpExecutor>[0],
    private readonly allowRedirects = true,
    private readonly allowedRedirectOrigins?: ReadonlySet<string>,
  ) {
    super(proxyLogin)
    if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1000 || idleTimeoutMs > 2_147_483_647) {
      throw new Error('desktop update: HTTP idle timeout must be an integer from 1000 through 2147483647')
    }
  }

  private hasApprovedOriginAllowlist(): boolean {
    return !this.allowRedirects && Boolean(this.allowedRedirectOrigins && this.allowedRedirectOrigins.size > 0)
  }

  override createRequest(options: RequestOptions, callback: (response: unknown) => void): ClientRequest {
    if (!this.hasApprovedOriginAllowlist()) return super.createRequest(options, callback)
    const allowed = this.allowedRedirectOrigins as ReadonlySet<string>
    const holder: { current?: ClientRequest } = {}
    const guardedCallback = (response: unknown): void => {
      const msg = response as { headers?: Record<string, string | string[] | undefined> }
      const rawLoc = msg.headers?.location
      const location = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc
      if (typeof location === 'string' && !approvedRedirectTarget(location, options, allowed)) {
        holder.current?.emit('error', new Error(`Desktop update blocked redirect to unapproved origin: ${location}`))
        holder.current?.abort()
        return
      }
      callback(response)
    }
    holder.current = super.createRequest(options, guardedCallback)
    return holder.current
  }

  override addRedirectHandlers(
    request: ClientRequest,
    options: RequestOptions,
    reject: (error: Error) => void,
    redirectCount: number,
    handler: (options: RequestOptions) => void,
  ): void {
    if (!this.hasApprovedOriginAllowlist()) {
      super.addRedirectHandlers(request, options, reject, redirectCount, handler)
      return
    }
    const allowed = this.allowedRedirectOrigins as ReadonlySet<string>
    request.on('redirect', (_statusCode: number, _method: string, redirectUrl: string) => {
      request.abort()
      if (redirectCount > this.maxRedirects) {
        reject(this.createMaxRedirectError())
        return
      }
      if (!approvedRedirectTarget(redirectUrl, options, allowed)) {
        reject(new Error(`Desktop update blocked redirect to unapproved origin: ${redirectUrl}`))
        return
      }
      const next = ElectronHttpExecutor.prepareRedirectUrlOptions(redirectUrl, options)
      handler(next)
    })
  }

  protected override doDownload(
    request: RequestOptions, options: Parameters<ElectronHttpExecutor['doDownload']>[1], redirectCount: number,
  ): void {
    // Electron follows redirect events at count <= maxRedirects. The base executor also follows
    // Location on ordinary responses at count < maxRedirects. Exhaust both budgets on the first request
    // unless an explicit approved HTTPS CDN origin allowlist is active.
    const permit = this.allowRedirects || this.hasApprovedOriginAllowlist()
    super.doDownload(request, options, permit ? redirectCount : this.maxRedirects + 1)
  }

  override addErrorAndTimeoutHandlers(request: ClientRequest, reject: (error: Error) => void): void {
    // The upstream socket timer is for Node HTTP; Electron ClientRequest has response/close events instead.
    super.addErrorAndTimeoutHandlers(request, reject, this.idleTimeoutMs)
    let response: IncomingMessage | undefined
    let timer: ReturnType<typeof setTimeout>
    const stop = (): void => {
      clearTimeout(timer)
      request.off('response', onResponse)
      request.off('abort', stop)
      request.off('error', stop)
      response?.off('data', refresh)
      response?.off('end', stop)
      response?.off('error', stop)
    }
    const refresh = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        stop()
        reject(Object.assign(new Error('Desktop update connection timed out'), { code: 'ETIMEDOUT' }))
        request.abort()
      }, this.idleTimeoutMs)
    }
    const onResponse = (incoming: IncomingMessage): void => {
      response = incoming
      response.on('data', refresh)
      response.once('end', stop)
      response.once('error', stop)
      refresh()
    }
    request.once('response', onResponse)
    // Electron 44 can emit writable close after finish, before response headers arrive.
    request.once('abort', stop)
    request.once('error', stop)
    refresh()
  }
}
