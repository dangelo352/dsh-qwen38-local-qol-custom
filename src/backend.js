/**
 * The Qwen3.8 local-line compaction backend: the stock basic compaction
 * engine with two overrides.
 *
 * - `compactIfNeeded`: before each trigger evaluation, the live
 *   `compactThresholdPct` from the user-settings section (the Settings tab's
 *   slider) becomes the engine's `thresholdRatio`, so moving the slider moves
 *   the next automatic compaction without any restart. `headroomTokens`
 *   always becomes the wall guard (a quarter of the line's output cap), so
 *   even a top-of-slider trigger sits at `window - output - output/4`,
 *   leaving room for one step's growth before the server's context-overflow
 *   wall. Without a settings section (env layer / bare unit receivers) the
 *   row's ratio stands and the guard still applies.
 * - `summarize`: the summarizer prefill is trimmed before the one-shot call
 *   (recent reasoning only, images stripped, tool results capped). The trim
 *   keeps the auxiliary call's input bounded so a slow local model does not
 *   idle out under the stream watchdog; thinking stays off for the call
 *   because the wire forces it off for `purpose: 'compaction'` requests, so
 *   the whole output cap is available for the checkpoint instead of burning
 *   it on thinking. The call's output cap is then derived per request from
 *   the trimmed prefill and the active line's window (see
 *   {@link QwenLocalCompaction.summarize}) instead of trusting one pinned
 *   number across window sizes, and a geometrically hopeless prefill is
 *   refused before the call.
 *
 * Mounted as a service row in the `qwen38` preset roster declared by this
 * bundle (`presets/qwen38.patch.yml`), inside the preset's isolated compaction
 * group. The row config is the stock `BasicCompactionConfig`; its `maxTokens`
 * is a FLOOR under the adaptive cap (the row ships 24576 as the no-geometry
 * fallback), never a ceiling for a line that affords more. The
 * trigger and trim knobs come from the plugin row's live config (the Settings
 * tab's `compactThresholdPct` and `summarize` block, via the module mirror
 * {@link liveConfigView}) while that row is mounted, else the legacy settings
 * namespace, else environment variables (see {@link resolveTrimKnobs}) so the
 * row carries no keys the stock config schema does not know.
 *
 * @module dsh-qwen38-local-qol/backend
 */
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import { plainConfig } from './config.js'
import { prepareSummaryRegion, resolveTrimKnobs, DEFAULT_TRIM_KNOBS, estimatePrefillTokens } from './prepare.js'
import { NS, liveConfigView } from './settings-section.js'

/** Inclusive bounds for the live trigger percent (mirrors `validateSection`). */
const TRIGGER_PCT_MIN = 50
const TRIGGER_PCT_MAX = 99

/**
 * The wall guard (the engine's `headroomTokens`): a linear safety wiggle above
 * the output cap - a quarter of it, clamped to a quarter of the remaining
 * budget on narrow lines and floored at 1024 so tiny windows keep something.
 * The slider sets the trigger percent directly; the settings tab syncs the
 * output cap to the largest value that keeps `pct x window` reachable
 * (`cap + guard(cap) <= window x (100-pct)/100`), so with this guard the
 * engine's two branches - `window x ratio` and `window - output - headroom` -
 * meet at exactly the requested point. A bigger cap earns a bigger guard;
 * a small window shrinks both.
 */
const WALL_GUARD_MIN_TOKENS = 1024

/** Fallback guard when the section carries no usable geometry. */
const WALL_GUARD_FALLBACK_TOKENS = 10000

/**
 * Room the derived summary cap always keeps free below the window: the chat
 * template's framing and the estimator's own tolerance. A safety invariant,
 * not a deployment knob.
 */
const SUMMARY_MARGIN_TOKENS = 2048

/** Unwrap one value a volatile leaf may deliver wrapped. */
function plainValue(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
}

/** The active line's geometry, or undefined when the section is unusable. */
function wallGeometry(section) {
  const windowTokens = plainValue(section?.contextWindow)
  const outputTokens = plainValue(section?.maxTokens)
  const ok = Number.isInteger(windowTokens) && windowTokens > 0
    && Number.isInteger(outputTokens) && outputTokens >= 0 && windowTokens > outputTokens
  return ok ? { windowTokens, outputTokens } : undefined
}

/**
 * The wall guard for the active line: the section mirrors the active line's
 * `contextWindow` / `maxTokens`, so the guard follows that line. Mirrored by
 * the client's cap sync.
 * @param section - the resolved user-settings section (or undefined).
 * @returns the token count for the engine config's `headroomTokens`.
 */
