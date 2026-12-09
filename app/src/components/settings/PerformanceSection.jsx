import { Loader2, Check, AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SettingsSelect } from '../common/SettingsSelect';
import { cn } from '../../utils/cn';
import { SectionTitle } from './SectionTitle';
import { GraphicsCardSelect } from './GraphicsCardSelect';

// Why a present GPU isn't used: a card, driver, or Apple Metal probe this PyTorch build can't run (api/gpu_support.py)
const gpuProblemText = (t, problem) => {
  if (problem.code === 'unsupported_gpu') {
    return problem.gpu_name
      ? t('performance.problem.unsupportedGpu', { name: problem.gpu_name, capability: problem.capability || '?' })
      : t('performance.problem.unsupportedGpuUnnamed');
  }
  if (problem.code === 'driver_too_old') return t('performance.problem.driverTooOld');
  if (problem.code === 'mps_failed') return t('performance.problem.mpsFailed');
  if (problem.code === 'no_directml_adapter') return t('performance.problem.noDirectmlAdapter');
  if (problem.code === 'directml_failed') {
    return problem.gpu_name
      ? t('performance.problem.directmlFailed', { name: problem.gpu_name })
      : t('performance.problem.directmlFailedUnnamed');
  }
  if (problem.code === 'cpu_runtime') return t('performance.problem.cpuRuntime');
  return t('performance.problem.cudaFailed');
};

const DIRECTML_PROBLEM_CODES = ['no_directml_adapter', 'directml_failed'];
// Above this batch size DirectML can run out of memory on integrated graphics (api/onnx_engine.py: auto is 8)
const DIRECTML_SAFE_BATCH = 8;

