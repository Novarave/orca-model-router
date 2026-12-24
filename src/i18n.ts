// Pure bilingual (English / Simplified Chinese) copy catalog for novarave.model-router.
// Zero node:*, storage, or orca imports — shared identically by domain, storage, worker, and panel.

export type UiLocale = 'en' | 'zh'

export const DEFAULT_LOCALE: UiLocale = 'en'

export function pickText(locale: UiLocale, en: string, zh: string): string {
  return locale === 'zh' ? zh : en
}

export interface StageLocalizedMeta {
  title: string
  shortTitle: string
  badge: string
  scope: string
  description: string
}

export interface StrategyLocalizedMeta {
  label: string
  shortLabel: string
  description: string
}

export const STAGE_TEXT: Record<UiLocale, Record<'plan' | 'build' | 'review' | 'ops', StageLocalizedMeta>> = {
  en: {
    plan: {
      title: '1. Plan & Architect',
      shortTitle: 'Plan & Architect',
      badge: 'Scope & Design',
      scope: 'Requirements / L0-L3 Risk / Architecture / First-Pass Vision',
      description:
        'Clarify scope, assign L0-L3 risk tiers, freeze interfaces, and convert screenshots/mockups into structured text checklists once.'
    },
    build: {
      title: '2. Build & Fix',
      shortTitle: 'Build & Fix',
      badge: 'Primary & Split',
      scope: 'Feature Implementation / Bug Fixes / Unit Tests / Review Rework',
      description:
        'Handle coding, unit tests, and rework fixes. Supports parallel splitting across isolated worktrees or primary-with-fallback.'
    },
    review: {
      title: '3. Review & Gate',
      shortTitle: 'Review & Gate',
      badge: 'Cross-Family Blind Review',
      scope: 'Read-Only Diff Audit / Security & Concurrency / Release Gate',
      description:
        'Independently audit diffs using a different model family from the author. Reject only on real-world triggerable P0/P1 defects (downgrade synthetic fuzz to P2/known limitations), brake after 2 non-converging rounds, hard cap <= 10 rounds (stop immediately on pass).'
    },
    ops: {
      title: '4. Ops & Deploy',
      shortTitle: 'Ops & Deploy',
      badge: 'Cost-Efficient Ops',
      scope: 'Deployment / Log Compression / Zero-Token Health Scripts',
      description:
        'Handle deployments, health checks, long-log summarization, and deterministic zero-token scripts without editing core business code.'
    }
  },
  zh: {
    plan: {
      title: '① 需求与架构',
      shortTitle: '需求与架构',
      badge: '定界与识图',
      scope: '需求澄清 / L0-L3 分级 / 架构拍板 / 原型图首识',
      description:
        '澄清需求、划定首版边界、完成任务风险分级与核心架构定案，并对截图/原型图做单次识别转为结构化清单。'
    },
    build: {
      title: '② 开发与修复',
      shortTitle: '开发与修复',
      badge: '主力与分流',
      scope: '功能开发 / Bug 修复 / 单元测试 / 审核返工',
      description:
        '承担编码、单测、看报错截图与返工修复；拆出多模块时可同时派多个模型并行开发，单任务按序兜底。'
    },
    review: {
      title: '③ 审核与终审',
      shortTitle: '审核与终审',
      badge: '跨家族盲审',
      scope: '只读 Diff 盲审 / 安全并发排查 / 发版终审 / 争议仲裁',
      description:
        '强制避开开发同家族模型只读查漏洞与边界，仅真实可触发 P0/P1 打回（对抗性 fuzz 降级为 P2/已知限制禁阻断），连续 2 轮无收敛硬刹车，按需最多 10 轮硬上限（放行即停），高风险支持并行双审。'
    },
    ops: {
      title: '④ 杂活与部署',
      shortTitle: '杂活与部署',
      badge: '省额执行',
      scope: '部署验证 / 长日志压缩 / 0-Token 巡检脚本',
      description:
        '承接高耗额度的部署、健康检查、长日志压缩与批量整理；定时巡检优先写 0-Token 脚本，真告警再唤醒 AI。'
    }
  }
}

