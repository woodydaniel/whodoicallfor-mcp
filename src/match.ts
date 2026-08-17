/**
 * Token-overlap ranking: plain-language problem in, ranked scenarios out.
 *
 * Scoring is a weighted count of shared content tokens between the problem and
 * four fields of a scenario:
 *
 *   title        x3   the strongest signal — titles are written as problems
 *   description  x2
 *   tldr         x1
 *   who_to_call  x1   the "who" and "when" of each step, joined
 *
 * Tokens are lowercased, stripped of punctuation, filtered against a small
 * stopword list, and folded with a crude suffix stemmer so "leaking" matches
 * "leak" and "pipes" matches "pipe". A scenario needs at least MIN_SCORE to be
 * returned at all; at most three come back.
 *
 * `tldr` and `who_to_call` live on the per-page JSON, not the index, so callers
 * must supply loaded scenario bodies for full-fidelity ranking. A candidate with
 * a null body still scores on title and description.
 */

import type { Scenario, ScenarioIndexItem } from './client.js'

export interface MatchCandidate {
  readonly item: ScenarioIndexItem
  readonly scenario: Scenario | null
}

export interface RankedMatch {
  readonly item: ScenarioIndexItem
  readonly scenario: Scenario | null
  readonly score: number
}

const STOPWORDS = new Set([
  'who', 'do', 'i', 'you', 'we', 'call', 'for', 'to', 'my', 'your', 'the', 'a', 'an',
  'is', 'it', 'in', 'on', 'at', 'of', 'and', 'or', 'if', 'when', 'what', 'how',
  'near', 'me', 'there', 'their', 'this', 'that', 'should', 'can', 'does', 'much',
])

export const MIN_SCORE = 3
const MAX_MATCHES = 3

function fold(token: string): string {
  if (token.length > 5 && token.endsWith('ing')) return token.slice(0, -3)
  if (token.length > 4 && token.endsWith('ed')) return token.slice(0, -2)
  if (token.length > 3 && token.endsWith('s')) return token.slice(0, -1)
  return token
}

export function tokenize(text: string): Set<string> {
  const out = new Set<string>()
  for (const raw of text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)) {
    if (!raw || STOPWORDS.has(raw)) continue
    out.add(fold(raw))
  }
  return out
}

export function matchScenarios(
  problem: string,
  candidates: readonly MatchCandidate[]
): RankedMatch[] {
  const problemTokens = tokenize(problem)
  if (problemTokens.size === 0) return []

  return candidates
    .map(({ item, scenario }) => {
      const whoToCall = (scenario?.who_to_call ?? [])
        .map((step) => `${step.who} ${step.when}`)
        .join(' ')
      const fields: ReadonlyArray<readonly [string, number]> = [
        [item.title, 3],
        [item.description, 2],
        [scenario?.tldr ?? '', 1],
        [whoToCall, 1],
      ]
      let score = 0
      for (const [text, weight] of fields) {
        if (!text) continue
        for (const token of tokenize(text)) if (problemTokens.has(token)) score += weight
      }
      return { item, scenario, score }
    })
    .filter((match) => match.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_MATCHES)
}
