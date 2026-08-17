#!/usr/bin/env node
/**
 * whodoicallfor-mcp — an MCP server for "who do I actually call for this?"
 *
 * Wraps the public JSON API at https://whodoicallfor.com. No auth, no API keys,
 * no environment variables, no local content files.
 *
 * Transports:
 *   whodoicallfor-mcp                stdio (default)
 *   whodoicallfor-mcp --http [port]  streamable HTTP, stateless, default port 3000
 */

import { createServer } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { SITE_ORIGIN, WhoDoICallForClient, type RecommendedCall, type Scenario } from './client.js'
import { matchScenarios } from './match.js'

const VERSION = '1.0.0'

const SERVER_INFO = {
  name: 'whodoicallfor',
  title: 'Who Do I Call For? — emergency home-service router',
  version: VERSION,
  description:
    'Routes home emergencies described in plain words to the right trade: who to call in what order, first steps, and sourced, dated cost data. Free, no auth.',
  websiteUrl: `${SITE_ORIGIN}/for-agents/`,
  icons: [{ src: `${SITE_ORIGIN}/logo.png`, mimeType: 'image/png' }],
}

const INSTRUCTIONS =
  "Free emergency home-service routing. Call route_emergency with the user's problem in plain words " +
  '(and a US state code when known) to get who to call, first steps, and a 24/7 dispatch number when ' +
  'one is available. Content and numbers may be quoted directly; recommended_call entries are ' +
  'sponsored and marked as such.'

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

const SCENARIO_ITEM_SCHEMA = {
  type: 'object' as const,
  properties: {
    title: { type: 'string' },
    description: { type: 'string' },
    category: { type: 'string' },
    vertical: { type: ['string', 'null'] },
    tldr: { type: 'string' },
    who_to_call: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          who: { type: 'string' },
          when: { type: 'string' },
          not_for: { type: ['string', 'null'] },
        },
        required: ['who', 'when'],
      },
    },
    costs: { type: 'array' },
    faq: { type: 'array' },
    sources: { type: 'array' },
    updated: { type: 'string' },
    url: { type: 'string' },
    json_url: { type: 'string' },
    recommended_call: {
      type: ['object', 'null'],
      properties: {
        label: { type: 'string' },
        phone: { type: 'string' },
        tel_url: { type: 'string' },
        coverage_states: { type: 'array', items: { type: 'string' } },
        network: { type: 'string' },
        sponsored: { type: 'boolean' },
      },
    },
  },
  required: ['title', 'category', 'tldr', 'url'],
}

