import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { GenerationSizePicker, sizeForProvider, validateGenerationSize } from './generation-size.jsx';

if (typeof document !== 'undefined' && !document.getElementById('mobile-layout-runtime')) {
  const style = document.createElement('style');
  style.id = 'mobile-layout-runtime';
  style.textContent = `
    @media (max-width: 900px) {
      html, body, #root { max-width: 100% !important; overflow-x: hidden !important; }
      body { min-width: 0 !important; }
      .app-shell { width: 100% !important; max-width: 100% !important; margin: 0 !important; padding: 12px 10px 28px !important; box-sizing: border-box !important; overflow-x: hidden !important; }
      .topbar { display: flex !important; flex-direction: column !important; align-items: stretch !important; position: static !important; gap: 12px !important; width: 100% !important; max-width: 100% !important; box-sizing: border-box !important; }
      .topbar > div:first-child { flex: none !important; width: 100% !important; min-width: 0 !important; max-width: 100% !important; }
      .topbar h1 { font-size: clamp(24px, 8vw, 36px) !important; line-height: 1.1 !important; overflow-wrap: anywhere !important; }
      .account-pill { display: grid !important; grid-template-columns: 1fr 1fr !important; gap: 8px !important; width: 100% !important; max-width: 100% !important; flex: none !important; overflow: visible !important; box-sizing: border-box !important; }
      .account-pill > span { grid-column: 1 / -1 !important; width: 100% !important; min-width: 0 !important; white-space: normal !important; overflow-wrap: anywhere !important; }
      .account-pill button { width: 100% !important; min-width: 0 !important; max-width: 100% !important; white-space: nowrap !important; box-sizing: border-box !important; }
      .workspace { display: flex !important; flex-direction: column !important; grid-template-columns: none !important; gap: 12px !important; width: 100% !important; max-width: 100% !important; min-width: 0 !important; }
      .composer, .preview-card, .history-card, .history-page, .card { width: 100% !important; max-width: 100% !important; min-width: 0 !important; box-sizing: border-box !important; }
      .composer { position: static !important; order: 1 !important; }
      .preview-card { order: 2 !important; min-height: auto !important; }
      .form-grid, .settings-grid, .history-item, .batch-grid { grid-template-columns: 1fr !important; }
      .segmented.four { grid-template-columns: 1fr 1fr !important; }
      img, video, canvas, .image-button, .image-button img { max-width: 100% !important; }
    }
    @media (max-width: 480px) {
      .account-pill { grid-template-columns: 1fr !important; }
      .account-pill button { white-space: normal !important; }
    }
  `;
  document.head.appendChild(style);
}

// 后端按已配置的模型自动选择调用方式（generations / responses / chat），前端不再暴露协议选择。
const maxReferenceTotalBytes = 8 * 1024 * 1024;
// 服务端 MAX_INPUT_IMAGE_LENGTH 默认 1_400_000（data URL 字符串长度）。
const maxReferenceImageLength = 1_400_000;

// 弹窗可访问性：Esc 关闭 + 打开时把焦点移入容器，关闭后归还。
// onClose 存入 ref：调用方通常传入内联箭头函数，若放进依赖数组，父组件每次重渲染
// （例如输入框 onChange 触发状态更新）都会重跑 effect，清理阶段把焦点还给打开前的元素、
// 再重新聚焦弹窗容器，导致输入一个字符就失去焦点。
function useDialog(open, onClose) {
  const ref = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return undefined;
    const previous = document.activeElement;
    ref.current?.focus?.();
    function onKeyDown(event) {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onCloseRef.current?.();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previous?.focus?.();
    };
  }, [open]);
  return ref;
}

function App() {
  const [token, setToken] = useState(() => localStorage.getItem('image-studio-token') || '');
  const [user, setUser] = useState(null);
  const [authMode, setAuthMode] = useState('login');
  const [loginForm, setLoginForm] = useState({ username: '', password: '' });
  const [authError, setAuthError] = useState('');
  const [authPending, setAuthPending] = useState(false);
  const activeTokenRef = useRef(token);

  useEffect(() => {
    if (!token) return;

    let cancelled = false;
    api('/api/me', { token })
      .then((data) => { if (!cancelled && activeTokenRef.current === token) setUser(data.user); })
      .catch(() => { if (!cancelled && activeTokenRef.current === token) handleLogout(); });
    return () => { cancelled = true; };
  }, [token]);

  function handleLogout() {
    activeTokenRef.current = '';
    localStorage.removeItem('image-studio-token');
    setToken('');
    setUser(null);
    setAuthMode('login');
    setLoginForm({ username: '', password: '' });
    setAuthError('');
  }

  async function handleLogin(event) {
    event.preventDefault();
    if (authPending) return;
    setAuthError('');

    const credentials = sanitizeAuthForm(loginForm);
    const validationError = validateAuthForm(credentials, { allowAdmin: authMode === 'login' });
    if (validationError) {
      setAuthError(validationError);
      return;
    }

    setAuthPending(true);
    try {
      const data = await api(authMode === 'login' ? '/api/auth/login' : '/api/auth/register', {
        method: 'POST',
        body: credentials
      });
      updateSessionToken(data.token);
      setUser(data.user);
      setLoginForm({ username: '', password: '' });
    } catch (error) {
      setAuthError(error.message);
    } finally {
      setAuthPending(false);
    }
  }

  function updateSessionToken(nextToken, previousToken) {
    if (previousToken && activeTokenRef.current !== previousToken) return;
    activeTokenRef.current = nextToken;
    localStorage.setItem('image-studio-token', nextToken);
    setToken(nextToken);
  }

  if (!user) {
    return (
      <main className="login-page">
        <section className="login-card">
          <div>
            <p className="kicker">AI Image Platform</p>
            <h1>{authMode === 'login' ? '登录' : '注册'}</h1>
            <p className="muted">账号 5-15 位，只能使用英文字母；密码 6-20 位，支持英文、数字和常见特殊符号。</p>
          </div>
          <form className="login-form" onSubmit={handleLogin}>
            <label>
              <span>账号</span>
              <input value={loginForm.username} maxLength="15" onChange={(event) => setLoginForm({ ...loginForm, username: sanitizeUsername(event.target.value) })} />
            </label>
            <label>
              <span>密码</span>
              <input type="password" value={loginForm.password} maxLength="20" onChange={(event) => setLoginForm({ ...loginForm, password: sanitizePassword(event.target.value) })} />
            </label>
            <button type="submit" disabled={authPending}>{authMode === 'login' ? '进入工作台' : '注册并进入'}</button>
          </form>
          <button className="auth-switch" type="button" disabled={authPending} onClick={() => {
            setAuthMode(authMode === 'login' ? 'register' : 'login');
            setAuthError('');
            setLoginForm((current) => ({ ...current, password: '' }));
          }}>
            {authMode === 'login' ? '没有账号，去注册' : '已有账号，去登录'}
          </button>
          {authError ? <p className="toast" role="alert">{authError}</p> : null}
        </section>
      </main>
    );
  }

  return <Workspace key={user.id} user={user} token={token} onLogout={handleLogout} onTokenChange={updateSessionToken} />;
}

