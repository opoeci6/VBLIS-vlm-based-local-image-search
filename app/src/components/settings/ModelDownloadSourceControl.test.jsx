import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18n from '../../i18n';
import { ModelDownloadSourceControl } from './ModelDownloadSourceControl';
import { ModelManagementSection } from './ModelManagementSection';
import { ReplicaContext } from '../../session/replicaContext';

const HF = { source: 'huggingface', url: null, endpoint: 'https://huggingface.co' };
const MIRROR = { source: 'hf-mirror', url: null, endpoint: 'https://hf-mirror.com' };
const CUSTOM = { source: 'custom', url: 'https://models.example.org/hf', endpoint: 'https://models.example.org/hf' };

const reply = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

describe('ModelDownloadSourceControl', () => {
  let routes;
  let fetchMock;

  const posts = () => fetchMock.mock.calls
    .filter(([, init]) => init?.method === 'POST')
    .map(([url, init]) => ({ path: new URL(String(url)).pathname, body: JSON.parse(init.body) }));

  const radio = (name) => screen.getByRole('radio', { name });
  const saveButton = () => screen.getByRole('button', { name: 'Save' });
  const renderLoaded = async (answer = HF) => {
    routes['GET /settings/download-source'] = () => reply(answer);
    render(<ModelDownloadSourceControl />);
    await screen.findByText(`Models are downloaded from ${answer.endpoint}`);
  };

  beforeEach(() => {
    routes = {};
    fetchMock = vi.fn(async (url, init) => {
      const key = `${init?.method || 'GET'} ${new URL(String(url)).pathname}`;
      if (!routes[key]) throw new Error(`unexpected request: ${key}`);
      return routes[key](init);
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows the three choices, the current address and the SHA-256 note', async () => {
    await renderLoaded();
    expect(screen.getByText('Download models from')).toBeTruthy();
    expect(radio('Hugging Face (default)').checked).toBe(true);
    expect(radio('hf-mirror.com (a mirror that can be reached from mainland China)').checked).toBe(false);
    expect(radio('Custom address').checked).toBe(false);
    expect(screen.getByText(/Every file is checked against its fingerprint \(SHA-256\) whatever the source/)).toBeTruthy();
    expect(screen.queryByLabelText('Address')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(posts()).toEqual([]);
  });

  it('shows what the server has saved', async () => {
    await renderLoaded(CUSTOM);
    expect(radio('Custom address').checked).toBe(true);
    expect(screen.getByLabelText('Address').value).toBe('https://models.example.org/hf');
  });

  it('reads once and does not poll', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await renderLoaded();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['Hugging Face (default)', { source: 'huggingface', url: null }, MIRROR, HF],
    ['hf-mirror.com (a mirror that can be reached from mainland China)', { source: 'hf-mirror', url: null }, HF, MIRROR],
  ])('saves %s', async (label, body, start, answer) => {
    routes['POST /settings/download-source'] = () => reply(answer);
    await renderLoaded(start);
    fireEvent.click(radio(label));
    fireEvent.click(saveButton());

    expect((await screen.findByRole('status')).textContent).toBe('Saved');
    expect(posts()).toEqual([{ path: '/settings/download-source', body }]);
    expect(radio(label).checked).toBe(true);
  });

  it('saves a custom address, trimmed', async () => {
    routes['POST /settings/download-source'] = () => reply(CUSTOM);
    await renderLoaded();
    fireEvent.click(radio('Custom address'));
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: '  https://models.example.org/hf  ' } });
    fireEvent.click(saveButton());

    expect((await screen.findByRole('status')).textContent).toBe('Saved');
    expect(posts()).toEqual([{ path: '/settings/download-source', body: { source: 'custom', url: 'https://models.example.org/hf' } }]);
    expect(screen.getByText('Models are downloaded from https://models.example.org/hf')).toBeTruthy();
  });

  it('cannot save an empty custom address', async () => {
    await renderLoaded();
    fireEvent.click(radio('Custom address'));
    expect(saveButton().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: '   ' } });
    expect(saveButton().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'https://a.example' } });
    expect(saveButton().disabled).toBe(false);
  });

  it('shows a translated message for a refused address and no confirmation', async () => {
    routes['POST /settings/download-source'] = () => reply(
      { detail: 'The download address must be an https address.', code: 'invalid_source' },
      400,
    );
    await renderLoaded();
    fireEvent.click(radio('Custom address'));
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'http://models.example.org' } });
    fireEvent.click(saveButton());

    expect((await screen.findByRole('alert')).textContent).toBe('This address can\'t be used. Enter an https:// address without a user name, password, "?" or "#".');
    expect(screen.queryByText('Saved')).toBeNull();
    // what was typed stays, so it can be corrected
    expect(screen.getByLabelText('Address').value).toBe('http://models.example.org');
    expect(saveButton().disabled).toBe(false);
  });

  it('clears a message when the choice or the address changes', async () => {
    routes['POST /settings/download-source'] = () => reply({ detail: 'bad address', code: 'invalid_source' }, 400);
    await renderLoaded();
    fireEvent.click(radio('Custom address'));
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'http://x.example' } });
    fireEvent.click(saveButton());
    await screen.findByRole('alert');

    fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'https://x.example' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('is disabled while saving', async () => {
    let finish;
    routes['POST /settings/download-source'] = () => new Promise((resolve) => { finish = () => resolve(reply(MIRROR)); });
    await renderLoaded();
    fireEvent.click(radio('hf-mirror.com (a mirror that can be reached from mainland China)'));
    fireEvent.click(saveButton());

    await waitFor(() => expect(saveButton().disabled).toBe(true));
    fireEvent.click(saveButton());
    expect(posts()).toHaveLength(1);

    finish();
    await screen.findByText('Saved');
    expect(saveButton().disabled).toBe(false);
  });

  it('renders in Chinese', async () => {
    await i18n.changeLanguage('zh-CN');
    routes['GET /settings/download-source'] = () => reply(MIRROR);
    render(<ModelDownloadSourceControl />);
    expect(await screen.findByText('模型从 https://hf-mirror.com 下载')).toBeTruthy();
    expect(screen.getByText('模型下载来源')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'hf-mirror.com（中国大陆可访问的镜像）' }).checked).toBe(true);
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy();
  });

  describe('inside Model Management', () => {
    const makeProps = (uiTheme) => ({
      models: { active_model: 'org/model-a', models: [{ id: 'org/model-a', downloaded: true }] },
      status: { is_downloading: false, is_indexing: false },
      pendingModel: 'org/model-a',
      uiTheme,
      handleUnloadModel: vi.fn(),
      isUnloadingModel: false,
      handleModelSwitch: vi.fn(),
      isSwitchingModel: false,
      setPendingModel: vi.fn(),
      handleDownloadModel: vi.fn(),
      handleCancelDownload: vi.fn(),
      showConfirmDeleteModel: null,
      setShowConfirmDeleteModel: vi.fn(),
      deleteIndexWithModel: false,
      setDeleteIndexWithModel: vi.fn(),
      handleDeleteModel: vi.fn(),
      isDeletingModel: false,
    });

    it.each(['modern', 'terminal'])('is shown below the description (%s)', async (uiTheme) => {
      routes['GET /settings/download-source'] = () => reply(HF);
      render(<ModelManagementSection {...makeProps(uiTheme)} />);
      const description = screen.getByText(/Each model has its own index/);
      const control = await screen.findByTestId('model-download-source');
      expect(description.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
    });

    it('stays on a read-only copy, which may change this machine setting', async () => {
      routes['GET /settings/download-source'] = () => reply(HF);
      render(
        <ReplicaContext.Provider value={{ readOnly: true, replica: { model_id: 'org/model-a', source_host: 'pc' } }}>
          <ModelManagementSection {...makeProps('modern')} />
        </ReplicaContext.Provider>,
      );
      expect(await screen.findByTestId('model-download-source')).toBeTruthy();
      expect(saveButton().disabled).toBe(false);
    });
  });
});
