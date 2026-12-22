import { useState, useEffect, useRef } from 'react';
import { API_BASE } from '../config';
import { keepIfEqual } from '../utils/jsonEqual';
import { apiFetch } from '../utils/api';
import { downloadErrorText, errorText } from '../utils/backendText';
import { isModelDependentTask } from '../utils/taskTypes';
import { useSession } from '../session/sessionContext';
import { isReadOnlyRefusal, readOnlyMessage, readRefusalBody, refusalText } from '../utils/replica';
import i18n from '../i18n';

// `replicaModelId`: when the library is a read-only copy, the model its index was made with. That is the only
// model it can use, so switching to or downloading any other is never sent, and its index is never wiped.
export const useModelManager = ({ status, setStatus, queue, setToast, onSwitchStart, replicaModelId = null }) => {
  const { isOwner } = useSession();
  const isForeignModel = (name) => Boolean(replicaModelId) && name !== replicaModelId;
  const [modelLoadError, setModelLoadError] = useState(null);

  const [models, setModels] = useState({ active_model: '', models: [] });
  const [pendingModel, setPendingModel] = useState("google/siglip2-base-patch16-224");
  // The model to offer first is the copy's own.
  useEffect(() => {
    if (replicaModelId) setPendingModel(replicaModelId);
  }, [replicaModelId]);
  const [backendReady, setBackendReady] = useState(false);
  const [isSwitchingModel, setIsSwitchingModel] = useState(false);
  const [isUnloadingModel, setIsUnloadingModel] = useState(false);
  const [isDeletingModel, setIsDeletingModel] = useState(false);
  const [deleteIndexWithModel, setDeleteIndexWithModel] = useState(false);
  const [showConfirmDeleteModel, setShowConfirmDeleteModel] = useState(null);
  const [modelSwitchWarning, setModelSwitchWarning] = useState({
    isOpen: false,
    mode: 'active_task',
    targetModel: null
  });
  const [gpuSettings, setGpuSettings] = useState({ 
    use_gpu: false, 
    cuda_available: false, 
    device: 'cpu', 
    batch_size: 0, 
    effective_batch_size: 16,
    precision_mode: 'auto', 
    active_precision: 'fp32', 
    fp16_supported: false, 
    gpu_name: '' 
  });
  const [isSwitchingGpu, setIsSwitchingGpu] = useState(false);
  const lastToastedError = useRef(null);
  const prevIsDownloading = useRef(false);

  // Poll models and GPU settings
  useEffect(() => {
    let mounted = true;

    const fetchModels = async () => {
      try {
        const res = await apiFetch(`${API_BASE}/models`);
        const data = await res.json();
        if (mounted) {
          setModels(keepIfEqual(data));
          setBackendReady(true);
        }
        return true;
      } catch {
        return false;
      }
    };

    const fetchGpuSettings = async () => {
      try {
        const res = await apiFetch(`${API_BASE}/settings/gpu`);
        if (!res.ok) throw new Error("Failed to fetch GPU settings");
        const data = await res.json();
        if (mounted) setGpuSettings(keepIfEqual(data));
      } catch (e) {
        console.error("GPU Settings Fetch Error:", e);
      }
    };

    // A viewer may list the models but not read or change the performance settings.
    if (isOwner) fetchGpuSettings();
    fetchModels();

    const interval = setInterval(() => {
      if (isOwner) fetchGpuSettings();
      fetchModels();
    }, 1500);

    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, [isOwner]);

  // Refresh models list when a background download finishes
  useEffect(() => {
    let mounted = true;
    if (!status.is_downloading && backendReady) {
      const fetchModels = async () => {
        try {
          const res = await apiFetch(`${API_BASE}/models`);
          const data = await res.json();
          if (mounted) setModels(keepIfEqual(data));
        } catch { /* backend not reachable yet; ignore */ }
      };
      fetchModels();
    }
    return () => { mounted = false; };
  }, [status.is_downloading, backendReady]);

  // Toast for download completion
  useEffect(() => {
    // 1. Success case: download finished with no error
    if (prevIsDownloading.current === true && status.is_downloading === false && !status.download_error && status.download_total_bytes > 0) {
      const modelName = pendingModel.split('/').pop();
      apiFetch(`${API_BASE}/models`)
        .then((res) => res.json())
        .then((data) => {
          setModels(data);
          if (data.active_model === pendingModel) {
            setToast({ message: i18n.t('messages:modelManager.downloadedAndActivated', { name: modelName }), type: 'success' });
          } else {
            setToast({ message: i18n.t('messages:modelManager.downloaded', { name: modelName }), type: 'success' });
          }
        })
        .catch(() => {
          setToast({ message: i18n.t('messages:modelManager.downloaded', { name: modelName }), type: 'success' });
        });
    }

    // 2. Error case: download error detected
    if (status.download_error && status.download_error !== lastToastedError.current) {
      const message = downloadErrorText({
        download_error: status.download_error,
        download_error_code: status.download_error_code,
        download_error_params: status.download_error_params,
      });
      setToast({ message: i18n.t('messages:modelManager.downloadFailed', { error: message }), type: 'error' });
      setModelLoadError({ model: pendingModel, message });
      lastToastedError.current = status.download_error;
    }

    // Reset lastToastedError when a new download starts (if caught by polling)
    if (status.is_downloading && !prevIsDownloading.current) {
      lastToastedError.current = null;
    }

    prevIsDownloading.current = status.is_downloading;
  }, [status.is_downloading, status.download_total_bytes, status.download_error, status.download_error_code,
    status.download_error_params, pendingModel, setToast]);

  // `updates.adapter` ("auto" or a graphics card id) is sent only when it is given, i.e. when the card changes: the
  // other changes always leave it out, because the backend reads a missing `adapter` as "keep it" (never as Automatic).
  // A card change shows its failure next to the select, so it resolves to { ok, code } and does not toast one.
  const handleUpdatePerformanceSettings = async (updates) => {
    if (isSwitchingGpu) return undefined;
    setIsSwitchingGpu(true);
    const changesAdapter = updates.adapter !== undefined;

    const payload = {
      use_gpu: updates.use_gpu !== undefined ? updates.use_gpu : gpuSettings.use_gpu,
      batch_size: updates.batch_size !== undefined ? Number(updates.batch_size) : (gpuSettings.batch_size ?? 0),
      precision_mode: updates.precision_mode !== undefined ? updates.precision_mode : (gpuSettings.precision_mode || 'auto')
    };
    if (changesAdapter) payload.adapter = updates.adapter;
    let applied = false;

    try {
      const res = await apiFetch(`${API_BASE}/settings/gpu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        const error = await res.json().catch(() => null);
        if (changesAdapter) return { ok: false, code: typeof error?.code === 'string' ? error.code : null };
        setToast({ message: errorText(error, i18n.t('messages:modelManager.performanceFailed')), type: 'error' });
        return { ok: false };
      }
      const data = await res.json();
      setGpuSettings(data);
      applied = true;
      setToast({ message: i18n.t('messages:modelManager.performanceUpdated'), type: 'success' });

      const resModels = await apiFetch(`${API_BASE}/models`);
      const dataModels = await resModels.json();
      setModels(dataModels);
      return { ok: true };
    } catch (err) {
      console.error(err);
      if (changesAdapter) return { ok: applied, code: null };
      setToast({ message: i18n.t('messages:modelManager.performanceFailed'), type: 'error' });
      return { ok: false };
    } finally {
      setIsSwitchingGpu(false);
    }
  };

  const handleToggleGpu = async () => {
    await handleUpdatePerformanceSettings({ use_gpu: !gpuSettings.use_gpu });
  };

  const handleModelSwitch = async (model_name) => {
    if (isForeignModel(model_name)) {
      setToast({ message: readOnlyMessage(), type: 'error' });
      return;
    }
    // 1. Guard against active running/paused task
    if (queue.activeTask && (queue.activeTask.status === 'running' || queue.activeTask.status === 'paused')) {
      setModelSwitchWarning({
        isOpen: true,
        mode: 'active_task',
        targetModel: model_name
      });
      return;
    }

    // 2. Guard against queued tasks with idle worker. Only tasks that need a
    // model matter here; a pending media-info scan survives a model switch.
    if ((queue.pendingTasks || []).some(isModelDependentTask)) {
      setModelSwitchWarning({
        isOpen: true,
        mode: 'queued_tasks',
        targetModel: model_name
      });
      return;
    }

    await executeModelSwitch(model_name, false);
  };

  const executeModelSwitch = async (model_name, clearQueue = false) => {
    setIsSwitchingModel(true);
    setModelLoadError(null);
    setModelSwitchWarning(prev => ({ ...prev, isOpen: false }));
    // Reset search state immediately when switching models
    onSwitchStart?.();

    try {
      const res = await apiFetch(`${API_BASE}/models/switch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model_name, clear_queue: clearQueue })
      });
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({ detail: res.statusText }));
        const errorMessage = refusalText(errorData, errorText(errorData, i18n.t('messages:modelManager.loadFailedFallback')));
        setToast({ message: i18n.t('messages:modelManager.loadError', { message: errorMessage }), type: 'error' });
        setModelLoadError({ model: model_name, message: errorMessage });
        
        // Refresh models list to ensure status is accurate
        const resModels = await apiFetch(`${API_BASE}/models`);
        const data = await resModels.json();
        setModels(data);
        return;
      }
      // Refresh models to get correct active state and status
      const resModels = await apiFetch(`${API_BASE}/models`);
      const data = await resModels.json();
      setModels(data);
      setPendingModel(model_name);
      setModelLoadError(null);
      setToast({ message: i18n.t('messages:modelManager.activated', { name: model_name.split('/').pop() }), type: 'success' });
      queue.fetchQueue();
    } catch (err) {
      console.error(err);
      setToast({ message: i18n.t('messages:modelManager.loadNetworkError', { message: err.message }), type: 'error' });
      setModelLoadError({ model: model_name, message: err.message });
    } finally {
      setIsSwitchingModel(false);
    }
  };

  const handleUnloadModel = async () => {
    setIsUnloadingModel(true);
    try {
      const res = await apiFetch(`${API_BASE}/models/unload`, { method: 'POST' });
      if (res.ok) {
        setToast({ message: i18n.t('messages:modelManager.unloaded'), type: 'success' });
        // Refresh models list
        const resModels = await apiFetch(`${API_BASE}/models`);
        const data = await resModels.json();
        setModels(data);
      } else {
        const error = await res.json();
        setToast({ message: i18n.t('messages:modelManager.unloadError', { detail: errorText(error, res.statusText) }), type: 'error' });
      }
    } catch (err) {
      console.error(err);
      setToast({ message: i18n.t('messages:modelManager.unloadFailed'), type: 'error' });
    } finally {
      setIsUnloadingModel(false);
    }
  };

  const handleCancelDownload = async () => {
    try {
      await apiFetch(`${API_BASE}/models/download/cancel`, { method: 'POST' });
    } catch (err) {
      console.error(err);
    }
  };

  const handleDownloadModel = async (model_name) => {
    if (isForeignModel(model_name)) {
      setToast({ message: readOnlyMessage(), type: 'error' });
      return;
    }
    lastToastedError.current = null;
    setModelLoadError(null);
    setStatus(prev => ({ ...prev, download_error: null, is_downloading: true }));
    try {
      const res = await apiFetch(`${API_BASE}/models/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model_name })
      });
      // An old tab or a race: the backend refused, so there is no download to wait for.
      if (res?.status === 409 && isReadOnlyRefusal(await readRefusalBody(res))) {
        setStatus(prev => ({ ...prev, is_downloading: false }));
        setToast({ message: readOnlyMessage(), type: 'error' });
      }
    } catch (err) {
      console.error(err);
    }
  };

  const handleDeleteModel = async (model_name) => {
    setIsDeletingModel(true);
    try {
      const res = await apiFetch(`${API_BASE}/models/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model_name,
          delete_index: replicaModelId ? false : deleteIndexWithModel
        })
      });
      if (res.ok) {
        setToast({
          message: deleteIndexWithModel && !replicaModelId
            ? i18n.t('messages:modelManager.deletedWithIndex', { name: model_name })
            : i18n.t('messages:modelManager.deleted', { name: model_name }),
          type: 'success'
        });
        // Refresh models list
        const resModels = await apiFetch(`${API_BASE}/models`);
        const data = await resModels.json();
        setModels(data);
      } else {
        const error = await res.json();
        setToast({ message: refusalText(error, i18n.t('messages:modelManager.deleteError', { detail: errorText(error, res.statusText) })), type: 'error' });
      }
    } catch (err) {
      console.error(err);
      setToast({ message: i18n.t('messages:modelManager.deleteFailed'), type: 'error' });
    } finally {
      setIsDeletingModel(false);
      setShowConfirmDeleteModel(null);
      setDeleteIndexWithModel(false);
    }
  };

  return {
    modelLoadError,
    setModelLoadError,
    models,
    pendingModel,
    setPendingModel,
    backendReady,
    isSwitchingModel,
    isUnloadingModel,
    isDeletingModel,
    deleteIndexWithModel,
    setDeleteIndexWithModel,
    showConfirmDeleteModel,
    setShowConfirmDeleteModel,
    modelSwitchWarning,
    setModelSwitchWarning,
    gpuSettings,
    isSwitchingGpu,
    handleUpdatePerformanceSettings,
    handleToggleGpu,
    handleModelSwitch,
    executeModelSwitch,
    handleUnloadModel,
    handleCancelDownload,
    handleDownloadModel,
    handleDeleteModel
  };
};