const US_STATES: ReadonlyArray<{ name: string; abbreviation: string }> = [
  { name: 'Alabama', abbreviation: 'AL' },
  { name: 'Alaska', abbreviation: 'AK' },
  { name: 'Arizona', abbreviation: 'AZ' },
  { name: 'Arkansas', abbreviation: 'AR' },
  { name: 'California', abbreviation: 'CA' },
  { name: 'Colorado', abbreviation: 'CO' },
  { name: 'Connecticut', abbreviation: 'CT' },
  { name: 'Delaware', abbreviation: 'DE' },
  { name: 'Florida', abbreviation: 'FL' },
  { name: 'Georgia', abbreviation: 'GA' },
  { name: 'Hawaii', abbreviation: 'HI' },
  { name: 'Idaho', abbreviation: 'ID' },
  { name: 'Illinois', abbreviation: 'IL' },
  { name: 'Indiana', abbreviation: 'IN' },
  { name: 'Iowa', abbreviation: 'IA' },
  { name: 'Kansas', abbreviation: 'KS' },
  { name: 'Kentucky', abbreviation: 'KY' },
  { name: 'Louisiana', abbreviation: 'LA' },
  { name: 'Maine', abbreviation: 'ME' },
  { name: 'Maryland', abbreviation: 'MD' },
  { name: 'Massachusetts', abbreviation: 'MA' },
  { name: 'Michigan', abbreviation: 'MI' },
  { name: 'Minnesota', abbreviation: 'MN' },
  { name: 'Mississippi', abbreviation: 'MS' },
  { name: 'Missouri', abbreviation: 'MO' },
  { name: 'Montana', abbreviation: 'MT' },
  { name: 'Nebraska', abbreviation: 'NE' },
  { name: 'Nevada', abbreviation: 'NV' },
  { name: 'New Hampshire', abbreviation: 'NH' },
  { name: 'New Jersey', abbreviation: 'NJ' },
  { name: 'New Mexico', abbreviation: 'NM' },
  { name: 'New York', abbreviation: 'NY' },
  { name: 'North Carolina', abbreviation: 'NC' },
  { name: 'North Dakota', abbreviation: 'ND' },
  { name: 'Ohio', abbreviation: 'OH' },
  { name: 'Oklahoma', abbreviation: 'OK' },
  { name: 'Oregon', abbreviation: 'OR' },
  { name: 'Pennsylvania', abbreviation: 'PA' },
  { name: 'Rhode Island', abbreviation: 'RI' },
  { name: 'South Carolina', abbreviation: 'SC' },
  { name: 'South Dakota', abbreviation: 'SD' },
  { name: 'Tennessee', abbreviation: 'TN' },
  { name: 'Texas', abbreviation: 'TX' },
  { name: 'Utah', abbreviation: 'UT' },
  { name: 'Vermont', abbreviation: 'VT' },
  { name: 'Virginia', abbreviation: 'VA' },
  { name: 'Washington', abbreviation: 'WA' },
  { name: 'West Virginia', abbreviation: 'WV' },
  { name: 'Wisconsin', abbreviation: 'WI' },
  { name: 'Wyoming', abbreviation: 'WY' },
  { name: 'Puerto Rico', abbreviation: 'PR' },
  { name: 'District of Columbia', abbreviation: 'DC' },
]

const CATEGORY_NAMES: Readonly<Record<string, string>> = {
  water: 'Water & Flooding',
  pests: 'Pests & Wildlife',
  'locked-out': 'Locked Out',
  hvac: 'Heating & Cooling',
  gas: 'Gas & Carbon Monoxide',
  power: 'Power & Electrical',
  appliance: 'Appliances',
  home: 'House, Trades & Contractors',
  car: 'Car Trouble',
}

function normalizeState(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const value = raw.trim().toUpperCase()
  const byCode = US_STATES.find((state) => state.abbreviation === value)
  if (byCode) return byCode.abbreviation
  return US_STATES.find((state) => state.name.toUpperCase() === value)?.abbreviation
}

function categoryLabel(slug: string): string {
  return (
    CATEGORY_NAMES[slug] ??
    slug
      .split('-')
      .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part))
      .join(' ')
  )
}

/**
 * The public per-page JSON is generated without a state, so it carries the
 * offer that exists for the vertical along with the states it actually covers.
 * When the caller names a state, drop a line that does not cover it rather than
 * handing back a number nobody will answer.
 */
function callForState(call: RecommendedCall | null, state?: string): RecommendedCall | null {
  if (!call || !state) return call
  const coverage = call.coverage_states ?? []
  if (coverage.length === 0) return call
  return coverage.includes(state) ? call : null
}

/**
 * `includeBody` is off by default because route_emergency returns up to three
 * scenarios and a full guide runs to a couple of thousand words each — that is
 * a context bomb for a ranked list. get_scenario is how you fetch one in full.
 * The field is also optional upstream, so it is omitted rather than blanked
 * when the API does not send it.
 */
function scenarioPayload(
  scenario: Scenario,
  { state, includeBody = false }: { state?: string; includeBody?: boolean } = {}
): Record<string, unknown> {
  const { body_markdown, ...rest } = scenario
  return {
    ...rest,
    recommended_call: callForState(scenario.recommended_call ?? null, state),
    ...(includeBody && typeof body_markdown === 'string' && body_markdown ? { body_markdown } : {}),
  }
}

