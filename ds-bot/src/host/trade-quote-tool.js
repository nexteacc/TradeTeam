import { defineTool } from '@deepseek-ai/dsh-tools'
import { isTradeTeamEdition } from '../shared/edition.js'
import { output } from './tools.js'

const round2 = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100
const round4 = value => Math.round((Number(value) + Number.EPSILON) * 10000) / 10000

function finiteNumber(value, name, { min = -Infinity, max = Infinity, exclusiveMin = false, exclusiveMax = false, fallback } = {}) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback
    throw new Error(`参数 ${name} 不能为空`)
  }
  const num = Number(value)
  if (!Number.isFinite(num)) throw new Error(`参数 ${name} 必须是有效数字`)
  if (exclusiveMin ? num <= min : num < min) throw new Error(`参数 ${name} 超出下限（要求 ${exclusiveMin ? '>' : '>='} ${min}）`)
  if (exclusiveMax ? num >= max : num > max) throw new Error(`参数 ${name} 超出上限（要求 ${exclusiveMax ? '<' : '<='} ${max}）`)
  return num
}

function parseOtherCosts(raw) {
  if (raw === undefined || raw === null || raw === '') return { items: [], total: 0 }
  if (typeof raw === 'number' || typeof raw === 'string') {
    const amount = finiteNumber(raw, 'other_costs', { min: 0 })
    return { items: amount > 0 ? [{ name: '其他费用', amount: round2(amount) }] : [], total: round2(amount) }
  }
  if (!Array.isArray(raw)) throw new Error('参数 other_costs 必须是数字或费用明细数组')
  const items = []
  let total = 0
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i]
    if (typeof entry === 'number' || typeof entry === 'string') {
      const amount = finiteNumber(entry, `other_costs[${i}]`, { min: 0 })
      const rounded = round2(amount)
      items.push({ name: `其他费用 ${i + 1}`, amount: rounded })
      total = round2(total + rounded)
    } else if (entry && typeof entry === 'object') {
      const amount = finiteNumber(entry.amount, `other_costs[${i}].amount`, { min: 0 })
      const rounded = round2(amount)
      const label = String(entry.name ?? `其他费用 ${i + 1}`).trim() || `其他费用 ${i + 1}`
      items.push({ name: label, amount: rounded })
      total = round2(total + rounded)
    } else {
      throw new Error(`参数 other_costs[${i}] 格式无效`)
    }
  }
  return { items, total }
}

export function computeTradeQuote(args = {}) {
  const quantity = finiteNumber(args.quantity, 'quantity', { min: 0, exclusiveMin: true })
  const unitCost = finiteNumber(args.unit_cost, 'unit_cost', { min: 0 })
  const shippingCost = round2(finiteNumber(args.shipping_cost, 'shipping_cost', { min: 0, fallback: 0 }))
  const other = parseOtherCosts(args.other_costs)
  const pricingMode = String(args.pricing_mode ?? 'margin').trim().toLowerCase()
  if (pricingMode !== 'margin' && pricingMode !== 'markup') {
    throw new Error('参数 pricing_mode 仅支持 margin（销售毛利率）或 markup（成本加成率）')
  }
  const marginRate = pricingMode === 'margin'
    ? finiteNumber(args.margin_rate, 'margin_rate', { min: 0, max: 1, exclusiveMax: true, fallback: 0.2 })
    : finiteNumber(args.margin_rate, 'margin_rate', { min: 0, fallback: 0.2 })
  const depositRate = finiteNumber(args.deposit_rate, 'deposit_rate', { min: 0, max: 1, fallback: 0.3 })
  const minMarginRedline = finiteNumber(args.min_margin_redline, 'min_margin_redline', { min: 0, max: 1, exclusiveMax: true, fallback: 0.15 })
  const currency = String(args.currency ?? 'CNY').trim().toUpperCase() || 'CNY'

  const goodsCost = round2(quantity * unitCost)
  const totalCost = round2(goodsCost + shippingCost + other.total)
  const quoteTotal = pricingMode === 'margin'
    ? round2(totalCost / (1 - marginRate))
    : round2(totalCost * (1 + marginRate))
  const unitQuote = round2(quoteTotal / quantity)
  const grossProfit = round2(quoteTotal - totalCost)
  const actualMarginRate = quoteTotal > 0 ? round4(grossProfit / quoteTotal) : 0
  const depositAmount = round2(quoteTotal * depositRate)
  const balanceAmount = round2(quoteTotal - depositAmount)
  const redlineOk = actualMarginRate + 1e-9 >= minMarginRedline

  let expectedCheck = null
  if (args.expected_quote_total !== undefined && args.expected_quote_total !== null && args.expected_quote_total !== '') {
    const expected = round2(finiteNumber(args.expected_quote_total, 'expected_quote_total', { min: 0 }))
    const diff = round2(expected - quoteTotal)
    expectedCheck = {
      expected_quote_total: expected,
      discrepancy: diff,
      matches: Math.abs(diff) < 0.01,
    }
  }

  return {
    currency,
    pricing_mode: pricingMode,
    quantity,
    unit_cost: round2(unitCost),
    goods_cost: goodsCost,
    shipping_cost: shippingCost,
    other_costs: other.items,
    other_costs_total: other.total,
    total_cost: totalCost,
    target_rate: marginRate,
    quote_total: quoteTotal,
    unit_quote: unitQuote,
    gross_profit: grossProfit,
    actual_margin_rate: actualMarginRate,
    deposit_rate: depositRate,
    deposit_amount: depositAmount,
    balance_amount: balanceAmount,
    checks: {
      formula_verified: true,
      min_margin_redline: minMarginRedline,
      redline_ok: redlineOk,
      deposit_balance_sum_ok: Math.abs(round2(depositAmount + balanceAmount) - quoteTotal) < 0.01,
      ...(expectedCheck ? { expected_check: expectedCheck } : {}),
    },
  }
}

