/**
 * Thin, cached HTTP client for the public whodoicallfor.com JSON API.
 *
 * Two endpoints, both public, both unauthenticated:
 *   GET /scenarios.json                  the index
 *   GET /{category}/{slug}.json          one scenario in full
 *
 * Everything is cached in memory with a TTL and de-duplicated while in flight,
 * so a burst of tool calls produces one request per resource, not one per call.
 */

export const SITE_ORIGIN = 'https://whodoicallfor.com'

const INDEX_TTL_MS = 10 * 60 * 1000 // the index changes when a page ships
const PAGE_TTL_MS = 60 * 60 * 1000 // page bodies change rarely
const REQUEST_TIMEOUT_MS = 10_000
const WARM_CONCURRENCY = 6

export interface ScenarioIndexItem {
  readonly title: string
  readonly description: string
  readonly category: string
  readonly slug: string
  readonly vertical: string | null
  readonly updated: string
  readonly url: string
  readonly json_url: string
}

export interface ScenarioIndex {
  readonly site: string
  readonly docs?: string
  readonly mcp_endpoint?: string
  readonly updated?: string
  readonly count: number
  readonly scenarios: readonly ScenarioIndexItem[]
}

export interface WhoToCallStep {
  readonly who: string
  readonly when: string
  readonly not_for: string | null
}

export interface CostItem {
  readonly item: string
  readonly range: string
  readonly source: string
  readonly source_url: string
}

export interface FaqItem {
  readonly q: string
  readonly a: string
}

export interface SourceItem {
  readonly label: string
  readonly url: string
  readonly accessed: string
}

/**
 * A dispatch line attached to a scenario. Always sponsored — the flag is set by
 * the upstream API, never by this client. Life-safety numbers (911, poison
 * control, gas utility emergency lines) never carry one.
 */
export interface RecommendedCall {
  readonly label: string
  readonly phone: string
  readonly tel_url: string
  readonly coverage_states: readonly string[]
  readonly network: string
  readonly sponsored: boolean
}

export interface Scenario {
  readonly title: string
  readonly description: string
  readonly category: string
  readonly vertical: string | null
  readonly tldr: string
  readonly who_to_call: readonly WhoToCallStep[]
  readonly costs: readonly CostItem[]
  readonly faq: readonly FaqItem[]
  readonly sources: readonly SourceItem[]
  readonly updated: string
  readonly url: string
  readonly json_url: string
  readonly recommended_call: RecommendedCall | null
  /** Optional: present only once the upstream API ships full page bodies. */
  readonly body_markdown?: string
}

interface CacheEntry<T> {
  readonly value: T
  readonly expiresAt: number
}

const USER_AGENT = 'whodoicallfor-mcp (+https://github.com/woodydaniel/whodoicallfor-mcp)'

async function fetchJson<T>(url: string): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      signal: controller.signal,
      redirect: 'follow',
    })
    if (!res.ok) throw new Error(`GET ${url} failed: ${res.status} ${res.statusText}`)
    return (await res.json()) as T
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`GET ${url} timed out after ${REQUEST_TIMEOUT_MS}ms`)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

export class WhoDoICallForClient {
  private readonly origin: string
  private indexCache: CacheEntry<ScenarioIndex> | null = null
  private indexInFlight: Promise<ScenarioIndex> | null = null
  private readonly pageCache = new Map<string, CacheEntry<Scenario>>()
  private readonly pageInFlight = new Map<string, Promise<Scenario>>()

  constructor(origin: string = SITE_ORIGIN) {
    this.origin = origin.replace(/\/+$/, '')
  }

  /** The published scenario index, cached for ten minutes. */
  async getIndex(): Promise<ScenarioIndex> {
    const now = Date.now()
    if (this.indexCache && this.indexCache.expiresAt > now) return this.indexCache.value
    if (this.indexInFlight) return this.indexInFlight

    const request = fetchJson<ScenarioIndex>(`${this.origin}/scenarios.json`)
      .then((value) => {
        this.indexCache = { value, expiresAt: Date.now() + INDEX_TTL_MS }
        return value
      })
      .finally(() => {
        this.indexInFlight = null
      })

    this.indexInFlight = request
    return request
  }

  /** One scenario in full, cached for an hour. Throws when the path is unknown. */
  async getScenario(category: string, slug: string): Promise<Scenario> {
    const key = `${category}/${slug}`
    const now = Date.now()
    const cached = this.pageCache.get(key)
    if (cached && cached.expiresAt > now) return cached.value
    const inFlight = this.pageInFlight.get(key)
    if (inFlight) return inFlight

    const request = fetchJson<Scenario>(`${this.origin}/${key}.json`)
      .then((value) => {
        this.pageCache.set(key, { value, expiresAt: Date.now() + PAGE_TTL_MS })
        return value
      })
      .finally(() => {
        this.pageInFlight.delete(key)
      })

    this.pageInFlight.set(key, request)
    return request
  }

  /**
   * Load every scenario body so the matcher can score `tldr` and `who_to_call`.
   * Index entries only carry title and description; the fields that decide most
   * matches live on the per-page documents, so ranking needs a warm cache.
   * Runs at bounded concurrency and tolerates individual failures — a page that
   * 404s during a deploy drops out of the ranking rather than failing the call.
   */
  async getAllScenarios(): Promise<ReadonlyArray<{ item: ScenarioIndexItem; scenario: Scenario | null }>> {
    const index = await this.getIndex()
    const items = index.scenarios
    const out: Array<{ item: ScenarioIndexItem; scenario: Scenario | null }> = new Array(items.length)

    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < items.length) {
        const i = cursor++
        const item = items[i]
        if (!item) continue
        try {
          out[i] = { item, scenario: await this.getScenario(item.category, item.slug) }
        } catch {
          out[i] = { item, scenario: null }
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(WARM_CONCURRENCY, items.length) }, () => worker())
    )
    return out.filter((entry): entry is { item: ScenarioIndexItem; scenario: Scenario | null } => Boolean(entry))
  }
}