function Workspace({ user, token, onLogout, onTokenChange }) {
  const [models, setModels] = useState([]);
  const [view, setView] = useState('studio');
  const [currentBatch, setCurrentBatch] = useState(null);
  const [submittingJob, setSubmittingJob] = useState(false);
  const submittingRef = useRef(false);
  const [lightboxJob, setLightboxJob] = useState(null);
  const [toast, setToast] = useState('');
  const savingSettingsRef = useRef(false);
  const [settings, setSettings] = useState(gptSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsRequestRef = useRef(0);
  const [settingsMode, setSettingsMode] = useState('user');
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [passwordForm, setPasswordForm] = useState({ currentPassword: '', newPassword: '' });
  const [usersOpen, setUsersOpen] = useState(false);
  const [adminUsers, setAdminUsers] = useState([]);
  // 后端「通用配置」下发的限制值（前端文案/校验跟随）
  const [limits, setLimits] = useState(() => ({
    maxReferenceImages: 4,
    maxReferenceImageLength: 1_400_000,
    maxReferenceTotalBytes: 8 * 1024 * 1024
  }));
  const [runtimeConfigOpen, setRuntimeConfigOpen] = useState(false);
  const [runtimeConfigFields, setRuntimeConfigFields] = useState([]);
  const [runtimeConfigValues, setRuntimeConfigValues] = useState({});
  const [runtimeConfigPath, setRuntimeConfigPath] = useState('');
  const [runtimeConfigError, setRuntimeConfigError] = useState('');
  const [runtimeConfigFieldErrors, setRuntimeConfigFieldErrors] = useState({});
  const [runtimeConfigSaving, setRuntimeConfigSaving] = useState(false);
  const [availableModels, setAvailableModels] = useState([]);
  // 每个备用供应商各自拉到的模型列表（按 index 索引）。
  const [fallbackModels, setFallbackModels] = useState({});
  const [downloadingIds, setDownloadingIds] = useState([]);
  const touchActivationAtRef = useRef(0);
  const [form, setForm] = useState({
    prompt: '',
    providerId: 'gpt',
    generationType: 'text-to-image',
    method: 'auto',
    ratio: '1:1',
    resolution: '1k',
    imageCount: 1,
    inputImages: []
  });

  const selectedProvider = models.find((model) => model.id === form.providerId);
  const maxReferenceImages = selectedProvider?.maxReferenceImages ?? 4;
  const previewBatch = currentBatch;
  const generating = submittingJob || Boolean(currentBatch?.some((job) => job.status === 'queued' || job.status === 'running'));
  const referenceSummary = form.inputImages.length
    ? `已添加 ${form.inputImages.length} 张参考图，最多 ${maxReferenceImages} 张；总大小上限 ${formatBytes(limits.maxReferenceTotalBytes)}，当前约 ${formatBytes(form.inputImages.reduce((total, image) => total + Number(image.bytes || dataUrlToBytes(image.dataUrl)), 0))}。`
    : '';

  async function loadProviders() {
    const data = await api('/api/models', { token });
    const nextModels = (data.providers || []).filter((model) => model.id === 'gpt');
    setModels(nextModels);
    // 限制值来自后端「通用配置」，前端文案与校验跟随同步。
    if (data.limits) setLimits(data.limits);
    // 异步任务协议只支持 Images 调用方式，后端会自动回落到 generations，无需前端干预。
  }

  useEffect(() => {
    loadProviders().catch(() => setToast('模型列表加载失败'));
  }, [token]);

  useEffect(() => {
    if (!token || user.role !== 'admin' || !shouldInstallClientDiagnostics()) return;
    return installClientDiagnostics(token);
  }, [token, user.role]);

  useEffect(() => {
    if (!token || !user) return;

    let cancelled = false;

    async function loadActiveBatch() {
      try {
        const activeData = await api('/api/jobs/active', { token });
        if (cancelled) return;

        const activeGroups = groupJobsByBatch(activeData.jobs || []);
        if (activeGroups.length) {
          setCurrentBatch((current) => current || activeGroups[0]);
        }
      } catch (error) {
        if (!cancelled) setToast(error.message);
      }
    }

    loadActiveBatch();

    return () => {
      cancelled = true;
    };
  }, [token, user]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 2600);
    return () => clearTimeout(timer);
  }, [toast]);

  const trackedJobIds = (currentBatch || [])
    .filter((job) => !job.pendingLocal && (job.status === 'queued' || job.status === 'running'))
    .map((job) => job.id).join('|');

  useEffect(() => {
    if (!trackedJobIds) return;

    let cancelled = false;
    let timer;
    const ids = trackedJobIds.split('|');

    async function pollBatch() {
      // 永久性失败（401/404 等）不能原地重试，转成终态让轮询自然结束。
      const updates = await Promise.all(ids.map((id) => api(`/api/jobs/${id}`, { token, timeout: 8000 })
        .then((data) => data.job)
        .catch((error) => ({ id, status: 'failed', progress: 0, error: error.message || '任务查询失败' }))));
      if (cancelled) return;

      setCurrentBatch((current) => current?.map((job) => updates.find((item) => item?.id === job.id) || job) || null);
      const stillActive = updates.some((item) => item && (item.status === 'queued' || item.status === 'running'));
      if (stillActive) timer = setTimeout(pollBatch, 1600);
    }

    pollBatch();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [token, trackedJobIds]);

  useEffect(() => {
    document.body.classList.toggle('modal-open', Boolean(lightboxJob || settingsOpen || passwordOpen || usersOpen));
    return () => document.body.classList.remove('modal-open');
  }, [lightboxJob, settingsOpen, passwordOpen, usersOpen]);

  async function handleGenerate(event) {
    event.preventDefault();
    if (submittingRef.current) return;
    setToast('');

    const validationError = validateGenerateForm(form, models, limits);
    if (validationError) {
      setToast(validationError);
      return;
    }

    submittingRef.current = true;
    setSubmittingJob(true);
    const imageCount = Math.min(4, Math.max(1, Number(form.imageCount) || 1));
    const providerName = models.find((model) => model.id === form.providerId)?.name || 'GPT';
    setCurrentBatch(createPendingBatch(form, imageCount, providerName));

    try {
      const data = await api('/api/jobs', {
        method: 'POST',
        token,
        body: { ...form, imageCount }
      });
      const created = data.jobs?.length ? data.jobs : [data.job].filter(Boolean);
      setCurrentBatch(created.length ? created : null);
      if (!created.length) setToast('任务已提交，但未返回任务信息，请刷新查看。');
    } catch (error) {
      setCurrentBatch(null);
      setToast(error.message);
    } finally {
      submittingRef.current = false;
      setSubmittingJob(false);
    }
  }

  async function handleSaveSettings(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    setToast('');
    if (savingSettingsRef.current) return;

    const validationError = validateGptSettings(settings, settingsMode === 'user');
    if (validationError) {
      setToast(validationError);
      return;
    }

    savingSettingsRef.current = true;
    try {
      const data = await api(settingsMode === 'admin' ? '/api/admin/settings' : '/api/settings', {
        method: 'PUT',
        token,
        body: settings
      });
      setSettings(gptSettings(data.settings));
      settingsCacheRef.current[settingsMode] = gptSettings(data.settings);
      setToast(settingsMode === 'admin' ? '默认模型配置已保存' : '模型配置已保存');
      setSettingsOpen(false);
      await loadProviders().catch(() => setToast('配置已保存，暂时无法刷新模型能力，请刷新页面。'));
    } catch (error) {
      setToast(error.message);
    } finally {
      savingSettingsRef.current = false;
    }
  }

  async function handleFetchModels(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    const validationError = validateGptSettings(settings, true);
    if (validationError) {
      setToast(validationError);
      return;
    }
    setToast('正在基于当前 URL 和 Key 获取模型列表...');

    try {
      const data = await api('/api/settings/models', {
        method: 'POST',
        token,
        body: { providerId: 'gpt', settings, mode: settingsMode }
      });
      setAvailableModels(data.models || []);
      setToast(data.models?.length ? '模型列表已获取，当前类型的模型输入框均可选择' : '接口未返回模型列表');
    } catch (error) {
      setToast(error.message);
    }
  }

  // 获取某个备用供应商的模型列表：把该备用项（含掩码 Key，服务端会按 index 回填真实 Key）一起发给后端。
  async function handleFetchFallbackModels(index) {
    const list = Array.isArray(settings.fallbacks) ? settings.fallbacks : [];
    const item = list[index];
    if (!item) return;
    if (!item.baseUrl) { setToast('请先填写备用供应商 Base URL。'); return; }
    if (!/^https?:\/\//.test(item.baseUrl)) { setToast('备用供应商 Base URL 必须以 http:// 或 https:// 开头。'); return; }
    if (!item.apiKey) { setToast('请先填写备用供应商 API Key。'); return; }
    setToast('正在基于当前 URL 和 Key 获取模型列表...');
    try {
      const data = await api('/api/settings/models', {
        method: 'POST',
        token,
        body: { providerId: 'gpt', settings, mode: settingsMode, fallbackIndex: index }
      });
      setFallbackModels((current) => ({ ...current, [index]: data.models || [] }));
      setToast(data.models?.length ? `备用 ${index + 1} 模型列表已获取，模型输入框均可选择` : '接口未返回模型列表');
    } catch (error) {
      setToast(error.message);
    }
  }

  // 每个 mode 缓存最近一次成功拉到的配置，用于弹窗秒开时先填旧值。
  const settingsCacheRef = useRef({ user: null, admin: null });
  const [settingsSyncing, setSettingsSyncing] = useState(false);

  // 后台静默刷新：不弹 toast、不阻塞弹窗显示。
  async function refreshSettingsFor(mode) {
    const requestId = ++settingsRequestRef.current;
    setSettingsSyncing(true);
    try {
      const data = await api(mode === 'admin' ? '/api/admin/settings' : '/api/settings', { token });
      if (settingsRequestRef.current !== requestId) return;
      const next = gptSettings(data.settings);
      settingsCacheRef.current[mode] = next;
      setSettings(next);
      setAvailableModels([]);
    } catch (error) {
      if (settingsRequestRef.current === requestId) setToast(error.message);
    } finally {
      if (settingsRequestRef.current === requestId) setSettingsSyncing(false);
    }
  }

  function openSettings(mode) {
    settingsRequestRef.current += 1;
    setPasswordOpen(false);
    setUsersOpen(false);
    // 用缓存先渲染，弹窗立即可用；数据随后刷新。
    setSettingsMode(mode);
    setSettings(gptSettings(settingsCacheRef.current[mode] || {}));
    setAvailableModels([]);
    setSettingsOpen(true);
    refreshSettingsFor(mode);
  }

  function switchSettingsMode(mode) {
    if (mode === settingsMode) return;
    setSettingsMode(mode);
    setSettings(gptSettings(settingsCacheRef.current[mode] || {}));
    refreshSettingsFor(mode);
  }

  async function openUsersPanel() {
    settingsRequestRef.current += 1;
    setSettingsOpen(false);
    setPasswordOpen(false);
    setUsersOpen(true);
    try {
      const data = await api('/api/admin/users', { token });
      setAdminUsers(data.users || []);
    } catch (error) {
      setToast(error.message);
    }
  }

  async function openRuntimeConfig() {
    settingsRequestRef.current += 1;
    setSettingsOpen(false);
    setPasswordOpen(false);
    setUsersOpen(false);
    setRuntimeConfigOpen(true);
    setRuntimeConfigError('');
    try {
      const data = await api('/api/admin/runtime-config', { token });
      setRuntimeConfigFields(data.fields || []);
      setRuntimeConfigValues(Object.fromEntries((data.fields || []).map((f) => [f.key, f.value])));
      setRuntimeConfigPath(data.path || '');
    } catch (error) {
      setRuntimeConfigError(error.message);
    }
  }

  async function saveRuntimeConfigForm(values) {
    setRuntimeConfigSaving(true);
    setRuntimeConfigError('');
    setRuntimeConfigFieldErrors({});
    try {
      const data = await api('/api/admin/runtime-config', { method: 'PUT', token, body: values });
      setRuntimeConfigValues({ ...data.values });
      setToast('通用配置已保存，立即生效');
    } catch (error) {
      if (error.details) setRuntimeConfigFieldErrors(error.details);
      setRuntimeConfigError(error.message);
    } finally {
      setRuntimeConfigSaving(false);
    }
  }

  async function handleDeleteUser(userId) {
    try {
      await api(`/api/admin/users/${userId}`, { method: 'DELETE', token });
      setAdminUsers((current) => current.filter((item) => item.id !== userId));
      setToast('账号已删除');
    } catch (error) {
      setToast(error.message);
      // 失败时重新拉一次，保证列表与服务端一致。
      const data = await api('/api/admin/users', { token }).catch(() => null);
      if (data) setAdminUsers(data.users || []);
    }
  }

  function runTopbarAction(action) {
    if (Date.now() - touchActivationAtRef.current < 700) return;
    action();
  }

  function runTopbarTouchAction(event, action) {
    event.preventDefault();
    event.stopPropagation();
    touchActivationAtRef.current = Date.now();
    action();
  }

  function openPasswordSettings() {
    settingsRequestRef.current += 1;
    setSettingsOpen(false);
    setUsersOpen(false);
    setPasswordForm({ currentPassword: '', newPassword: '' });
    setPasswordOpen(true);
  }

  async function handleChangePassword(event) {
    event.preventDefault();
    setToast('');

    const validationError = validatePasswordChangeForm(passwordForm);
    if (validationError) {
      setToast(validationError);
      return;
    }

    try {
      const data = await api('/api/me/password', {
        method: 'PUT',
        token,
        body: passwordForm
      });
      // 服务端改密后旧 token 全部失效，用返回的新 token 续期当前设备。
      if (data.token) {
        onTokenChange(data.token, token);
      }
      setPasswordForm({ currentPassword: '', newPassword: '' });
      setPasswordOpen(false);
      setUsersOpen(false);
      setToast('密码已修改，其他设备需要重新登录');
    } catch (error) {
      setToast(error.message);
    }
  }

  async function handleReferenceUpload(event) {
    const files = Array.from(event.target.files || []);
    if (!files.length) return;

    setToast('正在压缩参考图...');

    try {
      const remaining = maxReferenceImages - form.inputImages.length;
      const selectedFiles = files.slice(0, Math.max(0, remaining));
      if (!selectedFiles.length) {
        setToast(`最多上传 ${maxReferenceImages} 张参考图。`);
        return;
      }

      const compressedImages = await Promise.all(selectedFiles.map(async (file) => {
        const compressed = await compressImage(file, limits);
        return {
          id: createDiagnosticId(),
          dataUrl: compressed.dataUrl,
          bytes: compressed.bytes,
          width: compressed.width,
          height: compressed.height,
          name: file.name
        };
      }));

      // 压缩期间用户可能已删除参考图或切换生成类型，必须基于最新状态重算名额与预算。
      let added = 0;
      let totalCompressed = 0;
      const providerSupportsImageToImage = selectedProvider?.supportsImageToImage ?? true;
      setForm((current) => {
        const room = maxReferenceImages - current.inputImages.length;
        let nextBytes = current.inputImages.reduce((total, image) => total + Number(image.bytes || dataUrlToBytes(image.dataUrl)), 0);
        const acceptedImages = [];
        for (const image of compressedImages) {
          if (acceptedImages.length >= room) break;
          const imageBytes = Number(image.bytes || dataUrlToBytes(image.dataUrl));
          if (nextBytes + imageBytes > limits.maxReferenceTotalBytes) break;
          acceptedImages.push(image);
          nextBytes += imageBytes;
        }
        if (!acceptedImages.length) return current;
        added = acceptedImages.length;
        totalCompressed = compressedImages.length;
        return {
          ...current,
          inputImages: [...current.inputImages, ...acceptedImages],
          generationType: providerSupportsImageToImage ? 'image-to-image' : current.generationType
        };
      });

      if (!added) {
        setToast(`参考图总大小最多 ${formatBytes(limits.maxReferenceTotalBytes)}，请删除部分参考图后再上传。`);
        return;
      }
      setToast(added < totalCompressed || files.length > selectedFiles.length ? `已添加 ${added} 张，数量或总大小达到上限。` : '参考图已压缩并添加');
    } catch (error) {
      setToast(error.message);
    } finally {
      event.target.value = '';
    }
  }

  async function copyPrompt(prompt) {
    await navigator.clipboard.writeText(prompt);
    setToast('提示词已复制');
  }

  async function handleDownloadJobs(jobs) {
    const list = jobs.filter((job) => job?.status === 'completed' && job.imageUrl);
    if (!list.length) {
      setToast('当前没有可下载的图片');
      return;
    }

    const ids = list.map((job) => job.id);
    if (ids.some((id) => downloadingIds.includes(id))) return;

    setDownloadingIds((current) => Array.from(new Set([...current, ...ids])));
    setToast(list.length > 1 ? `正在打包下载 ${list.length} 张图片...` : '正在准备下载图片...');

    try {
      await downloadJobs(list, token);
      setToast(list.length > 1 ? '图片打包完成，已开始下载' : '图片已开始下载');
    } catch (error) {
      setToast(error.message || '下载失败，请稍后重试');
    } finally {
      setDownloadingIds((current) => current.filter((id) => !ids.includes(id)));
    }
  }

  function openHistory() {
    settingsRequestRef.current += 1;
    setSettingsOpen(false);
    setPasswordOpen(false);
    setUsersOpen(false);
    setView('history');
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <p className="kicker">AI Image Platform</p>
          <h1>智能图片生成平台</h1>
        </div>
        <div className="account-pill">
          <span>{user.role === 'admin' ? '管理员' : '用户'} · {user.username}</span>
          {view === 'history'
            ? <button type="button" onTouchEnd={(event) => runTopbarTouchAction(event, () => setView('studio'))} onClick={() => runTopbarAction(() => setView('studio'))}>返回工作台</button>
            : <button type="button" onTouchEnd={(event) => runTopbarTouchAction(event, openHistory)} onClick={() => runTopbarAction(openHistory)}>历史记录</button>}
          <button type="button" onTouchEnd={(event) => runTopbarTouchAction(event, () => openSettings('user'))} onClick={() => runTopbarAction(() => openSettings('user'))}>模型配置</button>
          {user.role === 'admin' ? <button type="button" onTouchEnd={(event) => runTopbarTouchAction(event, openUsersPanel)} onClick={() => runTopbarAction(openUsersPanel)}>用户管理</button> : null}
          {user.role === 'admin' ? <button type="button" onTouchEnd={(event) => runTopbarTouchAction(event, openRuntimeConfig)} onClick={() => runTopbarAction(openRuntimeConfig)}>通用配置</button> : null}
          {user.role !== 'admin' ? <button type="button" onTouchEnd={(event) => runTopbarTouchAction(event, openPasswordSettings)} onClick={() => runTopbarAction(openPasswordSettings)}>修改密码</button> : null}
          <button type="button" onClick={onLogout}>退出</button>
        </div>
      </header>

      {settingsOpen ? createPortal((
        <SettingsDialog
          settings={settings}
          setSettings={setSettings}
          availableModels={availableModels}
          fallbackModels={fallbackModels}
          mode={settingsMode}
          syncing={settingsSyncing}
          isAdmin={user.role === 'admin'}
          onModeChange={switchSettingsMode}
          onFetchModels={handleFetchModels}
          onFetchFallbackModels={handleFetchFallbackModels}
          onSubmit={handleSaveSettings}
          onClose={() => setSettingsOpen(false)}
        />
      ), document.body) : null}

      {passwordOpen ? createPortal((
        <PasswordDialog
          form={passwordForm}
          setForm={setPasswordForm}
          onSubmit={handleChangePassword}
          onClose={() => setPasswordOpen(false)}
        />
      ), document.body) : null}

      {usersOpen ? createPortal((
        <UsersPanel
          users={adminUsers}
          onClose={() => setUsersOpen(false)}
          onDelete={handleDeleteUser}
          passwordForm={passwordForm}
          setPasswordForm={setPasswordForm}
          onChangePassword={handleChangePassword}
        />
      ), document.body) : null}

      {runtimeConfigOpen ? createPortal((
        <RuntimeConfigDialog
          fields={runtimeConfigFields}
          values={runtimeConfigValues}
          path={runtimeConfigPath}
          error={runtimeConfigError}
          fieldErrors={runtimeConfigFieldErrors}
          saving={runtimeConfigSaving}
          onSave={saveRuntimeConfigForm}
          onClose={() => setRuntimeConfigOpen(false)}
        />
      ), document.body) : null}

      {view === 'history' ? (
        <HistoryPage
          user={user}
          token={token}
          onOpen={setLightboxJob}
          onCopy={copyPrompt}
          onToast={setToast}
          onDownload={handleDownloadJobs}
          downloadingIds={downloadingIds}
        />
      ) : (
      <section className="workspace">
        <form className="card composer" onSubmit={handleGenerate}>
          <div className="section-head">
            <h2>工作台</h2>
            <span>{form.generationType === 'image-to-image' ? '图生图' : '文生图'}</span>
          </div>

          <GenerationTypePicker models={models} form={form} setForm={setForm} />

          <label className="field">
            <span>提示词</span>
            <textarea value={form.prompt} placeholder="描述你想生成的画面，例如主体、场景、风格、光线和构图。" rows="7" maxLength="600" onChange={(event) => setForm({ ...form, prompt: event.target.value })} />
          </label>

          <GenerationSizePicker form={form} selected={selectedProvider} onChange={(patch) => setForm((current) => ({ ...current, ...patch }))} />
          <div className="field">
            <span>生成数量</span>
            <div className="number-stepper" role="group" aria-label="生成数量">
              <button type="button" aria-label="减少生成数量" disabled={Number(form.imageCount) <= 1} onClick={() => setForm((current) => ({ ...current, imageCount: Math.max(1, Number(current.imageCount) - 1) }))}>−</button>
              <input
                className="number-stepper-value"
                type="number"
                inputMode="numeric"
                min="1"
                max="4"
                step="1"
                aria-label="生成数量"
                value={form.imageCount}
                onChange={(event) => {
                  // 空值/非法输入按 1 处理，避免受控组件把输入框弹回旧值。
                  const next = Number.parseInt(event.target.value, 10);
                  setForm((current) => ({ ...current, imageCount: Number.isFinite(next) ? Math.min(4, Math.max(1, next)) : 1 }));
                }}
              />
              <button type="button" aria-label="增加生成数量" disabled={Number(form.imageCount) >= 4} onClick={() => setForm((current) => ({ ...current, imageCount: Math.min(4, Number(current.imageCount) + 1) }))}>＋</button>
            </div>
          </div>

          {form.generationType === 'image-to-image' ? (
            <>
              <label className="upload-box">
                <input type="file" accept="image/*" multiple onChange={handleReferenceUpload} />
                <span>{form.inputImages.length ? `继续添加参考图（${form.inputImages.length}/${maxReferenceImages}）` : '上传参考图'}</span>
              </label>
              <p className="reference-info">最多上传 {maxReferenceImages} 张参考图，合计不超过 {formatBytes(limits.maxReferenceTotalBytes)}。实际支持张数取决于模型服务商。</p>
              {referenceSummary ? <p className="reference-info">{referenceSummary}</p> : null}
            </>
          ) : null}

          {form.inputImages.length ? <ReferenceGrid images={form.inputImages} onOpen={(image) => setLightboxJob({ imageUrl: image.dataUrl, prompt: image.name || '参考图', generationType: 'image-to-image', providerName: '参考图', referencePreview: true })} onRemove={(id) => setForm((current) => ({ ...current, inputImages: current.inputImages.filter((image) => image.id !== id) }))} /> : null}

          <button className="primary" type="submit" disabled={generating}>{generating ? '正在生成' : '开始生成'}</button>
        </form>

        <section className="card preview-card">
          <div className="section-head">
            <h2>预览区</h2>
            <span>{batchStatusLabel(previewBatch)}</span>
          </div>
          <BatchProgress batch={previewBatch} />
          <BatchPreview batch={previewBatch} user={user} token={token} onOpen={setLightboxJob} onCopy={copyPrompt} onDownload={handleDownloadJobs} downloadingIds={downloadingIds} />
        </section>
      </section>
      )}

      {toast ? createPortal(<div className="floating-toast">{toast}</div>, document.body) : null}
      {lightboxJob ? createPortal(<Lightbox job={lightboxJob} user={user} token={token} onClose={() => setLightboxJob(null)} onCopy={copyPrompt} onDownload={handleDownloadJobs} downloadingIds={downloadingIds} />, document.body) : null}
    </main>
  );
}

function batchKeyOf(job) {
  return job?.batchId || job?.id || '';
}

function createPendingBatch(form, count, providerName) {
  const batchId = `pending-${Date.now()}`;
  return Array.from({ length: count }, (_, index) => ({
    id: `${batchId}-${index}`,
    batchId,
    batchIndex: index,
    status: 'queued',
    progress: 1,
    progressMessage: '任务正在提交',
    providerName,
    generationType: form.generationType,
    prompt: form.prompt,
    imageUrl: '',
    pendingLocal: true
  }));
}

function groupJobsByBatch(list) {
  // 按 batchId 分组并保持任务顺序，兼容无 batchId 的旧记录（单张一组）。
  const groups = new Map();
  for (const job of list) {
    const key = batchKeyOf(job);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(job);
  }
  return Array.from(groups.values()).map((group) => [...group].sort((a, b) => (a.batchIndex || 0) - (b.batchIndex || 0)));
}

function batchStatusLabel(batch) {
  if (!batch?.length) return '待生成';
  const completed = batch.filter((job) => job.status === 'completed').length;
  const failed = batch.filter((job) => job.status === 'failed').length;
  if (completed + failed === batch.length) {
    if (batch.length === 1) return failed ? '生成失败' : '已完成';
    return failed ? `完成 ${completed}/${batch.length}（${failed} 张失败）` : '已完成';
  }
  return batch.length === 1 ? '生成中' : `生成中 ${completed}/${batch.length}`;
}

function BatchProgress({ batch }) {
  if (!batch?.length) {
    return <div className="progress-panel idle">提交任务后，这里会显示实时进度。</div>;
  }

  const pending = batch.filter((job) => job.status === 'queued' || job.status === 'running');
  // 全部终态后不再占位显示进度条；失败详情由预览网格内联展示。
  if (!pending.length) return null;

  // 多张并行时展示整体进度（取各任务进度均值）。
  const overall = Math.round(batch.reduce((total, job) => total + (job.status === 'completed' ? 100 : job.progress || 0), 0) / batch.length);
  const leader = pending[0];

  return (
    <div className="progress-panel saving-panel">
      <div className="progress-copy">
        <strong>{leader.progressMessage}<span className="saving-dots" aria-hidden="true"><i /> <i /> <i /></span></strong>
        <span>{leader.providerName} · {leader.generationType === 'image-to-image' ? '图生图' : '文生图'}{batch.length > 1 ? ` · 共 ${batch.length} 张` : ''}</span>
      </div>
      {overall >= 86 ? <p className="saving-hint">图片已经进入最后处理阶段，正在写入历史记录和生成可预览链接。</p> : null}
      <div className="progress-track active-save">
        <div className="progress-fill" style={{ width: `${overall}%` }} />
      </div>
      <div className="progress-meta">
        <span>{batch.length > 1 ? `${batch.filter((job) => job.status === 'completed').length}/${batch.length} 完成` : leader.status}</span>
        <span>{overall}%</span>
      </div>
    </div>
  );
}

function BatchPreview({ batch, user, token, onOpen, onCopy, onDownload, downloadingIds = [] }) {
  if (!batch?.length) {
    return <div className="empty-preview">完成后的图片会出现在这里</div>;
  }

  if (batch.length === 1) {
    return <ImagePreview job={batch[0]} user={user} token={token} onOpen={onOpen} onCopy={onCopy} onDownload={onDownload} downloadingIds={downloadingIds} />;
  }

  const anyCompleted = batch.some((job) => job.status === 'completed' && job.imageUrl);
  const allFailed = batch.every((job) => job.status === 'failed');

  if (allFailed) {
    return <div className="empty-preview error-preview">生成失败：{failureHint(batch[0].error || '生成失败，请稍后重试。')}</div>;
  }

  return (
    <article className="image-result">
      <div className="batch-grid">
        {batch.map((job, index) => (
          <div className="batch-cell" key={job.id}>
            {job.status === 'completed' && job.imageUrl ? (
              <button className="image-button" type="button" onClick={() => onOpen(job)}>
                <JobImage imageUrl={job.imageUrl} token={token} alt={`${job.prompt}（第 ${index + 1} 张）`} />
              </button>
            ) : job.status === 'failed' ? (
              <div className="batch-placeholder failed">第 {index + 1} 张失败{job.error ? `：${failureHint(job.error)}` : ''}</div>
            ) : (
              <div className="batch-placeholder">第 {index + 1} 张 · {job.progress || 0}%</div>
            )}
          </div>
        ))}
      </div>
      {anyCompleted ? <ImageCaption job={batch.find((job) => job.status === 'completed' && job.imageUrl) || batch[0]} jobs={batch} user={user} token={token} onCopy={onCopy} onDownload={onDownload} downloadingIds={downloadingIds} showOwner={false} /> : null}
    </article>
  );
}

function JobProgress({ job }) {
  if (!job) {
    return <div className="progress-panel idle">提交任务后，这里会显示实时进度。</div>;
  }

  const running = job.status === 'queued' || job.status === 'running';
  const waitingForSave = running && job.progress >= 86;

  return (
    <div className={job.status === 'failed' ? 'progress-panel failed-panel' : running ? 'progress-panel saving-panel' : 'progress-panel'}>
      <div className="progress-copy">
        <strong>{job.progressMessage}{running ? <span className="saving-dots" aria-hidden="true"><i /> <i /> <i /></span> : null}</strong>
        <span>{job.providerName} · {job.generationType === 'image-to-image' ? '图生图' : '文生图'}</span>
      </div>
      {waitingForSave ? <p className="saving-hint">图片已经进入最后处理阶段，正在写入历史记录和生成可预览链接。</p> : null}
      {job.error ? <p className="error-hint">{failureHint(job.error)}</p> : null}
      {job.warning ? <p className="warning-hint">{job.warning}</p> : null}
      <div className={running ? 'progress-track active-save' : 'progress-track'}>
        <div className="progress-fill" style={{ width: `${job.progress}%` }} />
      </div>
      <div className="progress-meta">
        <span>{job.status}</span>
        <span>{job.progress}%</span>
      </div>
    </div>
  );
}

function GenerationTypePicker({ models, form, setForm }) {
  const selected = models.find((model) => model.id === form.providerId);

  return (
    <div className="segmented">
      <button className={form.generationType === 'text-to-image' ? 'active' : ''} type="button" onClick={() => {
        setForm({ ...form, ...sizeForProvider(form, selected, 'text-to-image'), generationType: 'text-to-image', inputImages: [] });
        }}>文生图</button>
      <button className={form.generationType === 'image-to-image' ? 'active' : ''} type="button" disabled={!selected?.supportsImageToImage} onClick={() => setForm({ ...form, generationType: 'image-to-image' })}>
        图生图
      </button>
    </div>
  );
}

function ReferenceGrid({ images, token = '', onOpen, onRemove, readonly = false }) {
  return (
    <div className="reference-grid">
      {images.map((image, index) => (
        <div className={readonly ? 'reference-thumb readonly' : 'reference-thumb'} key={image.id || `${image.dataUrl}-${index}`}>
          <button type="button" onClick={() => onOpen(image)}>
            <JobImage imageUrl={image.dataUrl || image} token={token} alt={image.name || `参考图 ${index + 1}`} />
          </button>
          {readonly ? <span className="reference-tag" aria-hidden="true">参考</span> : null}
          {!readonly ? <button className="reference-remove" type="button" aria-label="删除参考图" onClick={() => onRemove(image.id)}>×</button> : null}
        </div>
      ))}
    </div>
  );
}

function SettingsDialog({ inline = false, settings, setSettings, availableModels, fallbackModels, mode, syncing = false, isAdmin, onModeChange, onFetchModels, onFetchFallbackModels, onSubmit, onClose }) {
  const [keyVisible, setKeyVisible] = useState(false);
  // 备用项各自的密钥可见状态（按 index 索引）。
  const [fallbackKeyVisible, setFallbackKeyVisible] = useState({});
  const dialogRef = useDialog(!inline, onClose);

  function handleClose(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    onClose();
  }

  const content = (
      <div className={inline ? 'settings-modal inline-settings-panel' : 'settings-modal'} onClick={(event) => event.stopPropagation()}>
        <form className="settings-card" onSubmit={(event) => event.preventDefault()}>
          <div className="section-head">
            <h2>模型配置</h2>
            <span className={syncing ? 'settings-syncing' : ''}>{syncing ? '同步中…' : 'GPT'}</span>
          </div>
          {isAdmin ? (
            <div className="segmented settings-tabs">
              <button className={mode === 'user' ? 'active' : ''} type="button" onClick={() => onModeChange('user')}>我的配置</button>
              <button className={mode === 'admin' ? 'active' : ''} type="button" onClick={() => onModeChange('admin')}>默认配置</button>
            </div>
          ) : null}
          <p className="muted compact">
            {mode === 'admin' ? '这里配置所有用户默认使用的模型服务。用户自己的模型配置会优先于默认配置。' : '未填写时会使用管理员默认配置；默认配置不可用时，生成任务会提示你自行配置或通知管理员。'}
          </p>
          <div className="settings-grid">
            <label className="field full">
              <span>GPT Base URL</span>
              <input value={settings.baseUrl} placeholder="https://api.openai.com/v1" onChange={(event) => setSettings({ ...settings, baseUrl: event.target.value })} />
            </label>
            <SecretInput label="GPT API Key" value={settings.apiKey} placeholder="sk-..." visible={keyVisible} onToggle={() => setKeyVisible((current) => !current)} onChange={(value) => setSettings({ ...settings, apiKey: value })} />
            <ModelInput label="模型" value={settings.generationModel} placeholder="gpt-image-2.6" models={availableModels} onFetchModels={onFetchModels} onChange={(value) => setSettings({ ...settings, generationModel: value })} />
          </div>
          <div className="fallback-section">
            <div className="fallback-head">
              <span>备用供应商（最多 2 个，按顺序顺延）</span>
              <button className="ghost small" type="button" onClick={() => {
                const list = Array.isArray(settings.fallbacks) ? settings.fallbacks : [];
                if (list.length >= 2) return;
                setSettings({ ...settings, fallbacks: [...list, { baseUrl: '', apiKey: '', generationModel: '' }] });
              }}>+ 添加</button>
            </div>
            <p className="field-hint">主供应商网络错误、超时或 5xx 时，自动依次尝试这些备用（4xx 参数错误不会顺延）。</p>
            {Array.isArray(settings.fallbacks) && settings.fallbacks.length ? settings.fallbacks.map((item, index) => (
              <div className="fallback-item" key={index}>
                <div className="fallback-item-head">
                  <span>备用 {index + 1}</span>
                  <button className="ghost small" type="button" onClick={() => {
                    setSettings({ ...settings, fallbacks: settings.fallbacks.filter((_, i) => i !== index) });
                  }}>移除</button>
                </div>
                <label className="field full">
                  <span>Base URL</span>
                  <input value={item.baseUrl || ''} placeholder="https://备用供应商地址/v1" onChange={(event) => {
                    const list = settings.fallbacks.map((it, i) => i === index ? { ...it, baseUrl: event.target.value } : it);
                    setSettings({ ...settings, fallbacks: list });
                  }} />
                </label>
                <SecretInput
                  label="API Key"
                  value={item.apiKey || ''}
                  placeholder="sk-..."
                  visible={Boolean(fallbackKeyVisible[index])}
                  onToggle={() => setFallbackKeyVisible((current) => ({ ...current, [index]: !current[index] }))}
                  onChange={(value) => {
                    const list = settings.fallbacks.map((it, i) => i === index ? { ...it, apiKey: value } : it);
                    setSettings({ ...settings, fallbacks: list });
                  }}
                />
                <ModelInput
                  label={`备用 ${index + 1} 模型`}
                  value={item.generationModel || ''}
                  placeholder="gpt-image-2.6"
                  models={(fallbackModels && fallbackModels[index]) || []}
                  onFetchModels={() => onFetchFallbackModels?.(index)}
                  onChange={(value) => {
                    const list = settings.fallbacks.map((it, i) => i === index ? { ...it, generationModel: value } : it);
                    setSettings({ ...settings, fallbacks: list });
                  }}
                />
              </div>
            )) : null}
          </div>
          <div className="settings-actions">
            <button className="ghost" type="button" onClick={handleClose}>关闭</button>
            <button className="primary" type="button" onClick={onSubmit}>保存{mode === 'admin' ? '默认配置' : '配置'}</button>
          </div>
        </form>
      </div>
  );

  if (inline) return <section className="card inline-panel-wrap">{content}</section>;

  return (
    <div className="modal-backdrop" onClick={handleClose} ref={dialogRef} role="dialog" aria-modal="true" aria-label="模型配置" tabIndex={-1}>
      {content}
    </div>
  );
}

function SecretInput({ label, value, placeholder, visible, onToggle, onChange }) {
  return (
    <label className="field full">
      <span>{label}</span>
      <span className="secret-input">
        <input type={visible ? 'text' : 'password'} value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
        <button type="button" aria-label={visible ? '隐藏 Key' : '显示 Key'} title={visible ? '隐藏 Key' : '显示 Key'} onClick={onToggle}>{visible ? '◉' : '◎'}</button>
      </span>
    </label>
  );
}

function PasswordDialog({ inline = false, form, setForm, onSubmit, onClose }) {
  const dialogRef = useDialog(!inline, onClose);
  const content = (
      <div className={inline ? 'settings-modal password-modal inline-settings-panel' : 'settings-modal password-modal'} onClick={(event) => event.stopPropagation()}>
        <form className="settings-card" onSubmit={onSubmit}>
          <div className="section-head">
            <h2>修改密码</h2>
            <span>Account</span>
          </div>
          <p className="muted compact">密码 6-20 位，支持英文、数字和常见特殊符号，输入空格会自动忽略。</p>
          <label className="field">
            <span>当前密码</span>
            <input type="password" value={form.currentPassword} maxLength="20" onChange={(event) => setForm({ ...form, currentPassword: sanitizePassword(event.target.value) })} />
          </label>
          <label className="field">
            <span>新密码</span>
            <input type="password" value={form.newPassword} maxLength="20" onChange={(event) => setForm({ ...form, newPassword: sanitizePassword(event.target.value) })} />
          </label>
          <div className="settings-actions">
            <button className="ghost" type="button" onClick={onClose}>关闭</button>
            <button className="primary" type="submit">保存新密码</button>
          </div>
        </form>
      </div>
  );

  if (inline) return <section className="card inline-panel-wrap">{content}</section>;

  return (
    <div className="modal-backdrop" onClick={onClose} ref={dialogRef} role="dialog" aria-modal="true" aria-label="修改密码" tabIndex={-1}>
      {content}
    </div>
  );
}

function ModelInput({ label, value, placeholder, models, onFetchModels, onChange }) {
  const listId = `available-models-${label.replaceAll(' ', '-')}`;
  // id 会进入 DOM 与 CSS 选择器，标签里的空格需替换掉（与 listId 的处理一致）。
  const inputId = `model-input-${label.replaceAll(' ', '-')}`;

  return (
    <div className="field full">
      <div className="model-label">
        <label htmlFor={inputId}>{label}</label>
        <button className="model-fetch" type="button" title="基于当前 URL 和 Key 获取模型列表" aria-label="获取模型列表" onClick={onFetchModels}>↻</button>
      </div>
      <input id={inputId} list={listId} value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
      <datalist id={listId}>
        {models.map((model) => <option key={model} value={model} />)}
      </datalist>
    </div>
  );
}

function ImagePreview({ job, user, token, onOpen, onCopy, onDownload, downloadingIds = [] }) {
  if (job?.status === 'failed') {
    return <div className="empty-preview error-preview">生成失败：{failureHint(job.error || '生成失败，请稍后重试。')}</div>;
  }

  if (job?.status === 'queued' || job?.status === 'running') {
    return <div className="batch-placeholder preview-placeholder">图片生成中，完成后将在这里显示。</div>;
  }

  if (job?.status !== 'completed' || !job?.imageUrl) {
    return <div className="empty-preview">完成后的图片会出现在这里</div>;
  }

  return (
    <article className="image-result">
      <button className="image-button" type="button" onClick={() => onOpen(job)}>
        <JobImage imageUrl={job.imageUrl} token={token} alt={job.prompt} />
      </button>
      <ImageCaption job={job} user={user} token={token} onCopy={onCopy} onDownload={onDownload} downloadingIds={downloadingIds} showOwner={false} />
    </article>
  );
}

function ImageCaption({ job, jobs, user, token = '', onCopy, onDownload, onDelete, showOwner = true, showDelete = false, downloadingIds = [] }) {
  const downloadJobsList = (jobs?.length ? jobs : [job]).filter((item) => item?.status === 'completed' && item.imageUrl);
  const isDownloading = downloadJobsList.some((item) => downloadingIds.includes(item.id));

  function handleActionClick(event, action) {
    event.stopPropagation();
    action();
  }

  return (
    <div className="caption">
      {showOwner && user.role === 'admin' && job.username ? <p className="owner">账号：{job.username}</p> : null}
      {job.resolution ? <p className="reference-info">
        {job.resolution.toUpperCase()} · {job.ratio === 'original' ? '跟随原图' : job.ratio}
        {job.providerId === 'gpt' && job.size ? ' · ' + (job.size === 'auto' ? '原图尺寸由上游确定' : '请求尺寸 ' + job.size.replace('x', ' × ')) : ''}
      </p> : null}
      <p>{job.prompt}</p>
      <div className="actions">
        <button type="button" onClick={(event) => handleActionClick(event, () => onCopy(job.prompt))}>复制提示词</button>
        <button className={isDownloading ? 'download-action loading' : 'download-action'} type="button" disabled={isDownloading} onClick={(event) => handleActionClick(event, () => onDownload(downloadJobsList))}>
          {isDownloading ? <><span className="mini-spinner" />正在下载</> : downloadJobsList.length > 1 ? `下载 ${downloadJobsList.length} 张图片` : '下载图片'}
        </button>
        {showDelete ? <button className="danger-action" type="button" onClick={(event) => handleActionClick(event, () => onDelete(job))}>删除记录</button> : null}
      </div>
    </div>
  );
}

function HistoryPage({ user, token, onOpen, onCopy, onToast, onDownload, downloadingIds = [] }) {
  const [groups, setGroups] = useState([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [deleteConfirmGroup, setDeleteConfirmGroup] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);

  useEffect(() => {
    document.body.classList.toggle('modal-open', Boolean(deleteConfirmGroup));
    return () => document.body.classList.remove('modal-open');
  }, [deleteConfirmGroup]);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      setLoading(true);
      try {
        const data = await api(`/api/history?page=${page}&pageSize=10`, { token });
        if (cancelled) return;
        setGroups(data.groups || []);
        setTotal(data.total || 0);
        setTotalPages(data.totalPages || 1);
        // 删除后当前页可能为空（比如最后一页只剩一条被删掉），自动回退一页。
        if (!data.groups?.length && page > 1) setPage(data.totalPages || 1);
      } catch (error) {
        if (!cancelled) onToast(error.message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    load();

    return () => {
      cancelled = true;
    };
  }, [token, page, refreshToken]);

  // 删除后触发同一 effect 重新加载，避免 reload 与 load 并发覆盖。
  function reload() {
    setRefreshToken((value) => value + 1);
  }

  async function handleDeleteGroup(group) {
    setDeleteConfirmGroup(null);
    setDeleting(true);

    try {
      // 删除整批：一批多张时逐条调用删除接口。
      await Promise.all(group.map((job) => api(`/api/jobs/${job.id}`, { method: 'DELETE', token })));
      onToast(user.role === 'admin' ? '历史记录已删除' : '历史记录已从你的列表移除');
      reload();
    } catch (error) {
      onToast(error.message);
      reload();
    } finally {
      setDeleting(false);
    }
  }

  return (
    <section className="card history-card history-page">
      <div className="section-head">
        <h2>{user.role === 'admin' ? '全部历史记录' : '我的历史记录'}</h2>
        <span>{total} 条</span>
      </div>
      {deleting ? <p className="inline-loading"><span /> 正在删除历史记录</p> : null}
      <div className="history-list">
        {loading ? <p className="muted">正在加载历史记录…</p> : groups.length ? groups.map((group) => (
          <HistoryItem key={batchKeyOf(group[0])} group={group} user={user} token={token} onOpen={onOpen} onCopy={onCopy} onDownload={onDownload} downloadingIds={downloadingIds} onDelete={setDeleteConfirmGroup} />
        )) : <p className="muted">暂无生成记录</p>}
      </div>
      {totalPages > 1 ? (
        <div className="pagination">
          <button type="button" disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}>上一页</button>
          <span className="pagination-info">第 {page} / {totalPages} 页</span>
          <button type="button" disabled={page >= totalPages || loading} onClick={() => setPage(page + 1)}>下一页</button>
        </div>
      ) : null}
      {deleteConfirmGroup ? createPortal(<ConfirmDialog group={deleteConfirmGroup} user={user} onCancel={() => setDeleteConfirmGroup(null)} onConfirm={() => handleDeleteGroup(deleteConfirmGroup)} />, document.body) : null}
    </section>
  );
}

function HistoryItem({ group, user, token, onOpen, onCopy, onDownload, downloadingIds = [], onDelete }) {
  const lead = group[0];
  const completedJobs = group.filter((job) => job.status === 'completed' && job.imageUrl);

  return (
    <article className="history-item">
      <button className="thumb" type="button" onClick={(event) => {
        event.stopPropagation();
        if (lead.imageUrl) onOpen(lead);
      }}>
        {lead.imageUrl ? <JobImage imageUrl={lead.imageUrl} token={token} alt={lead.prompt} /> : <span>{lead.progress}%</span>}
        {group.length > 1 ? <span className="batch-badge">{completedJobs.length}张</span> : null}
      </button>
      <div className="history-main">
        <div className="history-title">
          <strong>{lead.providerName} · {lead.generationType === 'image-to-image' ? '图生图' : '文生图'}{group.length > 1 ? ` · ${completedJobs.length} 张` : ''}</strong>
          <span className={`status ${lead.status}`}>{lead.status}</span>
        </div>
        {user.role === 'admin' && lead.username ? <p className="owner">账号：{lead.username}</p> : null}
        {completedJobs.length > 1 ? (
          <div className="history-block history-block-output">
            <p className="history-block-title"><span>生成结果</span><em>{completedJobs.length} 张</em></p>
            <div className="history-batch-thumbs">
              {completedJobs.map((job, index) => (
                <button className="history-batch-thumb" key={job.id} type="button" onClick={(event) => {
                  event.stopPropagation();
                  onOpen(job);
                }}>
                  <JobImage imageUrl={job.imageUrl} token={token} alt={`${job.prompt}（第 ${index + 1} 张）`} />
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {lead.inputImages?.length ? (
          <div className="history-block history-block-reference">
            <p className="history-block-title"><span>参考图</span><em>{lead.inputImages.length} 张</em></p>
            <ReferenceGrid images={lead.inputImages} token={token} readonly onOpen={(image) => onOpen({ imageUrl: image.dataUrl, prompt: image.name || '参考图', generationType: 'image-to-image', providerName: '参考图', referencePreview: true })} />
          </div>
        ) : null}
        {lead.imageUrl ? <ImageCaption job={lead} jobs={group} user={user} token={token} onCopy={onCopy} onDownload={onDownload} downloadingIds={downloadingIds} onDelete={() => onDelete(group)} showOwner={false} showDelete /> : null}
      </div>
    </article>
  );
}

function failureHint(message) {
  const text = String(message || '生成失败，请稍后重试。');
  if (/API Key|401|unauthorized/i.test(text)) return `${text} 请检查模型配置里的 API Key。`;
  if (/model|模型/i.test(text)) return `${text} 请检查模型名称，或点击模型配置中的获取模型列表。`;
  if (/size|resolution|分辨率/i.test(text)) return `${text} 可尝试降低分辨率或更换比例。`;
  if (/timeout|network|fetch/i.test(text)) return `${text} 请检查接口地址或网络连通性。`;
  return text;
}

function ConfirmDialog({ group, user, onCancel, onConfirm }) {
  const dialogRef = useDialog(true, onCancel);
  const description = user.role === 'admin'
    ? '管理员删除后，这条历史记录会从系统中永久移除。'
    : '';
  const batchDescription = group.length > 1 ? `本条记录共 ${group.length} 张图片，将一并删除。` : '';
  const confirmDescription = [description, batchDescription].filter(Boolean).join('');
  return (
    <div className="modal-backdrop confirm-backdrop" onClick={onCancel} ref={dialogRef} role="dialog" aria-modal="true" aria-label="确认删除" tabIndex={-1}>
      <div className="confirm-modal" onClick={(event) => event.stopPropagation()}>
        <div className="section-head">
          <h2>确认删除</h2>
          <span>{user.role === 'admin' ? '永久删除' : '删除记录'}</span>
        </div>
        {confirmDescription ? <p className="muted compact">{confirmDescription}</p> : null}
        <div className="settings-actions confirm-actions">
          <button className="ghost" type="button" onClick={onCancel}>取消</button>
          <button className="primary danger-confirm" type="button" onClick={onConfirm}>确认删除</button>
        </div>
      </div>
    </div>
  );
}

function RuntimeConfigDialog({ fields, values, path, error, fieldErrors, saving, onSave, onClose }) {
  const dialogRef = useDialog(true, onClose);
  const [draft, setDraft] = useState(values || {});
  const [localErrors, setLocalErrors] = useState({});

  useEffect(() => { setDraft(values || {}); }, [values]);

  function setField(key, raw) {
    setDraft((current) => ({ ...current, [key]: raw }));
    setLocalErrors((current) => { const next = { ...current }; delete next[key]; return next; });
  }

  function handleSubmit(event) {
    event.preventDefault();
    if (saving) return;
    onSave?.(draft);
  }

  return (
    <div className="modal-backdrop" onClick={onClose} ref={dialogRef} role="dialog" aria-modal="true" aria-label="通用配置" tabIndex={-1}>
      <div className="settings-modal" onClick={(event) => event.stopPropagation()}>
        <form className="settings-card" onSubmit={handleSubmit}>
          <div className="section-head">
            <h2>通用配置</h2>
            <span>运行时参数</span>
          </div>
          <p className="muted compact">修改后立即生效，不需要重启服务。配置保存在 {path || 'config/runtime-config.json'}。</p>
          {error ? <p className="settings-error" role="alert">{error}</p> : null}
          <div className="settings-grid">
            {fields.map((field) => {
              const fieldError = localErrors[field.key] || fieldErrors?.[field.key];
              return (
                <label className="field full" key={field.key}>
                  <span>{field.label} <code className="config-env">{field.env}</code></span>
                  <input
                    type="number"
                    value={draft[field.key] ?? ''}
                    onChange={(event) => setField(field.key, event.target.value)}
                  />
                  <span className="field-hint">{field.hint}</span>
                  {fieldError ? <span className="field-error">{fieldError}</span> : null}
                </label>
              );
            })}
          </div>
          <div className="settings-actions">
            <button className="ghost" type="button" disabled={saving} onClick={onClose}>关闭</button>
            <button className="primary" type="submit" disabled={saving}>{saving ? '保存中…' : '保存配置'}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

function UsersPanel({ users, onClose, onDelete, passwordForm, setPasswordForm, onChangePassword }) {
  const dialogRef = useDialog(true, onClose);
  const [tab, setTab] = useState('users');
  // 逐行记录哪些账号的密码正被显示（默认全部掩码）。
  const [visibleIds, setVisibleIds] = useState(() => new Set());
  const [pendingDelete, setPendingDelete] = useState(null);
  const [deleting, setDeleting] = useState(false);

  function toggleVisible(id) {
    setVisibleIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function confirmDelete() {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    try {
      await onDelete?.(pendingDelete.id);
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose} ref={dialogRef} role="dialog" aria-modal="true" aria-label="用户管理" tabIndex={-1}>
      <div className="settings-modal users-modal" onClick={(event) => event.stopPropagation()}>
        <div className="settings-card">
          <div className="section-head">
            <h2>{tab === 'password' ? '修改密码' : '用户管理'}</h2>
            <span>{tab === 'password' ? 'Account' : `${users.length} 个账号`}</span>
          </div>
          <div className="segmented settings-tabs">
            <button className={tab === 'users' ? 'active' : ''} type="button" onClick={() => setTab('users')}>用户管理</button>
            <button className={tab === 'password' ? 'active' : ''} type="button" onClick={() => setTab('password')}>修改密码</button>
          </div>
          {tab === 'users' ? (
            <div className="users-table">
              <div className="users-row users-head">
                <span>账号</span>
                <span>密码</span>
                <span>角色</span>
                <span>注册时间</span>
                <span>操作</span>
              </div>
              {users.map((item) => {
                const revealed = visibleIds.has(item.id);
                const shown = item.password ? (revealed ? item.password : '****') : '—';
                const isAdmin = item.username === 'admin';
                return (
                  <div className="users-row" key={item.id}>
                    <span className="users-name">{item.username}</span>
                    <span className="users-password">
                      <span className="users-password-value">{shown}</span>
                      <button
                        className="users-password-toggle"
                        type="button"
                        aria-label={revealed ? `隐藏 ${item.username} 的密码` : `显示 ${item.username} 的密码`}
                        title={revealed ? '隐藏密码' : '显示密码'}
                        disabled={!item.password}
                        onClick={() => toggleVisible(item.id)}
                      >
                        {revealed ? '隐藏' : '显示'}
                      </button>
                    </span>
                    <span>{item.role === 'admin' ? '管理员' : '用户'}</span>
                    <span className="users-date">{item.createdAt ? item.createdAt.slice(0, 10) : '—'}</span>
                    <span className="users-actions">
                      {/* 管理员账号不提供删除入口 */}
                      {isAdmin ? null : (
                        <button className="users-delete" type="button" onClick={() => setPendingDelete(item)}>删除</button>
                      )}
                    </span>
                  </div>
                );
              })}
              {!users.length ? <p className="muted">暂无注册账号</p> : null}
            </div>
          ) : (
            <form className="users-password-form" onSubmit={onChangePassword}>
              <p className="muted compact">密码 6-20 位，支持英文、数字和常见特殊符号，输入空格会自动忽略。</p>
              <label className="field full">
                <span>当前密码</span>
                <input type="password" value={passwordForm?.currentPassword || ''} maxLength="20" onChange={(event) => setPasswordForm((current) => ({ ...current, currentPassword: sanitizePassword(event.target.value) }))} />
              </label>
              <label className="field full">
                <span>新密码</span>
                <input type="password" value={passwordForm?.newPassword || ''} maxLength="20" onChange={(event) => setPasswordForm((current) => ({ ...current, newPassword: sanitizePassword(event.target.value) }))} />
              </label>
              <div className="settings-actions">
                <button className="ghost" type="button" onClick={onClose}>关闭</button>
                <button className="primary" type="submit">保存新密码</button>
              </div>
            </form>
          )}
          {tab === 'users' ? (
            <div className="settings-actions">
              <button className="ghost" type="button" onClick={onClose}>关闭</button>
            </div>
          ) : null}
        </div>
      </div>
      {pendingDelete ? (
        <div className="modal-backdrop confirm-backdrop" onClick={() => !deleting && setPendingDelete(null)}>
          <div className="confirm-modal" onClick={(event) => event.stopPropagation()}>
            <div className="section-head">
              <h2>确认删除</h2>
              <span>永久删除</span>
            </div>
            <p className="confirm-prompt">确定删除账号「{pendingDelete.username}」吗？</p>
            <p className="confirm-note">该账号的历史记录与图片会一并删除，此操作无法撤销。</p>
            <div className="settings-actions confirm-actions">
              <button className="ghost" type="button" disabled={deleting} onClick={() => setPendingDelete(null)}>取消</button>
              <button className="primary danger-confirm" type="button" disabled={deleting} onClick={confirmDelete}>
                {deleting ? '删除中…' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function Lightbox({ job, user, token, onClose, onCopy, onDownload, downloadingIds = [] }) {
  const dialogRef = useDialog(true, onClose);
  return (
    <div className="lightbox" onClick={onClose} ref={dialogRef} role="dialog" aria-modal="true" aria-label="图片预览" tabIndex={-1}>
      <div className="lightbox-panel" onClick={(event) => event.stopPropagation()}>
        <button className="close" type="button" onClick={onClose}>关闭</button>
        <JobImage imageUrl={job.imageUrl} token={token} alt={job.prompt} />
        {job.referencePreview ? <p className="reference-preview-caption">{job.prompt}</p> : <ImageCaption job={job} user={user} token={token} onCopy={onCopy} onDownload={onDownload} downloadingIds={downloadingIds} showOwner={false} />}
      </div>
    </div>
  );
}

// 受保护图片（/api/jobs/... 需要 Bearer 鉴权）的 blob 缓存：
// 同一 imageUrl + token 只拉一次，objectURL 常驻不回收，
// 这样预览区、放大预览、历史记录之间切换时不会重复请求，也不会出现破图。
const resolvedImageUrls = new Map(); // key: `${token}|${imageUrl}` → objectURL（已解析）
const pendingImageTasks = new Map(); // key → Promise<objectURL>（进行中）

function protectedImageKey(imageUrl, token) {
  return `${token}|${imageUrl}`;
}

function loadProtectedImage(imageUrl, token) {
  const key = protectedImageKey(imageUrl, token);
  const resolved = resolvedImageUrls.get(key);
  if (resolved) return Promise.resolve(resolved);
  const pending = pendingImageTasks.get(key);
  if (pending) return pending;
  const task = fetch(imageUrl, {
    headers: { Authorization: 'Bearer ' + token }
  }).then((response) => {
    if (!response.ok) throw new Error('图片读取失败');
    return response.blob();
  }).then((blob) => {
    const objectUrl = URL.createObjectURL(blob);
    resolvedImageUrls.set(key, objectUrl);
    pendingImageTasks.delete(key);
    return objectUrl;
  }).catch((error) => {
    // 失败不缓存，下次还能重试。
    pendingImageTasks.delete(key);
    throw error;
  });
  pendingImageTasks.set(key, task);
  return task;
}

function JobImage({ imageUrl, token, ...attributes }) {
  const protectedImage = isProtectedImage(imageUrl);
  // 受保护图片：null=加载中，字符串=objectURL。
  const [loadedUrl, setLoadedUrl] = useState(() => (protectedImage && token ? resolvedImageUrls.get(protectedImageKey(imageUrl, token)) || null : null));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!protectedImage || !token) return undefined;
    const key = protectedImageKey(imageUrl, token);
    const resolved = resolvedImageUrls.get(key);
    if (resolved) {
      setFailed(false);
      setLoadedUrl(resolved);
      return undefined;
    }
    let cancelled = false;
    setFailed(false);
    setLoadedUrl(null);
    loadProtectedImage(imageUrl, token)
      .then((url) => { if (!cancelled) setLoadedUrl(url); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [imageUrl, token, protectedImage]);

  if (failed) {
    return <span className="image-failed" role="img" aria-label={attributes.alt || '图片加载失败'}>图片加载失败</span>;
  }

  if (protectedImage) {
    // 还没拿到 objectURL 之前不要渲染 <img>（src=undefined 会显示破图图标）。
    if (!loadedUrl) {
      return <span className="image-loading" aria-hidden="true" />;
    }
    return <img {...attributes} loading={attributes.loading || 'lazy'} decoding="async" src={loadedUrl} />;
  }

  if (!imageUrl) return <span className="image-loading" aria-hidden="true" />;
  return <img {...attributes} loading={attributes.loading || 'lazy'} decoding="async" src={imageUrl} />;
}

function isProtectedImage(imageUrl) {
  return String(imageUrl || '').startsWith('/api/jobs/');
}

async function api(path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeout ?? 30000);
  let response;
  try {
    response = await fetch(path, {
      method: options.method || 'GET',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {})
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal
    });
  } catch (error) {
    clearTimeout(timeout);
    throw new Error(error.name === 'AbortError' ? '请求超时，请检查网络后重试。' : '网络请求失败，请检查服务是否可用。');
  }

  // 反向代理可能返回 HTML 错误页；空 body（304 / 204）同样需要容错，不能直接 JSON.parse。
  let data = {};
  try {
    const text = await response.text();
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {};
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    throw new Error((data && typeof data === 'object' && data.error) || `请求失败（HTTP ${response.status}）`);
  }

  return data;
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
}

async function compressImage(file, limits = {}) {
  if (!file.type.startsWith('image/')) {
    throw new Error('请上传图片文件。');
  }

  const source = await fileToDataUrl(file);
  const image = await loadImage(source);
  const maxSide = 1536;
  const targetBytes = 950_000;
  const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');

  canvas.width = width;
  canvas.height = height;
  context.drawImage(image, 0, 0, width, height);

  let quality = 0.86;
  let dataUrl = canvas.toDataURL('image/jpeg', quality);

  while (dataUrlToBytes(dataUrl) > targetBytes && quality > 0.36) {
    quality -= 0.07;
    dataUrl = canvas.toDataURL('image/jpeg', quality);
  }

  while (dataUrlToBytes(dataUrl) > targetBytes && canvas.width > 768 && canvas.height > 768) {
    const nextCanvas = document.createElement('canvas');
    const nextContext = nextCanvas.getContext('2d');
    nextCanvas.width = Math.round(canvas.width * 0.86);
    nextCanvas.height = Math.round(canvas.height * 0.86);
    nextContext.drawImage(canvas, 0, 0, nextCanvas.width, nextCanvas.height);
    canvas.width = nextCanvas.width;
    canvas.height = nextCanvas.height;
    context.drawImage(nextCanvas, 0, 0);
    dataUrl = canvas.toDataURL('image/jpeg', 0.42);
  }

  if (dataUrl.length > (limits.maxReferenceImageLength || maxReferenceImageLength)) {
    throw new Error('参考图压缩后仍然过大，请更换图片后重试。');
  }

  return {
    dataUrl,
    bytes: dataUrlToBytes(dataUrl),
    width: image.naturalWidth,
    height: image.naturalHeight
  };
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('图片解析失败'));
    image.src = src;
  });
}

function dataUrlToBytes(dataUrl) {
  const text = String(dataUrl || '');
  const marker = text.indexOf(',');
  if (!text.startsWith('data:') || marker < 0) return 0;
  const base64 = text.slice(marker + 1);
  return Math.ceil((base64.length * 3) / 4);
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function downloadJobs(jobs, token = '') {
  if (jobs.length === 1) {
    const item = await fetchJobImage(jobs[0], token);
    triggerBlobDownload(item.blob, imageFileName(jobs[0], item.blob.type));
    return;
  }

  const files = await Promise.all(jobs.map(async (job, index) => {
    const item = await fetchJobImage(job, token);
    return {
      name: `${String(index + 1).padStart(2, '0')}-${imageFileName(job, item.blob.type)}`,
      data: new Uint8Array(await item.blob.arrayBuffer())
    };
  }));
  const zip = createZip(files);
  triggerBlobDownload(zip, `image-studio-${batchKeyOf(jobs[0]) || Date.now()}.zip`);
}

async function fetchJobImage(job, token = '') {
  const headers = isProtectedImage(job.imageUrl) && token ? { Authorization: 'Bearer ' + token } : {};
  const response = await fetch(job.imageUrl, { cache: 'no-store', headers });
  if (!response.ok) throw new Error(`图片下载失败：${response.status}`);
  return { blob: await response.blob() };
}

function triggerBlobDownload(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function imageFileName(job, mimeType = '') {
  // SVG 可能携带脚本，下载文件统一拒绝 svg 扩展名，降级为 png 命名。
  const extension = ({ 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/avif': 'avif', 'image/gif': 'gif' })[mimeType] || 'png';
  return `image-studio-${job.id}.${extension}`;
}

function createZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const name = new TextEncoder().encode(file.name);
    const crc = crc32(file.data);
    const localHeader = createLocalZipHeader({ name, crc, size: file.data.length });
    localParts.push(localHeader, name, file.data);

    const centralHeader = createCentralZipHeader({ name, crc, size: file.data.length, offset });
    centralParts.push(centralHeader, name);
    offset += localHeader.length + name.length + file.data.length;
  }

  const centralSize = centralParts.reduce((total, part) => total + part.length, 0);
  const end = createEndZipRecord({ count: files.length, centralSize, centralOffset: offset });
  return new Blob([...localParts, ...centralParts, end], { type: 'application/zip' });
}

function createLocalZipHeader({ name, crc, size }) {
  const bytes = new Uint8Array(30);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, 0, true);
  view.setUint16(10, 0, true);
  view.setUint16(12, 0, true);
  view.setUint32(14, crc, true);
  view.setUint32(18, size, true);
  view.setUint32(22, size, true);
  view.setUint16(26, name.length, true);
  view.setUint16(28, 0, true);
  return bytes;
}

function createCentralZipHeader({ name, crc, size, offset }) {
  const bytes = new Uint8Array(46);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, 0, true);
  view.setUint16(10, 0, true);
  view.setUint16(12, 0, true);
  view.setUint16(14, 0, true);
  view.setUint32(16, crc, true);
  view.setUint32(20, size, true);
  view.setUint32(24, size, true);
  view.setUint16(28, name.length, true);
  view.setUint16(30, 0, true);
  view.setUint16(32, 0, true);
  view.setUint16(34, 0, true);
  view.setUint16(36, 0, true);
  view.setUint32(38, 0, true);
  view.setUint32(42, offset, true);
  return bytes;
}

function createEndZipRecord({ count, centralSize, centralOffset }) {
  const bytes = new Uint8Array(22);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralOffset, true);
  view.setUint16(20, 0, true);
  return bytes;
}

function crc32(data) {
  let crc = -1;
  for (const byte of data) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});

function sanitizeUsername(value) {
  return String(value || '').replace(/\s+/g, '').replace(/[^A-Za-z]/g, '').slice(0, 15);
}

function sanitizePassword(value) {
  return String(value || '').replace(/\s+/g, '').slice(0, 20);
}

function sanitizeAuthForm(form) {
  return {
    username: sanitizeUsername(form.username),
    password: sanitizePassword(form.password)
  };
}

function validateAuthForm(form, { allowAdmin }) {
  if (!form.username) return '请输入账号。';
  if (!/^[A-Za-z]+$/.test(form.username)) return '账号只能使用英文字母。';
  if (form.username.length < 5) return '账号最少 5 位。';
  if (form.username.length > 15) return '账号最长 15 位。';
  if (!allowAdmin && form.username === 'admin') return '账号不能注册为 admin。';
  return validatePasswordValue(form.password);
}

function validatePasswordValue(password) {
  if (!password) return '请输入密码。';
  if (!/^[A-Za-z0-9!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?`~]+$/.test(password)) return '密码只能使用英文、数字和常见特殊符号。';
  if (password.length < 6) return '密码最少 6 位。';
  if (password.length > 20) return '密码最长 20 位。';
  return '';
}

function validatePasswordChangeForm(form) {
  const currentError = validatePasswordValue(sanitizePassword(form.currentPassword));
  if (currentError) return currentError.replace('密码', '当前密码');
  const nextError = validatePasswordValue(sanitizePassword(form.newPassword));
  if (nextError) return nextError.replace('密码', '新密码');
  if (sanitizePassword(form.currentPassword) === sanitizePassword(form.newPassword)) return '新密码不能和当前密码相同。';
  return '';
}

function validateGenerateForm(form, models, limits = {}) {
  const prompt = form.prompt.trim();
  const selected = models.find((model) => model.id === form.providerId);
  if (!form.providerId) return '请选择模型入口。';
  if (!selected) return '当前模型入口不可用，请刷新页面后重试。';
  if (!['text-to-image', 'image-to-image'].includes(form.generationType)) return '请选择正确的生成类型。';
  if (form.generationType === 'image-to-image' && !selected.supportsImageToImage) return '当前模型入口不支持图生图。';
  if (form.generationType === 'image-to-image' && !form.inputImages.length) return '请先上传参考图。';
  if (!prompt) return '请先输入提示词再开始生成。';
  if (prompt.length > 600) return '提示词最长 600 字。';
  const sizeError = validateGenerationSize(form, selected);
  if (sizeError) return sizeError;
  const imageCount = Number(form.imageCount);
  if (!Number.isInteger(imageCount) || imageCount < 1 || imageCount > 4) return '生成数量只能选择 1 到 4 张。';
  const totalBytes = form.inputImages.reduce((total, image) => total + Number(image.bytes || dataUrlToBytes(image.dataUrl)), 0);
  const maxReferenceImages = selected.maxReferenceImages ?? 4;
  if (form.inputImages.length > maxReferenceImages) return `最多上传 ${maxReferenceImages} 张参考图。`;
  if (totalBytes > (limits.maxReferenceTotalBytes || maxReferenceTotalBytes)) return `参考图总大小最多 ${formatBytes(limits.maxReferenceTotalBytes || maxReferenceTotalBytes)}。`;
  if (form.inputImages.some((image) => String(image.dataUrl || '').length > (limits.maxReferenceImageLength || maxReferenceImageLength))) {
    return '有参考图体积过大，请压缩后重试或更换图片。';
  }
  return '';
}

function gptSettings(settings = {}) {
  const fallbacks = Array.isArray(settings.fallbacks)
    ? settings.fallbacks.slice(0, 2).map((item) => ({
        baseUrl: item?.baseUrl || '',
        apiKey: item?.apiKey || '',
        generationModel: item?.generationModel || ''
      }))
    : [];
  return {
    baseUrl: settings.baseUrl || '',
    apiKey: settings.apiKey || '',
    generationModel: settings.generationModel || '',
    fallbacks
  };
}

function installClientDiagnostics(token) {
  const controller = new AbortController();
  const { signal } = controller;

  const sessionId = sessionStorage.getItem('image-studio-diagnostic-session') || createDiagnosticId();
  sessionStorage.setItem('image-studio-diagnostic-session', sessionId);

  let lastScrollAt = 0;
  let touchStartY = 0;
  const report = (event, detail = {}, keepalive = false) => {
    const payload = JSON.stringify({
      event,
      path: window.location.pathname,
      detail: {
        sessionId,
        y: Math.round(currentScrollContainer().scrollTop || window.scrollY || 0),
        visibility: document.visibilityState,
        ...detail
      }
    });

    fetch('/api/diagnostics/client', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: payload,
      keepalive
    }).catch(() => {});
  };

  report('app-mounted', {
    navigationType: performance.getEntriesByType('navigation')[0]?.type || 'unknown',
    referrer: (document.referrer || '').split(/[?#]/, 1)[0]
  });

  window.addEventListener('pageshow', (event) => report('pageshow', { persisted: event.persisted }), { signal });
  window.addEventListener('pagehide', (event) => report('pagehide', { persisted: event.persisted }, true), { signal });
  window.addEventListener('beforeunload', () => report('beforeunload', { lastScrollAt }, true), { signal });
  document.addEventListener('visibilitychange', () => report('visibilitychange'), { signal });
  document.addEventListener('scroll', () => {
    const now = Date.now();
    if (now - lastScrollAt < 1200) return;
    lastScrollAt = now;
    report('scroll-sample');
  }, { passive: true, capture: true, signal });
  window.addEventListener('touchstart', (event) => {
    touchStartY = event.touches?.[0]?.clientY || 0;
  }, { passive: true, signal });
  window.addEventListener('touchmove', (event) => {
    const currentY = event.touches?.[0]?.clientY || 0;
    const scroller = currentScrollContainer(event.target);
    const movingDownAtTop = scroller.scrollTop <= 0 && currentY > touchStartY;
    const movingUpAtBottom = Math.ceil(scroller.clientHeight + scroller.scrollTop) >= scroller.scrollHeight && currentY < touchStartY;
    if (movingDownAtTop || movingUpAtBottom) {
      report('blocked-edge-touch', { movingDownAtTop, movingUpAtBottom });
    }
  }, { passive: true, signal });
  document.addEventListener('click', (event) => {
    // 输入类控件不上报文本，避免把用户在输入框里填的内容带进诊断日志。
    const target = event.target?.closest?.('a, button, select, label');
    if (!target) return;
    report('interaction', {
      tag: target.tagName,
      type: target.getAttribute('type') || '',
      href: (target.getAttribute('href') || '').split(/[?#]/, 1)[0],
      text: target.textContent?.replace(/\s+/g, ' ').trim().slice(0, 40) || ''
    });
  }, { capture: true, signal });

  return () => controller.abort();
}

function shouldInstallClientDiagnostics() {
  return new URLSearchParams(window.location.search).get('debugRefresh') === '1' || localStorage.getItem('image-studio-debug-refresh') === '1';
}

function currentScrollContainer(target) {
  const targetScroller = target?.closest?.('.settings-modal, .lightbox-panel, .app-shell, .login-page');
  if (targetScroller) return targetScroller;
  return document.querySelector('.settings-modal, .lightbox-panel, .app-shell, .login-page') || document.scrollingElement || document.documentElement;
}

function createDiagnosticId() {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  return `diag-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function validateGptSettings(settings, requireComplete) {
  if (requireComplete && !settings.baseUrl) return '请填写 GPT Base URL。';
  if (requireComplete && !settings.apiKey) return '请填写 GPT API Key。';
  if (settings.baseUrl && !/^https?:\/\//.test(settings.baseUrl)) return 'GPT Base URL 必须以 http:// 或 https:// 开头。';
  if (settings.apiKey && !settings.baseUrl) return '填写 GPT API Key 后，请同时填写 GPT Base URL。';
  if (settings.baseUrl && !settings.apiKey) return '填写 GPT Base URL 后，请同时填写 GPT API Key。';
  if (Array.isArray(settings.fallbacks)) {
    for (let i = 0; i < settings.fallbacks.length; i += 1) {
      const item = settings.fallbacks[i];
      if (!item) continue;
      if (item.baseUrl && !/^https?:\/\//.test(item.baseUrl)) return `备用 ${i + 1} 的 Base URL 必须以 http:// 或 https:// 开头。`;
      if (item.baseUrl && !item.apiKey) return `备用 ${i + 1} 请填写 API Key。`;
      if (item.apiKey && !item.baseUrl) return `备用 ${i + 1} 请填写 Base URL。`;
    }
  }
  return '';
}

createRoot(document.getElementById('root')).render(<App />);