export function install(rt) {
  if (!isTradeTeamEdition(rt.config)) return
  rt.teamTools.push(defineTool({
    name: 'calculate_trade_quote',
    description: '确定性外贸成本、毛利与定金余款核算校验工具。在生成或复核任何报价单、单价、运费、毛利率、定金和余款前必须调用本工具，避免大模型口算误差，并自动校验毛利红线与已有报价单差异。',
    parameters: {
      quantity: { type: 'number', required: true, description: '采购/报价数量（正数）' },
      unit_cost: { type: 'number', required: true, description: '工厂单价' },
      shipping_cost: { type: 'number', description: '运费总额（默认 0）' },
      other_costs: { type: 'array', description: '其他费用明细列表，如 [{"name":"报关费","amount":500}]', items: { type: 'object', additionalProperties: false, properties: { name: { type: 'string' }, amount: { type: 'number', required: true } } } },
      margin_rate: { type: 'number', description: '目标毛利率或加成率（小数，如 0.20 表示 20%，默认 0.20）' },
      pricing_mode: { type: 'string', enum: ['margin', 'markup'], description: 'margin=按销售毛利率 total_cost/(1-r)（默认）；markup=按成本加成 total_cost*(1+r)' },
      deposit_rate: { type: 'number', description: '客户定金比例（0~1，如 0.30 表示 30%，默认 0.30）' },
      min_margin_redline: { type: 'number', description: '公司最低毛利红线（0~1，默认 0.15）' },
      currency: { type: 'string', description: '币种代码（默认 CNY）' },
      expected_quote_total: { type: 'number', description: '可选：待核对报价单中的报价总额，用于自动校验是否存在算术偏差' },
    },
    output,
    isConcurrencySafe: () => true,
    async execute(args) {
      const result = computeTradeQuote(args)
      const redlineText = result.checks.redline_ok
        ? `通过（实测毛利率 ${(result.actual_margin_rate * 100).toFixed(2)}% >= 红线 ${(result.checks.min_margin_redline * 100).toFixed(2)}%）`
        : `触发红线警告（实测毛利率 ${(result.actual_margin_rate * 100).toFixed(2)}% < 红线 ${(result.checks.min_margin_redline * 100).toFixed(2)}%）`
      const lines = [
        `确定性核算结果（${result.currency} · ${result.pricing_mode === 'margin' ? '销售毛利率口径' : '成本加成口径'}）：`,
        `- 货款：${result.quantity} × ${result.unit_cost.toFixed(2)} = ${result.goods_cost.toFixed(2)}`,
        `- 运费：${result.shipping_cost.toFixed(2)}`,
        ...(result.other_costs_total > 0 ? [`- 其他费用：${result.other_costs_total.toFixed(2)}`] : []),
        `- 总成本：${result.total_cost.toFixed(2)}`,
        `- 报价总额：${result.quote_total.toFixed(2)}（含单价 ${result.unit_quote.toFixed(2)}）`,
        `- 毛利额：${result.gross_profit.toFixed(2)}（实际毛利率 ${(result.actual_margin_rate * 100).toFixed(2)}%）`,
        `- 定金（${(result.deposit_rate * 100).toFixed(0)}%）：${result.deposit_amount.toFixed(2)}；余款：${result.balance_amount.toFixed(2)}`,
        `- 红线校验：${redlineText}`,
      ]
      if (result.checks.expected_check) {
        const ec = result.checks.expected_check
        lines.push(ec.matches
          ? `- 报价单比对：一致（待核对 ${ec.expected_quote_total.toFixed(2)} = 公式核算 ${result.quote_total.toFixed(2)}）`
          : `- 报价单比对：存在偏差 ${ec.discrepancy > 0 ? '+' : ''}${ec.discrepancy.toFixed(2)}（待核对 ${ec.expected_quote_total.toFixed(2)} ≠ 公式核算 ${result.quote_total.toFixed(2)}）`)
      }
      lines.push('', '```json', JSON.stringify(result, null, 2), '```')
      return lines.join('\n')
    },
  }))
}