function wallGuardTokens(section) {
  const geometry = wallGeometry(section)
  if (geometry === undefined) {
    return WALL_GUARD_FALLBACK_TOKENS
  }
  const room = Math.min(
    Math.floor(geometry.outputTokens / 4),
    Math.floor((geometry.windowTokens - geometry.outputTokens) / 4),
  )
  return Math.max(WALL_GUARD_MIN_TOKENS, room)
}

/**
 * The user-settings section, live. The 0.2.0 route: this module's mirror of
 * the plugin row's config, published by the entry fiber (`publishLiveConfig`)
 * and resolved through `plainConfig` per read, so hot commits are seen
 * immediately. The legacy route, kept for the env layer and bare unit
 * receivers that still serve one: a context settings namespace under
 * {@link NS}. Module function, no private-member access, so prototype-only
 * receivers keep working.
 * @param ctx - the engine's cordis context.
 * @returns the resolved section object, or undefined without either route.
 */
function settingsSection(ctx) {
  const live = liveConfigView()
  if (live !== null && typeof live === 'object') return plainConfig(live)
  const settings = typeof ctx?.get === 'function' ? ctx.get('settings') : undefined
  const section = typeof settings?.get === 'function' ? settings.get(NS) : undefined
  return section !== null && typeof section === 'object' ? section : undefined
}

/**
 * The live trigger ratio from `compactThresholdPct` (a volatile leaf may
 * arrive wrapped, so unwrap first).
 * @param section - the resolved user-settings section (or undefined).
 * @returns the ratio in (0, 1), or undefined when the section carries no valid value.
 */
function liveThresholdRatio(section) {
  const pct = plainValue(section?.compactThresholdPct)
  return Number.isInteger(pct) && pct >= TRIGGER_PCT_MIN && pct <= TRIGGER_PCT_MAX ? pct / 100 : undefined
}

/**
 * Basic compaction with a live trigger ratio and a trimmed summarizer prefill.
 */
export class QwenLocalCompaction extends BasicCompactionEngine {
  /** The row config, kept as the untouched base each trigger evaluation rebuilds from. */
  baseConfig

  /** @param ctx - cordis context; @param config - the stock `BasicCompactionConfig` from the service row. */
  constructor(ctx, config) {
    super(ctx, config)
    this.baseConfig = this.config
  }

