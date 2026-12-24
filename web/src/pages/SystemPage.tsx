import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AI_PROVIDER_PRESETS,
  findAiPreset,
  inferAiPresetId,
  type AiPresetId,
} from '../../../src/shared/aiPresets';
import {
  browseSystemDirsApi,
  describeError,
  discoverAiModelsApi,
  getLaunchTargets,
  getMaintenance,
  getPluginsApi,
  getSystemEvalApi,
  getSystemStatus,
  probeLocalAiApi,
  runMaintenance,
  saveSystemEvalApi,
  saveSystemSetupApi,
  syncWorkspacesApi,
  testSystemAiDraftApi,
  toggleSystemAgentApi,
  updateSystemLocaleApi,
  type AiTestDraftResult,
  type DirectoryBrowserResponse,
  type EvalDifficultyTier,
  type EvalJudgeConfig,
  type EvalModelFamily,
  type InstallationConfig,
  type InstallationEvalConfig,
  type LaunchTarget,
  type LocalAiProbeResult,
  type LocaleCode,
  type LocalizedText,
  type MaintenanceResponse,
  type PluginLaunchTargetOption,
  type PluginSummaryView,
  type RuntimeDescriptorView,
  type SystemEvalResponse,
  type SystemStatusResponse,
} from '../api';
import {
  buildAutopilotPrompt,
  buildPluginBuilderPrompt,
  buildUniversalMcpJson,
  buildUniversalMcpStdioCommand,
  buildUniversalSelfConnectPrompt,
  type AutopilotScenario,
  type PluginBuilderSlot,
} from '../autopilotPrompts';
import { EmptyState } from '../components/EmptyState';
import { useI18n } from '../i18n';
import { useTheme } from '../theme';

type SettingsTabId = 'agents' | 'workspaces' | 'ai' | 'system';
type UniversalCopyMode = 'prompt' | 'json' | 'stdio';

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fallback below
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'true');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function statusFingerprint(s: SystemStatusResponse | null): string {
  if (!s) return '';
  const connected = (s.agentConnectors ?? [])
    .filter((a) => a.connected)
    .map((a) => a.id)
    .join(',');
  const configuredPluginList = (s.installation.config?.plugins ?? [])
    .map((p) => p.package)
    .join(',');
  return [
    s.installation.config?.updatedAt ?? '',
    s.database.projects,
    s.database.items,
    connected,
    configuredPluginList,
    s.installation.config?.ai.mode ?? 'disabled',
    s.installation.config?.ai.model ?? '',
    s.aiKey?.source ?? 'none',
    s.aiKey?.maskedPreview ?? '',
  ].join('|');
}

export function resolveSystemLocalUrl(
  locationOrigin = typeof window !== 'undefined' ? window.location.origin : undefined,
  fallbackPort?: number | null,
): string {
  const cleanOrigin =
    locationOrigin && locationOrigin !== 'null' ? locationOrigin.replace(/\/+$/, '') : '';
  if (cleanOrigin) return `${cleanOrigin}/system`;
  const port =
    typeof fallbackPort === 'number' && Number.isFinite(fallbackPort) && fallbackPort > 0
      ? fallbackPort
      : 4790;
  return `http://127.0.0.1:${port}/system`;
}