export const STRATEGY_TEXT: Record<
  UiLocale,
  Record<'primary_fallback' | 'parallel_split' | 'risk_tiered' | 'parallel_all', StrategyLocalizedMeta>
> = {
  en: {
    primary_fallback: {
      label: 'Primary + Ordered Fallback',
      shortLabel: 'Primary+Fallback',
      description: 'Use #1 by default; automatically fail over to subsequent models on rate limit or error.'
    },
    parallel_split: {
      label: 'Parallel Split + Single Fallback',
      shortLabel: 'Parallel Split',
      description:
        'Fan out independent subtasks across pool models in separate worktrees; single tasks use #1 with fallback (never edit the same file concurrently).'
    },
    risk_tiered: {
      label: 'Risk-Tiered (L1/L2 Single, L3 Dual)',
      shortLabel: 'Risk-Tiered',
      description:
        'Use #1 cross-family model for L1/L2 changes to save quota; fan out all cross-family reviewers in parallel for L3 core/security/release changes.'
    },
    parallel_all: {
      label: 'Always Parallel Cross-Family Dual Review',
      shortLabel: 'Always Dual',
      description:
        'Dispatch all cross-family reviewers in parallel for every code change, merge and deduplicate findings, and trigger one clean rework pass.'
    }
  },
  zh: {
    primary_fallback: {
      label: '主用 + 按序兜底',
      shortLabel: '主用+兜底',
      description: '默认只派 #1 模型；遇限流或失败时按顺位依次切换后续模型。'
    },
    parallel_split: {
      label: '多任务并行分流 + 单任务兜底',
      shortLabel: '并行分流',
      description:
        '多模块并行时横向分摊给池内多个模型同时开工；单任务仅用 #1，限流再切换（绝不重复写同文件）。'
    },
    risk_tiered: {
      label: '按风险分级（常规单审 / L3 双审）',
      shortLabel: '按风险分级',
      description:
        'L1/L2 小中改动只派 #1 跨家族单审省额度；L3 核心/安全/发版或争议时全员跨家族并行双审。'
    },
    parallel_all: {
      label: '每次全部跨家族并行双审',
      shortLabel: '全员双审',
      description:
        '每次代码改动均同时派发池内全部跨家族审核模型，合并去重后一次返工，追求极致质量。'
    }
  }
}

export const EFFORT_LABELS: Record<
  UiLocale,
  Record<
    'default' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent',
    string
  >
> = {
  en: {
    default: 'Default',
    none: 'Off',
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'X-High',
    max: 'Max',
    ultra: 'Ultra',
    persistent: 'Persistent'
  },
  zh: {
    default: '默认',
    none: '关闭',
    minimal: '极低',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最大',
    ultra: '超高',
    persistent: '持久'
  }
}

export const FAMILY_LABELS: Record<
  UiLocale,
  Record<
    | 'gemini'
    | 'claude'
    | 'openai'
    | 'deepseek'
    | 'kimi'
    | 'glm'
    | 'qwen'
    | 'minimax'
    | 'llama'
    | 'mistral'
    | 'grok'
    | 'custom',
    string
  >
> = {
  en: {
    gemini: 'Gemini',
    claude: 'Claude',
    openai: 'OpenAI / Codex',
    deepseek: 'DeepSeek',
    kimi: 'Kimi',
    glm: 'GLM',
    qwen: 'Qwen',
    minimax: 'MiniMax',
    llama: 'Llama',
    mistral: 'Mistral',
    grok: 'Grok',
    custom: 'Custom'
  },
  zh: {
    gemini: 'Gemini',
    claude: 'Claude',
    openai: 'OpenAI / Codex',
    deepseek: 'DeepSeek',
    kimi: 'Kimi',
    glm: 'GLM',
    qwen: 'Qwen',
    minimax: 'MiniMax',
    llama: 'Llama',
    mistral: 'Mistral',
    grok: 'Grok',
    custom: '自定义'
  }
}
