import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import { createHostServices } from '../host/services.ts'
import {
  mcpRegistryTargets,
  registerBridgeMcpConfig,
  startMcpBridge,
  teardownBridgeState,
  type ToolsServiceLike,
} from '../host/mcp-bridge.ts'
import { invalidateToolStateCaches, isBridgeKey } from '../host/mcp-registry.ts'
import { writeFileAtomicSync } from '../common/atomic-write.ts'
import { installAgyPluginSource, listPlugins, manageAgyPlugin } from '../host/agy-plugins.ts'
import { runBootHygiene } from '../host/boot-hygiene.ts'
import { scheduleBootMaintenance } from '../host/boot-maintenance.ts'
import { cacheMetrics, formatCacheReport } from '../host/cache-metrics.ts'
import { MIN_AGY_VERSION, compareVersions, isolatedHomeEnv, parseVersion, probeProcess } from '../host/runner.ts'
import { defineAgyMirrorTool } from '../provider/mirror/definition.ts'
import { defineAgyImageTool } from '../host/image-tool.ts'
import { mergeCatalogWithQuotaModels, quotaCatalogForAccount } from '../domain/models/quota-catalog.ts'
import { sanitizeCatalogEntries } from '../host/models.ts'
import { modelMatches } from '../common/pool-types.ts'
import { resolveAccountPlanTier } from '../common/plan-tier.ts'
import { clampWarmupIntervalHours } from '../common/config.ts'
import { buildOrchestratorSettingsObject } from '../common/orchestrator.ts'
import type { Context as CordisContext } from './dsh-shims/cordis.ts'
import type { Message, StreamChunk, TokenUsage } from './dsh-shims/dsh-llm.ts'
import type { AccountPlanTier, ManagedAccount, ModelFamily } from '../common/pool-types.ts'
import { parseCompactLimitValue, resolveEffectiveCompactLimit } from '../common/compact-threshold.ts'
import {
  registerBackgroundTaskWidgetSink,
  snapshotBackgroundTasks,
  type BackgroundTaskSnapshot,
} from '../features/subagent/live.ts'

export const AGY_PROVIDER_ID = 'agy-link'
export const AGY_PROVIDER_NAME = 'Antigravity (agy CLI)'

/**
 * When Pi's global `settings.json` uses an explicit `enabledModels` allow-list
 * that already includes `agy-link/*` entries, ensure the given model ids are
 * also present so newly discovered or unhidden AGY models are not silently
 * filtered out by Pi / PiCrust's model picker.
 */
function ensureModelsInPiEnabledList(modelIds: readonly string[]): void {
  const ids = modelIds.map((s) => s.trim()).filter(Boolean)
  if (ids.length === 0) return
  try {
    const agentDir = (process.env.PI_CODING_AGENT_DIR || '').trim() || join(homedir(), '.pi', 'agent')
    const settingsFile = join(agentDir, 'settings.json')
    if (!existsSync(settingsFile)) return
    const raw = JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, unknown>
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.enabledModels) || raw.enabledModels.length === 0) {
      return
    }
    const list = raw.enabledModels.filter((x): x is string => typeof x === 'string')
    const prefix = `${AGY_PROVIDER_ID}/`
    if (!list.some((x) => x.startsWith(prefix))) return
    const existing = new Set(list)
    const toAdd: string[] = []
    for (const id of ids) {
      const ref = `${prefix}${id}`
      if (!existing.has(ref)) {
        existing.add(ref)
        toAdd.push(ref)
      }
    }
    if (toAdd.length === 0) return
    const next = { ...raw, enabledModels: [...list, ...toAdd] }
    writeFileAtomicSync(settingsFile, JSON.stringify(next, null, 2) + '\n')
  } catch {
    // Best-effort sync; never break provider registration or commands.
  }
}

interface AgyWidgetModelQuota {
  name: string
  percentage: number
  resetTime?: string
}

interface AgyWidgetAccount {
  id: string
  alias: string
  email?: string
  tier: string
  planTierOverride?: string
  priority: number
  disabled: boolean
  active: boolean
  systemHome: boolean
  proxyUrl?: string
  authRequired: boolean
  authError?: string
  cooldownUntil?: number
  cooldownReason?: string
  fiveHourPct?: number
  fiveHourReset?: string
  weeklyPct?: number
  weeklyReset?: string
  argonPct?: number
  argonReset?: string
  models: AgyWidgetModelQuota[]
}

interface AgyWidgetState {
  version?: string | null
  dormantReason?: string | null
  activeAccountId?: string | null
  pendingAuthUrl?: string
  accounts: AgyWidgetAccount[]
  availableModels: string[]
  settings: Record<string, unknown>
  updatedAt: number
}

function pctFromFraction(frac?: number): number | undefined {
  if (typeof frac !== 'number' || !Number.isFinite(frac)) return undefined
  return Math.max(0, Math.min(100, Math.round(frac * 100)))
}

