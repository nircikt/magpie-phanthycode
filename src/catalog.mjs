import { EFFORT_LEVELS, GLM_EFFORT_LEVELS, GPT_EFFORT_LEVELS, MAX_EFFORT_LEVELS } from "./context.mjs"
import { MULT_BASE, defaultEntry, isUsable, priceOf } from "./models.mjs"

export const CATALOG_PATH = "/api/phanthy_code/models"

export const CATALOG_SCHEMA_VERSION = 1

export const CONTEXT_KEYS = ["context_window", "context_window_tokens", "contextWindow"]

export const CONTEXT_MIN = 16_000
export const CONTEXT_MAX = 10_000_000

export class CatalogShapeError extends Error {
  constructor(message, { body } = {}) {
    super(message)
    this.name = "CatalogShapeError"
    this.code = "catalog_shape_invalid"
    this.body = body
  }
}

function trimmed(value) {
  return typeof value === "string" ? value.trim() : ""
}

export function contextWindowOf(raw) {
  for (const key of CONTEXT_KEYS) {
    const n = Number(raw?.[key])
    if (!Number.isInteger(n)) continue
    if (n < CONTEXT_MIN || n > CONTEXT_MAX) continue
    return n
  }
  return undefined
}

function flagOf(value) {
  return value === true
}

function normalizedEfforts(raw) {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== "string") continue
    const value = item.trim()
    if (!value || value === "default") continue
    seen.add(value)
  }
  return [...seen]
}

export function reasoningEffortsOf(capabilities = {}) {
  const explicit = normalizedEfforts(capabilities?.reasoningEfforts)
  if (explicit !== undefined) return explicit
  if (capabilities?.gptReasoningEffort === true) return [...GPT_EFFORT_LEVELS]
  if (capabilities?.glmReasoningEffort === true) return [...GLM_EFFORT_LEVELS]
  if (capabilities?.maxEffort === true) return [...MAX_EFFORT_LEVELS]
  if (capabilities?.effort === true) return [...EFFORT_LEVELS]
  return []
}

export function rateOf(model) {
  const input = Number(model?.pricing?.inputCreditsPerMillion)
  if (!Number.isFinite(input) || input < 0) return undefined
  return Math.round((input / MULT_BASE) * 100) / 100
}

export function creditsOf(value) {
  if (typeof value !== "number" && typeof value !== "string") return undefined
  const { known } = priceOf({ inputPoints: value })
  if (!known) return undefined
  const credits = Number(value)
  return credits >= 0 ? credits : undefined
}

export function parseCatalog(body) {
  if (!body || typeof body !== "object") {
    throw new CatalogShapeError("模型目录不是对象", { body })
  }
  const schemaVersion = Number(body.schema_version)
  if (schemaVersion !== CATALOG_SCHEMA_VERSION) {
    throw new CatalogShapeError(
      `模型目录的 schema_version 是 ${body.schema_version ?? "缺失"}，` +
        `这个插件只认 ${CATALOG_SCHEMA_VERSION} —— 字段含义变了就不能猜`,
      { body },
    )
  }
  if (!Array.isArray(body.models)) {
    throw new CatalogShapeError("模型目录的 models 不是数组", { body })
  }

  const models = []
  for (const raw of body.models) {
    const id = trimmed(raw?.id)
    if (!id) continue
    const capabilities = raw?.capabilities && typeof raw.capabilities === "object" ? raw.capabilities : {}
    const inputCredits = creditsOf(raw?.pricing?.input_credits_per_million_tokens)
    const outputCredits = creditsOf(raw?.pricing?.output_credits_per_million_tokens)
    const reasoningEfforts = normalizedEfforts(capabilities.reasoning_efforts)
    models.push({
      id,
      alias: trimmed(raw?.alias),
      name: trimmed(raw?.label) || trimmed(raw?.alias) || id,
      description: trimmed(raw?.description),
      context: contextWindowOf(raw),
      tier: trimmed(raw?.tier),
      recommended: raw?.recommended === true,
      pricing: {
        ...(inputCredits === undefined ? {} : { inputCreditsPerMillion: inputCredits }),
        ...(outputCredits === undefined ? {} : { outputCreditsPerMillion: outputCredits }),
      },
      capabilities: {
        effort: flagOf(capabilities.effort),
        maxEffort: flagOf(capabilities.max_effort),
        gptReasoningEffort: flagOf(capabilities.gpt_reasoning_effort),
        glmReasoningEffort: flagOf(capabilities.glm_reasoning_effort),
        ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
      },
    })
  }

  return { schemaVersion, defaultModel: trimmed(body.default_model), models }
}

export function catalogEntries(catalog, { entry = defaultEntry, usable = isUsable } = {}) {
  const models = {}
  let withoutContext = 0
  let filteredOut = 0
  let missingPrice = 0

  for (const model of catalog?.models ?? []) {
    if (!usable(model)) {
      filteredOut++
      continue
    }
    const inputCredits = creditsOf(model?.pricing?.inputCreditsPerMillion)
    if (inputCredits === undefined) {
      missingPrice++
      continue
    }
    const options = {}
    if (model.context !== undefined) options.context = model.context
    const { variants: _ignoredVariants, ...built } = entry(model.id, model.name, false, options)
    const rate = rateOf({ pricing: { inputCreditsPerMillion: inputCredits } })
    const efforts = reasoningEffortsOf(model.capabilities)
    const reasoning = efforts.some((level) => level !== "none")
    models[model.id] = {
      ...built,
      capabilities: { ...built.capabilities, reasoning },
      ...(reasoning ? { variants: Object.fromEntries(efforts.map((level) => [level, {}])) } : {}),
      description: model.description || undefined,
      ...(rate === undefined ? {} : { rate }),
      ...(inputCredits === 0 ? { free: true } : {}),
    }
    if (model.context === undefined) withoutContext++
  }

  return { models, withoutContext, filteredOut, missingPrice }
}
