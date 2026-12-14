/** Model-owned capacity and standalone, heuristic request metering for organize. */

const positiveTokens = (value) => Number.isSafeInteger(value) && value > 0
class OrganizeBudgetError extends Error {
  constructor(code, reason, message) {
    super(message)
    Object.assign(this, { status: 409, code, reason })
  }
}

export const isBudgetError = (error) => error instanceof OrganizeBudgetError
export const budgetUnavailable = () => new OrganizeBudgetError(
  'organize-unavailable', 'model-budget-unavailable', 'the host did not provide a usable organize model budget',
)
export const budgetExceeded = () => new OrganizeBudgetError(
  'organize-too-large', 'model-budget-exceeded', 'the organize request does not fit the selected model budget',
)

export const createOrganizeBudget = ({ getService } = {}) => {
  const estimateInput = ({ system, user }) => {
    const price = (meter, role, text) => meter.estimateMessage({
      role,
      content: text === '' && role === 'system' ? [] : [{ type: 'text', text }],
    })
    try {
      // The native standalone estimator includes role framing. This is not
      // a provider tokenizer; session-based pressure/compaction is not used.
      const meter = getService('tokenMeter')
      const systemTokens = price(meter, 'system', system)
      const userTokens = price(meter, 'user', user)
      const total = systemTokens + userTokens
      if ((positiveTokens(systemTokens) || (system === '' && systemTokens === 0))
        && positiveTokens(userTokens) && positiveTokens(total)) return total
    } catch {
      // Do not surface runtime or prompt details from an untrusted service.
    }
    throw budgetUnavailable()
  }

  const limitsOf = ({ modelInfo, requestedMaxOutputTokens }) => {
    const contextWindow = modelInfo?.context?.contextWindow
    // Optional hard bounds belong to the plugin's normalized budget input,
    // not to native ModelInfo. The native seam explicitly projects its known
    // fields; future public bounds must be wired there, not inferred here.
    const { inputLimit = null, outputLimit = null } = modelInfo ?? {}
    const outputBasis = outputLimit ?? modelInfo?.defaultMaxTokens
    if (!positiveTokens(contextWindow) || !positiveTokens(outputBasis) || !positiveTokens(requestedMaxOutputTokens)
      || (inputLimit !== null && !positiveTokens(inputLimit))) throw budgetUnavailable()
    const maxTokens = Math.min(requestedMaxOutputTokens, outputBasis)
    // Plugin-local headroom for a heuristic estimate, not native compaction.
    const margin = Math.min(1024, Math.ceil(contextWindow / 10))
    const inputBudget = Math.min(inputLimit ?? contextWindow, contextWindow - margin - maxTokens)
    if (inputBudget <= 0) throw budgetExceeded()
    return { contextWindow, inputLimit, outputLimit, maxTokens, inputBudget }
  }

  const assertFits = ({ limits, system, user }) => {
    const inputTokens = estimateInput({ system, user })
    if (inputTokens > limits.inputBudget) throw budgetExceeded()
    return { inputTokens, maxTokens: limits.maxTokens }
  }

  return { estimateInput, limitsOf, assertFits }
}