function formatResetShort(iso?: string): string | undefined {
  if (!iso) return undefined
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  const diffMs = ts - Date.now()
  if (diffMs <= 0) return 'now'
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ${mins % 60}m`
  const days = Math.floor(hrs / 24)
  return `${days}d ${hrs % 24}h`
}

function resolveAllCatalogModels(services: ReturnType<typeof createHostServices>) {
  const poolData = services.pool.getPoolData()
  const activeId = services.pool.getActiveAccountId('google') ?? poolData.lastActiveAccountId ?? poolData.primaryAccountId ?? undefined
  const cfg = services.getConfig()
  const accounts = services.pool.getAccounts()
  const activeAcc = activeId ? services.pool.getAccount(activeId) : undefined
  const baseCatalog = cfg.poolWideCatalog
    ? services.catalog.getUnion(accounts, services.pool)
    : activeAcc
      ? services.catalog.getModelsForAccount(activeAcc, services.pool)
      : services.catalog.get(activeId).models
  const quotaScope = cfg.poolWideCatalog ? accounts : activeAcc ? [activeAcc] : accounts.slice(0, 1)
  const quotaModels = quotaScope.flatMap((acc) => quotaCatalogForAccount(acc))
  return sanitizeCatalogEntries(
    mergeCatalogWithQuotaModels(sanitizeCatalogEntries(baseCatalog).entries, quotaModels),
  ).entries
}

function mapCatalogToPiModels(services: ReturnType<typeof createHostServices>) {
  const cfg = services.getConfig()
  const effectiveContextWindow = resolveEffectiveCompactLimit(cfg).effectiveLimit
  const selected = (Array.isArray(cfg.selectedModels) ? cfg.selectedModels : [])
    .map((s) => s.trim())
    .filter(Boolean)
  const hidden = new Set(
    (Array.isArray(cfg.hiddenModels) ? cfg.hiddenModels : [])
      .map((s) => s.trim())
      .filter(Boolean)
  )
  const rawModels = resolveAllCatalogModels(services).filter(
    (m) => (selected.length === 0 || selected.some((want) => modelMatches(want, m.id))) && !hidden.has(m.id),
  )
  return rawModels.map((m) => {
    const efforts = Array.isArray(m.efforts) ? m.efforts : []
    const supportsReasoning = efforts.length > 0
    const thinkingLevelMap: Record<string, string | null> = {}
    if (supportsReasoning) {
      for (const lvl of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
        thinkingLevelMap[lvl] = efforts.includes(lvl) ? lvl : null
      }
    }
    return {
      id: m.id,
      name: m.name || m.id,
      api: AGY_PROVIDER_ID,
      provider: AGY_PROVIDER_ID,
      baseUrl: 'agy-cli://local',
      reasoning: supportsReasoning,
      thinkingLevelMap,
      input: ['text', 'image'] as Array<'text' | 'image'>,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: effectiveContextWindow,
      maxTokens: 65_536,
    }
  })
}

function buildWidgetState(services: ReturnType<typeof createHostServices>): AgyWidgetState {
  const poolData = services.pool.getPoolData()
  const activeId = services.pool.getActiveAccountId('google') ?? poolData.lastActiveAccountId ?? poolData.primaryAccountId ?? null
  const accounts = services.pool.getAccounts()
  const now = Date.now()

  const mappedAccounts: AgyWidgetAccount[] = accounts.map((acc: ManagedAccount, idx: number) => {
    const g = acc.quotas?.google
    const c = acc.quotas?.anthropic
    const gCooldown = acc.cooldowns?.google
    const activeCooldown = gCooldown && gCooldown.cooldownUntil > now ? gCooldown : undefined

    const modelsMap = new Map<string, AgyWidgetModelQuota>()
    for (const fam of [g, c]) {
      for (const mq of fam?.models ?? []) {
        const pct = pctFromFraction(mq.remainingFraction) ?? 0
        modelsMap.set(mq.modelId, {
          name: mq.displayName || mq.modelId,
          percentage: pct,
          resetTime: formatResetShort(mq.resetTime),
        })
      }
    }

    const inferredTier = resolveAccountPlanTier(acc)
    const tier =
      (acc.planTierOverride && acc.planTierOverride !== 'unknown' ? acc.planTierOverride.toUpperCase() : undefined) ||
      acc.subscriptionTier ||
      (inferredTier && inferredTier !== 'unknown' ? inferredTier.toUpperCase() : undefined) ||
      'STANDARD'

    return {
      id: acc.id,
      alias: acc.alias || acc.email || acc.id,
      email: acc.email,
      tier,
      planTierOverride: acc.planTierOverride && acc.planTierOverride !== 'unknown' ? acc.planTierOverride : undefined,
      priority: idx + 1,
      disabled: !acc.enabled,
      active: acc.id === activeId,
      systemHome: Boolean(acc.systemHome),
      proxyUrl: acc.proxyUrl,
      authRequired: Boolean(acc.authRequired),
      authError: acc.authError,
      cooldownUntil: activeCooldown?.cooldownUntil,
      cooldownReason: activeCooldown?.reason,
      fiveHourPct: pctFromFraction(g?.remainingFraction),
      fiveHourReset: formatResetShort(g?.resetTime),
      weeklyPct: pctFromFraction(g?.weeklyFraction),
      weeklyReset: formatResetShort(g?.weeklyResetTime),
      models: Array.from(modelsMap.values()).sort((a, b) => a.name.localeCompare(b.name)),
    }
  })

  const cfg = services.getConfig()
  const effectiveContextWindow = resolveEffectiveCompactLimit(cfg).effectiveLimit
  const availableModels = resolveAllCatalogModels(services).map((m) => m.id)
  const acpSt = services.acpPool.status()
  const cacheSnap = cacheMetrics.snapshot()

  const authSt = services.poolAuth.status()
  const pendingAuthUrl = authSt.phase === 'waiting' ? authSt.url : undefined
  const plugins = listPlugins(services)

  return {
    version: services.status.version,
    dormantReason: services.status.dormantReason,
    activeAccountId: activeId,
    pendingAuthUrl,
    accounts: mappedAccounts,
    availableModels,
    settings: {
      mode: poolData.mode,
      proxyUrl: cfg.proxyUrl || '',
      permissionMode: cfg.permissionMode || 'skip',
      defaultEffort: cfg.defaultEffort || '',
      orchestratorPlannerModel: cfg.orchestratorPlannerModel || '',
      orchestratorPlannerEffort: cfg.orchestratorPlannerEffort || '',
      orchestratorExecutorModel: cfg.orchestratorExecutorModel || '',
      orchestratorExecutorEffort: cfg.orchestratorExecutorEffort || '',
      parallelSameAccount: Boolean(cfg.parallelSameAccount),
      maxConcurrent: Number(cfg.maxConcurrent ?? 0),
      dispatchTimeoutMinutes: Number(cfg.dispatchTimeoutMinutes ?? 0),
      dispatchRetries: Number(cfg.dispatchRetries ?? 0),
      suppressAgyAutoUpdate: Boolean(cfg.suppressAgyAutoUpdate),
      poolWideCatalog: Boolean(cfg.poolWideCatalog),
      autoFallbackModel: Boolean(cfg.autoFallbackModel),
      hiddenModels: Array.isArray(cfg.hiddenModels) ? [...cfg.hiddenModels] : [],
      selectedModels: Array.isArray(cfg.selectedModels) ? [...cfg.selectedModels] : [],
      autoWarmup: Boolean(cfg.autoWarmup),
      warmupWindows: cfg.warmupWindows || 'weekly',
      warmupDailyTime: cfg.warmupDailyTime || '',
      warmupTimezone: cfg.warmupTimezone || '',
      warmupIntervalHours: Number(cfg.warmupIntervalHours ?? 0),
      warmupMaxProbesPerRun: Number(cfg.warmupMaxProbesPerRun ?? 12),
      imageModel: cfg.imageModel || '',
      imageEffort: cfg.imageEffort || 'low',
      imageTimeoutMs: Number(cfg.imageTimeoutMs ?? 240000),
      imageRetries: Number(cfg.imageRetries ?? 1),
      imageOutputDir: cfg.imageOutputDir || '',
      imageTool: Boolean(cfg.imageTool),
      autoCompactOverride: parseCompactLimitValue(cfg.autoCompactOverride) ?? 0,
      effectiveCompactLimit: effectiveContextWindow,
      modelApiMaxRetries: Number(cfg.modelApiMaxRetries ?? 3),
      slimPromptRules: cfg.slimPromptRules !== false,
      promptMaxBytes: Number(cfg.promptMaxBytes ?? 150000),
      nativeSubagents: cfg.nativeSubagents !== false,
      macFileAuthOnly: Boolean(cfg.macFileAuthOnly),
      poolResetWaitMs: Number(cfg.poolResetWaitMs ?? 900000),
      addDirs: Array.isArray(cfg.addDirs) ? [...cfg.addDirs] : [],
      mcpSchemaDoctor: cfg.mcpSchemaDoctor !== false,
      mcpAlwaysLoadMaxBytes: Number(cfg.mcpAlwaysLoadMaxBytes ?? 0),
      respectExternalSignIn: cfg.respectExternalSignIn !== false,
      showOrchestration: cfg.showOrchestration !== false,
      scheduleReleaseSeconds: Number(cfg.scheduleReleaseSeconds ?? 10),
      lowQuotaCooldown: cfg.lowQuotaCooldown !== false,
      bootProbeEnabled: cfg.bootProbeEnabled !== false,
      transport: cfg.transport || 'acp',
      acpActiveProcesses: Number(acpSt.activeProcesses ?? 0),
      acpSessions: Number(acpSt.sessions ?? 0),
      acpDrainingProcesses: Number(acpSt.drainingProcesses ?? 0),
      acpStrayProcesses: Number(acpSt.strayProcesses ?? 0),
      acpSlotOverwriteDetectedCount: Number(acpSt.slotOverwriteDetectedCount ?? 0),
      cacheStats: {
        today: {
          date: cacheSnap.today.date,
          turns: cacheSnap.today.turns,
          coldTurns: cacheSnap.today.coldTurns,
          promptTokens: cacheSnap.today.promptTokens,
          cacheReadTokens: cacheSnap.today.cacheReadTokens,
          hitPercent: cacheSnap.today.hitPercent,
          reasons: cacheSnap.today.reasons,
        },
        last: cacheSnap.last
          ? {
              at: cacheSnap.last.at,
              reason: cacheSnap.last.reason,
              model: cacheSnap.last.model,
              hitPercent: cacheSnap.last.stats?.hitPercent ?? null,
              contextTokens: cacheSnap.last.stats?.contextTokens ?? 0,
              inputTokens: cacheSnap.last.stats?.inputTokens ?? 0,
              cacheReadTokens: cacheSnap.last.stats?.cacheReadTokens ?? 0,
              outputTokens: cacheSnap.last.stats?.outputTokens ?? 0,
            }
          : null,
      },
      sandbox: Boolean(cfg.sandbox),
      agent: cfg.agent || '',
      agySettings: cfg.agySettings || '',
      syncAccountCustomizations: Boolean(cfg.syncAccountCustomizations),
      plugins,
      agyPluginsEnabled: plugins.filter((p) => p.enabled).map((p) => p.name),
    },
    updatedAt: now,
  }
}

function publishAgyUi(ctx: ExtensionContext | undefined, services: ReturnType<typeof createHostServices>): void {
  if (!ctx) return
  try {
    if (!ctx.hasUI) return
    const state = buildWidgetState(services)
    const active = state.accounts.find((a) => a.active) ?? state.accounts[0]
    let statusText = 'AGY'
    if (state.dormantReason) {
      statusText = `AGY: dormant`
    } else if (active) {
      const name = active.email || active.alias
      const pct = active.fiveHourPct !== undefined ? ` (${active.fiveHourPct}%)` : ''
      statusText = `AGY: ${name}${pct}`
    } else {
      statusText = 'AGY: no account'
    }
    ctx.ui.setStatus('agy-link', statusText)
    if ((ctx as unknown as { mode?: string }).mode === 'rpc') {
      ctx.ui.setWidget('agy-link-state', [JSON.stringify(state)])
    }
  } catch {
    // Ignore stale ExtensionContext after session replacement or shutdown
  }
}

function publishBackgroundTasksUi(ctx: ExtensionContext | undefined, tasks: BackgroundTaskSnapshot[]): void {
  if (!ctx) return
  try {
    if (!ctx.hasUI) return
    if ((ctx as unknown as { mode?: string }).mode === 'rpc') {
      ctx.ui.setWidget('background-tasks', [JSON.stringify(tasks)])
    }
  } catch {
    // Ignore stale ExtensionContext after session replacement or shutdown
  }
}

function translateAgyAskQuestionToPiToolArgs(input: unknown): { questions: Array<{ header: string; question: string; multiSelect: boolean; options: Array<{ label: string; description: string }> }> } | null {
  if (!input || typeof input !== 'object') return null
  const rawQuestions = (input as { questions?: unknown }).questions
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null

  const out: Array<{ header: string; question: string; multiSelect: boolean; options: Array<{ label: string; description: string }> }> = []
  for (let qi = 0; qi < Math.min(rawQuestions.length, 4); qi++) {
    const q = rawQuestions[qi]
    if (!q || typeof q !== 'object') continue
    const qObj = q as Record<string, unknown>
    const qText = typeof qObj.question === 'string' ? qObj.question.trim() : ''
    const rawOpts = Array.isArray(qObj.options) ? qObj.options : []
    if (!qText || rawOpts.length < 2) continue

    const rawHeader = typeof qObj.header === 'string' && qObj.header.trim() !== ''
      ? qObj.header.trim()
      : `Q${qi + 1}`
    const header = rawHeader.length > 16 ? rawHeader.slice(0, 16) : rawHeader
    const multiSelect = Boolean(qObj.is_multi_select ?? qObj.multiSelect ?? false)

    const options: Array<{ label: string; description: string }> = []
    for (let oi = 0; oi < Math.min(rawOpts.length, 4); oi++) {
      const opt = rawOpts[oi]
      let label = ''
      let description = ''
      if (typeof opt === 'string') {
        const s = opt.trim()
        label = s.length > 58 ? `${s.slice(0, 57)}…` : s
        description = s
      } else if (opt && typeof opt === 'object') {
        const oObj = opt as Record<string, unknown>
        const rawLabel = typeof oObj.label === 'string' ? oObj.label.trim() : ''
        const rawDesc = typeof oObj.description === 'string' ? oObj.description.trim() : ''
        const base = rawLabel || rawDesc
        label = base.length > 58 ? `${base.slice(0, 57)}…` : base
        description = rawDesc || rawLabel
      }
      if (!label) continue
      if (/^(other|type something\.?)$/i.test(label)) {
        label = `Option ${oi + 1}`
      }
      options.push({ label, description: description || label })
    }
    if (options.length < 2) continue
    out.push({
      header,
      question: qText.endsWith('?') || qText.endsWith('？') ? qText : `${qText}?`,
      multiSelect,
      options,
    })
  }
  return out.length > 0 ? { questions: out } : null
}

function extractActiveToolsForDsh(context: {
  tools?: Array<{ name: string; description?: string; parameters?: unknown }>
  messages?: Array<{
    role: string
    toolsAdded?: Array<{ name: string; description?: string; parameters?: unknown }>
    toolsRemoved?: Array<{ name: string }>
  }>
}): Array<{ name: string; description?: string; parameters?: unknown }> | undefined {
  if (Array.isArray(context.tools)) {
    return context.tools.map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      ...(t.parameters !== undefined ? { parameters: t.parameters } : {}),
    }))
  }
  let sawToolDelta = false
  const active = new Map<string, { name: string; description?: string; parameters?: unknown }>()
  for (const m of context.messages ?? []) {
    if (m.role !== 'system') continue
    if (Array.isArray(m.toolsAdded)) {
      sawToolDelta = true
      for (const t of m.toolsAdded) {
        if (t?.name) active.set(t.name, { name: t.name, ...(t.description ? { description: t.description } : {}), ...(t.parameters !== undefined ? { parameters: t.parameters } : {}) })
      }
    }
    if (Array.isArray(m.toolsRemoved)) {
      sawToolDelta = true
      for (const t of m.toolsRemoved) {
        if (t?.name) active.delete(t.name)
      }
    }
  }
  return sawToolDelta ? Array.from(active.values()) : undefined
}

function convertPiMessagesToDsh(context: { systemPrompt?: string; messages?: Array<{ role: string; content: unknown; sections?: Record<string, string | null>; toolCallId?: string; toolName?: string; isError?: boolean }> }): Message[] {
  const out: Message[] = []
  if (typeof context.systemPrompt === 'string' && context.systemPrompt.trim() !== '') {
    const hasLeadingSystem = (context.messages?.[0]?.role ?? '') === 'system'
    if (!hasLeadingSystem) {
      out.push({ role: 'system', content: context.systemPrompt })
    }
  }
  for (const m of context.messages ?? []) {
    if (m.role === 'user' || m.role === 'assistant' || m.role === 'system') {
      if (typeof m.content === 'string') {
        let text = m.content
        if (m.role === 'system' && m.sections && typeof m.sections === 'object') {
          const extra = Object.entries(m.sections)
            .filter(([, v]) => typeof v === 'string' && v.length > 0)
            .map(([k, v]) => `[${k}]\n${v}`)
            .join('\n\n')
          if (extra) text = text ? `${text}\n\n${extra}` : extra
        }
        out.push({ role: m.role, content: text })
      } else if (Array.isArray(m.content)) {
        const parts: Array<Record<string, unknown>> = []
        for (const p of m.content as any[]) {
          if (!p || typeof p !== 'object') continue
          if (p.type === 'text' && typeof p.text === 'string') {
            parts.push({ type: 'text', text: p.text })
          } else if (p.type === 'thinking' && typeof p.thinking === 'string') {
            parts.push({ type: 'reasoning', text: p.thinking })
          } else if (p.type === 'image' && typeof p.data === 'string' && p.data.length > 0) {
            const mediaType =
              typeof p.mimeType === 'string' && p.mimeType.trim() !== ''
                ? p.mimeType.trim()
                : 'image/png'
            const attachmentId = `pi-img-${createHash('sha1').update(p.data).digest('hex').slice(0, 16)}`
            parts.push({
              type: 'image',
              attachmentId,
              mediaType,
              data: p.data,
            })
          } else if (p.type === 'toolCall') {
            parts.push({
              type: 'tool-call',
              id: String(p.id || ''),
              name: String(p.name || ''),
              arguments: typeof p.arguments === 'string' ? p.arguments : JSON.stringify(p.arguments ?? {}),
            })
          }
        }
        if (parts.length > 0) {
          out.push({ role: m.role, content: parts as any })
        }
      }
    } else if (m.role === 'toolResult') {
      const text = Array.isArray(m.content)
        ? m.content.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join('\n')
        : String(m.content ?? '')
      out.push({
        role: 'tool',
        content: text,
        toolCallId: m.toolCallId as any,
        toolName: m.toolName,
        isError: m.isError,
      })
    }
  }
  return out
}

function emitOutput(ctx: ExtensionCommandContext, text: string, type: 'info' | 'warning' | 'error' = 'info'): void {
  if (ctx.hasUI) {
    ctx.ui.notify(text, type)
  } else if (type === 'error' || type === 'warning') {
    console.error(text)
  } else {
    console.log(text)
  }
}

export default function (pi: ExtensionAPI): void {
  let onAdaptersUpdated = () => {}
  const piSessionCwds = new Map<string, string>()
  const piAgents = new Map<string, { session: { id: string } }>()
  const getOrCreatePiAgent = (id: string): { session: { id: string } } => {
    let agent = piAgents.get(id)
    if (!agent) {
      agent = { session: { id } }
      piAgents.set(id, agent)
    }
    return agent
  }
  type PiToolCtxLike = {
    executeTool?: (
      name: string,
      args: unknown,
      options?: { signal?: AbortSignal },
    ) => Promise<{ content?: unknown[]; isError?: boolean }>
  }
  let lastPiActiveTools: Array<{ name: string; description: string; parameters: Record<string, unknown> }> = []
  let lastToolCtx: PiToolCtxLike | null = null
  const isInternalAgyTool = (name: string): boolean =>
    name === 'agy_tool' || name === 'agy_ask' || name === 'agy_image'
  // Never reverse-bridge Pi's built-in file/shell tools back into agy: agy has
  // superior native equivalents (read_file, write_file, edit_file, run_command)
  // and Pi extensions do not expose a standalone executeTool handle outside an
  // active tool call.
  const AGY_NATIVE_OVERLAP_TOOLS = new Set([
    'read',
    'write',
    'edit',
    'bash',
    'find',
    'grep',
    'ls',
  ])
  const isBridgeablePiTool = (name: string): boolean =>
    !isInternalAgyTool(name) && !AGY_NATIVE_OVERLAP_TOOLS.has(name)
  const piToolsService: ToolsServiceLike = {
    schemas: () => {
      if (lastPiActiveTools.length > 0) {
        return lastPiActiveTools.filter((t) => isBridgeablePiTool(t.name))
      }
      try {
        const piAny = pi as unknown as {
          getActiveTools?: () => string[]
          getAllTools?: () => Array<{ name: string; description?: string; parameters?: unknown }>
        }
        const activeSet = new Set(piAny.getActiveTools?.() ?? [])
        return (piAny.getAllTools?.() ?? [])
          .filter((t) => activeSet.has(t.name) && isBridgeablePiTool(t.name))
          .map((t) => ({
            name: t.name,
            description: t.description ?? '',
            parameters: (t.parameters as Record<string, unknown>) ?? { type: 'object', properties: {} },
          }))
      } catch {
        return []
      }
    },
    execute: async (input) => {
      const firstCall = Array.isArray(input.calls) && input.calls.length > 0 ? input.calls[0] : undefined
      const toolName = firstCall?.name ?? input.name ?? ''
      const toolArgs = firstCall?.arguments ?? input.arguments ?? {}
      if (!toolName) {
        throw new Error('Missing tool name in bridge execution request.')
      }
      if (!lastToolCtx || typeof lastToolCtx.executeTool !== 'function') {
        throw new Error(
          `Pi tool "${toolName}" cannot execute yet (no active ExtensionToolContext in this session).`,
        )
      }
      const outcome = await lastToolCtx.executeTool(toolName, toolArgs, {
        signal: input.signal,
      })
      const content = Array.isArray(outcome.content) ? outcome.content : []
      if (outcome.isError) {
        const errText = content
          .map((c: any) => (c && typeof c.text === 'string' ? c.text : ''))
          .filter(Boolean)
          .join('\n')
        throw new Error(errText || `Pi tool "${toolName}" failed`)
      }
      return { content }
    },
  }
  const isExistingDir = (raw: unknown): raw is string => {
    if (typeof raw !== 'string') return false
    const trimmed = raw.trim()
    if (!trimmed || trimmed === '(none)' || trimmed === 'none') return false
    try {
      return existsSync(trimmed) && statSync(trimmed).isDirectory()
    } catch {
      return false
    }
  }
  const recordSessionCwd = (ctx?: ExtensionContext): void => {
    const sid = (ctx as any)?.sessionManager?.getSessionId?.()
    const cwd = (ctx as any)?.cwd || (ctx as any)?.sessionManager?.getCwd?.()
    if (typeof sid === 'string' && sid.trim() !== '' && isExistingDir(cwd)) {
      piSessionCwds.set(sid, cwd.trim())
    }
  }
  const extractCwdFromPiContext = (context: any): string | undefined => {
    const fromTag = (raw: unknown): string | undefined => {
      if (typeof raw !== 'string') return undefined
      const m = raw.match(/<cwd>\s*([^\n<]+?)\s*<\/cwd>/)
      const candidate = m?.[1]?.trim()
      return isExistingDir(candidate) ? candidate : undefined
    }
    const sysMatch = fromTag(context?.systemPrompt)
    if (sysMatch) return sysMatch
    for (const m of context?.messages ?? []) {
      if (m?.role !== 'system') continue
      const secMatch = fromTag(m?.sections?.cwd)
      if (secMatch) return secMatch
      const contentMatch = fromTag(m?.content)
      if (contentMatch) return contentMatch
    }
    return undefined
  }
  const mockCtx: CordisContext = {
    logger: {
      info: (msg: string) => console.log(msg),
      warn: (msg: string) => console.warn(msg),
      error: (msg: string) => console.error(msg),
    },
    get: (name?: string) => {
      if (name === 'sessions') {
        return {
          get: (id: unknown) => {
            const cwd = typeof id === 'string' ? piSessionCwds.get(id) : undefined
            return cwd ? { header: { cwd } } : undefined
          },
        }
      }
      if (name === 'agents') {
        return {
          get: (id: unknown) => (typeof id === 'string' ? getOrCreatePiAgent(id) : undefined),
        }
      }
      if (name === 'tools') {
        return piToolsService
      }
      return undefined
    },
    effect: () => () => {},
    on: () => () => {},
    emit: (event?: string) => {
      if (event === 'llm/adapters-updated') {
        onAdaptersUpdated()
      }
    },
  }

  // Reverse MCP bridge and DSH cross-turn backgroundWakeup default OFF in Pi:
  // agy uses its own native file/shell tools, Pi handles ask_user_question via
  // direct stream interception, and Pi does not expose DSH's autonomous wakeup
  // channel. Users can still opt in via overrides if desired.
  const services = createHostServices(mockCtx as unknown as Parameters<typeof createHostServices>[0], {
    mcpBridge: false,
    backgroundWakeup: false,
  })
  const pruneStaleDshBridgeConfigs = (): void => {
    try {
      const current = services.getConfig()
      const accountDirs = services.pool
        .getAccounts()
        .map((a) => a.dir)
        .filter((d): d is string => typeof d === 'string' && d !== '')
      const targets = mcpRegistryTargets(
        current,
        accountDirs,
        isolatedHomeEnv,
        services.activeCwds()[0] || process.cwd(),
      )
      for (const file of targets) {
        if (!existsSync(file)) continue
        try {
          const raw = readFileSync(file, 'utf8').trim()
          if (raw === '') {
            writeFileAtomicSync(file, JSON.stringify({ mcpServers: {} }, null, 2) + '\n')
            continue
          }
          const parsed = JSON.parse(raw) as Record<string, unknown>
          const servers = parsed?.mcpServers
          if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue
          const map = servers as Record<string, unknown>
          const staleKeys = Object.keys(map).filter((k) => isBridgeKey(k))
          if (staleKeys.length === 0) continue
          for (const k of staleKeys) delete map[k]
          writeFileAtomicSync(file, JSON.stringify(parsed, null, 2) + '\n')
          invalidateToolStateCaches(file, staleKeys)
        } catch {
          // best-effort cleanup
        }
      }
    } catch {
      // best-effort cleanup
    }
  }
  let bridgeStarting = false
  let bridgeDisposed = false
  const bridgeScript = (() => {
    try {
      const here = dirname(fileURLToPath(import.meta.url))
      const sibling = join(here, 'bridge.mjs')
      if (existsSync(sibling)) return sibling
      const distSibling = join(here, '..', '..', 'dist', 'bridge.mjs')
      if (existsSync(distSibling)) return distSibling
      return sibling
    } catch {
      return ''
    }
  })()
  const syncMcpBridge = (): void => {
    const cfg = services.getConfig()
    const want = !bridgeDisposed && cfg.enabled && cfg.mcpBridge && bridgeScript !== '' && existsSync(bridgeScript)
    if (!want) {
      if (services.bridgeState.bridge !== null) {
        void teardownBridgeState(services.bridgeState).finally(() => pruneStaleDshBridgeConfigs())
      } else {
        pruneStaleDshBridgeConfigs()
      }
      return
    }
    if (want && services.bridgeState.bridge === null && !bridgeStarting) {
      bridgeStarting = true
      void (async () => {
        try {
          const bridge = await startMcpBridge({
            bridgeScript,
            tools: () => piToolsService,
            allowlist: () => services.getConfig().mcpToolAllowlist,
            scope: () => services.getConfig().mcpBridgeScope,
            alwaysLoadMaxBytes: () => services.getConfig().mcpAlwaysLoadMaxBytes,
            resolveStep: (token) => services.bridgeSteps.resolve(token),
            log: services.log,
          })
          const current = services.getConfig()
          if (bridgeDisposed || !current.enabled || !current.mcpBridge) {
            await bridge.close()
            return
          }
          services.bridgeState.bridge = bridge
          const accountDirs = services.pool
            .getAccounts()
            .map((a) => a.dir)
            .filter((d): d is string => typeof d === 'string' && d !== '')
          const targets = mcpRegistryTargets(
            current,
            accountDirs,
            isolatedHomeEnv,
            services.activeCwds()[0] || process.cwd(),
          )
          for (const file of targets) {
            registerBridgeMcpConfig(services.bridgeState, file, current.mcpSchemaDoctor)
          }
          services.log('pi mcp bridge ready at ' + bridge.url)
        } catch (err) {
          await teardownBridgeState(services.bridgeState)
          services.log('pi mcp bridge failed to start: ' + String(err))
        } finally {
          bridgeStarting = false
        }
      })()
    }
  }
  syncMcpBridge()
  runBootHygiene(services)
  const stopBootMaintenance = scheduleBootMaintenance({
    accounts: () => services.pool.getAccounts(),
    sweepStaging: () => services.pool.sweepStaleStaging(),
    sweepLogs: () => services.pool.sweepOldLogs(services.getConfig().logRetentionDays),
    ...(services.getConfig().syncAccountCustomizations ? { syncEcosystem: () => { services.ecosystem?.syncAll() } } : {}),
    log: services.log,
    reapOrphans: services.getConfig().reapOrphanMcp,
  })
  let mirrorToolActive = false
  services.setMirrorToolCheck(() => mirrorToolActive)

  const warnTimestamps = new Map<string, number>()
  const warnThrottled = (key: string, msg: string, err?: unknown): void => {
    const now = Date.now()
    const last = warnTimestamps.get(key) ?? 0
    if (now - last < 60_000) return
    warnTimestamps.set(key, now)
    const detail = err instanceof Error ? err.message : err !== undefined ? String(err) : ''
    console.warn(`[agy-link] ${msg}${detail ? `: ${detail}` : ''}`)
  }

  let lastUiCtx: ExtensionContext | undefined
  const unregisterBackgroundTaskSink = registerBackgroundTaskWidgetSink((tasks) => {
    publishBackgroundTasksUi(lastUiCtx, tasks)
  })
  let lastQuotaRefreshAt = 0
  let bgQuotaRefreshing = false
  let bgQuotaTimer: ReturnType<typeof setInterval> | null = null
  let lastPoolSweepAt = 0

  const maybeRefreshActiveQuotaInBackground = async (force = false) => {
    if (bgQuotaRefreshing) return
    const now = Date.now()
    if (!force && now - lastQuotaRefreshAt < 20_000) return
    const poolData = services.pool.getPoolData()
    const activeId = services.pool.getActiveAccountId('google') ?? poolData.lastActiveAccountId ?? poolData.primaryAccountId
    const activeAcc = activeId ? services.pool.getAccounts().find((a) => a.id === activeId) : undefined
    if (!activeAcc) return
    bgQuotaRefreshing = true
    try {
      if (!force && now - lastPoolSweepAt >= 180_000) {
        await services.quota.refreshAllQuotas(false).catch((err) => {
          warnThrottled('bg-quota', 'background pool quota refresh failed', err)
        })
        lastPoolSweepAt = Date.now()
      } else {
        await services.quota.refreshAccountQuota(activeAcc, force).catch((err) => {
          warnThrottled('bg-quota', 'background quota refresh failed', err)
        })
      }
      lastQuotaRefreshAt = Date.now()
      publishAgyUi(lastUiCtx, services)
    } finally {
      bgQuotaRefreshing = false
    }
  }

  const startBgQuotaTimer = () => {
    if (bgQuotaTimer) return
    bgQuotaTimer = setInterval(() => {
      if (!lastUiCtx) return
      void maybeRefreshActiveQuotaInBackground(false)
    }, 45_000)
    bgQuotaTimer.unref?.()
  }
  startBgQuotaTimer()

  const refreshBootState = async () => {
    publishAgyUi(lastUiCtx, services)
    const currentBin = services.bin()
    if (!currentBin) {
      services.status.dormantReason = 'agy binary not found'
      publishAgyUi(lastUiCtx, services)
      return
    }
    try {
      const v = await probeProcess(currentBin, ['--version'], 10_000, undefined, undefined, services.getConfig().suppressAgyAutoUpdate)
      services.status.version = parseVersion(v.stdout)
      if (services.status.version && compareVersions(services.status.version, MIN_AGY_VERSION) < 0) {
        services.status.dormantReason = `agy ${services.status.version} < ${MIN_AGY_VERSION}`
      } else {
        services.status.dormantReason = null
      }
    } catch {
      // ignore version probe failure
    }
    const poolData = services.pool.getPoolData()
    const activeId = services.pool.getActiveAccountId('google') ?? poolData.lastActiveAccountId ?? poolData.primaryAccountId
    await services.catalog.refreshIfNeeded(activeId).catch(() => undefined)
    await services.quota.refreshAllQuotas(false).catch(() => undefined)
    lastQuotaRefreshAt = Date.now()
    registerAgyProvider()
    publishAgyUi(lastUiCtx, services)
  }

  const streamSimpleImpl = (model: any, context: any, options?: any) => {
      const stream = createAssistantMessageEventStream()
      const partial: any = {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
      }

      void (async () => {
        try {
          stream.push({ type: 'start', partial })
          const dshMessages = convertPiMessagesToDsh(context)
          const activeTools = extractActiveToolsForDsh(context)
          const reasoning = typeof options?.reasoning === 'string' && options.reasoning !== 'off' ? options.reasoning : undefined
          const hasSessionId = typeof options?.sessionId === 'string' && options.sessionId.trim() !== ''
          if (hasSessionId) {
            const uiCwd = (lastUiCtx as any)?.cwd
            const resolvedCwd = extractCwdFromPiContext(context) || (isExistingDir(uiCwd) ? uiCwd.trim() : undefined)
            if (resolvedCwd) {
              piSessionCwds.set(options.sessionId, resolvedCwd)
            }
          }
          const isCompactionCall =
            activeTools === undefined &&
            typeof context?.systemPrompt === 'string' &&
            /context summarization assistant|ONLY output the structured summary|summariz|compaction/i.test(context.systemPrompt)
          const effectiveTools = isCompactionCall ? [] : activeTools
          if (Array.isArray(effectiveTools) && effectiveTools.length > 0) {
            lastPiActiveTools = effectiveTools.map((t) => ({
              name: t.name,
              description: t.description ?? '',
              parameters: (t.parameters as Record<string, unknown>) ?? { type: 'object', properties: {} },
            }))
          }
          const streamSignal = options?.signal ?? new AbortController().signal
          if (
            services.getConfig().mcpBridge &&
            hasSessionId &&
            !isCompactionCall &&
            Array.isArray(effectiveTools) &&
            effectiveTools.length > 0
          ) {
            services.bridgeSteps.capture({
              agent: getOrCreatePiAgent(options.sessionId),
              signal: streamSignal,
              toolStep: { declarations: effectiveTools },
            })
          }
          const hasPiAskUserQuestion = Boolean(
            effectiveTools?.some((t) => t.name === 'ask_user_question'),
          )
          // Pi core 1.8+ strips `hiddenDeclarations` (like `agy_tool`) from `context.tools`
          // even while the tool remains active and callable. Restore `agy_tool` in the
          // adapter-facing tool list so `resolveCallContext` keeps `hasToolSupport = true`
          // and native tool-card mirroring stays enabled.
          const piActiveNames = typeof (pi as any).getActiveTools === 'function'
            ? (pi as any).getActiveTools()
            : undefined
          const agyToolCallable =
            mirrorToolActive &&
            (!Array.isArray(piActiveNames) || piActiveNames.includes('agy_tool'))
          const adapterTools =
            !isCompactionCall &&
            agyToolCallable &&
            Array.isArray(effectiveTools) &&
            !effectiveTools.some((t) => t.name === 'agy_tool')
              ? [...effectiveTools, { name: 'agy_tool', description: 'Antigravity Tool Mirror' }]
              : effectiveTools
          const iter = services.adapter.stream({
            provider: AGY_PROVIDER_ID,
            model: model.id,
            messages: dshMessages as any,
            ...(adapterTools !== undefined ? { tools: adapterTools as any } : {}),
            ...(hasSessionId && !isCompactionCall ? { sessionId: options.sessionId as any } : {}),
            ...(isCompactionCall
              ? {
                  purpose: 'compaction' as const,
                  system: context.systemPrompt,
                }
              : {}),
            signal: streamSignal,
            reasoningEffort: reasoning,
          })

          let textIndex: number | null = null
          let thinkingIndex: number | null = null
          let textAcc = ''
          let thinkingAcc = ''
          const toolCallIndices = new Map<number, number>()
          let finishReason: 'stop' | 'length' | 'toolUse' | 'error' | 'aborted' = 'stop'

          for await (const chunk of iter as AsyncIterable<StreamChunk>) {
            const rawChunk = chunk as any
            if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
              let idx: number
              if (textIndex === null) {
                idx = partial.content.length
                textIndex = idx
                partial.content.push({ type: 'text', text: '' })
                stream.push({ type: 'text_start', contentIndex: idx, partial })
              } else {
                idx = textIndex
              }
              textAcc += chunk.text
              partial.content[idx].text = textAcc
              stream.push({ type: 'text_delta', contentIndex: idx, delta: chunk.text, partial })
              if (chunk.text.includes('#agy-compaction-card?') && lastUiCtx?.hasUI) {
                lastUiCtx.ui.notify('agy 已触发上下文压缩（详情见对话卡片）', 'warning')
              }
            } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
              let idx: number
              if (thinkingIndex === null) {
                idx = partial.content.length
                thinkingIndex = idx
                partial.content.push({ type: 'thinking', thinking: '' })
                stream.push({ type: 'thinking_start', contentIndex: idx, partial })
              } else {
                idx = thinkingIndex
              }
              thinkingAcc += chunk.text
              partial.content[idx].thinking = thinkingAcc
              stream.push({ type: 'thinking_delta', contentIndex: idx, delta: chunk.text, partial })
            } else if (rawChunk.type === 'block-start' && rawChunk.blockType === 'tool-call') {
              const blockIdx = typeof rawChunk.index === 'number' ? rawChunk.index : partial.content.length
              if (!toolCallIndices.has(blockIdx)) {
                const tcIdx = partial.content.length
                partial.content.push({ type: 'toolCall', id: '', name: '', arguments: {} })
                toolCallIndices.set(blockIdx, tcIdx)
                stream.push({ type: 'toolcall_start', contentIndex: tcIdx, partial })
              }
            } else if (rawChunk.type === 'block-end' && rawChunk.block && typeof rawChunk.block === 'object') {
              if (rawChunk.block.type === 'tool-call') {
                const blockIdx = typeof rawChunk.index === 'number' ? rawChunk.index : -1
                const existingIdx = blockIdx >= 0 ? toolCallIndices.get(blockIdx) : undefined
                let tcIdx: number
                if (existingIdx === undefined) {
                  tcIdx = partial.content.length
                  partial.content.push({ type: 'toolCall', id: '', name: '', arguments: {} })
                  if (blockIdx >= 0) toolCallIndices.set(blockIdx, tcIdx)
                  stream.push({ type: 'toolcall_start', contentIndex: tcIdx, partial })
                } else {
                  tcIdx = existingIdx
                }
                const rawArgs = typeof rawChunk.block.arguments === 'string'
                  ? rawChunk.block.arguments
                  : JSON.stringify(rawChunk.block.arguments ?? {})
                let parsedArgs: Record<string, unknown> = {}
                try {
                  const candidate = typeof rawChunk.block.arguments === 'string'
                    ? JSON.parse(rawChunk.block.arguments)
                    : rawChunk.block.arguments
                  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
                    parsedArgs = candidate as Record<string, unknown>
                  }
                } catch {
                  // Keep empty fallback object when raw arguments fail JSON parse
                }
                const rawName = String(rawChunk.block.name || 'agy_tool')
                const bridgedArgs =
                  hasPiAskUserQuestion &&
                  rawName === 'agy_tool' &&
                  parsedArgs.tool === 'ask_question'
                    ? translateAgyAskQuestionToPiToolArgs(parsedArgs.input)
                    : null
                const finalName = bridgedArgs ? 'ask_user_question' : rawName
                const finalArgs = bridgedArgs ?? parsedArgs
                const finalRawArgs = bridgedArgs ? JSON.stringify(bridgedArgs) : rawArgs
                const toolCall = {
                  type: 'toolCall' as const,
                  id: String(rawChunk.block.id || `call_${Date.now()}`),
                  name: finalName,
                  arguments: finalArgs,
                }
                partial.content[tcIdx] = toolCall
                stream.push({ type: 'toolcall_delta', contentIndex: tcIdx, delta: finalRawArgs, partial })
                stream.push({ type: 'toolcall_end', contentIndex: tcIdx, toolCall: toolCall as any, partial })
                if (bridgedArgs) {
                  finishReason = 'toolUse'
                  break
                }
              } else if (rawChunk.block.type === 'reasoning' && thinkingIndex !== null) {
                stream.push({ type: 'thinking_end', contentIndex: thinkingIndex, content: thinkingAcc, partial })
                thinkingIndex = null
                thinkingAcc = ''
              } else if (rawChunk.block.type === 'text' && textIndex !== null) {
                stream.push({ type: 'text_end', contentIndex: textIndex, content: textAcc, partial })
                textIndex = null
                textAcc = ''
              }
            } else if (chunk.type === 'usage' && chunk.usage) {
              const u = chunk.usage as TokenUsage
              partial.usage.input = u.inputTokens ?? partial.usage.input
              partial.usage.output = u.outputTokens ?? partial.usage.output
              partial.usage.cacheRead = u.cacheReadTokens ?? partial.usage.cacheRead
              partial.usage.cacheWrite = u.cacheWriteTokens ?? partial.usage.cacheWrite
              partial.usage.totalTokens = u.totalTokens ?? partial.usage.input + partial.usage.output + partial.usage.cacheRead
            } else if (chunk.type === 'finish' && chunk.reason) {
              const reasonAny = chunk.reason as any
              if (reasonAny.kind === 'error') {
                finishReason = 'error'
                partial.errorMessage = reasonAny.failure?.message || reasonAny.error?.message || 'agy stream error'
              } else if (reasonAny.kind === 'aborted') {
                finishReason = 'aborted'
                partial.errorMessage = reasonAny.failure?.message || reasonAny.error?.message || 'agy stream aborted'
              } else if (reasonAny.kind === 'length') {
                finishReason = 'length'
              } else if (reasonAny.kind === 'tool-calls') {
                finishReason = 'toolUse'
              } else {
                finishReason = 'stop'
              }
            }
          }

          if (thinkingIndex !== null) {
            stream.push({ type: 'thinking_end', contentIndex: thinkingIndex, content: thinkingAcc, partial })
          }
          if (textIndex !== null) {
            stream.push({ type: 'text_end', contentIndex: textIndex, content: textAcc, partial })
          }

          partial.stopReason = finishReason
          if (finishReason === 'error' || finishReason === 'aborted') {
            stream.push({ type: 'error', reason: finishReason, error: partial })
          } else {
            stream.push({ type: 'done', reason: finishReason, message: partial })
          }
          publishAgyUi(lastUiCtx, services)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          partial.stopReason = options?.signal?.aborted ? 'aborted' : 'error'
          partial.errorMessage = msg
          stream.push({ type: 'error', reason: partial.stopReason, error: partial })
          publishAgyUi(lastUiCtx, services)
        }
      })()

      return stream
    }

  const registerAgyProvider = () => {
    pi.registerProvider(AGY_PROVIDER_ID, {
      name: AGY_PROVIDER_NAME,
      baseUrl: 'agy-cli://local',
      api: AGY_PROVIDER_ID,
      apiKey: 'agy-cli-local',
      models: mapCatalogToPiModels(services),
      refreshModels: async () => {
        services.invalidateConfig()
        services.pool.reloadFromDisk()
        services.catalog.reloadFromDisk()
        const poolData = services.pool.getPoolData()
        const activeId = services.pool.getActiveAccountId('google') ?? poolData.lastActiveAccountId ?? poolData.primaryAccountId
        await services.catalog.refreshIfNeeded(activeId).catch(() => undefined)
        return mapCatalogToPiModels(services)
      },
      streamSimple: streamSimpleImpl,
    } as any)
  }

  onAdaptersUpdated = () => {
    registerAgyProvider()
    publishAgyUi(lastUiCtx, services)
  }

  registerAgyProvider()
  void refreshBootState()

  const syncAgyToolsForModel = (ctx?: unknown): void => {
    try {
      const provider = (ctx as { model?: { provider?: string } } | undefined)?.model?.provider
      if (typeof provider !== 'string' || provider === '') return
      const isAgy = provider === AGY_PROVIDER_ID
      mirrorToolActive = isAgy
      const cfg = services.getConfig()
      const piAny = pi as unknown as {
        getActiveTools?: () => string[]
        setActiveTools?: (names: string[]) => void
      }
      if (typeof piAny.getActiveTools !== 'function' || typeof piAny.setActiveTools !== 'function') return
      const current = piAny.getActiveTools()
      if (!Array.isArray(current)) return
      let next = current.filter((n) => {
        if (!isAgy && n === 'agy_tool') return false
        if (!cfg.askTool && n === 'agy_ask') return false
        if (!cfg.imageTool && n === 'agy_image') return false
        return true
      })
      if (isAgy && !next.includes('agy_tool')) {
        next = [...next, 'agy_tool']
      }
      const changed = next.length !== current.length || next.some((n, i) => n !== current[i])
      if (changed) {
        piAny.setActiveTools(next)
      }
    } catch {
      // Ignore if host does not support dynamic activeTools mutation
    }
  }

  const sanitizeAgyToolHistoryForNonAgy = (messages: unknown[]): { changed: boolean; messages: unknown[] } => {
    let changed = false
    const strippedCallIds = new Set<string>()
    const out: unknown[] = []
    const appendTextToLastAssistant = (text: string): boolean => {
      if (out.length === 0) return false
      const prev = out[out.length - 1]
      if (!prev || typeof prev !== 'object') return false
      const prevMsg = prev as Record<string, unknown>
      if (prevMsg.role !== 'assistant') return false
      if (Array.isArray(prevMsg.content)) {
        const nextContent = [...prevMsg.content, { type: 'text', text }]
        out[out.length - 1] = { ...prevMsg, content: nextContent }
        return true
      }
      if (typeof prevMsg.content === 'string') {
        out[out.length - 1] = {
          ...prevMsg,
          content: prevMsg.content ? `${prevMsg.content}\n\n${text}` : text,
        }
        return true
      }
      return false
    }
    for (const raw of messages) {
      if (!raw || typeof raw !== 'object') {
        out.push(raw)
        continue
      }
      const msg = raw as Record<string, unknown>
      const msgCallId = typeof msg.toolCallId === 'string' ? msg.toolCallId : ''
      if (
        msg.role === 'toolResult' &&
        (msg.toolName === 'agy_tool' || (msgCallId !== '' && strippedCallIds.has(msgCallId)))
      ) {
        changed = true
        const text = Array.isArray(msg.content)
          ? (msg.content as Array<{ type?: string; text?: string }>)
              .filter((p) => p?.type === 'text' && typeof p.text === 'string')
              .map((p) => p.text)
              .join('\n')
          : typeof msg.content === 'string'
            ? msg.content
            : ''
        const trimmed = text.trim()
        const isNotFoundNoise = /^Tool\s+agy_tool\s+not\s+found$/i.test(trimmed)
        const normalized = isNotFoundNoise
          ? '[Previous Antigravity action result unavailable in this chat mode.]'
          : trimmed.length > 1600
            ? trimmed.slice(0, 1600) + '…'
            : trimmed
        if (normalized !== '') {
          const summaryBlock = isNotFoundNoise
            ? normalized
            : `[Previous Antigravity tool result]:\n${normalized}`
          // Fold into the preceding assistant message so we never introduce
          // synthetic `user` messages or break strict user/assistant alternation.
          if (!appendTextToLastAssistant(summaryBlock)) {
            out.push({
              role: 'assistant',
              content: [{ type: 'text', text: summaryBlock }],
              ...(msg.timestamp !== undefined ? { timestamp: msg.timestamp } : {}),
            })
          }
        }
        continue
      }
      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        let msgChanged = false
        let hasRemainingToolCall = false
        const nextContent: unknown[] = []
        for (const part of msg.content as Array<Record<string, unknown>>) {
          if (part && part.type === 'toolCall' && part.name === 'agy_tool') {
            msgChanged = true
            changed = true
            if (typeof part.id === 'string' && part.id !== '') {
              strippedCallIds.add(part.id)
            }
            const args = (part.arguments && typeof part.arguments === 'object' ? part.arguments : {}) as Record<string, unknown>
            const innerTool = typeof args.tool === 'string' && args.tool ? args.tool : 'tool'
            const summary = args.input !== undefined ? JSON.stringify(args.input).slice(0, 240) : ''
            nextContent.push({
              type: 'text',
              text: `[Previous Antigravity action: ${innerTool}${summary ? ` ${summary}` : ''}]`,
            })
          } else {
            if (part && part.type === 'toolCall') {
              hasRemainingToolCall = true
            }
            nextContent.push(part)
          }
        }
        if (msgChanged) {
          // If the previous emitted message is already an assistant message
          // (from a prior folded agy_tool step), merge content blocks so
          // consecutive assistant messages never accumulate either.
          const prev = out.length > 0 ? (out[out.length - 1] as Record<string, unknown>) : undefined
          if (prev && prev.role === 'assistant' && Array.isArray(prev.content) && !hasRemainingToolCall) {
            out[out.length - 1] = {
              ...prev,
              content: [...prev.content, ...nextContent],
              ...(prev.stopReason === 'toolUse' ? { stopReason: 'stop' } : {}),
            }
          } else {
            const nextMsg: Record<string, unknown> = { ...msg, content: nextContent }
            if (!hasRemainingToolCall && msg.stopReason === 'toolUse') {
              nextMsg.stopReason = 'stop'
            }
            out.push(nextMsg)
          }
        } else {
          out.push(msg)
        }
        continue
      }
      out.push(msg)
    }
    return { changed, messages: out }
  }

  pi.on('session_start', async (_event, ctx) => {
    lastUiCtx = ctx
    recordSessionCwd(ctx)
    syncAgyToolsForModel(ctx)
    startBgQuotaTimer()
    publishAgyUi(ctx, services)
    publishBackgroundTasksUi(ctx, snapshotBackgroundTasks())
  })

  pi.on('session_switch', async (_event, ctx) => {
    lastUiCtx = ctx
    recordSessionCwd(ctx)
    syncAgyToolsForModel(ctx)
    publishAgyUi(ctx, services)
    publishBackgroundTasksUi(ctx, snapshotBackgroundTasks())
  })

  pi.on('model_select', async (_event, ctx) => {
    lastUiCtx = ctx
    syncAgyToolsForModel(ctx)
  })

  pi.on('before_agent_start', async (event: any, ctx) => {
    lastUiCtx = ctx
    recordSessionCwd(ctx)
    syncAgyToolsForModel(ctx)
    const provider = (ctx as { model?: { provider?: string } } | undefined)?.model?.provider
    const isAgy = provider === AGY_PROVIDER_ID
    const cfg = services.getConfig()
    const selectedTools = event?.systemPromptOptions?.selectedTools
    if (Array.isArray(selectedTools)) {
      const filtered = selectedTools.filter((name: unknown) => {
        if (!isAgy && name === 'agy_tool') return false
        if (!cfg.askTool && name === 'agy_ask') return false
        if (!cfg.imageTool && name === 'agy_image') return false
        return true
      })
      if (filtered.length !== selectedTools.length) {
        selectedTools.splice(0, selectedTools.length, ...filtered)
      }
    }
  })

  pi.on('context', async (event: any, ctx: any) => {
    const provider = ctx?.model?.provider
    if (typeof provider === 'string' && provider !== '' && provider !== AGY_PROVIDER_ID && Array.isArray(event?.messages)) {
      const res = sanitizeAgyToolHistoryForNonAgy(event.messages)
      if (res.changed) {
        return { messages: res.messages }
      }
    }
    return undefined
  })

  pi.on('turn_start', async (_event, ctx) => {
    lastUiCtx = ctx
    recordSessionCwd(ctx)
    syncAgyToolsForModel(ctx)
  })

  pi.on('turn_end', async (_event, ctx) => {
    lastUiCtx = ctx
    recordSessionCwd(ctx)
    publishAgyUi(ctx, services)
    void maybeRefreshActiveQuotaInBackground(false)
  })

  // agy manages its own internal auto-compaction at `autoCompactOverride`.
  // Pi Core's auto-compaction fires ~reserveTokens (16K) earlier and cannot shrink
  // an in-flight agy process's context, causing repeated Pi compactions on every
  // agy_tool step until agy compacts itself. Cancel automatic Pi compactions for
  // agy-link while preserving explicit manual `/compact`.
  pi.on('session_before_compact', async (event: any, ctx: any) => {
    const provider = ctx?.model?.provider
    if (provider === AGY_PROVIDER_ID && event?.reason !== 'manual') {
      return { cancel: true }
    }
    return undefined
  })

  pi.on('session_shutdown', async () => {
    bridgeDisposed = true
    void teardownBridgeState(services.bridgeState)
    mirrorToolActive = false
    lastUiCtx = undefined
    unregisterBackgroundTaskSink()
    stopBootMaintenance()
    if (bgQuotaTimer) {
      clearInterval(bgQuotaTimer)
      bgQuotaTimer = null
    }
    if (authWatchTimer) {
      clearInterval(authWatchTimer)
      authWatchTimer = null
    }
    services.backgroundWakeup.dispose()
    services.btw.dispose()
    services.acpPool.dispose()
  })

  let imageToolRegistered = false
  const ensureImageToolRegistered = () => {
    if (imageToolRegistered || !services.getConfig().imageTool) return
    imageToolRegistered = true
    const imageToolDef = defineAgyImageTool({
      imageService: () => services.imageService,
    })
    pi.registerTool({
      name: imageToolDef.name,
      label: 'Antigravity Image Generator',
      description: imageToolDef.description,
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Detailed image prompt (or edit instruction when imagePaths is given).' },
          name: { type: 'string', description: 'Optional filename stem for the generated artifact.' },
          aspectRatio: { type: 'string', description: 'Optional aspect ratio (1:1, 16:9, 9:16, 4:3, 3:4, ...).' },
          imagePaths: { type: 'string', description: 'Optional comma- or newline-separated local reference image paths for editing.' },
          outPath: { type: 'string', description: 'Optional output file path or directory to copy the generated image into.' },
          model: { type: 'string', description: 'Optional driving Antigravity model id.' },
          effort: { type: 'string', description: 'Optional reasoning effort (low, medium, high).' },
        },
        required: ['prompt'],
      } as any,
      prepareLoadout: () =>
        services.getConfig().imageTool ? undefined : { hiddenDeclarations: [imageToolDef.name] },
      execute: async (_toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal, _onUpdate?: unknown, ctx?: unknown) => {
        if (ctx && typeof (ctx as PiToolCtxLike).executeTool === 'function') {
          lastToolCtx = ctx as PiToolCtxLike
        }
        if (!services.getConfig().imageTool) {
          throw new Error('agy_image is disabled (/agy image-tool on)')
        }
        const text = await imageToolDef.execute(params as any, { signal } as any)
        return {
          content: [{ type: 'text' as const, text: typeof text === 'string' ? text : String(text ?? '') }],
          details: {},
        }
      },
    } as any)
  }
  ensureImageToolRegistered()

  const mirrorTool = defineAgyMirrorTool({ runs: services.runs })
  mirrorToolActive = true
  pi.registerTool({
    name: mirrorTool.name,
    label: 'Antigravity Tool Mirror',
    description: mirrorTool.description,
    defaultActive: false,
    parameters: {
      type: 'object',
      properties: {
        run: { type: 'string', description: 'Recording run id.' },
        step: { type: 'number', description: 'Recorded event index of the tool step.' },
        tool: { type: 'string', description: 'agy tool name that ran (optional).' },
        server: { type: 'string', description: 'MCP server name (optional).' },
        input: { description: 'agy tool arguments as recorded (optional).' },
      },
      required: ['run', 'step'],
    } as any,
    prepareLoadout: () => ({ hiddenDeclarations: [mirrorTool.name] }),
    execute: async (_toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal, _onUpdate?: unknown, ctx?: unknown) => {
      if (ctx && typeof (ctx as PiToolCtxLike).executeTool === 'function') {
        lastToolCtx = ctx as PiToolCtxLike
      }
      const text = await mirrorTool.execute(params as any, { signal } as any)
      return {
        content: [{ type: 'text' as const, text: typeof text === 'string' ? text : String(text ?? '') }],
        details: {},
      }
    },
  })

  pi.registerTool({
    name: 'agy_ask',
    label: 'Ask Antigravity (agy)',
    description: 'Delegate a one-shot question or task to an Antigravity model via agy CLI.',
    defaultActive: services.getConfig().askTool,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Prompt to send to agy' },
        model: { type: 'string', description: 'Optional model alias or slug (e.g. flash, pro, gemini-3.6-flash)' },
      },
      required: ['prompt'],
    } as any,
    prepareLoadout: () =>
      services.getConfig().askTool ? undefined : { hiddenDeclarations: ['agy_ask'] },
    execute: async (_toolCallId: string, params: { prompt: string; model?: string }) => {
      if (!services.getConfig().askTool) {
        throw new Error('agy_ask is disabled in pi-agy-link settings')
      }
      const poolData = services.pool.getPoolData()
      const activeId = services.pool.getActiveAccountId('google') ?? poolData.lastActiveAccountId ?? poolData.primaryAccountId
      const acc = activeId ? services.pool.getAccount(activeId) : undefined
      let out = ''
      for await (const chunk of services.adapter.stream({
        provider: AGY_PROVIDER_ID,
        model: params.model || 'gemini-3.6-flash',
        messages: [{ role: 'user', content: [{ type: 'text', text: params.prompt }] }] as any,
        sessionId: `agy_ask_${Date.now()}` as any,
      })) {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          out += chunk.text
        }
      }
      return {
        content: [{ type: 'text' as const, text: out || `(no output; account=${acc?.email ?? 'primary'})` }],
      }
    },
  } as any)

  pi.registerCommand('agy', {
    description: 'Manage Antigravity (agy-link) accounts, quotas, and proxies',
    handler: async (args, ctx) => {
      lastUiCtx = ctx
      const parts = args.trim().split(/\s+/).filter(Boolean)
      const sub = (parts[0] || '').toLowerCase()
      const rest = parts.slice(1)

      if (!sub && ctx.hasUI) {
        const accounts = services.pool.getAccounts()
        const choice = await ctx.ui.select('Antigravity (agy-link) Actions', [
          'Refresh all quotas',
          'Add new Google account (OAuth)',
          'Login primary account (OAuth)',
          ...(accounts.length > 0 ? ['Switch active account'] : []),
          'Show account status',
        ])
        if (!choice) return
        if (choice.startsWith('Refresh')) return await runRefresh(ctx)
        if (choice.startsWith('Add new')) return await runAddAccount(ctx)
        if (choice.startsWith('Login primary')) return await runPrimaryAuth(ctx)
        if (choice.startsWith('Switch')) {
          const picked = await ctx.ui.select(
            'Select active Antigravity account',
            accounts.map((a, i) => `${i + 1}. ${a.email || a.alias} (${a.id})`),
          )
          if (!picked) return
          const idx = parseInt(picked.split('.')[0] || '0', 10) - 1
          if (accounts[idx]) {
            services.pool.setActiveAccount(accounts[idx].id, 'google')
            publishAgyUi(ctx, services)
            emitOutput(ctx, `Switched active AGY account to ${accounts[idx].email || accounts[idx].alias}`)
          }
          return
        }
        return showStatus(ctx)
      }

      if (sub === 'refresh' || sub === 'quota') return await runRefresh(ctx)
      if (sub === 'add') return await runAddAccount(ctx)
      if (sub === 'auth-url') {
        const st = services.poolAuth.status()
        if (st.phase === 'waiting' && st.url && st.stagingId !== 'acc_primary') {
          publishAgyUi(ctx, services)
          emitOutput(ctx, st.url)
          return
        }
        return await runAddAccount(ctx)
      }
      if (sub === 'primary') return await runPrimaryAuth(ctx)
      if (sub === 'primary-url') {
        const st = services.poolAuth.status()
        if (st.phase === 'waiting' && st.url && st.stagingId === 'acc_primary') {
          publishAgyUi(ctx, services)
          emitOutput(ctx, st.url)
          return
        }
        return await runPrimaryAuth(ctx)
      }
      if ((sub === 'reauth' || sub === 'reauth-url') && rest[0]) {
        const target = findAccount(rest[0])
        if (!target) {
          emitOutput(ctx, `Account not found: ${rest[0]}`, 'error')
          return
        }
        if (sub === 'reauth-url') {
          const st = services.poolAuth.status()
          if (st.phase === 'waiting' && st.url && (st.stagingId === target.id || st.alias === target.alias)) {
            publishAgyUi(ctx, services)
            emitOutput(ctx, st.url)
            return
          }
        }
        if (target.systemHome || !target.dir) {
          return await runPrimaryAuth(ctx)
        }
        const res = await services.poolAuth.beginAccount(target.id)
        if (res.ok) {
          emitOutput(ctx, res.url ? `Opened Google OAuth for ${target.email || target.alias} (${res.url}).` : 'Google OAuth started.')
          watchPoolAuthCompletion()
        } else {
          emitOutput(ctx, `Failed to start OAuth: ${res.code || 'unknown'}`, 'error')
        }
        publishAgyUi(ctx, services)
        return
      }
      if (sub === 'details' || sub === 'models') return showDetails(ctx, rest[0])
      if (sub === 'switch' && rest[0]) {
        const target = findAccount(rest[0])
        if (!target) {
          emitOutput(ctx, `Account not found: ${rest[0]}`, 'error')
          return
        }
        for (const fam of ['google', 'anthropic'] as const) {
          services.pool.setActiveAccount(target.id, fam)
        }
        registerAgyProvider()
        publishAgyUi(ctx, services)
        void services.catalog.forceRefreshAndNotify(target.id).catch((err) => {
          warnThrottled('catalog-refresh', 'catalog refresh after switch failed', err)
        }).finally(() => {
          registerAgyProvider()
          publishAgyUi(lastUiCtx ?? ctx, services)
        })
        void maybeRefreshActiveQuotaInBackground(true)
        emitOutput(ctx, `Switched active AGY account to ${target.email || target.alias}`)
        return
      }
      if (sub === 'remove' && rest[0]) {
        const target = findAccount(rest[0])
        if (!target) {
          emitOutput(ctx, `Account not found: ${rest[0]}`, 'error')
          return
        }
        const deleted = services.pool.deleteAccount(target.id)
        if (!deleted) {
          emitOutput(ctx, `Cannot remove account ${target.email || target.alias} (${target.id}).`, 'error')
          return
        }
        registerAgyProvider()
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Removed AGY account ${target.email || target.alias}`)
        return
      }
      if (sub === 'proxy' && rest[0]) {
        const target = findAccount(rest[0])
        if (!target) {
          emitOutput(ctx, `Account not found: ${rest[0]}`, 'error')
          return
        }
        const proxy = rest[1] && rest[1] !== 'clear' ? rest[1] : ''
        services.pool.setAccountProxy(target.id, proxy)
        publishAgyUi(ctx, services)
        emitOutput(ctx, proxy ? `Proxy set for ${target.email || target.alias}: ${proxy}` : `Cleared proxy for ${target.email || target.alias}`)
        return
      }
      if ((sub === 'enable' || sub === 'disable') && rest[0]) {
        const target = findAccount(rest[0])
        if (!target) {
          emitOutput(ctx, `Account not found: ${rest[0]}`, 'error')
          return
        }
        const enabled = sub === 'enable'
        services.pool.setAccountEnabled(target.id, enabled)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `${enabled ? 'Enabled' : 'Disabled'} AGY account ${target.email || target.alias}`)
        return
      }
      if (sub === 'mode' && rest[0]) {
        const mode = rest[0].toLowerCase()
        if (mode !== 'sequential' && mode !== 'round-robin') {
          emitOutput(ctx, 'Usage: /agy mode <sequential>', 'error')
          return
        }
        services.pool.setMode('sequential')
        publishAgyUi(ctx, services)
        emitOutput(
          ctx,
          mode === 'round-robin'
            ? 'Pool rotation mode set to sequential (round-robin retired in favor of strict single-account lock)'
            : 'Pool rotation mode set to sequential',
        )
        return
      }
      if (sub === 'proxy-global') {
        const raw = (rest[0] || '').trim()
        const nextProxy = !raw || raw === 'clear' || raw === 'none' ? '' : raw
        services.setOverride('proxyUrl', nextProxy)
        publishAgyUi(ctx, services)
        emitOutput(ctx, nextProxy ? `Global upstream proxy set to ${nextProxy}` : 'Global upstream proxy cleared')
        return
      }
      if (sub === 'permission' && rest[0]) {
        const p = rest[0].toLowerCase()
        if (p !== 'skip' && p !== 'plan' && p !== 'accept-edits') {
          emitOutput(ctx, 'Usage: /agy permission <skip|plan|accept-edits>', 'error')
          return
        }
        services.setOverride('permissionMode', p)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Permission mode set to ${p}`)
        return
      }
      if (sub === 'effort' && rest[0]) {
        const eff = rest[0].toLowerCase()
        if (!['default', 'low', 'medium', 'high'].includes(eff)) {
          emitOutput(ctx, 'Usage: /agy effort <default|low|medium|high>', 'error')
          return
        }
        services.setOverride('defaultEffort', eff === 'default' ? '' : eff)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Default effort set to ${eff}`)
        return
      }
      if (sub === 'parallel' && rest[0]) {
        const on = rest[0].toLowerCase() === 'on' || rest[0].toLowerCase() === 'true'
        services.setOverride('parallelSameAccount', on)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Same-account parallelism ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'max-concurrent' && rest[0]) {
        const n = Number(rest[0])
        if (!Number.isFinite(n) || n < 0 || n > 64) {
          emitOutput(ctx, 'Usage: /agy max-concurrent <0-64>', 'error')
          return
        }
        services.setOverride('maxConcurrent', Math.floor(n))
        publishAgyUi(ctx, services)
        emitOutput(ctx, n === 0 ? 'Max concurrent streams: unlimited' : `Max concurrent streams set to ${Math.floor(n)}`)
        return
      }
      if (sub === 'suppress-update' && rest[0]) {
        const on = rest[0].toLowerCase() === 'on' || rest[0].toLowerCase() === 'true'
        services.setOverride('suppressAgyAutoUpdate', on)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Suppress agy CLI auto-update: ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'compact-limit') {
        const raw = (rest[0] ?? '').trim().toLowerCase()
        if (!raw) {
          const b = resolveEffectiveCompactLimit(services.getConfig())
          emitOutput(ctx, `Effective compact limit: ${b.effectiveLimit} (${b.source}, physical ${b.physicalWindow})`)
          return
        }
        const next = raw === 'default' || raw === 'off' || raw === '0' || raw === 'clear' ? 0 : parseCompactLimitValue(raw)
        if (next === null) {
          emitOutput(ctx, 'Usage: /agy compact-limit <tokens|256k|512k|900k|default>', 'error')
          return
        }
        services.setOverride('autoCompactOverride', next === 0 ? '' : String(next))
        registerAgyProvider()
        publishAgyUi(ctx, services)
        emitOutput(ctx, next === 0 ? 'Auto-compact limit reset to default' : `Auto-compact limit set to ${next}`)
        return
      }
      if (sub === 'net') {
        const netSub = (rest[0] ?? '').toLowerCase()
        const netVal = rest.slice(1).join(' ').trim()
        if (netSub === 'retries' && netVal !== '') {
          const n = Number(netVal)
          if (!Number.isInteger(n) || n < 0 || n > 10) {
            emitOutput(ctx, 'Usage: /agy net retries <0-10>', 'error')
            return
          }
          services.setOverride('modelApiMaxRetries', n)
          publishAgyUi(ctx, services)
          emitOutput(ctx, `Model API max retries set to ${n}`)
          return
        }
        if (netSub === 'proxy') {
          const v = !netVal || netVal === 'clear' || netVal === 'off' ? '' : netVal
          services.setOverride('proxyUrl', v)
          publishAgyUi(ctx, services)
          emitOutput(ctx, v ? `Proxy set to ${v}` : 'Proxy cleared')
          return
        }
      }
      if (sub === 'slim' && rest[0]) {
        const on = rest[0].toLowerCase() === 'on' || rest[0].toLowerCase() === 'true'
        services.setOverride('slimPromptRules', on)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Slim execution guardrails: ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'prompt-max-bytes' || sub === 'prompt-budget') {
        const rawVal = (rest[0] || '').trim().toLowerCase()
        if (!rawVal || rawVal === 'status' || rawVal === 'show') {
          const cur = Number(services.getConfig().promptMaxBytes ?? 150000)
          emitOutput(
            ctx,
            `Current promptMaxBytes: ${cur === 0 ? '0 (unlimited)' : `${cur} bytes`} (usage: /agy prompt-max-bytes <bytes|default|0>)`,
          )
          return
        }
        if (rawVal === 'default' || rawVal === 'reset') {
          services.setOverride('promptMaxBytes', 150_000)
          publishAgyUi(ctx, services)
          emitOutput(ctx, 'promptMaxBytes reset to default (150000 bytes)')
          return
        }
        if (rawVal === 'off' || rawVal === 'unlimited' || rawVal === '0') {
          services.setOverride('promptMaxBytes', 0)
          publishAgyUi(ctx, services)
          emitOutput(ctx, 'promptMaxBytes set to 0 (unlimited)')
          return
        }
        const m = /^(\d+(?:\.\d+)?)\s*(k|kb|m|mb)?$/i.exec(rawVal)
        if (!m) {
          emitOutput(ctx, 'Usage: /agy prompt-max-bytes <bytes (e.g. 150000, 150k, 1m)|default|0>', 'error')
          return
        }
        const base = Number(m[1])
        const unit = (m[2] || '').toLowerCase()
        const bytes = Math.round(
          unit === 'm' || unit === 'mb' ? base * 1_000_000 : unit === 'k' || unit === 'kb' ? base * 1_000 : base,
        )
        if (!Number.isFinite(bytes) || bytes < 10_000 || bytes > 5_000_000) {
          emitOutput(ctx, 'promptMaxBytes must be 0 (unlimited) or between 10000 and 5000000 bytes', 'error')
          return
        }
        services.setOverride('promptMaxBytes', bytes)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `promptMaxBytes set to ${bytes} bytes`)
        return
      }
      if (sub === 'native-subagents' || sub === 'subagents') {
        const val = (rest[0] || '').trim().toLowerCase()
        if (!val || val === 'status' || val === 'show') {
          emitOutput(ctx, `Native subagents: ${services.getConfig().nativeSubagents ? 'on' : 'off'} (usage: /agy native-subagents <on|off>)`)
          return
        }
        if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
          emitOutput(ctx, 'Usage: /agy native-subagents <on|off|status>', 'error')
          return
        }
        const on = val === 'on' || val === 'true'
        services.setOverride('nativeSubagents', on)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Native subagents ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'mac-file-auth') {
        const val = (rest[0] || '').trim().toLowerCase()
        if (!val || val === 'status' || val === 'show') {
          emitOutput(ctx, `macFileAuthOnly: ${services.getConfig().macFileAuthOnly ? 'on' : 'off'} (usage: /agy mac-file-auth <on|off>)`)
          return
        }
        if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
          emitOutput(ctx, 'Usage: /agy mac-file-auth <on|off|status>', 'error')
          return
        }
        const on = val === 'on' || val === 'true'
        services.setOverride('macFileAuthOnly', on)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `macFileAuthOnly ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'pool-reset-wait') {
        const rawVal = (rest[0] || '').trim().toLowerCase()
        if (!rawVal || rawVal === 'status' || rawVal === 'show') {
          const cur = Number(services.getConfig().poolResetWaitMs ?? 900000)
          emitOutput(ctx, `poolResetWaitMs: ${cur === 0 ? '0 (disabled)' : `${cur}ms (${Math.round(cur / 60000)}m)`} (usage: /agy pool-reset-wait <ms|15m|0|default>)`)
          return
        }
        if (rawVal === 'default' || rawVal === 'reset') {
          services.setOverride('poolResetWaitMs', 15 * 60_000)
          publishAgyUi(ctx, services)
          emitOutput(ctx, 'poolResetWaitMs reset to default (900000ms / 15m)')
          return
        }
        if (rawVal === 'off' || rawVal === '0') {
          services.setOverride('poolResetWaitMs', 0)
          publishAgyUi(ctx, services)
          emitOutput(ctx, 'poolResetWaitMs disabled (0)')
          return
        }
        const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i.exec(rawVal)
        if (!m) {
          emitOutput(ctx, 'Usage: /agy pool-reset-wait <ms|30s|15m|1h|0|default>', 'error')
          return
        }
        const base = Number(m[1])
        const unit = (m[2] || 'ms').toLowerCase()
        const ms = Math.round(
          unit === 'h' ? base * 3_600_000 : unit === 'm' ? base * 60_000 : unit === 's' ? base * 1_000 : base,
        )
        if (!Number.isFinite(ms) || ms < 0 || ms > 3_600_000) {
          emitOutput(ctx, 'poolResetWaitMs must be between 0 and 3600000ms (1h)', 'error')
          return
        }
        services.setOverride('poolResetWaitMs', ms)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `poolResetWaitMs set to ${ms}ms`)
        return
      }
      if (sub === 'add-dir' || sub === 'add-dirs') {
        const action = (rest[0] || 'list').trim().toLowerCase()
        const current = [...(services.getConfig().addDirs ?? [])]
        if (action === 'list' || action === 'status' || action === 'show') {
          emitOutput(ctx, current.length === 0 ? 'addDirs: (none)' : `addDirs:\n${current.map((d) => `- ${d}`).join('\n')}`)
          return
        }
        if (action === 'clear' || action === 'reset') {
          services.setOverride('addDirs', [])
          publishAgyUi(ctx, services)
          emitOutput(ctx, 'Cleared all addDirs')
          return
        }
        if (action === 'add') {
          const target = rest.slice(1).join(' ').replace(/^(['"])(.*)\1$/, '$2').trim()
          if (!target || !isAbsolute(target) || /[\r\n\0]/.test(target)) {
            emitOutput(ctx, 'Usage: /agy add-dir add <absolute-path>', 'error')
            return
          }
          if (!current.includes(target)) {
            services.setOverride('addDirs', [...current, target])
            publishAgyUi(ctx, services)
          }
          emitOutput(ctx, `Added directory to addDirs: ${target}`)
          return
        }
        if (action === 'remove' || action === 'rm' || action === 'del') {
          const target = rest.slice(1).join(' ').replace(/^(['"])(.*)\1$/, '$2').trim()
          if (!target) {
            emitOutput(ctx, 'Usage: /agy add-dir remove <path>', 'error')
            return
          }
          const next = current.filter((d) => d !== target)
          if (next.length === current.length) {
            emitOutput(ctx, `Directory not found in addDirs: ${target}`, 'error')
            return
          }
          services.setOverride('addDirs', next)
          publishAgyUi(ctx, services)
          emitOutput(ctx, `Removed directory from addDirs: ${target}`)
          return
        }
        emitOutput(ctx, 'Usage: /agy add-dir <list|add <absPath>|remove <path>|clear>', 'error')
        return
      }
      if (sub === 'mcp-schema-doctor') {
        const val = (rest[0] || '').trim().toLowerCase()
        if (!val || val === 'status' || val === 'show') {
          emitOutput(ctx, `mcpSchemaDoctor: ${services.getConfig().mcpSchemaDoctor ? 'on' : 'off'} (usage: /agy mcp-schema-doctor <on|off>)`)
          return
        }
        if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
          emitOutput(ctx, 'Usage: /agy mcp-schema-doctor <on|off|status>', 'error')
          return
        }
        const on = val === 'on' || val === 'true'
        services.setOverride('mcpSchemaDoctor', on)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `mcpSchemaDoctor ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'low-quota-cooldown') {
        const val = (rest[0] || '').trim().toLowerCase()
        if (!val || val === 'status' || val === 'show') {
          emitOutput(ctx, `lowQuotaCooldown: ${services.getConfig().lowQuotaCooldown ? 'on' : 'off'} (usage: /agy low-quota-cooldown <on|off>)`)
          return
        }
        if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
          emitOutput(ctx, 'Usage: /agy low-quota-cooldown <on|off|status>', 'error')
          return
        }
        const on = val === 'on' || val === 'true'
        services.setOverride('lowQuotaCooldown', on)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `lowQuotaCooldown ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'boot-probe') {
        const val = (rest[0] || '').trim().toLowerCase()
        if (!val || val === 'status' || val === 'show') {
          emitOutput(ctx, `bootProbeEnabled: ${services.getConfig().bootProbeEnabled ? 'on' : 'off'} (usage: /agy boot-probe <on|off>)`)
          return
        }
        if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
          emitOutput(ctx, 'Usage: /agy boot-probe <on|off|status>', 'error')
          return
        }
        const on = val === 'on' || val === 'true'
        services.setOverride('bootProbeEnabled', on)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `bootProbeEnabled ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'mcp-always-load-max-bytes') {
        const rawVal = (rest[0] || '').trim().toLowerCase()
        if (!rawVal || rawVal === 'status' || rawVal === 'show') {
          const cur = Number(services.getConfig().mcpAlwaysLoadMaxBytes ?? 0)
          emitOutput(ctx, `mcpAlwaysLoadMaxBytes: ${cur === 0 ? '0 (unlimited)' : `${cur} bytes`} (usage: /agy mcp-always-load-max-bytes <bytes|0>)`)
          return
        }
        const n = rawVal === 'off' || rawVal === 'unlimited' || rawVal === 'default' ? 0 : Number(rawVal)
        if (!Number.isInteger(n) || n < 0 || n > 1_000_000) {
          emitOutput(ctx, 'Usage: /agy mcp-always-load-max-bytes <0..1000000>', 'error')
          return
        }
        services.setOverride('mcpAlwaysLoadMaxBytes', n)
        publishAgyUi(ctx, services)
        emitOutput(ctx, n === 0 ? 'mcpAlwaysLoadMaxBytes disabled (0)' : `mcpAlwaysLoadMaxBytes set to ${n} bytes`)
        return
      }
      if (sub === 'respect-external-signin') {
        const val = (rest[0] || '').trim().toLowerCase()
        if (!val || val === 'status' || val === 'show') {
          emitOutput(ctx, `respectExternalSignIn: ${services.getConfig().respectExternalSignIn ? 'on' : 'off'} (usage: /agy respect-external-signin <on|off>)`)
          return
        }
        if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
          emitOutput(ctx, 'Usage: /agy respect-external-signin <on|off|status>', 'error')
          return
        }
        const on = val === 'on' || val === 'true'
        services.setOverride('respectExternalSignIn', on)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `respectExternalSignIn ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'show-orchestration') {
        const val = (rest[0] || '').trim().toLowerCase()
        if (!val || val === 'status' || val === 'show') {
          emitOutput(ctx, `showOrchestration: ${services.getConfig().showOrchestration ? 'on' : 'off'} (usage: /agy show-orchestration <on|off>)`)
          return
        }
        if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
          emitOutput(ctx, 'Usage: /agy show-orchestration <on|off|status>', 'error')
          return
        }
        const on = val === 'on' || val === 'true'
        services.setOverride('showOrchestration', on)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `showOrchestration ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'schedule-release') {
        const rawVal = (rest[0] || '').trim().toLowerCase()
        if (!rawVal || rawVal === 'status' || rawVal === 'show') {
          const cur = Number(services.getConfig().scheduleReleaseSeconds ?? 10)
          emitOutput(ctx, `scheduleReleaseSeconds: ${cur}s (usage: /agy schedule-release <seconds|0|default>)`)
          return
        }
        if (rawVal === 'default' || rawVal === 'reset') {
          services.setOverride('scheduleReleaseSeconds', 10)
          publishAgyUi(ctx, services)
          emitOutput(ctx, 'scheduleReleaseSeconds reset to default (10s)')
          return
        }
        const n = rawVal === 'off' ? 0 : Number(rawVal)
        if (!Number.isInteger(n) || n < 0 || n > 600) {
          emitOutput(ctx, 'Usage: /agy schedule-release <0..600|default>', 'error')
          return
        }
        services.setOverride('scheduleReleaseSeconds', n)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `scheduleReleaseSeconds set to ${n}s`)
        return
      }
      if (sub === 'mcp-bridge') {
        const arg = (rest[0] || '').toLowerCase()
        if (!arg || arg === 'status') {
          const cur = services.getConfig().mcpBridge
          emitOutput(ctx, `Reverse MCP Bridge is ${cur ? 'enabled' : 'disabled'} (${services.bridgeState.bridge ? 'running at ' + services.bridgeState.bridge.url : 'stopped'})`)
          return
        }
        const on = arg === 'on' || arg === 'true' || arg === '1'
        services.setOverride('mcpBridge', on)
        syncMcpBridge()
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Reverse MCP Bridge ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'plugin' && rest[0] && rest[1]) {
        const action = rest[0].toLowerCase()
        const target = rest.slice(1).join(' ').trim()
        if (action === 'install') {
          try {
            await installAgyPluginSource(target, services)
            publishAgyUi(ctx, services)
            emitOutput(ctx, `Plugin installed from ${target}`)
          } catch (err) {
            emitOutput(ctx, `Failed to install plugin ${target}: ${err instanceof Error ? err.message : String(err)}`, 'error')
          }
          return
        }
        if (action !== 'enable' && action !== 'disable') {
          emitOutput(ctx, 'Usage: /agy plugin <enable|disable|install> <name|path|git-url>', 'error')
          return
        }
        try {
          await manageAgyPlugin(target, action === 'enable', services)
          publishAgyUi(ctx, services)
          emitOutput(ctx, `Plugin ${target} ${action === 'enable' ? 'installed/enabled' : 'uninstalled'}`)
        } catch (err) {
          emitOutput(ctx, `Failed to ${action} plugin ${target}: ${err instanceof Error ? err.message : String(err)}`, 'error')
        }
        return
      }
      if (sub === 'clear-cooldown') {
        services.pool.clearCooldown(rest[0] || undefined, undefined, true)
        publishAgyUi(ctx, services)
        emitOutput(ctx, 'Cleared all Antigravity cooldowns and low-quota benches')
        return
      }
      if (sub === 'pool-wide' && rest[0]) {
        const on = rest[0].toLowerCase() === 'on' || rest[0].toLowerCase() === 'true'
        services.setOverride('poolWideCatalog', on)
        registerAgyProvider()
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Pool-wide model catalog ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'auto-fallback' && rest[0]) {
        const on = rest[0].toLowerCase() === 'on' || rest[0].toLowerCase() === 'true'
        services.setOverride('autoFallbackModel', on)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Auto fallback model ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'warmup') {
        const wSub = (rest[0] || '').toLowerCase()
        if (!wSub || wSub === 'status' || wSub === 'show') {
          const c = services.getConfig()
          emitOutput(
            ctx,
            [
              `Warmup: ${c.autoWarmup ? 'on' : 'off'}`,
              `- windows: ${c.warmupWindows}`,
              `- daily: ${c.warmupDailyTime || '(off)'}${c.warmupTimezone ? ` (${c.warmupTimezone})` : ''}`,
              `- interval: ${c.warmupIntervalHours > 0 ? `${c.warmupIntervalHours}h` : '(off)'}`,
              `- max-probes: ${c.warmupMaxProbesPerRun > 0 ? c.warmupMaxProbesPerRun : 'unlimited'}`,
            ].join('\n'),
          )
          return
        }
        if (wSub === 'on' || wSub === 'off' || wSub === 'true' || wSub === 'false') {
          const on = wSub === 'on' || wSub === 'true'
          services.setOverride('autoWarmup', on)
          publishAgyUi(ctx, services)
          emitOutput(ctx, `Auto warmup ${on ? 'enabled' : 'disabled'}`)
          return
        }
        if (wSub === 'windows' && rest[1]) {
          const win = rest[1].toLowerCase()
          if (win !== 'weekly' && win !== '5h' && win !== 'both') {
            emitOutput(ctx, 'Usage: /agy warmup windows <weekly|5h|both>', 'error')
            return
          }
          services.setOverride('warmupWindows', win)
          publishAgyUi(ctx, services)
          emitOutput(ctx, `Warmup windows set to ${win}`)
          return
        }
        if (wSub === 'daily') {
          const rawVal = (rest[1] || '').trim()
          const lowered = rawVal.toLowerCase()
          if (!rawVal || lowered === 'off' || lowered === 'clear' || lowered === 'none') {
            services.setOverride('warmupDailyTime', '')
            publishAgyUi(ctx, services)
            emitOutput(ctx, 'Warmup daily schedule cleared')
            return
          }
          if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(rawVal)) {
            emitOutput(ctx, 'Usage: /agy warmup daily <HH:MM|off> (24-hour format, e.g. 08:30)', 'error')
            return
          }
          services.setOverride('warmupDailyTime', rawVal)
          publishAgyUi(ctx, services)
          emitOutput(ctx, `Warmup daily schedule set to ${rawVal}`)
          return
        }
        if (wSub === 'timezone' || wSub === 'tz') {
          const rawTz = rest.slice(1).join(' ').trim()
          const lowered = rawTz.toLowerCase()
          if (!rawTz || lowered === 'local' || lowered === 'clear' || lowered === 'default') {
            services.setOverride('warmupTimezone', '')
            publishAgyUi(ctx, services)
            emitOutput(ctx, 'Warmup timezone reset to local system timezone')
            return
          }
          try {
            Intl.DateTimeFormat(undefined, { timeZone: rawTz })
          } catch {
            emitOutput(ctx, `Invalid IANA timezone: ${rawTz} (e.g. Asia/Shanghai, UTC)`, 'error')
            return
          }
          services.setOverride('warmupTimezone', rawTz)
          publishAgyUi(ctx, services)
          emitOutput(ctx, `Warmup timezone set to ${rawTz}`)
          return
        }
        if (wSub === 'interval' && rest[1]) {
          const lowered = rest[1].toLowerCase()
          if (lowered === 'off' || lowered === 'clear' || lowered === '0') {
            services.setOverride('warmupIntervalHours', 0)
            publishAgyUi(ctx, services)
            emitOutput(ctx, 'Warmup fixed interval disabled')
            return
          }
          const n = Number(rest[1])
          if (!Number.isFinite(n) || n < 0 || n > 168) {
            emitOutput(ctx, 'Usage: /agy warmup interval <hours (4-168)|0|off>', 'error')
            return
          }
          const clamped = clampWarmupIntervalHours(n)
          services.setOverride('warmupIntervalHours', clamped)
          publishAgyUi(ctx, services)
          emitOutput(ctx, `Warmup interval set to ${clamped}h`)
          return
        }
        if ((wSub === 'max-probes' || wSub === 'budget') && rest[1]) {
          const lowered = rest[1].toLowerCase()
          const n = lowered === 'unlimited' || lowered === 'off' ? 0 : Number(rest[1])
          if (!Number.isInteger(n) || n < 0 || n > 100) {
            emitOutput(ctx, 'Usage: /agy warmup max-probes <0-100|unlimited>', 'error')
            return
          }
          services.setOverride('warmupMaxProbesPerRun', n)
          publishAgyUi(ctx, services)
          emitOutput(ctx, n === 0 ? 'Warmup max probes per run: unlimited' : `Warmup max probes per run set to ${n}`)
          return
        }
        if (wSub === 'run' || wSub === 'now') {
          emitOutput(ctx, 'Running manual Antigravity warmup…')
          const results = await services.warmup.warmupAllAccounts({
            force: true,
            ignoreFailureBackoff: true,
            trigger: 'manual',
          })
          publishAgyUi(ctx, services)
          const okCount = results.filter((r) => r.success).length
          const skipCount = results.filter((r) => r.skipped).length
          emitOutput(
            ctx,
            `Warmup finished: ${okCount}/${results.length} probe(s) succeeded${skipCount > 0 ? ` (${skipCount} skipped)` : ''}.`,
          )
          return
        }
        emitOutput(
          ctx,
          'Usage: /agy warmup <on|off|status|windows <weekly|5h|both>|daily <HH:MM|off>|timezone <IANA|local>|interval <hours|off>|max-probes <0-100>|run>',
          'error',
        )
        return
      }
      if (sub === 'plan') {
        if (rest.length < 2) {
          emitOutput(ctx, 'Usage: /agy plan <id|alias|index> <pro|ultra|free|enterprise|auto>', 'error')
          return
        }
        const token = (rest[rest.length - 1] || '').toLowerCase()
        const selector = rest.slice(0, -1).join(' ').trim()
        const target = findAccount(selector)
        if (!target) {
          emitOutput(ctx, `Account not found: ${selector}`, 'error')
          return
        }
        if (token === 'auto' || token === 'reset' || token === 'clear') {
          services.pool.setPlanTierOverride(target.id, undefined)
          publishAgyUi(ctx, services)
          emitOutput(ctx, `Plan tier pin cleared for ${target.email || target.alias} (using inferred tier)`)
          return
        }
        const validTiers: readonly AccountPlanTier[] = ['pro', 'ultra', 'free', 'enterprise']
        const tier = validTiers.find((t) => t === token)
        if (!tier) {
          emitOutput(ctx, `Unknown plan "${token}". Expected: pro, ultra, free, enterprise, auto`, 'error')
          return
        }
        services.pool.setPlanTierOverride(target.id, tier)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Plan tier for ${target.email || target.alias} pinned to ${tier.toUpperCase()}`)
        return
      }
      if (sub === 'orchestrator' || sub === 'orch') {
        const oSub = (rest[0] || '').toLowerCase()
        const validEfforts = new Set(['minimal', 'low', 'medium', 'high', 'max'])
        if (!oSub || oSub === 'show' || oSub === 'status') {
          const c = services.getConfig()
          const resolved = buildOrchestratorSettingsObject(c)
          emitOutput(
            ctx,
            [
              'Orchestrator config:',
              `- planner: ${c.orchestratorPlannerModel || '(auto)'}${c.orchestratorPlannerEffort ? ` [effort=${c.orchestratorPlannerEffort}]` : ''}`,
              `- executor: ${c.orchestratorExecutorModel || '(auto)'}${c.orchestratorExecutorEffort ? ` [effort=${c.orchestratorExecutorEffort}]` : ''}`,
              `- effective payload: ${resolved ? JSON.stringify(resolved) : '(none — agy default)'}`,
            ].join('\n'),
          )
          return
        }
        if (oSub === 'clear' || oSub === 'reset') {
          services.setOverride('orchestratorPlannerModel', '')
          services.setOverride('orchestratorPlannerEffort', '')
          services.setOverride('orchestratorExecutorModel', '')
          services.setOverride('orchestratorExecutorEffort', '')
          publishAgyUi(ctx, services)
          emitOutput(ctx, 'Orchestrator planner/executor overrides cleared')
          return
        }
        if (oSub === 'planner' || oSub === 'executor') {
          const modelKey = oSub === 'planner' ? 'orchestratorPlannerModel' : 'orchestratorExecutorModel'
          const effortKey = oSub === 'planner' ? 'orchestratorPlannerEffort' : 'orchestratorExecutorEffort'
          const rawModel = (rest[1] || '').trim()
          const lowered = rawModel.toLowerCase()
          const nextModel = !rawModel || lowered === 'auto' || lowered === 'clear' || lowered === 'default' ? '' : rawModel
          services.setOverride(modelKey, nextModel)
          if (rest[2] !== undefined) {
            const rawEff = rest[2].trim().toLowerCase()
            if (rawEff === 'default' || rawEff === 'clear' || rawEff === 'auto') {
              services.setOverride(effortKey, '')
            } else if (validEfforts.has(rawEff)) {
              services.setOverride(effortKey, rawEff)
            } else {
              emitOutput(ctx, `Invalid effort "${rest[2]}". Expected: default, minimal, low, medium, high, max`, 'error')
              return
            }
          }
          publishAgyUi(ctx, services)
          emitOutput(ctx, nextModel ? `Orchestrator ${oSub} model set to ${nextModel}` : `Orchestrator ${oSub} model reset to auto`)
          return
        }
        if (oSub === 'planner-effort' || oSub === 'executor-effort') {
          const effortKey = oSub === 'planner-effort' ? 'orchestratorPlannerEffort' : 'orchestratorExecutorEffort'
          const rawEff = (rest[1] || '').trim().toLowerCase()
          if (!rawEff || rawEff === 'default' || rawEff === 'clear' || rawEff === 'auto') {
            services.setOverride(effortKey, '')
            publishAgyUi(ctx, services)
            emitOutput(ctx, `Orchestrator ${oSub} reset to default`)
            return
          }
          if (!validEfforts.has(rawEff)) {
            emitOutput(ctx, `Usage: /agy orchestrator ${oSub} <default|minimal|low|medium|high|max>`, 'error')
            return
          }
          services.setOverride(effortKey, rawEff)
          publishAgyUi(ctx, services)
          emitOutput(ctx, `Orchestrator ${oSub} set to ${rawEff}`)
          return
        }
        emitOutput(
          ctx,
          'Usage: /agy orchestrator <status|planner <model|auto> [effort]|planner-effort <effort|default>|executor <model|auto> [effort]|executor-effort <effort|default>|clear>',
          'error',
        )
        return
      }
      if (sub === 'cache-status' || sub === 'cache-stats' || sub === 'cache') {
        if ((rest[0] || '').toLowerCase() === 'reset') {
          cacheMetrics.reset()
          publishAgyUi(ctx, services)
          emitOutput(ctx, 'ACP cache metrics reset.')
          return
        }
        publishAgyUi(ctx, services)
        emitOutput(ctx, formatCacheReport(cacheMetrics.snapshot()).join('\n'))
        return
      }
      if (sub === 'hidden-models') {
        const prevHidden = new Set(
          (Array.isArray(services.getConfig().hiddenModels) ? services.getConfig().hiddenModels : [])
            .map((s: string) => s.trim())
            .filter(Boolean),
        )
        const raw = rest.join(' ').trim()
        const list =
          !raw || raw === 'clear' || raw === 'none'
            ? []
            : raw
                .split(',')
                .map((s: string) => s.trim())
                .filter(Boolean)
        const nextHidden = new Set(list)
        const unhidden = [...prevHidden].filter((id) => !nextHidden.has(id))
        services.setOverride('hiddenModels', list)
        if (unhidden.length > 0) {
          ensureModelsInPiEnabledList(unhidden)
        }
        registerAgyProvider()
        publishAgyUi(ctx, services)
        emitOutput(ctx, list.length > 0 ? `Hidden models: ${list.join(', ')}` : 'Cleared hidden models')
        return
      }
      if (sub === 'image-model') {
        const val = (rest[0] || '').trim()
        const nextModel = !val || val === 'default' || val === 'clear' ? '' : val
        services.setOverride('imageModel', nextModel)
        publishAgyUi(ctx, services)
        emitOutput(ctx, nextModel ? `Image generation model set to ${nextModel}` : 'Image generation model reset to default')
        return
      }
      if (sub === 'image-effort' && rest[0]) {
        const eff = rest[0].toLowerCase()
        if (!['low', 'medium', 'high'].includes(eff)) {
          emitOutput(ctx, 'Usage: /agy image-effort <low|medium|high>', 'error')
          return
        }
        services.setOverride('imageEffort', eff)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Image generation effort set to ${eff}`)
        return
      }
      if (sub === 'image-timeout' && rest[0]) {
        const sec = Number(rest[0])
        if (!Number.isFinite(sec) || sec < 10 || sec > 1800) {
          emitOutput(ctx, 'Usage: /agy image-timeout <10-1800 seconds>', 'error')
          return
        }
        services.setOverride('imageTimeoutMs', Math.floor(sec * 1000))
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Image generation timeout set to ${Math.floor(sec)}s`)
        return
      }
      if (sub === 'image-retries' && rest[0]) {
        const n = Number(rest[0])
        if (!Number.isFinite(n) || n < 0 || n > 5) {
          emitOutput(ctx, 'Usage: /agy image-retries <0-5>', 'error')
          return
        }
        services.setOverride('imageRetries', Math.floor(n))
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Image generation retries set to ${Math.floor(n)}`)
        return
      }
      if (sub === 'image-dir') {
        const raw = rest.join(' ').trim()
        const nextDir = !raw || raw === 'clear' || raw === 'default' ? '' : raw
        services.setOverride('imageOutputDir', nextDir)
        publishAgyUi(ctx, services)
        emitOutput(ctx, nextDir ? `Image output directory set to ${nextDir}` : 'Image output directory reset to default')
        return
      }
      if (sub === 'image-tool' && rest[0]) {
        const on = rest[0].toLowerCase() === 'on' || rest[0].toLowerCase() === 'true'
        services.setOverride('imageTool', on)
        if (on) ensureImageToolRegistered()
        publishAgyUi(ctx, services)
        emitOutput(ctx, `agy_image tool ${on ? 'enabled' : 'disabled'}`)
        return
      }
      if (sub === 'transport') {
        const rawMode = (rest[0] || '').toLowerCase()
        if (!rawMode || rawMode === 'status') {
          const st = services.acpPool.status()
          emitOutput(ctx, `Transport: ${services.getConfig().transport} (ACP activeProcesses=${st.activeProcesses}, sessions=${st.sessions})`)
          return
        }
        if (rawMode !== 'cli' && rawMode !== 'acp') {
          emitOutput(ctx, 'Usage: /agy transport <cli|acp|status>', 'error')
          return
        }
        services.setOverride('transport', rawMode)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Transport mode set to ${rawMode} — effective next turn`)
        return
      }
      if (sub === 'sandbox' && rest[0]) {
        const on = rest[0].toLowerCase() === 'on' || rest[0].toLowerCase() === 'true'
        services.setOverride('sandbox', on)
        publishAgyUi(ctx, services)
        emitOutput(ctx, `Terminal sandbox ${on ? 'enabled' : 'disabled'} — effective next turn`)
        return
      }
      if (sub === 'agent') {
        const rawAgent = rest.join(' ').trim()
        const nextAgent = !rawAgent || rawAgent === 'off' || rawAgent === 'clear' || rawAgent === 'default' ? '' : rawAgent
        services.setOverride('agent', nextAgent)
        publishAgyUi(ctx, services)
        emitOutput(ctx, nextAgent ? `Custom agent set to ${nextAgent} — effective next turn` : 'Custom agent cleared (using default)')
        return
      }
      if (sub === 'settings') {
        const rawVal = rest.join(' ').trim()
        if (!rawVal || rawVal === 'show') {
          const cur = services.getConfig().agySettings.trim()
          emitOutput(ctx, cur ? `Current --settings override: ${cur}` : 'Current --settings override: (none)')
          return
        }
        if (rawVal === 'off' || rawVal === 'clear') {
          services.setOverride('agySettings', '')
          publishAgyUi(ctx, services)
          emitOutput(ctx, 'Cleared --settings override')
          return
        }
        if (rawVal.startsWith('{')) {
          try {
            const parsed = JSON.parse(rawVal)
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              emitOutput(ctx, 'Inline --settings JSON must be a plain object', 'error')
              return
            }
          } catch (err) {
            emitOutput(ctx, `Invalid --settings JSON: ${err instanceof Error ? err.message : String(err)}`, 'error')
            return
          }
        }
        services.setOverride('agySettings', rawVal)
        publishAgyUi(ctx, services)
        emitOutput(ctx, 'Updated --settings override — effective next turn')
        return
      }
      if (sub === 'selected-models') {
        const raw = rest.join(' ').trim()
        const list =
          !raw || raw === 'clear' || raw === 'none'
            ? []
            : raw
                .split(',')
                .map((s: string) => s.trim())
                .filter(Boolean)
        services.setOverride('selectedModels', list)
        registerAgyProvider()
        publishAgyUi(ctx, services)
        emitOutput(ctx, list.length > 0 ? `Selected models allow-list: ${list.join(', ')}` : 'Cleared selected models allow-list')
        return
      }
      if (sub === 'sync-ecosystem' || sub === 'sync') {
        const arg0 = (rest[0] || '').toLowerCase()
        if (arg0 === 'on' || arg0 === 'off' || arg0 === 'true' || arg0 === 'false') {
          const on = arg0 === 'on' || arg0 === 'true'
          services.setOverride('syncAccountCustomizations', on)
          publishAgyUi(ctx, services)
          emitOutput(ctx, `Account ecosystem auto-sync ${on ? 'enabled' : 'disabled'}`)
          return
        }
        try {
          const result = services.ecosystem.syncAll({ force: true })
          publishAgyUi(ctx, services)
          emitOutput(
            ctx,
            `Ecosystem synced (${result.syncedAccounts.length} accounts): +${result.copiedFiles}/-${result.removedFiles} files`,
          )
        } catch (err) {
          emitOutput(ctx, `Ecosystem sync failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
        }
        return
      }
      showStatus(ctx)
    },
  })

  function findAccount(query: string): ManagedAccount | undefined {
    const accounts = services.pool.getAccounts()
    const num = Number(query)
    if (Number.isInteger(num) && num >= 1 && num <= accounts.length) {
      return accounts[num - 1]
    }
    const q = query.toLowerCase()
    return accounts.find((a) => a.id.toLowerCase() === q || a.email?.toLowerCase() === q || a.alias.toLowerCase() === q)
  }

  async function runRefresh(ctx: ExtensionCommandContext): Promise<void> {
    emitOutput(ctx, 'Refreshing Antigravity quotas…')
    await services.quota.refreshAllQuotas(true).catch(() => undefined)
    lastQuotaRefreshAt = Date.now()
    await services.catalog.refreshIfNeeded().catch(() => undefined)
    publishAgyUi(ctx, services)
    emitOutput(ctx, 'Antigravity quotas refreshed.')
  }

  let authWatchTimer: ReturnType<typeof setInterval> | null = null

  function watchPoolAuthCompletion(): void {
    if (authWatchTimer) {
      clearInterval(authWatchTimer)
      authWatchTimer = null
    }
    let checks = 0
    authWatchTimer = setInterval(() => {
      checks += 1
      const st = services.poolAuth.status()
      if (st.phase === 'done') {
        if (authWatchTimer) {
          clearInterval(authWatchTimer)
          authWatchTimer = null
        }
        registerAgyProvider()
        publishAgyUi(lastUiCtx, services)
        if (lastUiCtx) {
          if (st.code === 'account_duplicate_updated') {
            emitOutput(
              lastUiCtx,
              `Account${st.alias ? ` ${st.alias}` : ''} already exists in the pool — updated its credentials instead of adding a duplicate.`,
              'warning',
            )
          } else {
            emitOutput(lastUiCtx, `Google OAuth completed${st.alias ? ` for ${st.alias}` : ''}.`)
          }
        }
        const activeId = services.pool.getActiveAccountId('google')
        void Promise.allSettled([
          activeId
            ? services.catalog.forceRefreshAndNotify(activeId).catch((err) => {
                warnThrottled('oauth-catalog', 'catalog refresh after OAuth failed', err)
              })
            : Promise.resolve(),
          services.quota.refreshAllQuotas(true).catch((err) => {
            warnThrottled('oauth-quota', 'quota refresh after OAuth failed', err)
          }),
        ]).finally(() => {
          lastQuotaRefreshAt = Date.now()
          registerAgyProvider()
          publishAgyUi(lastUiCtx, services)
        })
      } else if (st.phase === 'failed' || st.phase === 'idle' || checks >= 180) {
        if (authWatchTimer) {
          clearInterval(authWatchTimer)
          authWatchTimer = null
        }
        publishAgyUi(lastUiCtx, services)
        if (st.phase === 'failed' && lastUiCtx) {
          emitOutput(lastUiCtx, `Google OAuth failed (${st.code || 'unknown'}).`, 'error')
        }
      }
    }, 1000)
    authWatchTimer.unref?.()
  }

  async function runAddAccount(ctx: ExtensionCommandContext): Promise<void> {
    const res = await services.poolAuth.begin()
    if (res.ok) {
      emitOutput(ctx, res.url ? `Opened Google OAuth in browser (${res.url}). Complete sign-in to add account.` : 'Google OAuth started.')
      watchPoolAuthCompletion()
    } else {
      emitOutput(ctx, `Failed to start OAuth: ${res.code || 'unknown'}`, 'error')
    }
    publishAgyUi(ctx, services)
  }

  async function runPrimaryAuth(ctx: ExtensionCommandContext): Promise<void> {
    const res = await services.poolAuth.beginPrimary()
    if (res.ok) {
      emitOutput(ctx, 'Opened Google OAuth for primary account in browser.')
      watchPoolAuthCompletion()
    } else {
      emitOutput(ctx, `Failed to start primary OAuth: ${res.code || 'unknown'}`, 'error')
    }
    publishAgyUi(ctx, services)
  }

  function showDetails(ctx: ExtensionCommandContext, query?: string): void {
    const state = buildWidgetState(services)
    publishAgyUi(ctx, services)
    const target = query ? findAccount(query) : undefined
    const acc = target
      ? state.accounts.find((a) => a.id === target.id)
      : state.accounts.find((a) => a.active) ?? state.accounts[0]
    if (!acc) {
      emitOutput(ctx, query ? `Account not found: ${query}` : 'No accounts in pool.', 'warning')
      return
    }
    const header = `${acc.email || acc.alias} [${acc.tier}] | Priority: ${acc.priority} | Proxy: ${acc.proxyUrl || 'system/direct'}`
    const modelLines = acc.models.length > 0
      ? acc.models.map((m) => `  - ${m.name}: ${m.percentage}%${m.resetTime ? ` (reset ${m.resetTime})` : ''}`)
      : ['  (no sub-model quota data yet — run /agy refresh)']
    emitOutput(ctx, `${header}\nOfficial Sub-models & Quotas (${acc.models.length}):\n${modelLines.join('\n')}`)
  }

  function showStatus(ctx: ExtensionCommandContext): void {
    const state = buildWidgetState(services)
    publishAgyUi(ctx, services)
    if (state.accounts.length === 0) {
      emitOutput(ctx, `AGY v${state.version ?? 'unknown'} | No accounts in pool. Run /agy add to sign in.`, 'warning')
      return
    }
    const lines = state.accounts.map((a) => {
      const mark = a.active ? '*' : ' '
      const q5 = a.fiveHourPct !== undefined ? `5h:${a.fiveHourPct}%${a.fiveHourReset ? `(${a.fiveHourReset})` : ''}` : '5h:?'
      const q7 = a.weeklyPct !== undefined ? `7d:${a.weeklyPct}%${a.weeklyReset ? `(${a.weeklyReset})` : ''}` : '7d:?'
      const qa = a.argonPct !== undefined ? ` argon:${a.argonPct}%${a.argonReset ? `(${a.argonReset})` : ''}` : ''
      const flags = [
        a.authRequired ? 'REAUTH' : '',
        a.cooldownUntil ? 'COOLDOWN' : '',
        a.proxyUrl ? `proxy=${a.proxyUrl}` : '',
      ].filter(Boolean).join(' ')
      return `${mark} ${a.priority}. ${a.email || a.alias} [${a.tier}] (${q5}, ${q7}${qa})${flags ? ` [${flags}]` : ''}`
    })
    emitOutput(ctx, `AGY v${state.version ?? 'unknown'}${state.dormantReason ? ` (DORMANT: ${state.dormantReason})` : ''}\n${lines.join('\n')}`)
  }
}
