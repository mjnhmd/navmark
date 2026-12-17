/**
 * Vendor-neutral OpenAI-compatible provider presets for NavMark Brain AI (`src/shared/aiPresets.ts`).
 *
 * Shared across CLI (`navmark ai`), Backend (`/api/system/ai/*`), and Web UI (`SystemPage.tsx`).
 */

import type { LocalizedText } from './types.js';

export type AiPresetId =
  | 'disabled'
  | 'ollama'
  | 'deepseek'
  | 'openai'
  | 'openrouter'
  | 'siliconflow'
  | 'dashscope'
  | 'custom';

export interface AiProviderPreset {
  id: AiPresetId;
  mode: 'disabled' | 'openai-compatible';
  label: LocalizedText;
  badge?: LocalizedText;
  description: LocalizedText;
  baseUrl: string;
  recommendedModels: readonly string[];
  requiresKey: boolean;
  envVar?: string;
}

export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  {
    id: 'disabled',
    mode: 'disabled',
    label: { en: 'Off (Pure Local)', 'zh-CN': '关闭（纯本地确定性模式）' },
    badge: { en: 'Zero Key', 'zh-CN': '免密钥' },
    description: {
      en: '3D Atlas, MCP handoff, FTS5 session history, and attested verification run 100% locally.',
      'zh-CN': '三维星图、MCP 接力、FTS5 历史检索与宿主鉴证 100% 纯本地运行，零 Token 消耗。',
    },
    baseUrl: '',
    recommendedModels: [],
    requiresKey: false,
  },
  {
    id: 'ollama',
    mode: 'openai-compatible',
    label: { en: 'Ollama (Local)', 'zh-CN': 'Ollama（本机免费）' },
    badge: { en: 'Free · No Key', 'zh-CN': '免费 · 免 Key' },
    description: {
      en: 'Connects to local Ollama daemon on 127.0.0.1:11434 with zero data leaving your machine.',
      'zh-CN': '直连本机 127.0.0.1:11434 Ollama 模型服务，数据不出本机，无需任何 API Key。',
    },
    baseUrl: 'http://127.0.0.1:11434/v1',
    recommendedModels: [
      'qwen2.5-coder:14b',
      'qwen2.5-coder:7b',
      'deepseek-r1:14b',
      'llama3.3:latest',
    ],
    requiresKey: false,
  },
  {
    id: 'deepseek',
    mode: 'openai-compatible',
    label: { en: 'DeepSeek', 'zh-CN': 'DeepSeek（深度求索）' },
    badge: { en: 'High Value', 'zh-CN': '高性价比' },
    description: {
      en: 'Official DeepSeek OpenAI-compatible API with prompt cache support.',
      'zh-CN': 'DeepSeek 官方兼容接口，支持自动上下文硬盘缓存，工程摘要成本极低。',
    },
    baseUrl: 'https://api.deepseek.com/v1',
    recommendedModels: ['deepseek-chat', 'deepseek-reasoner'],
    requiresKey: true,
    envVar: 'DEEPSEEK_API_KEY',
  },
  {
    id: 'openai',
    mode: 'openai-compatible',
    label: { en: 'OpenAI', 'zh-CN': 'OpenAI' },
    description: {
      en: 'Official OpenAI chat completions endpoint.',
      'zh-CN': 'OpenAI 官方接口，适合快速简报提炼与收件箱分诊。',
    },
    baseUrl: 'https://api.openai.com/v1',
    recommendedModels: ['gpt-4.1-mini', 'gpt-4.1', 'o4-mini'],
    requiresKey: true,
    envVar: 'OPENAI_API_KEY',
  },
  {
    id: 'openrouter',
    mode: 'openai-compatible',
    label: { en: 'OpenRouter', 'zh-CN': 'OpenRouter' },
    description: {
      en: 'Unified gateway for Claude, GPT, Gemini, Qwen, and DeepSeek models.',
      'zh-CN': '统一聚合网关，一把密钥按需切换 Claude、GPT、Qwen 与 DeepSeek。',
    },
    baseUrl: 'https://openrouter.ai/api/v1',
    recommendedModels: [
      'anthropic/claude-sonnet-4',
      'openai/gpt-4.1-mini',
      'deepseek/deepseek-chat-v3-0324',
    ],
    requiresKey: true,
    envVar: 'OPENROUTER_API_KEY',
  },
  {
    id: 'siliconflow',
    mode: 'openai-compatible',
    label: { en: 'SiliconFlow', 'zh-CN': 'SiliconFlow（硅基流动）' },
    description: {
      en: 'Fast hosted open-weights inference for DeepSeek-V3 and Qwen2.5-Coder.',
      'zh-CN': '国内高速开源模型推理平台，支持 DeepSeek-V3 与 Qwen2.5-Coder。',
    },
    baseUrl: 'https://api.siliconflow.cn/v1',
    recommendedModels: [
      'deepseek-ai/DeepSeek-V3',
      'Qwen/Qwen2.5-Coder-32B-Instruct',
      'Qwen/Qwen2.5-72B-Instruct',
    ],
    requiresKey: true,
    envVar: 'SILICONFLOW_API_KEY',
  },
  {
    id: 'dashscope',
    mode: 'openai-compatible',
    label: { en: 'DashScope (Qwen)', 'zh-CN': 'DashScope（阿里百炼）' },
    description: {
      en: 'Alibaba Cloud Bailian / DashScope OpenAI-compatible Qwen endpoint.',
      'zh-CN': '阿里云百炼通义千问 OpenAI 兼容模式接口。',
    },
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    recommendedModels: ['qwen-plus', 'qwen-coder-plus', 'qwen-max'],
    requiresKey: true,
    envVar: 'DASHSCOPE_API_KEY',
  },
  {
    id: 'custom',
    mode: 'openai-compatible',
    label: { en: 'Custom Gateway', 'zh-CN': '自定义网关 / LM Studio' },
    description: {
      en: 'Any self-hosted vLLM, LiteLLM, LM Studio, or enterprise OpenAI-compatible URL.',
      'zh-CN': '任意兼容 OpenAI `/v1/chat/completions` 的自建网关、LiteLLM 或 LM Studio。',
    },
    baseUrl: '',
    recommendedModels: [],
    requiresKey: false,
    envVar: 'NAVMARK_LLM_API_KEY',
  },
] as const;

export function findAiPreset(id: string | undefined | null): AiProviderPreset | undefined {
  if (!id) return undefined;
  const normalized = id.trim().toLowerCase();
  return AI_PROVIDER_PRESETS.find((preset) => preset.id === normalized);
}

export function inferAiPresetId(input: {
  mode?: 'disabled' | 'openai-compatible';
  provider?: string;
  baseUrl?: string;
}): AiPresetId {
  if (!input.mode || input.mode === 'disabled') return 'disabled';
  const explicit = findAiPreset(input.provider);
  if (explicit && explicit.id !== 'disabled') return explicit.id;

  const cleanUrl = (input.baseUrl ?? '').trim().replace(/\/+$/, '').toLowerCase();
  if (!cleanUrl) return 'custom';
  if (cleanUrl.includes('11434')) return 'ollama';
  for (const preset of AI_PROVIDER_PRESETS) {
    if (preset.id === 'disabled' || preset.id === 'custom' || !preset.baseUrl) continue;
    if (preset.baseUrl.replace(/\/+$/, '').toLowerCase() === cleanUrl) {
      return preset.id;
    }
  }
  return 'custom';
}