  /**
   * Apply the live trigger ratio and the linear wall guard to the engine
   * config, then delegate: the pressure decision stays the stock path
   * (`min(window x thresholdRatio, window - reserved output - headroomTokens)`).
   * The slider sets the ratio directly; the settings tab keeps the output cap
   * synced so the two branches meet at exactly `ratio x window`, and the guard
   * (a quarter of the cap) is the safety wiggle below the wall. Without a live
   * ratio the row base's ratio stands, so a removed setting never leaves a
   * stale one; the guard applies either way.
   * @param agent - agent whose latest durable routed request is measured.
   * @param trigger - normal step-boundary pressure or context-overflow recovery.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  async compactIfNeeded(agent, trigger, signal) {
    const base = this.baseConfig ?? this.config
    const section = settingsSection(this.ctx)
    const ratio = liveThresholdRatio(section)
    const guard = wallGuardTokens(section)
    this.config = ratio === undefined
      ? { ...base, headroomTokens: guard }
      : { ...base, thresholdRatio: ratio, headroomTokens: guard }
    return super.compactIfNeeded(agent, trigger, signal)
  }

  /**
   * Trim the replayed region, derive this call's output cap from the trimmed
   * prefill and the active line's window, then delegate to the stock
   * summarization path (target resolution, the `reasoningEffort: off` one-shot
   * `ctx.llm.stream()` call, and the checkpoint envelope) so every pricing
   * and replay decision stays the engine's.
   *
   * The derived cap: `min(window - prefill - margin, max(floor, capRatio x
   * prefill))`, where the floor is the larger of the row's `maxTokens` and the
   * line's configured output cap (what the wire would send today) and the
   * first term is the room left below the line's context window. A prefill a
   * verbose model could not summarize within that room is refused before the
   * call, with the geometry numbers named, instead of burning a slow local run
   * into `finish_reason: length`. Without a resolvable line geometry the
   * stock pinned cap stands unchanged.
   * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
   * @param agent - supplies routed-model history, fallback model, and session id.
   * @param signal - optional cancellation forwarded to the adapter.
   * @returns safe text summary blocks and the exact auxiliary call envelope and output.
   */
  async summarize(input, agent, signal) {
    // Trim knobs and line geometry, live: the user-settings section's
    // resolved `summarize` block when its namespace is registered (the schema
    // resolves it complete, with defaults for untouched fields), else the
    // environment layer.
    const section = settingsSection(this.ctx)
    const sectionKnobs = section?.summarize
    const knobs = sectionKnobs !== undefined && typeof sectionKnobs === 'object'
      ? { ...DEFAULT_TRIM_KNOBS, ...sectionKnobs }
      : resolveTrimKnobs(process.env)
    const prepared = prepareSummaryRegion(input.messages, knobs)
    try {
      const geometry = wallGeometry(section)
      if (geometry !== undefined) {
        const base = this.baseConfig ?? this.config
        const prefill = estimatePrefillTokens(prepared, input.tools)
        const floor = Math.max(base.maxTokens ?? 0, geometry.outputTokens)
        const upper = geometry.windowTokens - prefill - SUMMARY_MARGIN_TOKENS
        if (upper < floor) {
          throw new Error(`dsh-qwen38-local-qol: compaction refused before the call: the trimmed summarizer prefill (~${prefill} tokens) leaves ${Math.max(upper, 0)} tokens of the ${geometry.windowTokens}-token line for a checkpoint that needs at least ${floor}. Lower the trigger percent, keep fewer turns or fewer tool characters, or raise the line's context window.`)
        }
        const ratio = Number(knobs.capRatio)
        const safeRatio = Number.isFinite(ratio) && ratio > 0 ? Math.min(Math.max(ratio, 0.1), 2) : DEFAULT_TRIM_KNOBS.capRatio
        const desired = Math.max(floor, Math.ceil(safeRatio * prefill))
        this.config = { ...base, maxTokens: Math.min(desired, upper) }
      }
      const result = await super.summarize({ ...input, messages: prepared }, agent, signal)
      // The stock result also carries the provider's raw stream blocks and
      // usage object. Those objects are useful for diagnostics, but a provider
      // may attach class instances / typed arrays that DSH cannot persist in a
      // `compaction/summary` event. Persist only the checkpoint text and its
      // scalar provenance; this keeps the committed summary JSON-safe.
      if (!Array.isArray(result?.summary)) return result
      const summary = result.summary
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => ({ type: 'text', text: block.text }))
      if (summary.length === 0) throw new Error('dsh-qwen38-local-qol: stock summarizer returned no JSON-safe text blocks')
      return {
        summary,
        provider: String(result.provider),
        model: String(result.model),
        ...(Number.isInteger(result.maxTokens) ? { maxTokens: result.maxTokens } : {}),
      }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error
      const summary = emergencySummary(prepared)
      if (summary === undefined) throw error
      try {
        this.ctx?.logger?.warn?.('dsh-qwen38-local-qol: LLM compaction failed; committed a bounded emergency checkpoint. Re-read workspace files and the durable goal state before relying on older details.')
      } catch {}
      const latest = agent?.session?.requestHeader?.()?.config
      const provider = this.config?.summarizationProvider || latest?.provider || agent?.options?.provider || 'local'
      const model = this.config?.summarizationModel || latest?.model || agent?.options?.model || 'unknown'
      return {
        summary: [{ type: 'text', text: summary }],
        provider: String(provider),
        model: String(model),
        ...(Number.isInteger(this.config?.maxTokens) ? { maxTokens: this.config.maxTokens } : {}),
      }
    }
  }
}

const EMERGENCY_SUMMARY_PREAMBLE = 'Emergency recovery checkpoint: the normal compaction summary failed. This is a bounded excerpt, not a verified account. Re-read workspace files and durable goal/todo state before relying on older details.'
const EMERGENCY_SUMMARY_MAX_CHARS = 6000

function blockText(blocks) {
  let text = ''
  for (const block of blocks ?? []) {
    if (block?.type === 'text') text += block.text ?? ''
    else if (block?.type === 'tool-result') text += blockText(block.content)
  }
  return text
}

function emergencySummary(messages) {
  const source = (messages ?? [])
    .filter((message) => ['user', 'assistant', 'tool'].includes(message?.role))
    .map((message) => ({ role: message.role, text: blockText(message.content).trim() }))
    .filter((entry) => entry.text.length > 0)
  const sourceChars = source.reduce((sum, entry) => sum + entry.text.length, 0)
  const budget = Math.min(EMERGENCY_SUMMARY_MAX_CHARS, Math.floor(sourceChars * 0.25))
  const header = `${EMERGENCY_SUMMARY_PREAMBLE}\nSource messages in this compacted region: ${source.length}.\n`
  if (budget <= header.length + 80) return undefined
  let remaining = budget - header.length
  const excerpts = []
  for (const entry of source.slice(-12).reverse()) {
    if (remaining <= 40) break
    const prefix = `${entry.role}: `
    const take = Math.min(entry.text.length, remaining - prefix.length, 1200)
    if (take <= 0) continue
    const excerpt = entry.text.slice(-take)
    excerpts.unshift(`${prefix}${excerpt}`)
    remaining -= prefix.length + excerpt.length + 1
  }
  if (excerpts.length === 0) return undefined
  return `${header}${excerpts.join('\n')}`
}
export default QwenLocalCompaction
