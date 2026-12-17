/**
 * `navmark ai [status|presets|set|test|off]`: 1-command Brain AI configuration,
 * `0600` managed API key vault, provider presets, and live connectivity diagnostics.
 */

import { readFileSync } from 'node:fs';

import {
  discoverAiModels,
  inspectAiKeyMetadata,
  probeLocalAiEndpoints,
  testAiDraftConnection,
  validateAiBaseUrl,
} from '../../domain/aiProvider.js';
import { ValidationError } from '../../domain/errors.js';
import {
  clearManagedAiKey,
  defaultInstallationConfig,
  expandTilde,
  readInstallation,
  writeInstallation,
  writeManagedAiKey,
  type InstallationAi,
} from '../../domain/installation.js';
import {
  AI_PROVIDER_PRESETS,
  findAiPreset,
  inferAiPresetId,
} from '../../shared/aiPresets.js';
import { resolveLocalizedText } from '../../shared/i18n/index.js';
import { getStringFlag, hasFlag, type ParsedArgs } from '../args.js';
import { emitOutput, formatTable, type CliIo } from '../output.js';

export interface AiCommandOptions {
  stdinText?: string;
}

function readSecretFromStdin(overrideText?: string): string {
  if (typeof overrideText === 'string') {
    return overrideText.trim();
  }
  return readFileSync(0, 'utf8').trim();
}