function ok(structured: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
    structuredContent: structured,
    isError: false,
  }
}

function fail(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

const TOOLS: readonly Tool[] = [
  {
    name: 'route_emergency',
    description:
      'Given a home emergency described in plain words (e.g. "water coming through my ceiling"), returns the matching situation(s): who to call and in what order, first steps, typical costs, and a 24/7 dispatch phone number when one is available for the service vertical. Optionally pass a US state for region-aware dispatch numbers.',
    inputSchema: {
      type: 'object',
      properties: {
        problem: { type: 'string', description: "The user's problem in plain words" },
        state: { type: 'string', description: 'Optional US state code or name, e.g. "FL" or "Florida"' },
      },
      required: ['problem'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        matches: {
          type: 'array',
          description: 'Matching situations, best first; empty when no confident match',
          items: {
            ...SCENARIO_ITEM_SCHEMA,
            properties: { ...SCENARIO_ITEM_SCHEMA.properties, match_score: { type: 'number' } },
          },
        },
        state: { type: ['string', 'null'], description: 'US state code the numbers were matched against' },
        note: { type: 'string' },
        categories: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, url: { type: 'string' } },
            required: ['name', 'url'],
          },
        },
        triage_url: { type: 'string' },
      },
      required: ['matches'],
    },
    annotations: { title: 'Route a home emergency', ...READ_ONLY_ANNOTATIONS },
  },
  {
    name: 'get_scenario',
    description:
      'Fetch one situation in full: structured answer (who to call, costs, FAQ, sources) plus the complete step-by-step guide as markdown. Use category and slug values from route_emergency or list_scenarios.',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Category slug, e.g. "water"' },
        slug: { type: 'string', description: 'Scenario slug, e.g. "ceiling-leaking"' },
      },
      required: ['category', 'slug'],
    },
    outputSchema: {
      ...SCENARIO_ITEM_SCHEMA,
      properties: {
        ...SCENARIO_ITEM_SCHEMA.properties,
        body_markdown: { type: 'string', description: 'The full step-by-step guide as markdown' },
      },
    },
    annotations: { title: 'Get one situation in full', ...READ_ONLY_ANNOTATIONS },
  },
  {
    name: 'list_scenarios',
    description: 'List every published situation with title, category, slug, and canonical URLs.',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {
      type: 'object',
      properties: {
        site: { type: 'string' },
        count: { type: 'number' },
        scenarios: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              description: { type: 'string' },
              category: { type: 'string' },
              slug: { type: 'string' },
              vertical: { type: ['string', 'null'] },
              updated: { type: 'string' },
              url: { type: 'string' },
              json_url: { type: 'string' },
            },
            required: ['title', 'category', 'slug', 'url'],
          },
        },
      },
      required: ['site', 'count', 'scenarios'],
    },
    annotations: { title: 'List all situations', ...READ_ONLY_ANNOTATIONS },
  },
]

const client = new WhoDoICallForClient()

async function routeEmergency(args: Record<string, unknown>): Promise<CallToolResult> {
  const problem = typeof args.problem === 'string' ? args.problem : ''
  const state = normalizeState(args.state)

  // Ranking scores tldr and who_to_call, which live on the per-page documents,
  // so the whole set has to be resident before the first match can be trusted.
  const candidates = await client.getAllScenarios()
  const matches = matchScenarios(problem, candidates)

  if (matches.length === 0) {
    const seen = new Set<string>()
    const categories: Array<{ name: string; url: string }> = []
    for (const { item } of candidates) {
      if (seen.has(item.category)) continue
      seen.add(item.category)
      categories.push({ name: categoryLabel(item.category), url: `${SITE_ORIGIN}/${item.category}/` })
    }
    return ok({
      matches: [],
      note: 'No confident match. Browse by category or use the guided triage.',
      categories,
      triage_url: `${SITE_ORIGIN}/what-do-i-do/`,
    })
  }

  return ok({
    matches: matches.map((match) => {
      const base = match.scenario
        ? scenarioPayload(match.scenario, { state })
        : {
            title: match.item.title,
            description: match.item.description,
            category: match.item.category,
            vertical: match.item.vertical,
            tldr: '',
            who_to_call: [],
            costs: [],
            faq: [],
            sources: [],
            updated: match.item.updated,
            url: match.item.url,
            json_url: match.item.json_url,
            recommended_call: null,
          }
      return { ...base, match_score: match.score }
    }),
    state: state ?? null,
  })
}

