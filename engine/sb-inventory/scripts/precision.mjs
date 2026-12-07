// precision.mjs — how often each finding kind was wrong in a precision review (spec Gap 1 option B).
// precision.json beside this file is written by audit-plugin/evals-precision/score.py --write: kinds and numbers only.
// A run copies it into its report folder, and the page reads that copy, so check renders the same text from the same run
// folder even after the plugin ships a newer review. The agent's task text holds no precision line. check recounts precision and the interval from n and
// correct (precisionFails). A kind with no entry is "not reviewed", never a guess.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeSafe } from './safe-write.mjs'

export const PRECISION_FILE = 'precision.json'
const SOURCE = new URL('./precision.json', import.meta.url)

/** Copy the plugin's review into a run's report folder; no review shipped → no file, and every kind reads "not reviewed". */
export function copyPrecision(out) {
  let text
  try { text = readFileSync(SOURCE, 'utf8') } catch { return false }
  writeSafe(join(out, PRECISION_FILE), text)
  return true
}

// the same 95% Wilson interval as score.py
export function wilson(k, n, z = 1.96) {
  if (!n) return [0, 0]
  const p = k / n, d = 1 + (z * z) / n, c = p + (z * z) / (2 * n), m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  return [(c - m) / d, (c + m) / d]
}

const near = (a, b) => Number.isFinite(a) && Math.abs(a - b) < 0.001 // score.py rounds to 3 places

/** The lines check fails on: a kind whose numbers do not follow from its n and correct. */
export function precisionFails(P) {
  if (P == null) return []
  if (P.version !== 1 || typeof P.kinds !== 'object' || !P.kinds || !Number.isInteger(P.repos) || !/^\d{4}-\d{2}-\d{2}$/.test(String(P.reviewed_at))) return [`${PRECISION_FILE} is not a version 1 precision file`]
  const out = []
  for (const [k, x] of Object.entries(P.kinds)) {
    const ints = ['n', 'correct', 'wrong', 'unsure'].every((f) => Number.isInteger(x?.[f]) && x[f] >= 0)
    const [lo, hi] = ints ? wilson(x.correct, x.n) : [NaN, NaN]
    // a kind whose every sample was unsure: score.py writes n 0, precision null and a 0–0 interval (it reads "not reviewed")
    const allUnsure = ints && x.n === 0 && x.correct === 0 && x.wrong === 0 && x.precision == null && x.low === 0 && x.high === 0
    if (allUnsure) continue
    if (!ints || x.n !== x.correct + x.wrong || !x.n || !near(x.precision, x.correct / x.n) || !near(x.low, lo) || !near(x.high, hi)) out.push(`${PRECISION_FILE} ${k}: precision and interval do not follow from n ${x?.n} and correct ${x?.correct}`)
  }
  return out
}

const pct = (v) => `${Math.round(v * 100)}%`
/** One kind's words: "3 of 32 in a review of 6 repos (2026-11-28), precision 91% (95% interval 75–97%)", or "not reviewed". */
export function precisionPhrase(P, key) {
  const x = P?.kinds?.[key]
  if (!x?.n) return 'not reviewed'
  return `${x.wrong} of ${x.n} in a review of ${P.repos} repo${P.repos === 1 ? '' : 's'} (${P.reviewed_at}), precision ${pct(x.precision)} (95% interval ${Math.round(x.low * 100)}–${pct(x.high)})`
}