export async function runAiCommand(
  parsed: ParsedArgs,
  io: CliIo,
  opts: AiCommandOptions = {},
): Promise<number> {
  const jsonMode = hasFlag(parsed, 'json');
  const sub = (parsed.positionals[0] ?? 'status').toLowerCase();
  const inst = readInstallation();
  const currentConfig = inst.config ?? defaultInstallationConfig();
  const locale = currentConfig.locale ?? 'en';

  if (sub === 'status') {
    const ai = currentConfig.ai;
    const presetId = inferAiPresetId(ai);
    const keyMeta = inspectAiKeyMetadata(ai);
    const probeLocal = hasFlag(parsed, 'probe-local')
      ? await probeLocalAiEndpoints({ timeoutMs: 800 })
      : undefined;

    const payload = {
      mode: ai.mode,
      provider: presetId,
      baseUrl: ai.baseUrl ?? null,
      model: ai.model ?? null,
      tokenFile: ai.tokenFile ?? null,
      key: keyMeta,
      ...(probeLocal ? { localProbe: probeLocal } : {}),
    };

    emitOutput(io, jsonMode, payload, () => {
      const keyDesc = keyMeta.hasKey
        ? keyMeta.source === 'env'
          ? `env (${keyMeta.envVarName}: ${keyMeta.maskedPreview ?? '••••'})`
          : `${keyMeta.source} (${keyMeta.maskedPreview ?? '••••'})`
        : 'none';
      return [
        `Brain AI Mode : ${ai.mode === 'disabled' ? 'disabled (Pure-Local Zero-LLM)' : 'openai-compatible'}`,
        `  Provider    : ${presetId}`,
        `  Base URL    : ${ai.baseUrl ?? '(not set)'}`,
        `  Model       : ${ai.model ?? '(not set)'}`,
        `  Credential  : ${keyDesc}`,
        ...(probeLocal
          ? [
              `  Local Probe : Ollama=${probeLocal.localOllamaDetected ? 'detected' : 'offline'} · LMStudio=${probeLocal.lmStudioDetected ? 'detected' : 'offline'}`,
            ]
          : []),
      ].join('\n');
    });
    return 0;
  }

  if (sub === 'presets' || sub === 'list') {
    const rows = AI_PROVIDER_PRESETS.map((p) => ({
      id: p.id,
      mode: p.mode,
      label: resolveLocalizedText(p.label, locale),
      baseUrl: p.baseUrl || '(custom)',
      recommendedModels: [...p.recommendedModels],
      requiresKey: p.requiresKey,
      envVar: p.envVar ?? null,
    }));
    emitOutput(io, jsonMode, { presets: rows }, () =>
      formatTable(
        ['Preset ID', 'Provider', 'Default Base URL', 'Recommended Model', 'Env Var'],
        rows.map((r) => [
          r.id,
          r.label,
          r.baseUrl,
          r.recommendedModels[0] ?? '-',
          r.envVar ?? (r.requiresKey ? 'required' : 'no-key'),
        ]),
      ),
    );
    return 0;
  }

  if (sub === 'off' || sub === 'disable') {
    const clearKey = hasFlag(parsed, 'clear-key');
    let nextTokenFile = currentConfig.ai.tokenFile;
    if (clearKey) {
      clearManagedAiKey(currentConfig.ai.tokenFile);
      nextTokenFile = undefined;
    }
    const updated = writeInstallation({
      ai: {
        mode: 'disabled',
        ...(nextTokenFile ? { tokenFile: nextTokenFile } : {}),
      },
    });
    const keyMeta = inspectAiKeyMetadata(updated.ai);
    emitOutput(
      io,
      jsonMode,
      { ok: true, mode: updated.ai.mode, key: keyMeta },
      () =>
        `Brain AI switched to Pure-Local Zero-LLM mode${clearKey ? ' (managed API key cleared)' : ''}.`,
    );
    return 0;
  }

  if (sub === 'set' || sub === 'use' || sub === 'configure') {
    const providerArg =
      getStringFlag(parsed, 'provider', 'preset') ?? parsed.positionals[1];
    if (providerArg === 'off' || providerArg === 'disabled') {
      return runAiCommand(
        { positionals: ['off'], flags: parsed.flags },
        io,
        opts,
      );
    }

    const preset = findAiPreset(providerArg);
    if (providerArg && !preset && !getStringFlag(parsed, 'base-url', 'baseUrl', 'url')) {
      throw new ValidationError(
        `Unknown provider preset '${providerArg}'. Run 'navmark ai presets' or pass --base-url <http(s)://...>.`,
      );
    }

    const rawBaseUrl =
      getStringFlag(parsed, 'base-url', 'baseUrl', 'url') ??
      preset?.baseUrl ??
      currentConfig.ai.baseUrl ??
      '';
    if (!rawBaseUrl.trim()) {
      throw new ValidationError(
        'Base URL is required (pass --provider <ollama|deepseek|openai|openrouter|siliconflow|dashscope> or --base-url <url>)',
      );
    }
    const cleanBaseUrl = validateAiBaseUrl(rawBaseUrl);

    const model =
      getStringFlag(parsed, 'model', 'm')?.trim() ||
      (preset && preset.id !== inferAiPresetId(currentConfig.ai)
        ? preset.recommendedModels[0]
        : currentConfig.ai.model || preset?.recommendedModels[0]) ||
      '';
    if (!model) {
      throw new ValidationError(
        "Model ID is required (pass --model <model-id>, e.g. --model deepseek-chat or --model gpt-4.1-mini)",
      );
    }

    const clearKey = hasFlag(parsed, 'clear-key');
    const fromStdin = hasFlag(parsed, 'api-key-stdin');
    const inlineKey = getStringFlag(parsed, 'api-key', 'apiKey', 'key');
    const customTokenFile = getStringFlag(parsed, 'token-file', 'tokenFile');

    let nextTokenFile = currentConfig.ai.tokenFile;
    if (clearKey) {
      clearManagedAiKey(currentConfig.ai.tokenFile);
      nextTokenFile = undefined;
    }
    if (customTokenFile) {
      nextTokenFile = expandTilde(customTokenFile);
    }
    if (fromStdin || inlineKey) {
      const secret = fromStdin ? readSecretFromStdin(opts.stdinText) : (inlineKey ?? '').trim();
      if (!secret) {
        throw new ValidationError('Provided API key is empty');
      }
      nextTokenFile = writeManagedAiKey(secret);
    }

    const resolvedProvider = preset?.id ?? providerArg ?? inferAiPresetId({
      mode: 'openai-compatible',
      baseUrl: cleanBaseUrl,
    });

    const nextAi: InstallationAi = {
      mode: 'openai-compatible',
      provider: resolvedProvider,
      baseUrl: cleanBaseUrl,
      model,
      ...(nextTokenFile ? { tokenFile: nextTokenFile } : {}),
    };

    const updated = writeInstallation({ ai: nextAi });
    const keyMeta = inspectAiKeyMetadata(updated.ai);

    let testResult = undefined;
    if (hasFlag(parsed, 'test')) {
      testResult = await testAiDraftConnection({
        baseUrl: cleanBaseUrl,
        model,
        provider: resolvedProvider,
        useSavedKey: true,
        savedAi: updated.ai,
      });
    }

    emitOutput(
      io,
      jsonMode,
      {
        ok: testResult ? testResult.ok : true,
        mode: updated.ai.mode,
        provider: resolvedProvider,
        baseUrl: updated.ai.baseUrl,
        model: updated.ai.model,
        key: keyMeta,
        ...(testResult ? { test: testResult } : {}),
      },
      () => {
        const lines = [
          `Saved Brain AI configuration (${resolvedProvider}):`,
          `  Base URL   : ${cleanBaseUrl}`,
          `  Model      : ${model}`,
          `  Credential : ${
            keyMeta.hasKey
              ? `${keyMeta.source} (${keyMeta.maskedPreview ?? '••••'})`
              : 'none (keyless / local)'
          }`,
        ];
        if (testResult) {
          lines.push(
            testResult.ok
              ? `  Test       : OK (${testResult.model} · ${testResult.latencyMs}ms · ${testResult.text})`
              : `  Test       : FAILED (${testResult.error ?? 'error'}) — ${testResult.hint ?? ''}`,
          );
        }
        return lines.join('\n');
      },
    );
    return testResult && !testResult.ok ? 1 : 0;
  }

  if (sub === 'models') {
    const savedAi = currentConfig.ai;
    const providerArg = getStringFlag(parsed, 'provider', 'preset');
    const preset = findAiPreset(providerArg);
    const baseUrl =
      getStringFlag(parsed, 'base-url', 'baseUrl', 'url') ??
      preset?.baseUrl ??
      savedAi.baseUrl ??
      '';
    const inlineKey = getStringFlag(parsed, 'api-key', 'apiKey', 'key');
    const discovered = await discoverAiModels({
      baseUrl,
      ...(inlineKey ? { apiKey: inlineKey } : {}),
      useSavedKey: true,
      savedAi,
    });
    emitOutput(io, jsonMode, discovered, () =>
      discovered.models.length > 0
        ? `Discovered ${discovered.models.length} model(s):\n${discovered.models.map((m) => `  - ${m}`).join('\n')}`
        : 'No models returned by endpoint.',
    );
    return 0;
  }

  if (sub === 'test' || sub === 'ping') {
    const savedAi = currentConfig.ai;
    const providerArg = getStringFlag(parsed, 'provider', 'preset') ?? savedAi.provider;
    const preset = findAiPreset(providerArg);
    const baseUrl =
      getStringFlag(parsed, 'base-url', 'baseUrl', 'url') ??
      savedAi.baseUrl ??
      preset?.baseUrl ??
      '';
    const model =
      getStringFlag(parsed, 'model', 'm') ??
      savedAi.model ??
      preset?.recommendedModels[0] ??
      '';
    const inlineKey = getStringFlag(parsed, 'api-key', 'apiKey', 'key');

    if (!baseUrl || !model) {
      throw new ValidationError(
        "Brain AI is not configured yet. Run 'navmark ai set --provider <preset> --model <id>' or pass --base-url and --model.",
      );
    }

    const result = await testAiDraftConnection({
      baseUrl,
      model,
      ...(providerArg ? { provider: providerArg } : {}),
      ...(inlineKey ? { apiKey: inlineKey } : {}),
      useSavedKey: true,
      savedAi,
    });

    emitOutput(io, jsonMode, result, () =>
      result.ok
        ? `AI connected: ${result.model} · ${result.latencyMs}ms · ${result.text}`
        : `AI connection failed (${result.latencyMs}ms): ${result.error ?? 'Unknown error'}\nHint: ${result.hint ?? 'Check Base URL, Model, and API Key.'}`,
    );
    return result.ok ? 0 : 1;
  }

  throw new ValidationError(
    `Unknown 'navmark ai' subcommand '${sub}' (expected: status, presets, set, models, test, off)`,
  );
}