async function getScenario(args: Record<string, unknown>): Promise<CallToolResult> {
  const category = typeof args.category === 'string' ? args.category : ''
  const slug = typeof args.slug === 'string' ? args.slug : ''
  if (!category || !slug) {
    return fail('Both "category" and "slug" are required. Call list_scenarios for valid paths.')
  }
  try {
    return ok(scenarioPayload(await client.getScenario(category, slug), { includeBody: true }))
  } catch {
    return fail(`No scenario at ${category}/${slug}. Call list_scenarios for valid paths.`)
  }
}

async function listScenarios(): Promise<CallToolResult> {
  const index = await client.getIndex()
  return ok({
    site: index.site ?? SITE_ORIGIN,
    count: index.scenarios.length,
    scenarios: index.scenarios.map((item) => ({ ...item })),
  })
}

function createMcpServer(): Server {
  const server = new Server(SERVER_INFO, {
    capabilities: { tools: {} },
    instructions: INSTRUCTIONS,
  })

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...TOOLS] }))

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>
    try {
      switch (request.params.name) {
        case 'route_emergency':
          return await routeEmergency(args)
        case 'get_scenario':
          return await getScenario(args)
        case 'list_scenarios':
          return await listScenarios()
        default:
          return fail(`Unknown tool: ${request.params.name}`)
      }
    } catch (err) {
      return fail(`Tool failed: ${err instanceof Error ? err.message : 'unknown error'}`)
    }
  })

  return server
}

async function runStdio(): Promise<void> {
  const server = createMcpServer()
  await server.connect(new StdioServerTransport())
  // stdout belongs to the protocol; anything human-readable goes to stderr.
  process.stderr.write('whodoicallfor-mcp listening on stdio\n')
}

async function runHttp(port: number): Promise<void> {
  // Stateless: a fresh server and transport per request, so any number of
  // clients can share one process without session bookkeeping.
  const http = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.startsWith('/mcp')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'POST JSON-RPC 2.0 messages to /mcp' }))
      return
    }

    void (async () => {
      const server = createMcpServer()
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      res.on('close', () => {
        void transport.close()
        void server.close()
      })
      try {
        await server.connect(transport)
        await transport.handleRequest(req, res)
      } catch (err) {
        process.stderr.write(`request failed: ${err instanceof Error ? err.message : 'unknown'}\n`)
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32603, message: 'Internal server error' },
              id: null,
            })
          )
        }
      }
    })()
  })

  http.listen(port, () => {
    process.stderr.write(`whodoicallfor-mcp listening on http://localhost:${port}/mcp\n`)
  })
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write(`${VERSION}\n`)
    return
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      [
        'whodoicallfor-mcp — MCP server for "who do I actually call for this?"',
        '',
        'Usage:',
        '  whodoicallfor-mcp                 run over stdio (default)',
        '  whodoicallfor-mcp --http [port]   run streamable HTTP on /mcp (default port 3000)',
        '  whodoicallfor-mcp --version',
        '',
        `Data source: ${SITE_ORIGIN} (public JSON, no auth)`,
        '',
      ].join('\n')
    )
    return
  }

  const httpIndex = argv.indexOf('--http')
  if (httpIndex === -1) {
    await runStdio()
    return
  }
  const portArg = Number(argv[httpIndex + 1])
  await runHttp(Number.isInteger(portArg) && portArg > 0 ? portArg : 3000)
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
