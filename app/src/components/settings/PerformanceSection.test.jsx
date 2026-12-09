import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import i18n from '../../i18n';
import { PerformanceSection } from './PerformanceSection';

const makeGpu = (overrides = {}) => ({
  use_gpu: false,
  cuda_available: true,
  device: 'cuda',
  batch_size: 0,
  effective_batch_size: 16,
  precision_mode: 'auto',
  active_precision: 'fp32',
  fp16_supported: true,
  gpu_name: '',
  ...overrides,
});

const makeProps = (overrides = {}) => ({
  gpuSettings: makeGpu(),
  status: {},
  uiTheme: 'modern',
  isSwitchingGpu: false,
  handleToggleGpu: vi.fn(),
  handleUpdatePerformanceSettings: vi.fn(),
  ...overrides,
});

describe('PerformanceSection', () => {
  afterEach(cleanup);

  describe('GPU toggle', () => {
    it.each(['modern', 'terminal'])('is disabled without CUDA and shows the warning (%s)', (uiTheme) => {
      render(<PerformanceSection {...makeProps({ uiTheme, gpuSettings: makeGpu({ cuda_available: false }) })} />);
      expect(screen.getByText('No NVIDIA GPU detected')).toBeTruthy();
      expect(screen.getByText(/CUDA-capable GPU is required for GPU acceleration\./)).toBeTruthy();
      expect(screen.getByLabelText('Enable NVIDIA GPU support').disabled).toBe(true);
    });

    it.each(['modern', 'terminal'])('calls handleToggleGpu (%s)', (uiTheme) => {
      const props = makeProps({ uiTheme });
      render(<PerformanceSection {...props} />);
      expect(screen.queryByText(/CUDA-capable GPU is required/)).toBeNull();
      fireEvent.click(screen.getByLabelText('Enable NVIDIA GPU support'));
      expect(props.handleToggleGpu).toHaveBeenCalledTimes(1);
    });

    it('describes the GPU in use', () => {
      render(<PerformanceSection {...makeProps({ gpuSettings: makeGpu({ use_gpu: true, gpu_name: 'RTX 4090' }) })} />);
      expect(screen.getByText('Using RTX 4090')).toBeTruthy();
      expect(screen.getByLabelText('Disable NVIDIA GPU support')).toBeTruthy();
    });

    it('is disabled while switching', () => {
      render(<PerformanceSection {...makeProps({ isSwitchingGpu: true })} />);
      expect(screen.getByLabelText('Enable NVIDIA GPU support').disabled).toBe(true);
    });
  });

  describe('a GPU this build cannot use', () => {
    const unusable = (gpu_problem) => makeGpu({ cuda_available: false, gpu_problem });

    it.each(['modern', 'terminal'])('names an unsupported card and says what is needed (%s)', (uiTheme) => {
      const gpuSettings = unusable({ code: 'unsupported_gpu', gpu_name: 'NVIDIA GeForce GTX 1060', capability: 'sm_61' });
      render(<PerformanceSection {...makeProps({ uiTheme, gpuSettings })} />);
      expect(screen.getByText("NVIDIA GeForce GTX 1060 can't be used")).toBeTruthy();
      expect(screen.getByRole('status').textContent.trim()).toBe(
        "NVIDIA GeForce GTX 1060 (sm_61) isn't supported by this version of VBLIS, so it runs on the CPU. "
        + 'GPU acceleration needs a GeForce GTX 16 or RTX 20-series card or newer.',
      );
      expect(screen.queryByText(/CUDA-capable GPU is required/)).toBeNull();
      expect(screen.getByLabelText('Enable NVIDIA GPU support').disabled).toBe(true);
    });

    it('asks for a newer driver', () => {
      render(<PerformanceSection {...makeProps({ gpuSettings: unusable({ code: 'driver_too_old', gpu_name: null, capability: null }) })} />);
      expect(screen.getByText("The NVIDIA GPU can't be used")).toBeTruthy();
      expect(screen.getByRole('status').textContent).toMatch(/Update the NVIDIA driver to version 580 or newer/);
    });

    it.each([
      ['a failed start', { code: 'cuda_failed', gpu_name: 'RTX 5090', capability: 'sm_120' }, /couldn't be started/],
      ['an unsupported card without a name', { code: 'unsupported_gpu', gpu_name: null, capability: null }, /This NVIDIA GPU isn't supported/],
    ])('explains %s', (_label, problem, text) => {
      render(<PerformanceSection {...makeProps({ gpuSettings: unusable(problem) })} />);
      expect(screen.getByRole('status').textContent).toMatch(text);
    });
  });

  describe('batch size and precision', () => {
    it('uses the custom select in the modern theme', () => {
      const props = makeProps();
      const { container } = render(<PerformanceSection {...props} />);
      expect(container.querySelectorAll('select')).toHaveLength(0);

      fireEvent.click(screen.getByText('Auto'));
      fireEvent.click(screen.getByText('16'));
      expect(props.handleUpdatePerformanceSettings).toHaveBeenCalledWith({ batch_size: '16' });
    });

    it('changes precision with the custom select in the modern theme', () => {
      const props = makeProps();
      render(<PerformanceSection {...props} />);
      fireEvent.click(screen.getByText('Auto (FP32)'));
      fireEvent.click(screen.getByText('FP16 (Half Precision)'));
      expect(props.handleUpdatePerformanceSettings).toHaveBeenCalledWith({ precision_mode: 'fp16' });
    });

    it('uses native selects in the terminal theme', () => {
      const props = makeProps({ uiTheme: 'terminal' });
      const { container } = render(<PerformanceSection {...props} />);
      const selects = container.querySelectorAll('select');
      expect(selects).toHaveLength(2);

      fireEvent.change(selects[0], { target: { value: '16' } });
      expect(props.handleUpdatePerformanceSettings).toHaveBeenCalledWith({ batch_size: '16' });
      fireEvent.change(selects[1], { target: { value: 'fp16' } });
      expect(props.handleUpdatePerformanceSettings).toHaveBeenCalledWith({ precision_mode: 'fp16' });
    });

    it('labels the auto precision option with the active precision', () => {
      render(<PerformanceSection {...makeProps({ gpuSettings: makeGpu({ active_precision: 'fp16' }) })} />);
      expect(screen.getByText('Auto (FP16)')).toBeTruthy();
    });

    it('falls back to FP32 when no precision is reported', () => {
      render(<PerformanceSection {...makeProps({ gpuSettings: makeGpu({ active_precision: '' }), uiTheme: 'terminal' })} />);
      expect(screen.getByRole('option', { name: 'Auto (FP32)' })).toBeTruthy();
    });

    it('describes auto mode and the FP16 support hint', () => {
      render(<PerformanceSection {...makeProps({ gpuSettings: makeGpu({ effective_batch_size: 32 }) })} />);
      expect(screen.getByText('Auto mode active (Effective batch size: 32)')).toBeTruthy();
      expect(screen.getByText('FP16 Tensor Cores supported')).toBeTruthy();
    });

    it('shows the manual batch hint and the legacy GPU hint', () => {
      render(<PerformanceSection {...makeProps({ gpuSettings: makeGpu({ batch_size: 8, fp16_supported: false }) })} />);
      expect(screen.getByText('Higher batch size increases GPU utilization.')).toBeTruthy();
      expect(screen.getByText('Auto fallback to FP32 for legacy GPUs')).toBeTruthy();
    });
  });

  describe('OOM badge', () => {
    it('is hidden normally', () => {
      render(<PerformanceSection {...makeProps()} />);
      expect(screen.queryByText(/OOM \/ Memory Safety Fallback Triggered/)).toBeNull();
    });

    it.each([
      ['gpuSettings', { gpuSettings: makeGpu({ oom_triggered: true }) }],
      ['status', { status: { oom_triggered: true } }],
    ])('appears when %s reports an OOM', (_label, overrides) => {
      render(<PerformanceSection {...makeProps(overrides)} />);
      expect(screen.getByText(/OOM \/ Memory Safety Fallback Triggered/)).toBeTruthy();
    });
  });

  describe('Apple GPU wording', () => {
    const makeApple = (overrides = {}) => makeGpu({
      gpu_family: 'apple',
      gpu_backend: 'mps',
      device: 'mps',
      fp16_supported: false,
      ...overrides,
    });

    it('shows Apple GPU title, using line, switch labels, and precision note', () => {
      render(<PerformanceSection {...makeProps({ gpuSettings: makeApple({ use_gpu: true, gpu_name: 'Apple M4 GPU (Metal)' }) })} />);
      expect(screen.getByText('Apple GPU (Metal)')).toBeTruthy();
      expect(screen.getByText('Using Apple M4 GPU (Metal)')).toBeTruthy();
      expect(screen.getByLabelText('Disable Apple GPU acceleration')).toBeTruthy();
      expect(screen.getByText('Auto uses FP32 on Apple GPUs')).toBeTruthy();
    });

    it.each(['modern', 'terminal'])('shows unnamed Apple GPU using and enable label (%s)', (uiTheme) => {
      render(<PerformanceSection {...makeProps({ uiTheme, gpuSettings: makeApple({ use_gpu: true, gpu_name: '' }) })} />);
      expect(screen.getByText('Using the Apple GPU')).toBeTruthy();
      expect(screen.getByLabelText('Disable Apple GPU acceleration')).toBeTruthy();
    });

    it('shows Apple not-detected and requirement notice when unavailable', () => {
      render(<PerformanceSection {...makeProps({ gpuSettings: makeApple({ cuda_available: false, device: 'cpu' }) })} />);
      expect(screen.getByText('No usable Apple GPU found')).toBeTruthy();
      expect(screen.getByText(/GPU acceleration on a Mac needs Apple silicon/)).toBeTruthy();
      expect(screen.getByLabelText('Enable Apple GPU acceleration').disabled).toBe(true);
    });

    it('explains mps_failed for Apple GPUs', () => {
      render(<PerformanceSection {...makeProps({
        gpuSettings: makeApple({
          cuda_available: false,
          device: 'cpu',
          gpu_problem: { code: 'mps_failed', gpu_name: null, capability: null },
        }),
      })} />);
      expect(screen.getByText("The Apple GPU can't be used")).toBeTruthy();
      expect(screen.getByRole('status').textContent.trim()).toBe(
        "The Apple GPU couldn't be started, so VBLIS runs on the CPU."
      );
    });

    it('keeps NVIDIA wording when gpu_family is nvidia', () => {
      render(<PerformanceSection {...makeProps({ gpuSettings: makeGpu({ gpu_family: 'nvidia', cuda_available: false }) })} />);
      expect(screen.getByText('NVIDIA GPU Support')).toBeTruthy();
      expect(screen.getByText('No NVIDIA GPU detected')).toBeTruthy();
      expect(screen.getByText(/CUDA-capable GPU is required/)).toBeTruthy();
      expect(screen.getByLabelText('Enable NVIDIA GPU support').disabled).toBe(true);
      expect(screen.getByText('FP16 Tensor Cores supported')).toBeTruthy();
    });
  });

  describe('DirectML engine', () => {
    const makeDml = (overrides = {}) => makeGpu({
      use_gpu: true,
      gpu_backend: 'directml',
      gpu_family: 'amd',
      device: 'dml',
      fp16_supported: false,
      active_precision: 'fp32',
      gpu_name: 'AMD Radeon RX 6600',
      ...overrides,
    });
    // What the backend reports when DirectML can't be used: no GPU backend, the problem and the adapter's name
    const makeDmlProblem = (gpu_problem, overrides = {}) => makeDml({
      use_gpu: false,
      cuda_available: false,
      gpu_backend: null,
      device: 'cpu',
      gpu_problem,
      ...overrides,
    });

    it.each(['modern', 'terminal'])('names the adapter and calls handleToggleGpu while on (%s)', (uiTheme) => {
      const props = makeProps({ uiTheme, gpuSettings: makeDml() });
      render(<PerformanceSection {...props} />);
      expect(screen.getByText('GPU acceleration (DirectML)')).toBeTruthy();
      expect(screen.getByText('Using AMD Radeon RX 6600 (DirectML)')).toBeTruthy();
      expect(screen.queryByText('NVIDIA GPU Support')).toBeNull();
      expect(screen.queryByRole('status')).toBeNull();
      fireEvent.click(screen.getByLabelText('Disable GPU acceleration (DirectML)'));
      expect(props.handleToggleGpu).toHaveBeenCalledTimes(1);
    });

    it('says the card is not used while off, and the toggle works', () => {
      const props = makeProps({ gpuSettings: makeDml({ use_gpu: false }) });
      render(<PerformanceSection {...props} />);
      expect(screen.getByText('GPU acceleration (DirectML)')).toBeTruthy();
      expect(screen.getByText('Directs tasks to GPU')).toBeTruthy();
      const toggle = screen.getByLabelText('Enable GPU acceleration (DirectML)');
      expect(toggle.disabled).toBe(false);
      fireEvent.click(toggle);
      expect(props.handleToggleGpu).toHaveBeenCalledTimes(1);
    });

    it('does not print N/A when the adapter has no name', () => {
      render(<PerformanceSection {...makeProps({ gpuSettings: makeDml({ gpu_name: 'N/A' }) })} />);
      expect(screen.getByText('Using the graphics card (DirectML)')).toBeTruthy();
    });

    it.each(['modern', 'terminal'])('explains that no graphics card DirectML can use was found (%s)', (uiTheme) => {
      const gpuSettings = makeDmlProblem(
        { code: 'no_directml_adapter', gpu_name: null, capability: null },
        { gpu_family: null, gpu_name: 'N/A' },
      );
      render(<PerformanceSection {...makeProps({ uiTheme, gpuSettings })} />);
      expect(screen.getByText('GPU acceleration (DirectML)')).toBeTruthy();
      expect(screen.getByText('No usable graphics card found')).toBeTruthy();
      expect(screen.getByRole('status').textContent.trim()).toBe(
        'No graphics card that DirectML can use was found, so VBLIS runs on the CPU.',
      );
      expect(screen.queryByText(/CUDA-capable GPU is required/)).toBeNull();
      expect(screen.getByLabelText('Enable GPU acceleration (DirectML)').disabled).toBe(true);
    });

    it('says DirectML stopped working on the named adapter and how to try again', () => {
      const gpuSettings = makeDmlProblem({ code: 'directml_failed', gpu_name: 'AMD Radeon RX 6600', capability: null });
      render(<PerformanceSection {...makeProps({ gpuSettings })} />);
      expect(screen.getByText("AMD Radeon RX 6600 can't be used")).toBeTruthy();
      expect(screen.getByRole('status').textContent.trim()).toBe(
        'DirectML stopped working on AMD Radeon RX 6600, so VBLIS uses the CPU for now. '
        + 'Restart VBLIS to try the graphics card again.',
      );
      expect(screen.getByLabelText('Enable GPU acceleration (DirectML)').disabled).toBe(true);
    });

    it('says DirectML stopped working without a name', () => {
      const gpuSettings = makeDmlProblem(
        { code: 'directml_failed', gpu_name: null, capability: null },
        { gpu_name: 'N/A' },
      );
      render(<PerformanceSection {...makeProps({ gpuSettings })} />);
      expect(screen.getByText("The graphics card can't be used")).toBeTruthy();
      expect(screen.getByRole('status').textContent.trim()).toBe(
        'DirectML stopped working on the graphics card, so VBLIS uses the CPU for now. '
        + 'Restart VBLIS to try the graphics card again.',
      );
    });

    it.each(['modern', 'terminal'])('shows FP32 instead of a precision choice (%s)', (uiTheme) => {
      const props = makeProps({ uiTheme, gpuSettings: makeDml() });
      const { container } = render(<PerformanceSection {...props} />);
      expect(screen.getByTestId('precision-fixed').textContent).toBe('FP32');
      expect(screen.getByText('DirectML always runs in full precision (FP32)')).toBeTruthy();
      // only the batch size can be chosen (a native select in the terminal style)
      expect(container.querySelectorAll('select')).toHaveLength(uiTheme === 'terminal' ? 1 : 0);
      expect(screen.queryByText('Auto (FP32)')).toBeNull();
      expect(screen.queryByText('FP16 (Half Precision)')).toBeNull();
      expect(screen.queryByText('FP16 Tensor Cores supported')).toBeNull();
      expect(screen.queryByText('Auto fallback to FP32 for legacy GPUs')).toBeNull();
    });

    it('shows FP32 too while DirectML is stopped', () => {
      const gpuSettings = makeDmlProblem({ code: 'directml_failed', gpu_name: 'AMD Radeon RX 6600', capability: null });
      render(<PerformanceSection {...makeProps({ gpuSettings })} />);
      expect(screen.getByTestId('precision-fixed').textContent).toBe('FP32');
    });

    it.each([16, 32, 64])('warns about out-of-memory with a batch size of %i', (size) => {
      render(<PerformanceSection {...makeProps({ gpuSettings: makeDml({ batch_size: size }) })} />);
      expect(screen.getByText(
        'Batches above 8 can run out of memory on integrated graphics, and the graphics card then stays off until VBLIS restarts. '
        + '8 (Auto) is the safe choice.',
      )).toBeTruthy();
      expect(screen.getByText('Higher batch size increases GPU utilization.')).toBeTruthy();
    });

    it.each([0, 1, 4, 8])('has no batch warning with a batch size of %i', (size) => {
      render(<PerformanceSection {...makeProps({ gpuSettings: makeDml({ batch_size: size, effective_batch_size: 8 }) })} />);
      expect(screen.queryByText(/can run out of memory on integrated graphics/)).toBeNull();
    });

    it('does not warn about the batch size on CUDA', () => {
      render(<PerformanceSection {...makeProps({ gpuSettings: makeGpu({ batch_size: 64 }) })} />);
      expect(screen.queryByText(/can run out of memory on integrated graphics/)).toBeNull();
      expect(screen.queryByTestId('precision-fixed')).toBeNull();
    });

    it('renders in Chinese', async () => {
      await i18n.changeLanguage('zh-CN');
      const gpuSettings = makeDml({ batch_size: 16 });
      const { unmount } = render(<PerformanceSection {...makeProps({ gpuSettings })} />);
      expect(screen.getByText('GPU 加速（DirectML）')).toBeTruthy();
      expect(screen.getByText('正在使用 AMD Radeon RX 6600（DirectML）')).toBeTruthy();
      expect(screen.getByText('DirectML 始终以全精度（FP32）运行')).toBeTruthy();
      expect(screen.getByText(/批大小超过 8 可能导致内存不足/)).toBeTruthy();
      unmount();

      render(<PerformanceSection {...makeProps({
        gpuSettings: makeDmlProblem({ code: 'directml_failed', gpu_name: 'AMD Radeon RX 6600', capability: null }),
      })} />);
      expect(screen.getByRole('status').textContent.trim()).toBe(
        'DirectML 在 AMD Radeon RX 6600 上停止工作，因此 VBLIS 暂时使用 CPU 运行。重启 VBLIS 后可再次尝试使用显卡。',
      );
    });
  });

  describe('the CPU-only AI engine', () => {
    const cpuRuntime = (overrides = {}) => makeGpu({
      cuda_available: false,
      gpu_backend: null,
      gpu_family: 'nvidia',
      device: 'cpu',
      fp16_supported: false,
      gpu_name: 'N/A',
      gpu_problem: { code: 'cpu_runtime', gpu_name: null, capability: null },
      ...overrides,
    });

    it.each(['modern', 'terminal'])('says it runs on the CPU only and points to the AI engine section (%s)', (uiTheme) => {
      render(<PerformanceSection {...makeProps({ uiTheme, gpuSettings: cpuRuntime() })} />);
      expect(screen.getByText('GPU acceleration')).toBeTruthy();
      expect(screen.queryByText('NVIDIA GPU Support')).toBeNull();
      expect(screen.getByText('Not available with this AI engine')).toBeTruthy();
      expect(screen.getByRole('status').textContent.trim()).toBe(
        'This AI engine runs on the CPU only. To use a graphics card, choose another engine in the "AI engine" section below.',
      );
      expect(screen.queryByText(/CUDA-capable GPU is required/)).toBeNull();
      expect(screen.getByLabelText('Enable GPU acceleration').disabled).toBe(true);
    });

    it('keeps the precision choice of the PyTorch engine', () => {
      const { container } = render(<PerformanceSection {...makeProps({ uiTheme: 'terminal', gpuSettings: cpuRuntime() })} />);
      expect(screen.queryByTestId('precision-fixed')).toBeNull();
      expect(container.querySelectorAll('select')).toHaveLength(2);
    });

    it('renders in Chinese', async () => {
      await i18n.changeLanguage('zh-CN');
      render(<PerformanceSection {...makeProps({ gpuSettings: cpuRuntime() })} />);
      expect(screen.getByText('此 AI 引擎不支持')).toBeTruthy();
      expect(screen.getByRole('status').textContent.trim()).toBe(
        '此 AI 引擎只使用 CPU 运行。若要使用显卡，请在下方的“AI 引擎”部分选择其他引擎。',
      );
    });
  });

  describe('graphics card choice', () => {
    const RX = { id: 'pci:1002:73ff:0', name: 'AMD Radeon RX 6600', family: 'amd', dedicated_memory: 8589934592 };
    const IRIS = { id: 'pci:8086:9a49:0', name: 'Intel(R) Iris(R) Xe Graphics', family: 'intel', dedicated_memory: 0 };
    const makeMulti = (overrides = {}) => makeGpu({
      use_gpu: true,
      gpu_backend: 'directml',
      gpu_family: 'amd',
      device: 'dml',
      fp16_supported: false,
      gpu_name: RX.name,
      adapters: [RX, IRIS],
      adapter_default: RX.id,
      adapter_choice: 'auto',
      adapter_missing: false,
      adapter_in_use: RX.id,
      ...overrides,
    });
    const makeChoiceProps = (overrides = {}) => makeProps({
      handleUpdatePerformanceSettings: vi.fn().mockResolvedValue({ ok: true }),
      ...overrides,
    });
    const flush = () => act(async () => {});

    it.each(['modern', 'terminal'])('is shown for DirectML with two or more cards, on or off (%s)', (uiTheme) => {
      const { unmount } = render(<PerformanceSection {...makeChoiceProps({ uiTheme, gpuSettings: makeMulti() })} />);
      expect(screen.getByText('Graphics card')).toBeTruthy();
      expect(screen.getByText('Used for searching and indexing.')).toBeTruthy();
      unmount();
      render(<PerformanceSection {...makeChoiceProps({ uiTheme, gpuSettings: makeMulti({ use_gpu: false }) })} />);
      expect(screen.getByText('Graphics card')).toBeTruthy();
    });

    it.each([
      ['one card', makeMulti({ adapters: [RX] })],
      ['no cards', makeMulti({ adapters: [] })],
      ['no adapter list', makeMulti({ adapters: undefined })],
      ['the CUDA engine', makeGpu({ adapters: [RX, IRIS] })],
      ['the Apple engine', makeGpu({ gpu_family: 'apple', gpu_backend: 'mps', adapters: [RX, IRIS] })],
      ['the CPU engine', makeGpu({ cuda_available: false, gpu_problem: { code: 'cpu_runtime' }, adapters: [RX, IRIS] })],
    ])('is hidden for %s', (_label, gpuSettings) => {
      render(<PerformanceSection {...makeChoiceProps({ gpuSettings })} />);
      expect(screen.queryByText('Graphics card')).toBeNull();
    });

    it('lists Automatic with the default card name, then every card, in the terminal theme', () => {
      render(<PerformanceSection {...makeChoiceProps({ uiTheme: 'terminal', gpuSettings: makeMulti({ adapter_default: IRIS.id }) })} />);
      const select = screen.getByLabelText('Graphics card');
      expect(select.value).toBe('auto');
      expect(Array.from(select.options).map((o) => [o.value, o.textContent])).toEqual([
        ['auto', 'Automatic (Intel(R) Iris(R) Xe Graphics)'],
        [RX.id, RX.name],
        [IRIS.id, IRIS.name],
      ]);
    });

    it('lists the cards in the modern theme with the current choice shown', () => {
      const { container } = render(<PerformanceSection {...makeChoiceProps({ gpuSettings: makeMulti({ adapter_choice: IRIS.id }) })} />);
      expect(container.querySelectorAll('select')).toHaveLength(0);
      expect(screen.getByText(IRIS.name)).toBeTruthy();
      fireEvent.click(screen.getByText(IRIS.name));
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
        'Automatic (AMD Radeon RX 6600)',
        RX.name,
        IRIS.name,
      ]);
    });

    it('numbers cards with the same name in list order', () => {
      const twins = [
        { id: 'pci:10de:2504:0', name: 'NVIDIA GeForce RTX 3060', family: 'nvidia', dedicated_memory: 1 },
        { id: 'pci:10de:2504:1', name: 'NVIDIA GeForce RTX 3060', family: 'nvidia', dedicated_memory: 1 },
        { id: 'pci:10de:2504:2', name: 'NVIDIA GeForce RTX 3060', family: 'nvidia', dedicated_memory: 1 },
        IRIS,
      ];
      render(<PerformanceSection {...makeChoiceProps({
        uiTheme: 'terminal',
        gpuSettings: makeMulti({ adapters: twins, adapter_default: twins[1].id, adapter_in_use: twins[1].id }),
      })} />);
      expect(Array.from(screen.getByLabelText('Graphics card').options).map((o) => o.textContent)).toEqual([
        'Automatic (NVIDIA GeForce RTX 3060 (2))',
        'NVIDIA GeForce RTX 3060',
        'NVIDIA GeForce RTX 3060 (2)',
        'NVIDIA GeForce RTX 3060 (3)',
        IRIS.name,
      ]);
    });

    it('sends the chosen card with the modern select', () => {
      const props = makeChoiceProps({ gpuSettings: makeMulti() });
      render(<PerformanceSection {...props} />);
      fireEvent.click(screen.getByText('Automatic (AMD Radeon RX 6600)'));
      fireEvent.click(screen.getByRole('option', { name: IRIS.name }));
      expect(props.handleUpdatePerformanceSettings).toHaveBeenCalledTimes(1);
      expect(props.handleUpdatePerformanceSettings).toHaveBeenCalledWith({ adapter: IRIS.id });
    });

    it('sends the chosen card, and "auto", with the native select', async () => {
      const props = makeChoiceProps({ uiTheme: 'terminal', gpuSettings: makeMulti({ adapter_choice: RX.id }) });
      render(<PerformanceSection {...props} />);
      const select = screen.getByLabelText('Graphics card');
      expect(select.value).toBe(RX.id);
      fireEvent.change(select, { target: { value: IRIS.id } });
      expect(props.handleUpdatePerformanceSettings).toHaveBeenLastCalledWith({ adapter: IRIS.id });
      await flush();
      fireEvent.change(select, { target: { value: 'auto' } });
      expect(props.handleUpdatePerformanceSettings).toHaveBeenLastCalledWith({ adapter: 'auto' });
    });

    it('is disabled while settings are being applied', () => {
      render(<PerformanceSection {...makeChoiceProps({ uiTheme: 'terminal', isSwitchingGpu: true, gpuSettings: makeMulti() })} />);
      expect(screen.getByLabelText('Graphics card').disabled).toBe(true);
    });

    it('is disabled with a spinner while its own change runs', async () => {
      let finish;
      const props = makeChoiceProps({
        uiTheme: 'terminal',
        gpuSettings: makeMulti(),
        handleUpdatePerformanceSettings: vi.fn(() => new Promise((resolve) => { finish = resolve; })),
      });
      const { container } = render(<PerformanceSection {...props} />);
      fireEvent.change(screen.getByLabelText('Graphics card'), { target: { value: IRIS.id } });
      expect(screen.getByLabelText('Graphics card').disabled).toBe(true);
      expect(container.querySelector('.animate-spin')).toBeTruthy();
      await act(async () => { finish({ ok: true }); });
      expect(screen.getByLabelText('Graphics card').disabled).toBe(false);
      expect(container.querySelector('.animate-spin')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('shows the DirectML problem text when the card cannot run the model (409 directml_failed)', async () => {
      const props = makeChoiceProps({
        uiTheme: 'terminal',
        gpuSettings: makeMulti(),
        handleUpdatePerformanceSettings: vi.fn().mockResolvedValue({ ok: false, code: 'directml_failed' }),
      });
      render(<PerformanceSection {...props} />);
      fireEvent.change(screen.getByLabelText('Graphics card'), { target: { value: IRIS.id } });
      await flush();
      expect(screen.getByRole('alert').textContent).toBe(
        'DirectML stopped working on Intel(R) Iris(R) Xe Graphics, so VBLIS uses the CPU for now. '
        + 'Restart VBLIS to try the graphics card again.',
      );
      expect(screen.getByLabelText('Graphics card').disabled).toBe(false);
    });

    it('shows a short generic error for other failures, and clears it on the next try', async () => {
      const update = vi.fn().mockResolvedValueOnce({ ok: false, code: null }).mockResolvedValue({ ok: true });
      render(<PerformanceSection {...makeChoiceProps({ uiTheme: 'terminal', gpuSettings: makeMulti(), handleUpdatePerformanceSettings: update })} />);
      fireEvent.change(screen.getByLabelText('Graphics card'), { target: { value: IRIS.id } });
      await flush();
      expect(screen.getByRole('alert').textContent).toBe("Couldn't change the graphics card. Try again.");
      fireEvent.change(screen.getByLabelText('Graphics card'), { target: { value: IRIS.id } });
      await flush();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('has no missing-card row or note when the chosen card is there', () => {
      render(<PerformanceSection {...makeChoiceProps({ uiTheme: 'terminal', gpuSettings: makeMulti() })} />);
      expect(screen.queryByText(/The card you chose/)).toBeNull();
      expect(screen.queryByText(/isn't there now/)).toBeNull();
    });

    it('says the chosen card is missing: a disabled selected row and a note naming the card in use', () => {
      const gpuSettings = makeMulti({ adapter_choice: 'pci:10de:2504:0', adapter_missing: true, adapter_in_use: IRIS.id, adapter_default: IRIS.id });
      render(<PerformanceSection {...makeChoiceProps({ uiTheme: 'terminal', gpuSettings })} />);
      const select = screen.getByLabelText('Graphics card');
      expect(select.value).toBe('__missing');
      const row = screen.getByRole('option', { name: 'The card you chose (not found)' });
      expect(row.disabled).toBe(true);
      expect(row.selected).toBe(true);
      expect(screen.getByText("The graphics card you chose isn't there now. VBLIS uses Intel(R) Iris(R) Xe Graphics until it's back.")).toBeTruthy();
    });

    it('shows the missing row as selected in the modern theme and never sends it', () => {
      const props = makeChoiceProps({
        gpuSettings: makeMulti({ adapter_choice: 'pci:10de:2504:0', adapter_missing: true }),
      });
      render(<PerformanceSection {...props} />);
      fireEvent.click(screen.getByText('The card you chose (not found)'));
      fireEvent.click(screen.getAllByRole('option', { name: 'The card you chose (not found)' })[0]);
      expect(props.handleUpdatePerformanceSettings).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText('The card you chose (not found)'));
      fireEvent.click(screen.getByRole('option', { name: 'Automatic (AMD Radeon RX 6600)' }));
      expect(props.handleUpdatePerformanceSettings).toHaveBeenCalledWith({ adapter: 'auto' });
    });

    it('renders in Chinese', async () => {
      await i18n.changeLanguage('zh-CN');
      const gpuSettings = makeMulti({ adapter_choice: 'pci:10de:2504:0', adapter_missing: true });
      render(<PerformanceSection {...makeChoiceProps({ uiTheme: 'terminal', gpuSettings })} />);
      expect(screen.getByText('显卡')).toBeTruthy();
      expect(screen.getByText('搜索和建立索引时使用。')).toBeTruthy();
      expect(screen.getByRole('option', { name: '自动（AMD Radeon RX 6600）' })).toBeTruthy();
      expect(screen.getByRole('option', { name: '你选择的显卡（未找到）' })).toBeTruthy();
      expect(screen.getByText('找不到你选择的显卡。在它重新出现之前，VBLIS 使用 AMD Radeon RX 6600。')).toBeTruthy();
    });
  });
});