export const PerformanceSection = ({ gpuSettings, status, uiTheme, isSwitchingGpu, handleToggleGpu, handleUpdatePerformanceSettings }) => {
  const { t } = useTranslation('settings');
  const apple = gpuSettings.gpu_family === 'apple';
  const gpuProblem = gpuSettings.gpu_problem || null;
  // The ONNX Runtime + DirectML engine (AMD, Intel and older NVIDIA graphics): usable, or stopped by a problem
  const directml = gpuSettings.gpu_backend === 'directml' || DIRECTML_PROBLEM_CODES.includes(gpuProblem?.code);
  // The runtime pack's CPU-only PyTorch engine: no graphics card is ever used (the family it reports is not meaningful)
  const cpuRuntime = gpuProblem?.code === 'cpu_runtime';
  const dmlName = gpuSettings.gpu_name && gpuSettings.gpu_name !== 'N/A' ? gpuSettings.gpu_name : '';
  const autoPrecisionLabel = t('performance.precision.auto', { precision: gpuSettings.active_precision ? gpuSettings.active_precision.toUpperCase() : 'FP32' });
  const labelFamily = directml ? 'directml' : cpuRuntime ? 'cpuRuntime' : apple ? 'apple' : null;
  const toggleLabel = labelFamily
    ? t(`performance.${labelFamily}.${gpuSettings.use_gpu ? 'gpuDisable' : 'gpuEnable'}`)
    : (gpuSettings.use_gpu ? t('performance.gpuDisable') : t('performance.gpuEnable'));
  const gpuTitle = directml ? t('performance.directml.gpuSupport')
    : cpuRuntime ? t('performance.cpuRuntime.gpuSupport')
    : apple ? t('performance.apple.gpuSupport') : t('performance.gpuSupport');
  const gpuUsingText = directml
    ? (dmlName ? t('performance.directml.gpuUsing', { name: dmlName }) : t('performance.directml.gpuUsingUnnamed'))
    : gpuSettings.gpu_name
      ? t('performance.gpuUsing', { name: gpuSettings.gpu_name })
      : (apple ? t('performance.apple.gpuUsing') : t('performance.gpuUsingCuda'));
  // The row's second line when no graphics card can be used
  const gpuUnavailableText = () => {
    if (cpuRuntime) return t('performance.cpuRuntime.gpuStatus');
    if (directml) {
      if (gpuProblem?.code === 'no_directml_adapter') return t('performance.directml.gpuNotDetected');
      return gpuProblem?.gpu_name
        ? t('performance.gpuUnusable', { name: gpuProblem.gpu_name })
        : t('performance.directml.gpuUnusableUnnamed');
    }
    return gpuProblem
      ? (gpuProblem.gpu_name
          ? t('performance.gpuUnusable', { name: gpuProblem.gpu_name })
          : (apple ? t('performance.apple.gpuUnusableUnnamed') : t('performance.gpuUnusableUnnamed')))
      : (apple ? t('performance.apple.gpuNotDetected') : t('performance.gpuNotDetected'));
  };
  return (
    <div>
      <SectionTitle className="mb-3">{t('performance.title')}</SectionTitle>
      <div 
        className={cn(
          "flex items-center justify-between gap-3 p-3 border rounded-xl transition-all duration-200 mb-3",
          gpuSettings.use_gpu && gpuSettings.cuda_available
            ? "bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30"
            : "bg-gray-50 dark:bg-neutral-800/30 border-gray-100 dark:border-neutral-800"
        )}
      >
        <div className="flex flex-col">
          <span className="text-sm font-bold text-neutral-700 dark:text-neutral-200">
            {gpuTitle}
          </span>
          <span className="text-[10px] text-neutral-400 dark:text-neutral-500 font-medium">
            {gpuSettings.cuda_available
              ? (gpuSettings.use_gpu ? gpuUsingText : t('performance.gpuDirects'))
              : gpuUnavailableText()}
          </span>
        </div>
        {uiTheme === 'modern' ? (
          <button
            type="button"
            onClick={handleToggleGpu}
            disabled={!gpuSettings.cuda_available || isSwitchingGpu}
            className={cn(
              "relative inline-flex h-6 w-11 items-center rounded-full transition-colors duration-200 focus:outline-none disabled:opacity-40 cursor-pointer flex-shrink-0 max-sm:before:absolute max-sm:before:-inset-2",
              gpuSettings.use_gpu ? "bg-indigo-600" : "bg-gray-200 dark:bg-neutral-700"
            )}
            aria-label={toggleLabel}
          >
            <span
              className={cn(
                "inline-block h-4 w-4 transform rounded-full bg-white shadow-md transition-transform duration-200",
                gpuSettings.use_gpu ? "translate-x-6" : "translate-x-1"
              )}
            />
            {isSwitchingGpu && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/10 rounded-full">
                <Loader2 className="w-3 h-3 text-white animate-spin" />
              </div>
            )}
          </button>
        ) : (
          <button
            type="button"
            onClick={handleToggleGpu}
            disabled={!gpuSettings.cuda_available || isSwitchingGpu}
            className="relative inline-flex h-7 w-7 items-center justify-center bg-black border border-white focus:outline-none disabled:cursor-not-allowed flex-shrink-0 max-sm:before:absolute max-sm:before:-inset-2.5"
            aria-label={toggleLabel}
          >
            {isSwitchingGpu
              ? <Loader2 className="w-4 h-4 text-white animate-spin" />
              : gpuSettings.use_gpu && <Check className="w-5 h-5 text-white" strokeWidth={3} />}
          </button>
        )}
      </div>

      {!gpuSettings.cuda_available && (
        <p className="text-[10px] text-amber-500 font-medium mt-1 mb-3 px-1 flex items-start gap-1" role={gpuProblem ? 'status' : undefined}>
          <AlertTriangle className="w-3 h-3 mt-px flex-shrink-0" /> {gpuProblem ? gpuProblemText(t, gpuProblem) : (apple ? t('performance.apple.required') : t('performance.cudaRequired'))}
        </p>
      )}

      {/* Which graphics card DirectML uses: only worth a choice when the computer has more than one */}
      {directml && (gpuSettings.adapters?.length || 0) >= 2 && (
        <GraphicsCardSelect
          gpuSettings={gpuSettings}
          uiTheme={uiTheme}
          disabled={isSwitchingGpu}
          onChange={(adapter) => handleUpdatePerformanceSettings({ adapter })}
          problemText={(code, name) => gpuProblemText(t, { code, gpu_name: name })}
        />
      )}

      {/* Batch Size & Precision Mode Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-2">
        <div className="p-3 border border-gray-100 dark:border-neutral-800 rounded-xl bg-gray-50/50 dark:bg-neutral-800/20">
          <label className="block text-xs font-bold text-neutral-700 dark:text-neutral-300 mb-1.5">
            {t('performance.batchSize.title')}
          </label>
          {uiTheme === 'modern' ? (
            <SettingsSelect
              value={String(gpuSettings.batch_size ?? 0)}
              onChange={(val) => handleUpdatePerformanceSettings({ batch_size: val })}
              options={[
                { value: "0", label: t('performance.batchSize.auto') },
                { value: "1", label: "1" },
                { value: "4", label: "4" },
                { value: "8", label: "8" },
                { value: "16", label: "16" },
                { value: "32", label: "32" },
                { value: "64", label: "64" },
              ]}
              disabled={isSwitchingGpu}
            />
          ) : (
            <select
              value={gpuSettings.batch_size ?? 0}
              onChange={(e) => handleUpdatePerformanceSettings({ batch_size: e.target.value })}
              disabled={isSwitchingGpu}
              className="w-full text-base sm:text-xs p-2 sm:p-1.5 max-sm:min-h-10 rounded-lg bg-white dark:bg-neutral-900 border border-gray-200 dark:border-neutral-700 text-neutral-800 dark:text-neutral-200 focus:outline-none focus:ring-1 focus:ring-indigo-500"
            >
              <option value="0">{t('performance.batchSize.auto')}</option>
              <option value="1">1</option>
              <option value="4">4</option>
              <option value="8">8</option>
              <option value="16">16</option>
              <option value="32">32</option>
              <option value="64">64</option>
            </select>
          )}
          <span className="block text-[9px] text-neutral-400 dark:text-neutral-500 mt-1.5">
            {gpuSettings.batch_size === 0 
              ? t('performance.batchSize.autoActive', { size: gpuSettings.effective_batch_size || 16 }) 
              : t('performance.batchSize.higher')}
          </span>
          {directml && gpuSettings.batch_size > DIRECTML_SAFE_BATCH && (
            <span className="block text-[9px] text-amber-500 font-medium mt-1.5">{t('performance.directml.batchMemory')}</span>
          )}
        </div>

        <div className="p-3 border border-gray-100 dark:border-neutral-800 rounded-xl bg-gray-50/50 dark:bg-neutral-800/20">
          <label className="block text-xs font-bold text-neutral-700 dark:text-neutral-300 mb-1.5">
            {t('performance.precision.title')}
          </label>
          {directml ? (
            <div
              data-testid="precision-fixed"
              className="w-full text-xs font-semibold p-2 sm:p-1.5 rounded-lg bg-gray-100 dark:bg-neutral-800/60 border border-gray-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300"
            >
              {t('performance.directml.precisionValue')}
            </div>
          ) : uiTheme === 'modern' ? (
            <SettingsSelect
              value={gpuSettings.precision_mode || 'auto'}
              onChange={(val) => handleUpdatePerformanceSettings({ precision_mode: val })}
              options={[
                { value: "auto", label: autoPrecisionLabel },
                { value: "fp16", label: t('performance.precision.fp16') },
                { value: "fp32", label: t('performance.precision.fp32') },
              ]}
              disabled={isSwitchingGpu}
            />
          ) : (
            <select
              value={gpuSettings.precision_mode || 'auto'}
              onChange={(e) => handleUpdatePerformanceSettings({ precision_mode: e.target.value })}
              disabled={isSwitchingGpu}
              className="w-full text-base sm:text-xs p-2 sm:p-1.5 max-sm:min-h-10 rounded-lg bg-white dark:bg-neutral-900 border border-gray-200 dark:border-neutral-700 text-neutral-800 dark:text-neutral-200 focus:outline-none focus:ring-1 focus:ring-indigo-500"
            >
              <option value="auto">{autoPrecisionLabel}</option>
              <option value="fp16">{t('performance.precision.fp16')}</option>
              <option value="fp32">{t('performance.precision.fp32')}</option>
            </select>
          )}
          <span className="block text-[9px] text-neutral-400 dark:text-neutral-500 mt-1.5">
            {directml
              ? t('performance.directml.precisionHint')
              : apple
                ? t('performance.apple.precisionAuto')
                : (gpuSettings.fp16_supported ? t('performance.precision.fp16Supported') : t('performance.precision.fallback'))}
          </span>
        </div>
      </div>

      {/* OOM Protection Badge - Only displayed if an OOM / VRAM spill event actually occurred */}
      {(gpuSettings.oom_triggered || status.oom_triggered) && (
        <div className="mt-2.5 p-2 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 rounded-lg flex items-center justify-between gap-2 text-[10px] text-amber-700 dark:text-amber-300 animate-in fade-in duration-200">
          <span className="font-semibold flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-ping"></span>
            {t('performance.oom.title')}
          </span>
          <span className="text-[9px] opacity-90">{t('performance.oom.detail')}</span>
        </div>
      )}
    </div>
  );
};