export function SystemPage({
  onLaunchTargetsChanged,
  onWorkspacesChanged,
}: {
  onLaunchTargetsChanged?: (
    targets: LaunchTarget[],
    pluginTargets?: PluginLaunchTargetOption[],
  ) => void;
  onWorkspacesChanged?: () => void;
} = {}) {
  const { theme, setTheme } = useTheme();
  const { locale, setLocale, t, pick, resolveText } = useI18n();

  const [activeTab, setActiveTab] = useState<SettingsTabId>('agents');
  const [data, setData] = useState<SystemStatusResponse | null>(null);
  const [plugins, setPlugins] = useState<PluginSummaryView[]>([]);
  const [runtimes, setRuntimes] = useState<RuntimeDescriptorView[]>([]);
  const [maintenance, setMaintenance] = useState<MaintenanceResponse | null>(null);
  const [localProbe, setLocalProbe] = useState<LocalAiProbeResult | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null);

  // Hero AI Autopilot state
  const [autopilotScenario, setAutopilotScenario] = useState<AutopilotScenario>('full');
  const [autopilotCopied, setAutopilotCopied] = useState(false);
  const [autopilotPreviewOpen, setAutopilotPreviewOpen] = useState(false);
  const [liveWatchUntil, setLiveWatchUntil] = useState<number>(0);
  const [liveUpdateDetected, setLiveUpdateDetected] = useState(false);
  const watchBaselineRef = useRef<string>('');

  // Tab 1: Agents & Universal MCP state
  const [togglingAgentId, setTogglingAgentId] = useState<string | null>(null);
  const [defaultRuntime, setDefaultRuntime] = useState('claude-cli');
  const [universalMode, setUniversalMode] = useState<UniversalCopyMode>('prompt');
  const [copiedUniversalMode, setCopiedUniversalMode] = useState<UniversalCopyMode | null>(null);

  // Tab 2: Workspaces & Folder Browser Modal state
  const [scanMode, setScanMode] = useState<'local' | 'upload-only'>('local');
  const [rescanningWorkspaces, setRescanningWorkspaces] = useState(false);
  const [savingWorkspace, setSavingWorkspace] = useState(false);
  const [directRootInput, setDirectRootInput] = useState('');
  const [folderModalOpen, setFolderModalOpen] = useState(false);
  const [dirBrowser, setDirBrowser] = useState<DirectoryBrowserResponse | null>(null);
  const [loadingDirs, setLoadingDirs] = useState(false);

  // Tab 3: Brain AI state
  const [selectedPreset, setSelectedPreset] = useState<AiPresetId>('disabled');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);
  const [customTokenFile, setCustomTokenFile] = useState('');
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [testingAi, setTestingAi] = useState(false);
  const [aiTestResult, setAiTestResult] = useState<AiTestDraftResult | null>(null);
  const [savingAi, setSavingAi] = useState(false);
  const aiFormDirtyRef = useRef(false);

  // Tab 3: Session Eval & Cross-Model Blind Judge state
  const [evalInfo, setEvalInfo] = useState<SystemEvalResponse | null>(null);
  const [evalEnabled, setEvalEnabled] = useState(true);
  const [evalCliCrossJudge, setEvalCliCrossJudge] = useState(false);
  const [evalIdleMinutes, setEvalIdleMinutes] = useState(20);
  const [evalMinDifficulty, setEvalMinDifficulty] = useState<EvalDifficultyTier>('L2');
  const [evalDailyTokenLimit, setEvalDailyTokenLimit] = useState(1_500_000);
  const [evalAutoEscalateMustFix, setEvalAutoEscalateMustFix] = useState(true);
  const [evalAutoEscalateDailyLimit, setEvalAutoEscalateDailyLimit] = useState(2);
  const [evalJudges, setEvalJudges] = useState<EvalJudgeConfig[]>([]);
  const [newJudgeKind, setNewJudgeKind] = useState<EvalJudgeConfig['kind']>('openai-compatible');
  const [newJudgeModel, setNewJudgeModel] = useState('');
  const [newJudgeFamily, setNewJudgeFamily] = useState<EvalModelFamily | ''>('');
  const [newJudgeBaseUrl, setNewJudgeBaseUrl] = useState('');
  const [newJudgeEnvVar, setNewJudgeEnvVar] = useState('');
  const [savingEval, setSavingEval] = useState(false);

  // Tab 4: Plugins, AI Plugin Builder & Schedule state
  const [newPluginInput, setNewPluginInput] = useState('');
  const [savingPlugins, setSavingPlugins] = useState(false);
  const [pluginBuilderSlots, setPluginBuilderSlots] = useState<PluginBuilderSlot[]>([]);
  const [pluginBuilderCopied, setPluginBuilderCopied] = useState(false);
  const [pluginBuilderPreviewOpen, setPluginBuilderPreviewOpen] = useState(false);
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [scheduleTime, setScheduleTime] = useState('03:30');
  const [timezone, setTimezone] = useState('UTC');
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [runningMaintenance, setRunningMaintenance] = useState(false);

  const showToast = useCallback((text: string, kind: 'ok' | 'warn' | 'err' = 'ok') => {
    setNotice({ kind, text });
  }, []);

  const syncFormFromStatus = useCallback(
    (next: SystemStatusResponse, pluginRuntimes?: RuntimeDescriptorView[]) => {
      const config = next.installation.config;
      setDefaultRuntime(
        config?.defaultRuntime ?? pluginRuntimes?.[0]?.id ?? 'claude-cli',
      );
      setScanMode(config?.scanMode ?? 'local');
      setScheduleEnabled(config?.schedule.enabled ?? false);
      setScheduleTime(config?.schedule.time ?? '03:30');
      setTimezone(
        config?.schedule.timezone ??
          Intl.DateTimeFormat().resolvedOptions().timeZone ??
          'UTC',
      );

      if (!aiFormDirtyRef.current) {
        const presetId = inferAiPresetId({
          mode: config?.ai.mode ?? 'disabled',
          provider: config?.ai.provider,
          baseUrl: config?.ai.baseUrl,
        });
        setSelectedPreset(presetId);
        setBaseUrl(config?.ai.baseUrl ?? '');
        setModel(config?.ai.model ?? '');
        const isCustomFile = next.aiKey?.source === 'custom_file';
        setCustomTokenFile(isCustomFile ? (config?.ai.tokenFile ?? '') : '');
      }
    },
    [],
  );

  const load = useCallback(
    async (silent = false) => {
      try {
        const [next, pluginOverview, maint] = await Promise.all([
          getSystemStatus(),
          getPluginsApi().catch(() => null),
          getMaintenance().catch(() => null),
        ]);
        setData(next);
        const nextRuntimes = pluginOverview?.runtimes ?? [];
        setPlugins(pluginOverview?.plugins ?? next.plugins ?? []);
        setRuntimes(nextRuntimes);
        if (maint) setMaintenance(maint);
        setError(null);
        syncFormFromStatus(next, nextRuntimes);
        return next;
      } catch (err) {
        if (!silent) setError(describeError(err).text);
        return null;
      }
    },
    [syncFormFromStatus],
  );

  useEffect(() => {
    void load();
    probeLocalAiApi()
      .then((probe) => setLocalProbe(probe))
      .catch(() => {});
    getSystemEvalApi(true)
      .then((res) => {
        setEvalInfo(res);
        setEvalEnabled(res.eval.enabled);
        setEvalCliCrossJudge(res.eval.cliCrossJudge);
        setEvalIdleMinutes(res.eval.idleMinutes);
        setEvalMinDifficulty(res.eval.minDifficultyForJudges);
        setEvalDailyTokenLimit(res.eval.dailyTokenLimit);
        setEvalAutoEscalateMustFix(res.eval.autoEscalateMustFix !== false);
        setEvalAutoEscalateDailyLimit(res.eval.autoEscalateDailyLimit ?? 2);
        setEvalJudges(res.eval.judges ?? []);
      })
      .catch(() => {});
  }, [load]);

  // Live 2.5s auto-refresh after copying AI Autopilot Prompt + immediate refresh on window focus
  useEffect(() => {
    if (liveWatchUntil <= Date.now()) return;
    const checkUpdate = async () => {
      if (Date.now() > liveWatchUntil) {
        setLiveWatchUntil(0);
        return;
      }
      const next = await load(true);
      if (next && watchBaselineRef.current && statusFingerprint(next) !== watchBaselineRef.current) {
        watchBaselineRef.current = statusFingerprint(next);
        setLiveUpdateDetected(true);
        onWorkspacesChanged?.();
      }
    };
    const timer = window.setInterval(() => {
      if (!document.hidden) void checkUpdate();
    }, 2_500);
    const onFocus = () => void checkUpdate();
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [liveWatchUntil, load, onWorkspacesChanged]);

  // Close Folder Picker Modal on Escape
  useEffect(() => {
    if (!folderModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFolderModalOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [folderModalOpen]);

  const remoteReadOnly = Boolean(data?.installation.initialized && !data?.installation.home);

  const autopilotPromptText = useMemo(() => {
    if (!data) return '';
    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4790';
    return buildAutopilotPrompt(autopilotScenario, {
      status: data,
      serverOrigin: origin,
      locale,
      pluginSlots: pluginBuilderSlots,
    });
  }, [autopilotScenario, data, locale, pluginBuilderSlots]);

  const pluginBuilderPromptText = useMemo(() => {
    if (!data) return '';
    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4790';
    return buildPluginBuilderPrompt({
      status: data,
      serverOrigin: origin,
      locale,
      pluginSlots: pluginBuilderSlots,
    });
  }, [data, locale, pluginBuilderSlots]);

  const togglePluginBuilderSlot = useCallback((slot: PluginBuilderSlot) => {
    setPluginBuilderSlots((prev) =>
      prev.includes(slot) ? prev.filter((s) => s !== slot) : [...prev, slot],
    );
  }, []);

  const handleCopyPluginBuilder = async () => {
    if (!pluginBuilderPromptText) return;
    const ok = await copyTextToClipboard(pluginBuilderPromptText);
    if (ok) {
      setPluginBuilderCopied(true);
      setLiveUpdateDetected(false);
      watchBaselineRef.current = statusFingerprint(data);
      setLiveWatchUntil(Date.now() + 180_000);
      showToast(t('system.pluginBuilderCopied'), 'ok');
      window.setTimeout(() => setPluginBuilderCopied(false), 3_500);
    }
  };

  const universalSnippetText = useMemo(() => {
    if (!data) return '';
    if (universalMode === 'json') return buildUniversalMcpJson(data.autopilot);
    if (universalMode === 'stdio') return buildUniversalMcpStdioCommand(data.autopilot);
    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4790';
    return buildUniversalSelfConnectPrompt({
      status: data,
      serverOrigin: origin,
      locale,
    });
  }, [data, locale, universalMode]);

  const handleCopyAutopilot = async () => {
    if (!autopilotPromptText) return;
    const ok = await copyTextToClipboard(autopilotPromptText);
    if (ok) {
      setAutopilotCopied(true);
      setLiveUpdateDetected(false);
      watchBaselineRef.current = statusFingerprint(data);
      setLiveWatchUntil(Date.now() + 180_000);
      showToast(t('system.autopilotCopied'), 'ok');
      window.setTimeout(() => setAutopilotCopied(false), 3_500);
    }
  };

  const handleCopyUniversal = async (mode: UniversalCopyMode) => {
    if (!data) return;
    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4790';
    const text =
      mode === 'json'
        ? buildUniversalMcpJson(data.autopilot)
        : mode === 'stdio'
          ? buildUniversalMcpStdioCommand(data.autopilot)
          : buildUniversalSelfConnectPrompt({ status: data, serverOrigin: origin, locale });
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setUniversalMode(mode);
      setCopiedUniversalMode(mode);
      if (mode === 'prompt') {
        watchBaselineRef.current = statusFingerprint(data);
        setLiveWatchUntil(Date.now() + 180_000);
      }
      showToast(
        pick('Copied to clipboard.', '已复制到剪贴板。'),
        'ok',
      );
      window.setTimeout(() => setCopiedUniversalMode(null), 2_500);
    }
  };

  // ------------------------------------------------------------------ Tab 1 Actions: Agents

  const handleToggleAgent = async (
    agentId: 'claude-code' | 'codex' | 'gemini-cli' | 'antigravity' | 'cursor' | 'windsurf' | 'all',
    enabled: boolean,
  ) => {
    setTogglingAgentId(agentId);
    try {
      const res = await toggleSystemAgentApi(agentId, enabled);
      setData(res.status);
      const lt = await getLaunchTargets().catch(() => null);
      if (lt && onLaunchTargetsChanged) onLaunchTargetsChanged(lt.targets, lt.pluginTargets);
      showToast(
        agentId === 'all'
          ? pick(
              `Connected ${res.connectedIds.length} coding agent(s).`,
              `已一键接入 ${res.connectedIds.length} 个 AI 编程工具。`,
            )
          : enabled
            ? pick(`Connected ${agentId} (MCP + Hooks ready).`, `已接入 ${agentId}（MCP + 被动钩子已就绪）。`)
            : pick(`Disconnected ${agentId}.`, `已断开 ${agentId} 接入。`),
        'ok',
      );
    } catch (err) {
      showToast(describeError(err).text, 'err');
    } finally {
      setTogglingAgentId(null);
    }
  };

  const handleRuntimeChange = async (nextRuntime: string) => {
    setDefaultRuntime(nextRuntime);
    try {
      const res = await saveSystemSetupApi({ defaultRuntime: nextRuntime });
      setData(res.status);
      showToast(
        pick(`Default runtime set to ${nextRuntime}.`, `默认执行运行时已切换为 ${nextRuntime}。`),
        'ok',
      );
    } catch (err) {
      showToast(describeError(err).text, 'err');
    }
  };

  // ------------------------------------------------------------------ Tab 2 Actions: Workspaces

  const currentRoots = data?.installation.config?.projectRoots ?? [];

  const updateProjectRoots = async (nextRoots: string[]) => {
    const deduped = [...new Set(nextRoots.map((r) => r.trim()).filter(Boolean))];
    setSavingWorkspace(true);
    try {
      const res = await saveSystemSetupApi({ projectRoots: deduped });
      setData(res.status);
      if (folderModalOpen && dirBrowser) {
        const refreshedDirs = await browseSystemDirsApi(dirBrowser.path).catch(() => null);
        if (refreshedDirs) setDirBrowser(refreshedDirs);
      }
      showToast(
        pick(
          'Workspace directories saved. Click "Rescan Now" to index new repositories.',
          '代码目录已更新，可点击「立即重新扫描」索引新仓库。',
        ),
        'ok',
      );
    } catch (err) {
      showToast(describeError(err).text, 'err');
    } finally {
      setSavingWorkspace(false);
    }
  };

  const handleAddWorkspaceRoot = async (pathToAdd: string) => {
    const clean = pathToAdd.trim();
    if (!clean) return;
    if (currentRoots.includes(clean)) {
      showToast(pick('Folder is already tracked.', '该目录已在监控列表中。'), 'warn');
      return;
    }
    await updateProjectRoots([...currentRoots, clean]);
    setDirectRootInput('');
  };

  const handleRemoveWorkspaceRoot = async (pathToRemove: string) => {
    await updateProjectRoots(currentRoots.filter((r) => r !== pathToRemove));
  };

  const handleRescanWorkspaces = async () => {
    setRescanningWorkspaces(true);
    try {
      const res = await syncWorkspacesApi();
      setData(res.status);
      onWorkspacesChanged?.();
      showToast(
        pick(
          `Indexed ${res.status.database.projects} repository(ies) across configured roots.`,
          `扫描完成：当前共索引 ${res.status.database.projects} 个代码仓。`,
        ),
        'ok',
      );
    } catch (err) {
      showToast(describeError(err).text, 'err');
    } finally {
      setRescanningWorkspaces(false);
    }
  };

  const handleScanModeChange = async (nextMode: 'local' | 'upload-only') => {
    setScanMode(nextMode);
    try {
      const res = await saveSystemSetupApi({ scanMode: nextMode });
      setData(res.status);
      showToast(pick('Scan mode updated.', '采集模式已更新。'), 'ok');
    } catch (err) {
      showToast(describeError(err).text, 'err');
    }
  };

  const openFolderBrowser = async (targetPath?: string) => {
    setFolderModalOpen(true);
    setLoadingDirs(true);
    try {
      const res = await browseSystemDirsApi(targetPath);
      setDirBrowser(res);
    } catch (err) {
      showToast(describeError(err).text, 'err');
    } finally {
      setLoadingDirs(false);
    }
  };

  // ------------------------------------------------------------------ Tab 3 Actions: Brain AI

  const handleSelectPreset = (presetId: AiPresetId) => {
    aiFormDirtyRef.current = true;
    const prevPreset = findAiPreset(selectedPreset);
    const nextPreset = findAiPreset(presetId);
    setSelectedPreset(presetId);
    setAiTestResult(null);
    setFetchedModels([]);

    if (!nextPreset || presetId === 'disabled') {
      return;
    }

    if (presetId !== 'custom' && nextPreset.baseUrl) {
      setBaseUrl(nextPreset.baseUrl);
    } else if (presetId === 'custom' && prevPreset && prevPreset.baseUrl === baseUrl) {
      if (localProbe?.lmStudioDetected) {
        setBaseUrl(localProbe.lmStudioBaseUrl);
      } else {
        setBaseUrl('');
      }
    }

    if (presetId === 'ollama' && localProbe?.localOllamaDetected && localProbe.ollamaModels.length > 0) {
      setModel(localProbe.ollamaModels[0]!);
      setFetchedModels(localProbe.ollamaModels);
    } else if (
      presetId === 'custom' &&
      localProbe?.lmStudioDetected &&
      localProbe.lmStudioModels.length > 0
    ) {
      setModel(localProbe.lmStudioModels[0]!);
      setFetchedModels(localProbe.lmStudioModels);
    } else if (nextPreset.recommendedModels.length > 0) {
      const wasPrevRecommended =
        !model.trim() || Boolean(prevPreset?.recommendedModels.includes(model.trim()));
      if (wasPrevRecommended || selectedPreset !== presetId) {
        setModel(nextPreset.recommendedModels[0]!);
      }
    }
  };

  const handleFetchModels = async () => {
    if (!baseUrl.trim()) {
      showToast(pick('Enter a Base URL first.', '请先填写接口 Base URL。'), 'warn');
      return;
    }
    setFetchingModels(true);
    try {
      const res = await discoverAiModelsApi({
        baseUrl: baseUrl.trim(),
        ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
        useSavedKey: true,
      });
      setFetchedModels(res.models);
      if (res.models.length > 0 && !model.trim()) {
        setModel(res.models[0]!);
      }
      if (res.localOllamaDetected) {
        setLocalProbe((prev) =>
          prev
            ? { ...prev, localOllamaDetected: true }
            : {
                localOllamaDetected: true,
                ollamaBaseUrl: 'http://127.0.0.1:11434/v1',
                ollamaModels: res.models,
                lmStudioDetected: false,
                lmStudioBaseUrl: 'http://127.0.0.1:1234/v1',
                lmStudioModels: [],
              },
        );
      }
      showToast(
        res.models.length > 0
          ? pick(
              `Fetched ${res.models.length} model(s) from endpoint.`,
              `已从接口拉取到 ${res.models.length} 个可用模型。`,
            )
          : pick('Endpoint reachable, 0 models listed.', '接口可访问，但未返回模型列表。'),
        res.models.length > 0 ? 'ok' : 'warn',
      );
    } catch (err) {
      showToast(describeError(err).text, 'err');
    } finally {
      setFetchingModels(false);
    }
  };

  const handleTestAiDraft = async () => {
    if (selectedPreset === 'disabled') return;
    if (!baseUrl.trim() || !model.trim()) {
      showToast(
        pick('Base URL and Model are required to test connectivity.', '请填写接口地址和模型名称后再测试连通性。'),
        'warn',
      );
      return;
    }
    setTestingAi(true);
    setAiTestResult(null);
    try {
      const res = await testSystemAiDraftApi({
        provider: selectedPreset,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
        useSavedKey: true,
      });
      setAiTestResult(res);
    } catch (err) {
      setAiTestResult({
        ok: false,
        model: model.trim(),
        text: '',
        latencyMs: 0,
        error: describeError(err).text,
      });
    } finally {
      setTestingAi(false);
    }
  };

  const handleSaveAiSettings = async (clearKey = false) => {
    setSavingAi(true);
    try {
      const aiPayload: InstallationConfig['ai'] =
        selectedPreset === 'disabled'
          ? { mode: 'disabled' }
          : {
              mode: 'openai-compatible',
              provider: selectedPreset,
              baseUrl: baseUrl.trim(),
              model: model.trim(),
              ...(customTokenFile.trim() ? { tokenFile: customTokenFile.trim() } : {}),
            };
      const res = await saveSystemSetupApi({
        ai: aiPayload,
        provider: selectedPreset,
        ...(apiKeyDraft.trim() && !clearKey ? { apiKey: apiKeyDraft.trim() } : {}),
        ...(clearKey ? { clearApiKey: true } : {}),
      });
      aiFormDirtyRef.current = false;
      setApiKeyDraft('');
      setShowApiKey(false);
      setData(res.status);
      syncFormFromStatus(res.status, runtimes);
      showToast(
        clearKey
          ? pick('Managed API key deleted from local vault.', '本地 0600 托管密钥已安全清除。')
          : selectedPreset === 'disabled'
            ? pick('Switched to Pure-Local Zero-LLM mode.', '已切换为纯本地确定性模式（免密钥）。')
            : pick('Brain AI settings saved securely.', '增强大脑配置已安全保存。'),
        'ok',
      );
    } catch (err) {
      showToast(describeError(err).text, 'err');
    } finally {
      setSavingAi(false);
    }
  };

  const handleSaveEvalSettings = async (override?: Partial<InstallationEvalConfig>) => {
    setSavingEval(true);
    try {
      const payload: Partial<InstallationEvalConfig> = {
        enabled: evalEnabled,
        cliCrossJudge: evalCliCrossJudge,
        idleMinutes: Math.max(1, Math.min(240, Math.round(evalIdleMinutes || 20))),
        minDifficultyForJudges: evalMinDifficulty,
        dailyTokenLimit: Math.max(0, Math.round(evalDailyTokenLimit || 0)),
        autoEscalateMustFix: evalAutoEscalateMustFix,
        autoEscalateDailyLimit: Math.max(
          0,
          Math.min(20, Math.round(evalAutoEscalateDailyLimit ?? 2)),
        ),
        judges: evalJudges,
        ...override,
      };
      const res = await saveSystemEvalApi(payload);
      setEvalEnabled(res.eval.enabled);
      setEvalCliCrossJudge(res.eval.cliCrossJudge);
      setEvalIdleMinutes(res.eval.idleMinutes);
      setEvalMinDifficulty(res.eval.minDifficultyForJudges);
      setEvalDailyTokenLimit(res.eval.dailyTokenLimit);
      setEvalAutoEscalateMustFix(res.eval.autoEscalateMustFix !== false);
      setEvalAutoEscalateDailyLimit(res.eval.autoEscalateDailyLimit ?? 2);
      setEvalJudges(res.eval.judges ?? []);
      setEvalInfo((prev) =>
        prev
          ? { ...prev, eval: res.eval, tokenBudget: res.tokenBudget }
          : { eval: res.eval, tokenBudget: res.tokenBudget, cliAvailability: null },
      );
      showToast(
        (res.eval.judges?.length ?? 0) > 0
          ? pick(
              `Session eval saved (${res.eval.judges.length} judge(s) configured).`,
              `会话评测配置已保存（已配置 ${res.eval.judges.length} 位评委）。`,
            )
          : res.eval.cliCrossJudge
            ? pick(
                'Session eval saved (Cross-Family CLI Blind Review ENABLED).',
                '会话评测配置已保存（双 CLI 跨阵营盲审已开启）。',
              )
            : pick(
                'Session eval saved (Pure-Local Tier A deterministic mode).',
                '会话评测配置已保存（纯本地确定性档位 A）。',
              ),
        'ok',
      );
    } catch (err) {
      showToast(describeError(err).text, 'err');
    } finally {
      setSavingEval(false);
    }
  };

  const handleAddEvalJudge = async () => {
    const cleanModel = newJudgeModel.trim();
    if (!cleanModel) {
      showToast(pick('Please enter a judge model ID.', '请填写评委模型名称。'), 'warn');
      return;
    }
    if (newJudgeKind === 'openai-compatible' && !newJudgeBaseUrl.trim()) {
      showToast(
        pick(
          'Please enter an OpenAI-compatible Base URL for API judges.',
          'API 评委必须填写 OpenAI 兼容接口地址（Base URL）。',
        ),
        'warn',
      );
      return;
    }
    const slug = cleanModel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || 'judge';
    const baseId = `${newJudgeKind === 'openai-compatible' ? 'api' : newJudgeKind}-${slug}`;
    const existingIds = new Set(evalJudges.map((j) => j.id));
    let id = baseId;
    let suffix = 2;
    while (existingIds.has(id)) {
      id = `${baseId}-${suffix}`;
      suffix += 1;
    }
    const nextEntry: EvalJudgeConfig = {
      id,
      kind: newJudgeKind,
      model: cleanModel,
      ...(newJudgeFamily ? { family: newJudgeFamily } : {}),
      ...(newJudgeKind === 'openai-compatible'
        ? {
            baseUrl: newJudgeBaseUrl.trim(),
            ...(newJudgeEnvVar.trim() ? { envVar: newJudgeEnvVar.trim() } : {}),
          }
        : {}),
    };
    const nextJudges = [...evalJudges, nextEntry];
    await handleSaveEvalSettings({ judges: nextJudges });
    setNewJudgeModel('');
    setNewJudgeFamily('');
    setNewJudgeBaseUrl('');
    setNewJudgeEnvVar('');
  };

  const handleRemoveEvalJudge = async (judgeId: string) => {
    const nextJudges = evalJudges.filter((j) => j.id !== judgeId);
    await handleSaveEvalSettings({ judges: nextJudges });
  };

  // ------------------------------------------------------------------ Tab 4 Actions: Locale, Plugins, Maintenance

  const handleSelectLocale = async (nextLocale: LocaleCode) => {
    setLocale(nextLocale);
    try {
      await updateSystemLocaleApi(nextLocale);
    } catch {
      /* local preference still saved in browser when viewing read-only */
    }
  };

  const configuredPlugins = data?.installation.config?.plugins ?? [];

  const handleUpdatePlugins = async (nextPackages: string[]) => {
    const deduped = [...new Set(nextPackages.map((p) => p.trim()).filter(Boolean))];
    setSavingPlugins(true);
    try {
      const res = await saveSystemSetupApi({
        plugins: deduped.map((pkg) => {
          const prev = configuredPlugins.find((p) => p.package === pkg);
          return prev?.options ? { package: pkg, options: prev.options } : { package: pkg };
        }),
      });
      setData(res.status);
      const [pluginOverview, lt] = await Promise.all([
        getPluginsApi(true).catch(() => null),
        getLaunchTargets().catch(() => null),
      ]);
      if (pluginOverview) {
        setPlugins(pluginOverview.plugins);
        setRuntimes(pluginOverview.runtimes);
      }
      if (lt && onLaunchTargetsChanged) onLaunchTargetsChanged(lt.targets, lt.pluginTargets);
      setNewPluginInput('');
      showToast(pick('Plugin configuration updated.', '插件列表已更新并热重载。'), 'ok');
    } catch (err) {
      showToast(describeError(err).text, 'err');
    } finally {
      setSavingPlugins(false);
    }
  };

  const handleSaveSchedule = async () => {
    setSavingSchedule(true);
    try {
      const res = await saveSystemSetupApi({
        schedule: {
          enabled: scheduleEnabled,
          time: scheduleTime.trim() || '03:30',
          timezone: timezone.trim() || 'UTC',
        },
      });
      setData(res.status);
      const maint = await getMaintenance().catch(() => null);
      if (maint) setMaintenance(maint);
      showToast(pick('Maintenance schedule saved.', '每日定时巡检设置已保存。'), 'ok');
    } catch (err) {
      showToast(describeError(err).text, 'err');
    } finally {
      setSavingSchedule(false);
    }
  };

  const handleRunMaintenanceNow = async () => {
    setRunningMaintenance(true);
    try {
      const result = await runMaintenance();
      showToast(
        pick(`Maintenance run started: ${result.runId}`, `后台巡检已启动：${result.runId}`),
        'ok',
      );
      window.setTimeout(() => {
        void load(true);
      }, 1_400);
    } catch (err) {
      showToast(describeError(err).text, 'err');
    } finally {
      setRunningMaintenance(false);
    }
  };

  // ------------------------------------------------------------------ Render Guards

  if (error) {
    return (
      <div className="page">
        <EmptyState
          kind="remote-unknown"
          title={pick('Unable to read system status', '读不到系统状态')}
          hint={error}
          actionLabel={t('common.retry')}
          onAction={() => void load()}
        />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="page">
        <p className="muted">{t('app.loading')}</p>
      </div>
    );
  }

  const agentCards = data.agentConnectors ?? [];
  const connectedAgentCount = agentCards.filter((a) => a.connected).length;
  const detectedAgentCount = agentCards.filter((a) => a.detectedOnMachine).length;
  const workspaceRoots = data.workspaceRoots ?? [];
  const suggestedRoots = data.suggestedRoots ?? [];
  const aiKey = data.aiKey ?? { hasKey: false, source: 'none' as const };
  const activePresetMeta = findAiPreset(selectedPreset);
  const candidateModels = [
    ...new Set([
      ...(selectedPreset === 'ollama' && localProbe?.ollamaModels.length
        ? localProbe.ollamaModels
        : []),
      ...(activePresetMeta?.recommendedModels ?? []),
      ...fetchedModels,
    ]),
  ];

  const savedAiConfig = data.installation.config?.ai;
  const brainReady =
    savedAiConfig?.mode === 'openai-compatible' &&
    Boolean(savedAiConfig.baseUrl && savedAiConfig.model);

  return (
    <div className="page system-page sys-control-center">
      {/* Page Header */}
      <header className="sys-header">
        <div>
          <span className="eyebrow">CONTROL CENTER · LOCALHOST:{data.installation.config?.server.port ?? 4790}</span>
          <h1>{t('system.title')}</h1>
          <p className="muted">{t('system.subtitle')}</p>
        </div>
        <div className="sys-header-meta">
          <span className="sys-driver-pill mono">
            SQLite · {data.database.driver ?? 'dual-driver'}
          </span>
          <span className="sys-driver-pill mono">
            {theme === 'dark' ? 'DARK CAD' : 'LIGHT CAD'}
          </span>
        </div>
      </header>

      {remoteReadOnly ? (
        <p className="system-notice system-readonly">
          {pick(
            'Read-only LAN view. To modify settings or credentials, open ',
            '当前为局域网只读视图。修改配置或本地密钥请在宿主机本机打开 ',
          )}
          <strong>{resolveSystemLocalUrl(undefined, data.installation.config?.server.port)}</strong>.
        </p>
      ) : null}

      {notice ? (
        <div className={`sys-toast-banner sys-toast-${notice.kind}`} role="status">
          <span>{notice.text}</span>
          <button
            type="button"
            className="sys-toast-dismiss"
            onClick={() => setNotice(null)}
            aria-label={t('common.close')}
          >
            ×
          </button>
        </div>
      ) : null}

      {/* #1 HERO: AI Autopilot 10-Second Setup Card */}
      {!remoteReadOnly ? (
        <section className="sys-autopilot-card" aria-label={t('system.autopilotEyebrow')}>
          <div className="sys-autopilot-top">
            <div className="sys-autopilot-copy">
              <span className="sys-autopilot-eyebrow">✦ {t('system.autopilotEyebrow')}</span>
              <h2>{t('system.autopilotTitle')}</h2>
              <p className="muted">
                {pick(
                  'Adapts automatically to Claude Code, Codex, Cursor, Windsurf, or any desktop multi-agent host / MCP client — zero manual path or chmod typing.',
                  '自动适配 Claude Code、Codex、Cursor、Windsurf 或任意桌面多 Agent 宿主 / MCP 客户端，无需手动填路径或敲 chmod。',
                )}
              </p>
            </div>
            <div className="sys-autopilot-cta-col">
              <button
                type="button"
                className={`btn sys-autopilot-btn${autopilotCopied ? ' is-copied' : ''}`}
                onClick={() => void handleCopyAutopilot()}
              >
                {autopilotCopied
                  ? `✓ ${pick('Copied! Paste into AI Chat', '已复制！直接粘贴给 AI')}`
                  : `📋 ${t('system.autopilotCopy')}`}
              </button>
              <button
                type="button"
                className="btn btn-quiet sys-autopilot-preview-toggle"
                aria-expanded={autopilotPreviewOpen}
                onClick={() => setAutopilotPreviewOpen((v) => !v)}
              >
                {autopilotPreviewOpen
                  ? pick('Hide Prompt ▴', '收起指令全文 ▴')
                  : `${t('system.autopilotPreview')} ▾`}
              </button>
            </div>
          </div>

          {/* 5 Scenario Capsules */}
          <div
            className="sys-scenario-pills"
            role="group"
            aria-label={pick('Autopilot setup scenarios', 'AI 自动配置场景')}
          >
            {(
              [
                {
                  id: 'full' as const,
                  label: pick('🚀 Full Auto Setup', '🚀 全自动一键配齐'),
                },
                {
                  id: 'brain' as const,
                  label: pick('🧠 Brain AI Only', '🧠 仅配置后台 AI 大脑'),
                },
                {
                  id: 'connect' as const,
                  label: pick('🔌 Connect Current Agent', '🔌 仅把当前 AI 工具接入'),
                },
                {
                  id: 'ppm' as const,
                  label: pick('📦 Migrate from Legacy PPM', '📦 从旧版 PPM 只读无损迁移'),
                },
                {
                  id: 'plugin' as const,
                  label: t('system.autopilotScenarioPlugin'),
                },
              ] as const
            ).map((sc) => (
              <button
                key={sc.id}
                type="button"
                className={`sys-scenario-pill${autopilotScenario === sc.id ? ' is-active' : ''}`}
                aria-pressed={autopilotScenario === sc.id}
                onClick={() => setAutopilotScenario(sc.id)}
              >
                {sc.label}
              </button>
            ))}
          </div>

          {autopilotScenario === 'plugin' ? (
            <div className="sys-plugin-slot-bar">
              <span className="sys-plugin-slot-label">{t('system.pluginBuilderSlotsLabel')}</span>
              <div
                className="sys-plugin-slot-chips"
                role="group"
                aria-label={t('system.pluginBuilderSlotsLabel')}
              >
                {(
                  [
                    { id: 'inbox' as const, label: t('system.pluginBuilderSlotInbox') },
                    { id: 'tracker' as const, label: t('system.pluginBuilderSlotTracker') },
                    { id: 'brief' as const, label: t('system.pluginBuilderSlotBrief') },
                    { id: 'lifecycle' as const, label: t('system.pluginBuilderSlotLifecycle') },
                    { id: 'runtime' as const, label: t('system.pluginBuilderSlotRuntime') },
                  ] as const
                ).map((chip) => {
                  const selected = pluginBuilderSlots.includes(chip.id);
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      className={`sys-plugin-slot-chip${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      onClick={() => togglePluginBuilderSlot(chip.id)}
                    >
                      {selected ? '✓ ' : '+ '}
                      {chip.label}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* Live Terminal Watcher Status */}
          {liveUpdateDetected ? (
            <div className="sys-live-status is-detected" role="status">
              <span>✓ {t('system.autopilotDetected')}</span>
            </div>
          ) : liveWatchUntil > Date.now() ? (
            <div className="sys-live-status is-watching" role="status">
              <span className="sys-pulse-dot" />
              <span>{t('system.autopilotListening')}</span>
            </div>
          ) : null}

          {autopilotPreviewOpen ? (
            <pre className="sys-prompt-preview mono">{autopilotPromptText}</pre>
          ) : null}
        </section>
      ) : null}

      {/* Top Readiness Summary Strip (3 Quick-Jump Pills) */}
      <section
        className="sys-readiness-strip"
        aria-label={pick('System Readiness Overview', '系统就绪度总览')}
      >
        <button
          type="button"
          className={`sys-readiness-pill ${connectedAgentCount > 0 ? 'is-ready' : 'is-attention'}`}
          onClick={() => setActiveTab('agents')}
        >
          <span className="sys-readiness-dot" />
          <div className="sys-readiness-body">
            <span className="sys-readiness-label">{t('system.tabAgents')}</span>
            <strong className="mono">
              {connectedAgentCount > 0
                ? pick(`${connectedAgentCount} connected`, `已接入 ${connectedAgentCount} 个`)
                : pick('0 connected · Click to wire →', '未接入 · 点击一键挂载 →')}
            </strong>
          </div>
        </button>

        <button
          type="button"
          className={`sys-readiness-pill ${data.database.projects > 0 ? 'is-ready' : 'is-attention'}`}
          onClick={() => setActiveTab('workspaces')}
        >
          <span className="sys-readiness-dot" />
          <div className="sys-readiness-body">
            <span className="sys-readiness-label">{t('system.tabWorkspaces')}</span>
            <strong className="mono">
              {data.database.projects > 0
                ? pick(
                    `${data.database.projects} repos · ${workspaceRoots.length} root(s)`,
                    `已索引 ${data.database.projects} 仓 · ${workspaceRoots.length} 个目录`,
                  )
                : pick('0 repos · Add folder →', '0 个仓库 · 点击添加目录 →')}
            </strong>
          </div>
        </button>

        <button
          type="button"
          className={`sys-readiness-pill ${
            brainReady
              ? 'is-ready'
              : savedAiConfig?.mode === 'openai-compatible'
                ? 'is-attention'
                : 'is-neutral'
          }`}
          onClick={() => setActiveTab('ai')}
        >
          <span className="sys-readiness-dot" />
          <div className="sys-readiness-body">
            <span className="sys-readiness-label">{t('system.tabAi')}</span>
            <strong className="mono">
              {brainReady
                ? `${pick('Ready', '已就绪')} · ${savedAiConfig?.model}`
                : savedAiConfig?.mode === 'openai-compatible'
                  ? pick('Incomplete · Finish setup →', '配置未完整 · 去完善 →')
                  : pick('Pure-Local Mode (Optional)', '纯本地模式（可按需开启）')}
            </strong>
          </div>
        </button>
      </section>

      {/* 4-Tab Navigation Bar */}
      <div className="sys-tabs" role="tablist" aria-label={t('system.title')}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'agents'}
          className={`sys-tab${activeTab === 'agents' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('agents')}
        >
          <span>{t('system.tabAgents')}</span>
          <span className="sys-tab-count mono">{connectedAgentCount}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'workspaces'}
          className={`sys-tab${activeTab === 'workspaces' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('workspaces')}
        >
          <span>{t('system.tabWorkspaces')}</span>
          <span className="sys-tab-count mono">{data.database.projects}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'ai'}
          className={`sys-tab${activeTab === 'ai' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('ai')}
        >
          <span>{t('system.tabAi')}</span>
          <span className="sys-tab-count mono">
            {brainReady ? 'ON' : 'LOCAL'}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'system'}
          className={`sys-tab${activeTab === 'system' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('system')}
        >
          <span>{t('system.tabSystem')}</span>
        </button>
      </div>

      {/* ============================================================ TAB 1: CODING AGENTS */}
      {activeTab === 'agents' ? (
        <div className="sys-tab-pane" role="tabpanel">
          <section className="system-panel">
            <div className="sys-pane-head">
              <div>
                <h2>
                  {pick(
                    '1-Click Coding Agent Connectors (Zero API Key)',
                    '本地 AI 编程工具一键接入（无需 API Key）',
                  )}
                </h2>
                <p className="muted">
                  {pick(
                    'Mounts stdio MCP (`navmark mcp`) and `<50ms` passive spool hooks directly into agent configs without polluting CLAUDE.md or project files.',
                    '直接向工具配置挂载 stdio MCP (`navmark mcp`) 与 `<50ms` 被动事件钩子，绝不污染项目仓库或往 CLAUDE.md 塞长提示词。',
                  )}
                </p>
              </div>
              <div className="sys-pane-actions">
                {runtimes.length > 0 ? (
                  <label className="sys-inline-select">
                    <span>{pick('Default Runtime:', '默认调度运行时：')}</span>
                    <select
                      value={defaultRuntime}
                      disabled={remoteReadOnly}
                      onChange={(e) => void handleRuntimeChange(e.target.value)}
                    >
                      {runtimes.map((rt) => (
                        <option key={rt.id} value={rt.id}>
                          {resolveText(rt.displayName)}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <button
                  type="button"
                  className="btn"
                  disabled={remoteReadOnly || togglingAgentId !== null}
                  onClick={() => void handleToggleAgent('all', true)}
                >
                  {togglingAgentId === 'all'
                    ? pick('Connecting…', '挂载中…')
                    : detectedAgentCount > 0
                      ? pick(
                          `Connect All Detected (${detectedAgentCount})`,
                          `一键接入全部已检测工具 (${detectedAgentCount})`,
                        )
                      : pick('Connect All', '一键全部接入')}
                </button>
              </div>
            </div>

            {/* 2x2 Agent Cards Grid */}
            <div className="sys-agent-grid">
              {agentCards.map((agent) => {
                const busy = togglingAgentId === agent.id || togglingAgentId === 'all';
                return (
                  <article
                    key={agent.id}
                    className={`sys-agent-card${agent.connected ? ' is-connected' : ''}`}
                  >
                    <div className="sys-agent-card-head">
                      <div>
                        <h3>{agent.label}</h3>
                        <div className="sys-agent-badges">
                          <span
                            className={`sys-mini-badge ${agent.detectedOnMachine ? 'is-detected' : 'is-muted'}`}
                          >
                            {agent.detectedOnMachine
                              ? pick('Detected', '本机已安装')
                              : pick('Not Installed', '未检测到目录')}
                          </span>
                          <span
                            className={`sys-mini-badge ${agent.connected ? 'is-ok' : 'is-off'}`}
                          >
                            {agent.connected
                              ? pick('Connected', '已接入')
                              : pick('Disconnected', '未接入')}
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className={agent.connected ? 'btn btn-quiet' : 'btn'}
                        disabled={remoteReadOnly || busy}
                        onClick={() => void handleToggleAgent(agent.id, !agent.connected)}
                      >
                        {busy
                          ? '…'
                          : agent.connected
                            ? pick('Disconnect', '断开')
                            : pick('Connect', '一键接入')}
                      </button>
                    </div>

                    <p className="sys-agent-mechanism">{resolveText(agent.mechanism)}</p>

                    <div className="sys-agent-wiring mono">
                      <span className={agent.mcpWired ? 'is-wired' : ''}>
                        MCP {agent.mcpWired ? '✓' : '–'}
                      </span>
                      {agent.hooksSupported ? (
                        <span className={agent.hooksWired ? 'is-wired' : ''}>
                          Hooks &lt;50ms {agent.hooksWired ? '✓' : '–'}
                        </span>
                      ) : (
                        <span>Stdio Only</span>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>

          {/* Universal MCP / Any Agent Host Card */}
          <section className="system-panel sys-universal-card">
            <div className="sys-pane-head">
              <div>
                <div className="sys-universal-title-row">
                  <h2>🌐 {t('system.universalTitle')}</h2>
                  <span className="sys-mini-badge is-detected">100% Universal</span>
                </div>
                <p className="muted">{t('system.universalSubtitle')}</p>
              </div>
            </div>

            <div className="sys-universal-modes">
              <div className="sys-universal-mode-card">
                <div className="sys-universal-mode-top">
                  <strong>
                    {pick(
                      'A · Adaptive Self-Connect Prompt',
                      '方式 A · 复制「让当前 Agent 自动接入」指令',
                    )}
                  </strong>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleCopyUniversal('prompt')}
                  >
                    {copiedUniversalMode === 'prompt'
                      ? `✓ ${t('common.copied')}`
                      : pick('Copy Prompt', '复制自适应指令')}
                  </button>
                </div>
                <p className="muted">
                  {pick(
                    'Agent auto-detects built-in host MCP tools (e.g. `add_mcp_server`), merges local MCP config, or falls back to CLI.',
                    '指导目标 Agent 自动识别宿主内置 MCP 注册工具（如 `add_mcp_server`）、无损合并配置文件或回退 CLI 模式。',
                  )}
                </p>
              </div>

              <div className="sys-universal-mode-card">
                <div className="sys-universal-mode-top">
                  <strong>
                    {pick(
                      'B · Standard `mcpServers` JSON',
                      '方式 B · 复制标准 `mcpServers` JSON',
                    )}
                  </strong>
                  <button
                    type="button"
                    className="btn btn-quiet"
                    onClick={() => void handleCopyUniversal('json')}
                  >
                    {copiedUniversalMode === 'json'
                      ? `✓ ${t('common.copied')}`
                      : pick('Copy JSON', '复制 JSON 配置')}
                  </button>
                </div>
                <p className="muted">
                  {pick(
                    'Paste directly into any IDE or desktop client "Add MCP Server" JSON editor.',
                    '可直接粘贴到任意客户端的「Add MCP Server」JSON 配置框。',
                  )}
                </p>
              </div>

              <div className="sys-universal-mode-card">
                <div className="sys-universal-mode-top">
                  <strong>
                    {pick(
                      'C · Single-Line Stdio Command',
                      '方式 C · 复制单行 Stdio 启动命令',
                    )}
                  </strong>
                  <button
                    type="button"
                    className="btn btn-quiet"
                    onClick={() => void handleCopyUniversal('stdio')}
                  >
                    {copiedUniversalMode === 'stdio'
                      ? `✓ ${t('common.copied')}`
                      : pick('Copy Command', '复制单行命令')}
                  </button>
                </div>
                <p className="muted">
                  {pick(
                    'For desktop clients taking a single command string or `claude mcp add` / `codex mcp add`.',
                    '适合只需填写单行启动命令的桌面客户端或命令行快速挂载。',
                  )}
                </p>
              </div>
            </div>

            {!remoteReadOnly ? (
              <details className="sys-advanced-details">
                <summary>
                  {pick('Inspect dynamic MCP snippet / command preview', '查看当前实例动态生成的 MCP 配置预览')}
                </summary>
                <div className="sys-universal-preview-tabs">
                  {(['json', 'stdio', 'prompt'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`chip${universalMode === m ? ' chip-on' : ''}`}
                      onClick={() => setUniversalMode(m)}
                    >
                      {m === 'json' ? 'mcpServers JSON' : m === 'stdio' ? 'Stdio Command' : 'Adaptive Prompt'}
                    </button>
                  ))}
                </div>
                <pre className="sys-code-box mono">{universalSnippetText}</pre>
              </details>
            ) : null}
          </section>
        </div>
      ) : null}

      {/* ============================================================ TAB 2: WORKSPACES */}
      {activeTab === 'workspaces' ? (
        <div className="sys-tab-pane" role="tabpanel">
          <section className="system-panel">
            <div className="sys-pane-head">
              <div>
                <h2>{pick('Tracked Code Directories', '监控中的代码根目录')}</h2>
                <p className="muted">
                  {pick(
                    'NavMark scans Git repositories read-only to build your 3D Solar Atlas, cross-repo topology, and FTS5 docs index.',
                    'NavMark 以 100% 只读方式扫描这些目录下的 Git 仓库，构建三维星图、跨仓拓扑与文档主题索引，绝不改写源码。',
                  )}
                </p>
              </div>
              <div className="sys-pane-actions">
                <label className="sys-inline-select">
                  <span>{pick('Mode:', '模式：')}</span>
                  <select
                    value={scanMode}
                    disabled={remoteReadOnly}
                    onChange={(e) =>
                      void handleScanModeChange(e.target.value as 'local' | 'upload-only')
                    }
                  >
                    <option value="local">{pick('Local Scan', '本机扫描')}</option>
                    <option value="upload-only">{pick('Upload Only', '仅接收上传')}</option>
                  </select>
                </label>
                <button
                  type="button"
                  className="btn btn-quiet"
                  disabled={remoteReadOnly}
                  onClick={() => void openFolderBrowser(currentRoots[0])}
                >
                  📁 {pick('Browse Folders…', '可视化选目录…')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={remoteReadOnly || rescanningWorkspaces || currentRoots.length === 0}
                  onClick={() => void handleRescanWorkspaces()}
                >
                  {rescanningWorkspaces
                    ? pick('Scanning…', '正在扫描索引…')
                    : pick('Rescan Now', '立即重新扫描')}
                </button>
              </div>
            </div>

            {/* Tracked Roots Cards */}
            {workspaceRoots.length === 0 ? (
              <div className="sys-empty-box">
                <p>
                  {pick(
                    'No code directories added yet. Pick a suggested folder below or click "Browse Folders…".',
                    '尚未添加任何代码根目录。请点击下方智能推荐目录或「可视化选目录…」一键添加。',
                  )}
                </p>
              </div>
            ) : (
              <div className="sys-root-list">
                {workspaceRoots.map((root) => (
                  <div key={root.path} className="sys-root-card">
                    <div className="sys-root-info">
                      <div className="sys-root-title-row">
                        <strong className="mono">{root.displayPath}</strong>
                        <span className="sys-mini-badge is-ok mono">
                          {pick(
                            `${root.indexedRepoCount} indexed`,
                            `已索引 ${root.indexedRepoCount} 仓`,
                          )}
                        </span>
                        {root.diskRepoCount > root.indexedRepoCount ? (
                          <span className="sys-mini-badge is-detected mono">
                            {pick(
                              `${root.diskRepoCount} on disk`,
                              `磁盘检测到 ${root.diskRepoCount} 仓`,
                            )}
                          </span>
                        ) : null}
                        {!root.exists ? (
                          <span className="sys-mini-badge is-warn">
                            {pick('Not found on disk', '目录当前不存在')}
                          </span>
                        ) : null}
                      </div>
                      {root.displayPath !== root.path ? (
                        <small className="muted mono">{root.path}</small>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      className="btn btn-quiet sys-remove-btn"
                      disabled={remoteReadOnly || savingWorkspace}
                      onClick={() => void handleRemoveWorkspaceRoot(root.path)}
                    >
                      {pick('Remove', '移除')}
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Smart 1-Click Suggestion Chips */}
            {suggestedRoots.length > 0 && !remoteReadOnly ? (
              <div className="sys-suggestions-bar">
                <span className="sys-suggestions-label">
                  {pick('Detected on your machine:', '本机智能发现代码目录：')}
                </span>
                <div className="sys-suggestion-chips">
                  {suggestedRoots.map((sug) => (
                    <button
                      key={sug.path}
                      type="button"
                      className="sys-suggestion-chip mono"
                      disabled={savingWorkspace}
                      onClick={() => void handleAddWorkspaceRoot(sug.path)}
                    >
                      + {sug.displayPath}{' '}
                      <span className="sys-chip-sub">
                        {sug.isGitRepo
                          ? '[Git Repo]'
                          : pick(`(${sug.childGitRepoCount} repos)`, `(${sug.childGitRepoCount} 个仓库)`)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {/* Direct Path Fallback Input */}
            {!remoteReadOnly ? (
              <form
                className="sys-inline-add-row"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleAddWorkspaceRoot(directRootInput);
                }}
              >
                <input
                  className="input mono"
                  value={directRootInput}
                  onChange={(e) => setDirectRootInput(e.target.value)}
                  placeholder={pick(
                    'Or paste a folder path directly, e.g. ~/code or ~/Projects',
                    '或直接输入目录路径（支持 ~），例如 ~/code 或 ~/Projects',
                  )}
                />
                <button
                  type="submit"
                  className="btn btn-quiet"
                  disabled={savingWorkspace || !directRootInput.trim()}
                >
                  + {pick('Add Folder', '添加目录')}
                </button>
              </form>
            ) : null}
          </section>
        </div>
      ) : null}

      {/* ============================================================ TAB 3: BRAIN AI */}
      {activeTab === 'ai' ? (
        <div className="sys-tab-pane" role="tabpanel">
          {/* Side-by-side Zero-LLM vs Brain AI Comparison */}
          <section className="sys-ai-compare">
            <div className="sys-ai-compare-card">
              <span className="sys-mini-badge is-ok">
                {pick('Works 100% Without AI · Zero Key', '不配 AI 也能 100% 满血工作')}
              </span>
              <p>
                {pick(
                  '3D Solar Atlas, MCP Context Handoff, Built-in FTS5 Session History Search, and Host-Attested Verification.',
                  '三维项目星图、MCP 上下文接力、内置 FTS5 本地历史会话检索、防伪宿主鉴证台账。',
                )}
              </p>
            </div>
            <div className="sys-ai-compare-card is-accent">
              <span className="sys-mini-badge is-detected">
                {pick('Unlocked by Brain AI (Optional)', '开启增强大脑后额外解锁')}
              </span>
              <p>
                {pick(
                  '1-Minute Plain Feature/Bug Briefs, Cross-Doc Topic Synthesis, Signal Inbox Triage, and Auto Rule Distillation.',
                  '一分钟人话需求/Bug 简报、跨文档主题深度综述、收件箱智能分诊、历史 Bug 自动提炼防呆规则。',
                )}
              </p>
            </div>
          </section>

          {/* Visual Provider Preset Cards */}
          <section className="system-panel">
            <div className="sys-pane-head">
              <div>
                <h2>{pick('Choose Provider Preset', '选择模型服务商预设')}</h2>
                <p className="muted">
                  {pick(
                    'Click any card to auto-fill Base URL and recommended models. API keys are locked in a local 0600 file and never stored in SQLite or config.json.',
                    '点选卡片即可自动填好接口地址与推荐模型；API Key 仅保存在本机 0600 权限密钥文件中，绝不写入数据库或 config.json。',
                  )}
                </p>
              </div>
              {localProbe?.localOllamaDetected ? (
                <span className="sys-ollama-live-pill">
                  ● {pick('Local Ollama Detected!', '已检测到本机运行中 Ollama！')}
                </span>
              ) : null}
            </div>

            <div className="sys-preset-grid" role="radiogroup" aria-label={t('system.ai')}>
              {AI_PROVIDER_PRESETS.map((preset) => {
                const active = selectedPreset === preset.id;
                const isOllamaLive =
                  preset.id === 'ollama' && Boolean(localProbe?.localOllamaDetected);
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={remoteReadOnly}
                    className={`sys-preset-card${active ? ' is-active' : ''}`}
                    onClick={() => handleSelectPreset(preset.id)}
                  >
                    <div className="sys-preset-top">
                      <strong>{resolveText(preset.label)}</strong>
                      {isOllamaLive ? (
                        <span className="sys-mini-badge is-ok">
                          ● {pick('Running', '运行中')}
                        </span>
                      ) : preset.badge ? (
                        <span className="sys-mini-badge is-detected">
                          {resolveText(preset.badge)}
                        </span>
                      ) : null}
                    </div>
                    <p className="sys-preset-desc">{resolveText(preset.description)}</p>
                  </button>
                );
              })}
            </div>

            {/* Endpoint, Model & Vault Inputs (when enabled) */}
            {selectedPreset !== 'disabled' ? (
              <div className="sys-ai-config-fields">
                <div className="sys-ai-row-2">
                  <div className="field">
                    <label className="field-label" htmlFor="sys-ai-baseurl">
                      {pick('Base URL (OpenAI-compatible)', '接口地址 (Base URL)')}
                    </label>
                    <input
                      id="sys-ai-baseurl"
                      className="input mono"
                      disabled={remoteReadOnly}
                      value={baseUrl}
                      onChange={(e) => {
                        aiFormDirtyRef.current = true;
                        setBaseUrl(e.target.value);
                        setAiTestResult(null);
                      }}
                      placeholder="https://api.deepseek.com/v1"
                    />
                  </div>

                  <div className="field">
                    <div className="sys-label-row">
                      <label className="field-label" htmlFor="sys-ai-model">
                        {pick('Model ID', '模型名称 (Model)')}
                      </label>
                      <button
                        type="button"
                        className="sys-link-btn"
                        disabled={remoteReadOnly || fetchingModels || !baseUrl.trim()}
                        onClick={() => void handleFetchModels()}
                      >
                        {fetchingModels
                          ? pick('Fetching…', '拉取中…')
                          : `↻ ${pick('Fetch Models', '从接口拉取模型列表')}`}
                      </button>
                    </div>
                    <input
                      id="sys-ai-model"
                      list="navmark-ai-models-list"
                      className="input mono"
                      disabled={remoteReadOnly}
                      value={model}
                      onChange={(e) => {
                        aiFormDirtyRef.current = true;
                        setModel(e.target.value);
                        setAiTestResult(null);
                      }}
                      placeholder="deepseek-chat"
                    />
                    <datalist id="navmark-ai-models-list">
                      {candidateModels.map((m) => (
                        <option key={m} value={m} />
                      ))}
                    </datalist>
                  </div>
                </div>

                {/* Clickable Recommended / Fetched Model Chips */}
                {candidateModels.length > 0 ? (
                  <div className="sys-model-chips">
                    <span className="muted">
                      {fetchedModels.length > 0
                        ? pick('Available models:', '可选模型（点击即填）：')
                        : pick('Recommended models:', '推荐模型（点击即填）：')}
                    </span>
                    {candidateModels.slice(0, 16).map((m) => (
                      <button
                        key={m}
                        type="button"
                        disabled={remoteReadOnly}
                        className={`sys-model-chip mono${model === m ? ' is-selected' : ''}`}
                        onClick={() => {
                          aiFormDirtyRef.current = true;
                          setModel(m);
                          setAiTestResult(null);
                        }}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                ) : null}

                {/* Direct Masked API Key Vault */}
                <div className="sys-vault-box">
                  <div className="sys-label-row">
                    <label className="field-label" htmlFor="sys-ai-apikey">
                      {pick('API Key (Local 0600 Vault)', 'API 密钥（本机 0600 安全托管）')}
                    </label>
                    <div className="sys-key-status-group">
                      {aiKey.hasKey && aiKey.source === 'managed_file' ? (
                        <>
                          <span className="sys-mini-badge is-ok mono">
                            {pick('Saved securely (0600):', '已加密托管 (0600):')}{' '}
                            {aiKey.maskedPreview}
                          </span>
                          {!remoteReadOnly ? (
                            <button
                              type="button"
                              className="sys-link-btn is-danger"
                              disabled={savingAi}
                              onClick={() => void handleSaveAiSettings(true)}
                            >
                              {pick('Clear Key', '清除密钥')}
                            </button>
                          ) : null}
                        </>
                      ) : aiKey.hasKey && aiKey.source === 'custom_file' ? (
                        <span className="sys-mini-badge is-ok mono">
                          {pick('Custom file:', '自定义密钥文件:')} {aiKey.maskedPreview}
                        </span>
                      ) : aiKey.hasKey && aiKey.source === 'env' ? (
                        <span className="sys-mini-badge is-detected mono">
                          {pick('Auto-detected from env', '自动读取环境变量')} ({aiKey.envVarName}
                          : {aiKey.maskedPreview})
                        </span>
                      ) : selectedPreset === 'ollama' ? (
                        <span className="sys-mini-badge is-muted">
                          {pick('No key needed for local Ollama', '本机 Ollama 无需填写密钥')}
                        </span>
                      ) : (
                        <span className="sys-mini-badge is-muted">
                          {pick('No API key saved yet', '尚未保存密钥')}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="sys-password-row">
                    <input
                      id="sys-ai-apikey"
                      type={showApiKey ? 'text' : 'password'}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={remoteReadOnly}
                      className="input mono"
                      value={apiKeyDraft}
                      onChange={(e) => {
                        aiFormDirtyRef.current = true;
                        setApiKeyDraft(e.target.value);
                        setAiTestResult(null);
                      }}
                      placeholder={
                        aiKey.hasKey
                          ? pick(
                              'Leave blank to keep existing key, or paste a new key to overwrite',
                              '留空则继续使用已保存的密钥；粘贴新密钥即可覆盖更新',
                            )
                          : selectedPreset === 'ollama'
                            ? pick('Optional for local Ollama', '本机 Ollama 可留空不填')
                            : pick(
                                'Paste sk-... key directly (written to ~/.navmark/secrets/ai.token with chmod 0600)',
                                '直接粘贴 sk-... 密钥（自动以 0600 权限写入本地托管密钥文件）',
                              )
                      }
                    />
                    <button
                      type="button"
                      className="btn btn-quiet"
                      disabled={remoteReadOnly || !apiKeyDraft}
                      onClick={() => setShowApiKey((v) => !v)}
                    >
                      {showApiKey ? pick('Hide', '隐藏') : pick('Show', '显示')}
                    </button>
                  </div>

                  <details className="sys-advanced-details">
                    <summary>
                      {pick(
                        'Advanced: Use external custom token file path',
                        '高级选项：指定外部自定义凭证文件路径',
                      )}
                    </summary>
                    <div className="field" style={{ marginTop: 8, marginBottom: 0 }}>
                      <input
                        className="input mono"
                        disabled={remoteReadOnly}
                        value={customTokenFile}
                        onChange={(e) => {
                          aiFormDirtyRef.current = true;
                          setCustomTokenFile(e.target.value);
                        }}
                        placeholder={pick(
                          'Optional custom token file path (leave empty to use managed vault)',
                          '可选外部凭证文件路径（留空则使用 NavMark 默认托管密钥库）',
                        )}
                      />
                    </div>
                  </details>
                </div>
              </div>
            ) : null}

            {/* Inline Connectivity Test Diagnostic Banner */}
            {aiTestResult ? (
              <div
                className={`sys-ai-test-banner ${aiTestResult.ok ? 'is-ok' : 'is-err'}`}
                role="status"
              >
                {aiTestResult.ok ? (
                  <div>
                    <strong>
                      ✓ {pick('Connected', '连通成功')} ·{' '}
                      <code className="mono">{aiTestResult.model}</code> ·{' '}
                      <span className="mono">{aiTestResult.latencyMs}ms</span>
                    </strong>
                    {aiTestResult.text ? (
                      <span className="muted"> — &ldquo;{aiTestResult.text}&rdquo;</span>
                    ) : null}
                  </div>
                ) : (
                  <div>
                    <strong>
                      ✕ {pick('Connection Failed', '连接未通过')}
                      {aiTestResult.latencyMs ? ` (${aiTestResult.latencyMs}ms)` : ''}
                    </strong>
                    {aiTestResult.error ? <p>{aiTestResult.error}</p> : null}
                    {aiTestResult.hint ? (
                      <p className="sys-ai-hint">💡 {aiTestResult.hint}</p>
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}

            {/* Bottom Action Bar */}
            <div className="sys-action-bar">
              {selectedPreset !== 'disabled' ? (
                <button
                  type="button"
                  className="btn btn-quiet"
                  disabled={remoteReadOnly || testingAi || !baseUrl.trim() || !model.trim()}
                  onClick={() => void handleTestAiDraft()}
                >
                  {testingAi
                    ? pick('Testing…', '正在测试…')
                    : pick('Test Connection', '测试连通性')}
                </button>
              ) : null}
              <button
                type="button"
                className="btn"
                disabled={
                  remoteReadOnly ||
                  savingAi ||
                  (selectedPreset !== 'disabled' && (!baseUrl.trim() || !model.trim()))
                }
                onClick={() => void handleSaveAiSettings(false)}
              >
                {savingAi
                  ? pick('Saving…', '保存中…')
                  : selectedPreset === 'disabled'
                    ? pick('Save Pure-Local Mode', '保存为纯本地模式')
                    : pick('Save AI Settings', '保存 AI 大脑设置')}
              </button>
            </div>
          </section>

          {/* Session Capability Eval & Opt-In Cross-Model Blind Review */}
          <section className="system-panel eval-sys-panel" aria-label={t('eval.title')}>
            <div className="system-panel-head">
              <div>
                <h2>{t('eval.title')}</h2>
                <p className="muted" style={{ margin: '4px 0 0' }}>
                  {t('eval.subtitle')}
                </p>
              </div>
              <span className="sys-mini-badge mono is-ok">
                {(evalInfo?.eval.judges.length ?? 0) > 0
                  ? pick('Tier C · Multi-Model Jury', '档位 C · 多模型陪审团')
                  : evalCliCrossJudge
                    ? pick('Tier B · CLI Cross-Judge', '档位 B · 双 CLI 互评')
                    : pick('Tier A · Pure Local (0-Token)', '档位 A · 纯本地零外发')}
              </span>
            </div>

            <div className="eval-sys-cli-strip">
              <div className="eval-sys-cli-badges">
                <span
                  className={`sys-mini-badge mono ${
                    evalInfo?.cliAvailability?.claudeCli.available ? 'is-ok' : 'is-warn'
                  }`}
                >
                  Claude CLI:{' '}
                  {evalInfo?.cliAvailability?.claudeCli.available
                    ? pick('Ready', '就绪')
                    : pick('Not detected', '未检测到')}
                </span>
                <span
                  className={`sys-mini-badge mono ${
                    evalInfo?.cliAvailability?.codexCli.available ? 'is-ok' : 'is-warn'
                  }`}
                >
                  Codex CLI:{' '}
                  {evalInfo?.cliAvailability?.codexCli.available
                    ? pick('Ready', '就绪')
                    : pick('Not detected', '未检测到')}
                </span>
                {evalInfo?.tokenBudget ? (
                  <span className="sys-mini-badge mono">
                    {pick('Today Eval Tokens', '今日评测消耗')}:{' '}
                    {evalInfo.tokenBudget.todayUsed.toLocaleString('en-US')} /{' '}
                    {evalInfo.tokenBudget.dailyLimit.toLocaleString('en-US')}
                  </span>
                ) : null}
              </div>
            </div>

            {!remoteReadOnly ? (
              <div className="eval-sys-form">
                <label className="sys-check-toggle">
                  <input
                    type="checkbox"
                    checked={evalEnabled}
                    onChange={(e) => setEvalEnabled(e.target.checked)}
                  />
                  <span>
                    {pick(
                      'Enable automatic session evaluation on session-end gate',
                      '启用收工门禁自动会话能力体检（默认档位 A 零 Token）',
                    )}
                  </span>
                </label>

                <label className="sys-check-toggle eval-optin-toggle">
                  <input
                    type="checkbox"
                    checked={evalCliCrossJudge}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setEvalCliCrossJudge(next);
                      void handleSaveEvalSettings({ cliCrossJudge: next });
                    }}
                  />
                  <span>
                    <strong>{t('eval.cliCrossJudge')}</strong>
                    <small className="muted" style={{ display: 'block', marginTop: 2 }}>
                      {t('eval.cliCrossJudgeHint')}
                    </small>
                  </span>
                </label>

                <div className="sys-ai-row-2">
                  <div className="field">
                    <label htmlFor="eval-idle-min">
                      {pick('Session-End Idle Gate (minutes)', '静默收工门禁（分钟）')}
                    </label>
                    <input
                      id="eval-idle-min"
                      type="number"
                      min={1}
                      max={240}
                      className="input mono"
                      value={evalIdleMinutes}
                      onChange={(e) => setEvalIdleMinutes(Number(e.target.value))}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="eval-min-diff">
                      {pick('Min Difficulty for Blind Judges', '盲审最低客观难度')}
                    </label>
                    <select
                      id="eval-min-diff"
                      className="select mono"
                      value={evalMinDifficulty}
                      onChange={(e) =>
                        setEvalMinDifficulty(e.target.value as EvalDifficultyTier)
                      }
                    >
                      <option value="L1">L1+</option>
                      <option value="L2">L2+ (Recommended)</option>
                      <option value="L3">L3+</option>
                      <option value="L4">L4 Only</option>
                    </select>
                  </div>
                </div>

                <div className="field">
                  <label htmlFor="eval-daily-limit">{t('eval.budgetIsolated')}</label>
                  <input
                    id="eval-daily-limit"
                    type="number"
                    min={0}
                    step={100000}
                    className="input mono"
                    value={evalDailyTokenLimit}
                    onChange={(e) => setEvalDailyTokenLimit(Number(e.target.value))}
                  />
                </div>

                <div className="sys-ai-row-2">
                  <div className="field">
                    <label className="checkbox-line" htmlFor="eval-auto-escalate">
                      <input
                        id="eval-auto-escalate"
                        type="checkbox"
                        checked={evalAutoEscalateMustFix}
                        onChange={(e) => setEvalAutoEscalateMustFix(e.target.checked)}
                      />
                      <span>
                        {pick(
                          'Auto-promote high-confidence Must-Fix defects into Bug & dispatch session',
                          '高危缺陷（必须修复）自动转为 Bug 并派单核实修复',
                        )}
                      </span>
                    </label>
                    <small className="muted">
                      {pick(
                        'Launches a verification-first session (confirms source before editing, depth=1 anti-loop, never git push).',
                        '跨家族评委高置信发现必须修复缺陷时，自动建高优 Bug 并调起会话先核实源码再修复验证（深度 1 防套娃，绝不 push）。',
                      )}
                    </small>
                  </div>
                  <div className="field">
                    <label htmlFor="eval-auto-escalate-limit">
                      {pick('Daily Auto-Escalation Cap', '高危缺陷每日自动派单上限')}
                    </label>
                    <input
                      id="eval-auto-escalate-limit"
                      type="number"
                      min={0}
                      max={20}
                      className="input mono"
                      value={evalAutoEscalateDailyLimit}
                      onChange={(e) => setEvalAutoEscalateDailyLimit(Number(e.target.value))}
                    />
                  </div>
                </div>

                {/* Cross-Family Blind Judge Pool Management (#7) */}
                <div className="eval-judges-editor">
                  <div className="eval-judges-editor-head">
                    <strong>{pick('Configured Blind Judges', '跨家族盲审评委列表')}</strong>
                    <span className="muted" style={{ fontSize: 12 }}>
                      {pick(
                        'Configure OpenAI-compatible API judges or local CLI judges. Never writes raw API keys — reference an env var name.',
                        '支持添加 OpenAI 兼容接口评委或本地 CLI 评委；密钥通过环境变量名引用，不在配置中存明文。',
                      )}
                    </span>
                  </div>

                  {evalJudges.length === 0 ? (
                    <p className="muted" style={{ margin: '6px 0', fontSize: 12.5 }}>
                      {pick(
                        'No custom judges configured yet.',
                        '暂未添加自定义评委。',
                      )}
                    </p>
                  ) : (
                    <ul className="eval-judges-list">
                      {evalJudges.map((j) => (
                        <li key={j.id} className="eval-judge-row">
                          <div className="eval-judge-row-info">
                            <span className="mono"><strong>{j.model}</strong></span>
                            <span className="badge mono">{j.kind}</span>
                            {j.family ? <span className="badge mono">{j.family}</span> : null}
                            {j.baseUrl ? <span className="muted mono">{j.baseUrl}</span> : null}
                            {j.envVar ? (
                              <span className="muted mono">${j.envVar}</span>
                            ) : null}
                          </div>
                          <button
                            type="button"
                            className="btn btn-quiet"
                            disabled={savingEval}
                            onClick={() => void handleRemoveEvalJudge(j.id)}
                          >
                            {pick('Remove', '删除')}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}

                  <div className="eval-judge-add-form">
                    <select
                      className="select mono"
                      aria-label={pick('Judge type', '评委类型')}
                      value={newJudgeKind}
                      onChange={(e) => setNewJudgeKind(e.target.value as EvalJudgeConfig['kind'])}
                    >
                      <option value="openai-compatible">openai-compatible</option>
                      <option value="claude-cli">claude-cli</option>
                      <option value="codex-cli">codex-cli</option>
                    </select>
                    <input
                      type="text"
                      className="input mono"
                      aria-label={pick('Judge model ID', '评委模型名称')}
                      placeholder={pick('Model ID (e.g. gpt-6.1-terra)', '模型名（如 gpt-6.1-terra）')}
                      value={newJudgeModel}
                      onChange={(e) => setNewJudgeModel(e.target.value)}
                    />
                    <select
                      className="select mono"
                      aria-label={pick('Model family', '模型家族')}
                      value={newJudgeFamily}
                      onChange={(e) => setNewJudgeFamily(e.target.value as EvalModelFamily | '')}
                    >
                      <option value="">{pick('Auto family', '自动识别家族')}</option>
                      <option value="openai">openai</option>
                      <option value="anthropic">anthropic</option>
                      <option value="google">google</option>
                      <option value="deepseek">deepseek</option>
                      <option value="qwen">qwen</option>
                      <option value="other">other</option>
                    </select>
                    {newJudgeKind === 'openai-compatible' ? (
                      <>
                        <input
                          type="url"
                          className="input mono"
                          aria-label={pick('API Base URL', '接口地址 Base URL')}
                          placeholder={pick('Base URL (https://.../v1)', '接口地址（https://.../v1）')}
                          value={newJudgeBaseUrl}
                          onChange={(e) => setNewJudgeBaseUrl(e.target.value)}
                        />
                        <input
                          type="text"
                          className="input mono"
                          aria-label={pick('API Key Env Var', '密钥环境变量名')}
                          placeholder={pick('Env var (e.g. OPENAI_API_KEY)', '环境变量名（如 OPENAI_API_KEY）')}
                          value={newJudgeEnvVar}
                          onChange={(e) => setNewJudgeEnvVar(e.target.value)}
                        />
                      </>
                    ) : null}
                    <button
                      type="button"
                      className="btn"
                      disabled={savingEval || !newJudgeModel.trim()}
                      onClick={() => void handleAddEvalJudge()}
                    >
                      {pick('Add Judge', '添加评委')}
                    </button>
                  </div>
                </div>

                <div className="sys-action-bar">
                  <button
                    type="button"
                    className="btn"
                    disabled={savingEval}
                    onClick={() => void handleSaveEvalSettings()}
                  >
                    {savingEval
                      ? pick('Saving…', '保存中…')
                      : pick('Save Eval Settings', '保存评测设置')}
                  </button>
                </div>
              </div>
            ) : null}
          </section>
        </div>
      ) : null}

      {/* ============================================================ TAB 4: SYSTEM & PLUGINS */}
      {activeTab === 'system' ? (
        <div className="sys-tab-pane" role="tabpanel">
          {/* Appearance & Language */}
          <section className="system-panel sys-theme-panel" aria-label={t('system.appearance')}>
            <div className="sys-theme-head">
              <h2>
                {t('system.appearance')} · {t('system.language')}
              </h2>
              <span className="sys-theme-badge">
                {theme === 'dark' ? 'DARK CAD' : 'LIGHT CAD'} · {locale.toUpperCase()}
              </span>
            </div>
            <p className="muted">{t('system.languageHint')}</p>

            <div
              className="segmented-control"
              role="group"
              aria-label={t('system.language')}
              style={{ marginTop: 4, marginBottom: 10, display: 'inline-flex' }}
            >
              <button
                type="button"
                className={locale === 'en' ? 'segment-active' : ''}
                aria-pressed={locale === 'en'}
                onClick={() => void handleSelectLocale('en')}
              >
                English
              </button>
              <button
                type="button"
                className={locale === 'zh-CN' ? 'segment-active' : ''}
                aria-pressed={locale === 'zh-CN'}
                onClick={() => void handleSelectLocale('zh-CN')}
              >
                简体中文
              </button>
            </div>

            <div className="sys-theme-grid" role="group" aria-label={t('system.theme')}>
              <button
                type="button"
                className={`sys-theme-card${theme === 'light' ? ' is-active' : ''}`}
                aria-pressed={theme === 'light'}
                onClick={() => setTheme('light')}
              >
                <div className="sys-theme-card-top">
                  <span className="sys-theme-card-title">{t('system.themeLight')}</span>
                  <span className="sys-theme-badge">
                    {theme === 'light' ? pick('Active', '使用中') : pick('Select', '切换')}
                  </span>
                </div>
                <p className="sys-theme-desc">
                  {pick(
                    'Anodized silver shell and crisp blueprint paper surface with high-contrast engineering blue & signal orange.',
                    '阳极氧化冷银外壳与纯净白纸图纸底板，高对比工业工程蓝与信号橙，适合日常长时间浏览。',
                  )}
                </p>
                <div className="sys-theme-swatches" aria-hidden="true">
                  <span className="sys-theme-swatch sys-theme-swatch-light-bg" />
                  <span className="sys-theme-swatch sys-theme-swatch-light-surface" />
                  <span className="sys-theme-swatch sys-theme-swatch-light-accent" />
                  <span className="sys-theme-swatch sys-theme-swatch-light-orange" />
                  <span className="sys-theme-swatch sys-theme-swatch-light-ok" />
                </div>
              </button>

              <button
                type="button"
                className={`sys-theme-card${theme === 'dark' ? ' is-active' : ''}`}
                aria-pressed={theme === 'dark'}
                onClick={() => setTheme('dark')}
              >
                <div className="sys-theme-card-top">
                  <span className="sys-theme-card-title">{t('system.themeDark')}</span>
                  <span className="sys-theme-badge">
                    {theme === 'dark' ? pick('Active', '使用中') : pick('Select', '切换')}
                  </span>
                </div>
                <p className="sys-theme-desc">
                  {pick(
                    'Matte graphite blueprint surface and low-glare carbon panels with zero neon bloom.',
                    '哑光石墨图纸底板与低眩光碳灰面板，零霓虹辉光，保持克制清晰的高亮层次。',
                  )}
                </p>
                <div className="sys-theme-swatches" aria-hidden="true">
                  <span className="sys-theme-swatch sys-theme-swatch-dark-bg" />
                  <span className="sys-theme-swatch sys-theme-swatch-dark-surface" />
                  <span className="sys-theme-swatch sys-theme-swatch-dark-accent" />
                  <span className="sys-theme-swatch sys-theme-swatch-dark-orange" />
                  <span className="sys-theme-swatch sys-theme-swatch-dark-ok" />
                </div>
              </button>
            </div>
          </section>

          {/* Visual Plugin Manager */}
          <section className="system-panel" aria-label={t('system.plugins')}>
            <div className="system-panel-head">
              <div>
                <h2>{t('system.plugins')}</h2>
                <p className="muted" style={{ margin: '4px 0 0' }}>
                  {pick(
                    'Extend Inbox webhooks, issue trackers, and agent runtimes via isolated NavMarkPlugin packages.',
                    '通过故障隔离的 NavMarkPlugin 扩展外部收件箱信号源、工单链接与执行运行时。',
                  )}
                </p>
              </div>
              <span className="badge mono">{plugins.length}</span>
            </div>

            {!remoteReadOnly ? (
              <div
                className="sys-plugin-builder-box"
                aria-label={t('system.pluginBuilderTitle')}
              >
                <div className="sys-plugin-builder-top">
                  <div className="sys-plugin-builder-copy">
                    <span className="sys-autopilot-eyebrow">
                      ✦ {t('system.pluginBuilderEyebrow')}
                    </span>
                    <h3>{t('system.pluginBuilderTitle')}</h3>
                    <p className="muted">{t('system.pluginBuilderSubtitle')}</p>
                  </div>
                  <div className="sys-plugin-builder-actions">
                    <button
                      type="button"
                      className={`btn sys-autopilot-btn${pluginBuilderCopied ? ' is-copied' : ''}`}
                      onClick={() => void handleCopyPluginBuilder()}
                    >
                      {pluginBuilderCopied
                        ? `✓ ${t('system.pluginBuilderCopied')}`
                        : t('system.pluginBuilderCopy')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-quiet sys-autopilot-preview-toggle"
                      aria-expanded={pluginBuilderPreviewOpen}
                      onClick={() => setPluginBuilderPreviewOpen((v) => !v)}
                    >
                      {pluginBuilderPreviewOpen
                        ? `${t('system.pluginBuilderHidePreview')} ▴`
                        : `${t('system.pluginBuilderPreview')} ▾`}
                    </button>
                  </div>
                </div>

                <div className="sys-plugin-slot-bar">
                  <span className="sys-plugin-slot-label">
                    {t('system.pluginBuilderSlotsLabel')}
                  </span>
                  <div
                    className="sys-plugin-slot-chips"
                    role="group"
                    aria-label={t('system.pluginBuilderSlotsLabel')}
                  >
                    {(
                      [
                        { id: 'inbox' as const, label: t('system.pluginBuilderSlotInbox') },
                        { id: 'tracker' as const, label: t('system.pluginBuilderSlotTracker') },
                        { id: 'brief' as const, label: t('system.pluginBuilderSlotBrief') },
                        { id: 'lifecycle' as const, label: t('system.pluginBuilderSlotLifecycle') },
                        { id: 'runtime' as const, label: t('system.pluginBuilderSlotRuntime') },
                      ] as const
                    ).map((chip) => {
                      const selected = pluginBuilderSlots.includes(chip.id);
                      return (
                        <button
                          key={chip.id}
                          type="button"
                          className={`sys-plugin-slot-chip${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          onClick={() => togglePluginBuilderSlot(chip.id)}
                        >
                          {selected ? '✓ ' : '+ '}
                          {chip.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {pluginBuilderPreviewOpen ? (
                  <pre className="sys-prompt-preview mono">{pluginBuilderPromptText}</pre>
                ) : null}
              </div>
            ) : null}

            {plugins.length === 0 && configuredPlugins.length === 0 ? (
              <p className="muted" style={{ marginTop: 10 }}>
                {t('system.noPlugins')}
              </p>
            ) : (
              <div className="sys-plugin-cards">
                {plugins.map((pl) => {
                  const adapters = pl.adapters ?? {
                    inboxSources: [],
                    issueTrackers: [],
                    agentRuntimes: [],
                    hasReranker: false,
                    hasBriefExtractor: false,
                    hasLifecyclePolicy: false,
                    launchTargets: [],
                  };
                  const adapterSummary = [
                    adapters.inboxSources.length
                      ? `inbox: ${adapters.inboxSources.join(', ')}`
                      : null,
                    adapters.issueTrackers.length
                      ? `tracker: ${adapters.issueTrackers.join(', ')}`
                      : null,
                    adapters.agentRuntimes.length
                      ? `runtime: ${adapters.agentRuntimes.join(', ')}`
                      : null,
                    adapters.hasReranker ? 'reranker' : null,
                    adapters.hasBriefExtractor ? 'briefExtractor' : null,
                    adapters.hasLifecyclePolicy ? 'lifecyclePolicy' : null,
                  ]
                    .filter(Boolean)
                    .join(' · ');

                  const pluginTitle =
                    pl.name ??
                    (pl as unknown as { displayName?: LocalizedText }).displayName ??
                    pl.id;
                  const pluginSource = pl.source ?? 'config';
                  const isActive =
                    pl.status === 'active' || (pl.status as string) === 'loaded';

                  const matchingEntry = configuredPlugins.find(
                    (entry) => entry.package === pl.id || entry.package.includes(pl.id),
                  );

                  return (
                    <div key={pl.id} className="sys-root-card">
                      <div className="sys-root-info">
                        <div className="sys-root-title-row">
                          <strong>{resolveText(pluginTitle)}</strong>
                          <code className="mono">
                            {pl.id}@{pl.version || '0.0.0'}
                          </code>
                          <span
                            className={`sys-mini-badge ${isActive ? 'is-ok' : 'is-warn'}`}
                          >
                            {isActive ? 'active' : (pl.status ?? 'error')}
                          </span>
                        </div>
                        <small className="muted">
                          [{pluginSource}] {adapterSummary || pick('core hooks', '基础扩展')}
                          {pl.error ? ` — ${pl.error}` : ''}
                        </small>
                      </div>
                      {matchingEntry && !remoteReadOnly ? (
                        <button
                          type="button"
                          className="btn btn-quiet sys-remove-btn"
                          disabled={savingPlugins}
                          onClick={() =>
                            void handleUpdatePlugins(
                              configuredPlugins
                                .map((p) => p.package)
                                .filter((pkg) => pkg !== matchingEntry.package),
                            )
                          }
                        >
                          {pick('Remove', '移除')}
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}

            {!remoteReadOnly ? (
              <form
                className="sys-inline-add-row"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!newPluginInput.trim()) return;
                  void handleUpdatePlugins([
                    ...configuredPlugins.map((p) => p.package),
                    newPluginInput.trim(),
                  ]);
                }}
              >
                <input
                  className="input mono"
                  value={newPluginInput}
                  onChange={(e) => setNewPluginInput(e.target.value)}
                  placeholder={pick(
                    'npm package name or local plugin path (e.g. navmark-plugin-linear)',
                    '输入 npm 插件包名或本地路径（如 navmark-plugin-linear）',
                  )}
                />
                <button
                  type="submit"
                  className="btn btn-quiet"
                  disabled={savingPlugins || !newPluginInput.trim()}
                >
                  + {pick('Add Plugin', '添加插件')}
                </button>
              </form>
            ) : null}
          </section>

          {/* Daily Scheduled Maintenance */}
          <section className="system-panel">
            <div className="system-panel-head">
              <div>
                <h2>{pick('Daily Scheduled Maintenance', '每日自动巡检与维护')}</h2>
                <p className="muted" style={{ margin: '4px 0 0' }}>
                  {pick(
                    'Runs incremental repo sync, topic compilation, and self-heal checks during off-hours.',
                    '闲时自动执行仓库增量同步、文档主题整理与数据一致性自愈巡检。',
                  )}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-quiet"
                disabled={runningMaintenance || Boolean(maintenance?.state.runningId)}
                onClick={() => void handleRunMaintenanceNow()}
              >
                {maintenance?.state.runningId
                  ? pick('Running…', '运行中…')
                  : runningMaintenance
                    ? pick('Starting…', '启动中…')
                    : pick('Run Now', '立即运行一次')}
              </button>
            </div>

            {!remoteReadOnly ? (
              <div className="sys-schedule-controls">
                <label className="sys-check-toggle">
                  <input
                    type="checkbox"
                    checked={scheduleEnabled}
                    onChange={(e) => setScheduleEnabled(e.target.checked)}
                  />
                  <span>
                    {pick('Enable daily scheduled maintenance', '启用每日定时巡检与自动同步')}
                  </span>
                </label>
                <input
                  type="time"
                  className="input mono sys-time-input"
                  value={scheduleTime}
                  onChange={(e) => setScheduleTime(e.target.value)}
                />
                <input
                  className="input mono sys-tz-input"
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  placeholder="UTC"
                />
                <button
                  type="button"
                  className="btn"
                  disabled={savingSchedule}
                  onClick={() => void handleSaveSchedule()}
                >
                  {savingSchedule ? pick('Saving…', '保存中…') : pick('Save Schedule', '保存计划')}
                </button>
              </div>
            ) : null}

            {maintenance && maintenance.runs.length > 0 ? (
              <ul className="system-runs">
                {maintenance.runs.slice(0, 5).map((run) => (
                  <li key={run.id}>
                    <span className={`system-run-status run-${run.status}`}>{run.status}</span>
                    <span className="mono">{run.startedAt}</span>
                    <span>{run.summary ?? run.error ?? run.phase}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>

          {/* Storage, Capabilities & Credits */}
          <section className="system-panel">
            <h2>{pick('Storage, Capabilities & Credits', '本地数据存储与系统信息')}</h2>
            <dl className="system-facts">
              <dt>{pick('Config', '配置文件')}</dt>
              <dd className="mono">{data.installation.configPath || pick('Hidden on LAN', '局域网隐藏')}</dd>
              <dt>{pick('Database', '数据库')}</dt>
              <dd className="mono">
                {data.database.path ?? pick('Hidden on LAN', '局域网隐藏')} · schema v
                {data.database.schemaVersion} ({data.database.driver ?? 'sqlite'})
              </dd>
              <dt>{pick('Ledger Scale', '台账规模')}</dt>
              <dd className="mono">
                {data.database.projects} {t('footer.localProjects')} · {data.database.items}{' '}
                {t('footer.items')} · {data.database.sources} {pick('sources', '份来源')}
              </dd>
              <dt>{pick('Compile Queue', '编译队列')}</dt>
              <dd className="mono">
                {data.counts.summariesPending} {pick('summaries', '个摘要')} ·{' '}
                {data.counts.digestsPending} {pick('digests', '个全文摘要')} ·{' '}
                {data.counts.topicsNeedingCompile} {pick('topics', '个主题')}
              </dd>
              <dt>{t('app.assetCredits')}</dt>
              <dd>
                <a href="/planets/NOTICE.txt" target="_blank" rel="noreferrer">
                  {t('footer.textureCredits')} ↗
                </a>
              </dd>
            </dl>
            {data.warnings.length > 0 ? (
              <ul className="system-warnings">
                {data.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            ) : null}
          </section>
        </div>
      ) : null}

      {/* ============================================================ FOLDER PICKER MODAL */}
      {folderModalOpen ? (
        <div
          className="sys-modal-scrim"
          role="dialog"
          aria-modal="true"
          aria-label={pick('Select Local Code Folder', '选择本地代码目录')}
          onClick={(e) => {
            if (e.target === e.currentTarget) setFolderModalOpen(false);
          }}
        >
          <div className="sys-modal">
            <div className="sys-modal-head">
              <div>
                <h3>📁 {pick('Browse Local Code Directories', '选择本地代码根目录')}</h3>
                <p className="muted">
                  {pick(
                    'Click into a folder or add the current parent directory containing your Git repositories.',
                    '点击进入子文件夹，或直接把包含多个 Git 仓库的父目录加入监控。',
                  )}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => setFolderModalOpen(false)}
              >
                {t('common.close')}
              </button>
            </div>

            {dirBrowser ? (
              <>
                {/* Breadcrumbs & Up Button */}
                <div className="sys-dir-breadcrumbs">
                  {dirBrowser.parentPath ? (
                    <button
                      type="button"
                      className="sys-crumb-btn mono"
                      disabled={loadingDirs}
                      onClick={() => void openFolderBrowser(dirBrowser.parentPath!)}
                    >
                      ↑ {pick('Up', '上一级')}
                    </button>
                  ) : null}
                  {dirBrowser.breadcrumbs.map((crumb, idx) => (
                    <span key={crumb.path} className="sys-crumb-item">
                      {idx > 0 ? <span className="muted">/</span> : null}
                      <button
                        type="button"
                        className="sys-crumb-btn mono"
                        disabled={loadingDirs}
                        onClick={() => void openFolderBrowser(crumb.path)}
                      >
                        {crumb.label}
                      </button>
                    </span>
                  ))}
                </div>

                {/* Current Folder Action Bar */}
                <div className="sys-dir-current-bar">
                  <div className="sys-dir-current-meta">
                    <code className="mono">{dirBrowser.displayPath}</code>
                    {dirBrowser.isGitRepo ? (
                      <span className="sys-mini-badge is-ok">[Git Repo]</span>
                    ) : dirBrowser.childGitRepoCount > 0 ? (
                      <span className="sys-mini-badge is-detected mono">
                        {pick(
                          `${dirBrowser.childGitRepoCount} repos inside`,
                          `内含 ${dirBrowser.childGitRepoCount} 个 Git 仓`,
                        )}
                      </span>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="btn"
                    disabled={
                      savingWorkspace || !dirBrowser.exists || dirBrowser.alreadyAdded
                    }
                    onClick={() => void handleAddWorkspaceRoot(dirBrowser.path)}
                  >
                    {dirBrowser.alreadyAdded
                      ? `✓ ${pick('Already Added', '已添加')}`
                      : `+ ${pick('Add Current Folder', '添加当前目录')}`}
                  </button>
                </div>

                {dirBrowser.warning ? (
                  <p className="system-notice system-readonly">{dirBrowser.warning}</p>
                ) : null}

                {/* Subdirectories List */}
                <div className="sys-dir-list">
                  {loadingDirs ? (
                    <p className="muted" style={{ padding: 14 }}>
                      {pick('Reading folders…', '正在读取目录…')}
                    </p>
                  ) : dirBrowser.entries.length === 0 ? (
                    <p className="muted" style={{ padding: 14 }}>
                      {pick('No subdirectories inside this folder.', '当前目录下没有可见子文件夹。')}
                    </p>
                  ) : (
                    dirBrowser.entries.map((entry) => (
                      <div key={entry.path} className="sys-dir-row">
                        <button
                          type="button"
                          className="sys-dir-open-btn"
                          onClick={() => void openFolderBrowser(entry.path)}
                        >
                          <span className="sys-dir-icon">📁</span>
                          <span className="mono sys-dir-name">{entry.name}</span>
                          {entry.isGitRepo ? (
                            <span className="sys-mini-badge is-ok">[Git Repo]</span>
                          ) : entry.childGitRepoCount > 0 ? (
                            <span className="sys-mini-badge is-detected mono">
                              {pick(
                                `${entry.childGitRepoCount} repos inside`,
                                `${entry.childGitRepoCount} 个仓库`,
                              )}
                            </span>
                          ) : null}
                        </button>
                        <button
                          type="button"
                          className="btn btn-quiet sys-dir-add-btn"
                          disabled={savingWorkspace || entry.alreadyAdded}
                          onClick={() => void handleAddWorkspaceRoot(entry.path)}
                        >
                          {entry.alreadyAdded
                            ? pick('Added', '已添加')
                            : `+ ${pick('Add', '添加')}`}
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </>
            ) : (
              <p className="muted" style={{ padding: 18 }}>
                {pick('Loading directories…', '正在加载本机目录…')}
              </p>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
