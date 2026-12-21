import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18n from '../../i18n';
import { ProxyControl } from './ProxyControl';

const SYSTEM = { mode: 'system', address: null, effective: 'direct' };
const NONE = { mode: 'none', address: null, effective: 'direct' };
const CUSTOM = { mode: 'custom', address: 'http://127.0.0.1:7890', effective: '127.0.0.1:7890' };

// window.electronAPI.proxy with both calls as spies; `get` answers `initial`.
const installProxy = (initial = SYSTEM) => {
  const proxy = {
    get: vi.fn(() => Promise.resolve(initial)),
    set: vi.fn(() => Promise.resolve({ success: true, proxy: initial })),
  };
  window.electronAPI = { proxy };
  return proxy;
};

const radio = (name) => screen.getByRole('radio', { name });
const saveButton = () => screen.getByRole('button', { name: 'Save' });
const addressField = () => screen.getByLabelText('Proxy address');
const SYSTEM_LABEL = 'Use the Windows settings';
const NONE_LABEL = 'No proxy';

// Renders the control and waits until the first answer of get() has landed (the Save button is usable then).
const renderLoaded = async (initial = SYSTEM, props = {}) => {
  const proxy = installProxy(initial);
  const view = render(<ProxyControl {...props} />);
  await waitFor(() => expect(saveButton().disabled).toBe(initial.mode === 'custom' && !initial.address));
  return { proxy, view };
};

// The window gets the focus back: the control reads the proxy again.
const focusWindow = () => act(async () => { window.dispatchEvent(new Event('focus')); });

describe('ProxyControl', () => {
  beforeEach(() => { delete window.electronAPI; });
  afterEach(() => { cleanup(); delete window.electronAPI; vi.restoreAllMocks(); });

  describe('without the bridge', () => {
    it('renders nothing in a browser or in a window without the proxy bridge', () => {
      const first = render(<ProxyControl />);
      expect(first.container.firstChild).toBeNull();
      first.unmount();
      window.electronAPI = { runtime: {} };
      const second = render(<ProxyControl compact />);
      expect(second.container.firstChild).toBeNull();
    });
  });

  describe('loading', () => {
    it('shows the title, the explanation and the three choices, and reads the proxy once', async () => {
      const { proxy } = await renderLoaded();
      expect(screen.getByText('Proxy')).toBeTruthy();
      expect(screen.getByText(/This computer and your home network never go through the proxy\./)).toBeTruthy();
      expect(screen.getByRole('radiogroup', { name: 'Proxy' })).toBeTruthy();
      expect(screen.getAllByRole('radio').map((item) => item.closest('label').textContent)).toEqual([SYSTEM_LABEL, NONE_LABEL, 'Custom']);
      expect(proxy.get).toHaveBeenCalledTimes(1);
      expect(proxy.set).not.toHaveBeenCalled();
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it.each([
      ['the Windows settings', SYSTEM, SYSTEM_LABEL],
      ['no proxy', NONE, NONE_LABEL],
      ['a custom proxy', CUSTOM, 'Custom'],
    ])('shows the saved choice: %s', async (_name, proxy, label) => {
      await renderLoaded(proxy);
      expect(radio(label).checked).toBe(true);
      expect(screen.getAllByRole('radio').filter((item) => item.checked)).toHaveLength(1);
    });

    it('shows the address field with the saved address only for Custom', async () => {
      await renderLoaded(CUSTOM);
      expect(addressField().value).toBe('http://127.0.0.1:7890');
      expect(addressField().getAttribute('placeholder')).toBe('127.0.0.1:7890');
      expect(screen.getByText('An HTTP proxy, for example 127.0.0.1:7890.')).toBeTruthy();
      cleanup();
      await renderLoaded(SYSTEM);
      expect(screen.queryByLabelText('Proxy address')).toBeNull();
    });

    it('keeps Save disabled until the first answer has come', async () => {
      const proxy = installProxy();
      let answer;
      proxy.get.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      render(<ProxyControl />);
      expect(saveButton().disabled).toBe(true);
      await act(async () => { answer(NONE); });
      expect(saveButton().disabled).toBe(false);
      expect(radio(NONE_LABEL).checked).toBe(true);
    });

    it('still lets the user choose when the first read fails', async () => {
      const proxy = installProxy();
      proxy.get.mockRejectedValue(new Error('ipc'));
      render(<ProxyControl />);
      await waitFor(() => expect(saveButton().disabled).toBe(false));
      expect(radio(SYSTEM_LABEL).checked).toBe(true);
    });

    it('treats an unknown mode as the Windows settings', async () => {
      await renderLoaded({ mode: 'something-new', address: null, effective: null });
      expect(radio(SYSTEM_LABEL).checked).toBe(true);
    });

    it('uses a smaller heading on the setup screen and the section title in Settings', async () => {
      await renderLoaded(SYSTEM, { compact: true });
      const compact = screen.getByText('Proxy');
      expect(compact.tagName).toBe('H4');
      expect(compact.className).not.toContain('uppercase');
      cleanup();
      await renderLoaded(SYSTEM);
      expect(screen.getByText('Proxy').className).toContain('uppercase');
    });

    it('gives each control its own radio group and field ids when two are mounted', async () => {
      installProxy(CUSTOM);
      render(<><ProxyControl /><ProxyControl compact /></>);
      await waitFor(() => expect(screen.getAllByRole('button', { name: 'Save' })[0].disabled).toBe(false));
      const names = new Set(screen.getAllByRole('radio').map((item) => item.getAttribute('name')));
      expect(names.size).toBe(2);
      const ids = screen.getAllByLabelText('Proxy address').map((field) => field.id);
      expect(new Set(ids).size).toBe(2);
      // Choosing in one control leaves the other as it was.
      fireEvent.click(screen.getAllByRole('radio', { name: NONE_LABEL })[0]);
      expect(screen.getAllByRole('radio', { name: NONE_LABEL }).map((item) => item.checked)).toEqual([true, false]);
    });
  });

  describe('saving', () => {
    it.each([
      ['the Windows settings', NONE, SYSTEM_LABEL, { mode: 'system' }],
      ['no proxy', SYSTEM, NONE_LABEL, { mode: 'none' }],
    ])('sends %s without an address, even when one was typed before', async (_name, start, label, argument) => {
      const { proxy } = await renderLoaded(start);
      fireEvent.click(radio('Custom'));
      fireEvent.change(addressField(), { target: { value: '127.0.0.1:9' } });
      fireEvent.click(radio(label));
      fireEvent.click(saveButton());
      await screen.findByRole('status');
      expect(proxy.set).toHaveBeenCalledTimes(1);
      expect(proxy.set).toHaveBeenCalledWith(argument);
    });

    it('sends a custom address, trimmed', async () => {
      const { proxy } = await renderLoaded(SYSTEM);
      fireEvent.click(radio('Custom'));
      fireEvent.change(addressField(), { target: { value: '  127.0.0.1:7890  ' } });
      fireEvent.click(saveButton());
      await screen.findByRole('status');
      expect(proxy.set).toHaveBeenCalledWith({ mode: 'custom', address: '127.0.0.1:7890' });
    });

    it('cannot save Custom without an address', async () => {
      await renderLoaded(SYSTEM);
      fireEvent.click(radio('Custom'));
      expect(saveButton().disabled).toBe(true);
      fireEvent.change(addressField(), { target: { value: '   ' } });
      expect(saveButton().disabled).toBe(true);
      fireEvent.change(addressField(), { target: { value: '127.0.0.1:1' } });
      expect(saveButton().disabled).toBe(false);
      fireEvent.click(radio(NONE_LABEL));
      expect(saveButton().disabled).toBe(false);
    });

    it('says it was saved, and shows the address as the main process normalised it', async () => {
      const { proxy } = await renderLoaded(SYSTEM);
      proxy.set.mockResolvedValue({ success: true, proxy: CUSTOM });
      fireEvent.click(radio('Custom'));
      fireEvent.change(addressField(), { target: { value: '127.0.0.1:7890' } });
      fireEvent.click(saveButton());
      expect((await screen.findByRole('status')).textContent).toBe('Saved. The next download uses it.');
      expect(addressField().value).toBe('http://127.0.0.1:7890');
      expect(radio('Custom').checked).toBe(true);
    });

    it('shows what the answer says when it saves another choice', async () => {
      const { proxy } = await renderLoaded(CUSTOM);
      proxy.set.mockResolvedValue({ success: true, proxy: { mode: 'system', address: null, effective: '10.0.0.1:3128' } });
      fireEvent.click(radio(SYSTEM_LABEL));
      fireEvent.click(saveButton());
      await screen.findByRole('status');
      expect(radio(SYSTEM_LABEL).checked).toBe(true);
      expect(screen.getByText('Right now: proxy 10.0.0.1:3128')).toBeTruthy();
    });

    it('works with an answer that holds no proxy', async () => {
      const { proxy } = await renderLoaded(SYSTEM);
      proxy.set.mockResolvedValue({ success: true });
      fireEvent.click(radio(NONE_LABEL));
      fireEvent.click(saveButton());
      await screen.findByRole('status');
      expect(radio(NONE_LABEL).checked).toBe(true);
    });

    it('shows an invalid address as such and keeps what was typed', async () => {
      const { proxy } = await renderLoaded(SYSTEM);
      proxy.set.mockResolvedValue({ success: false, error: 'invalid_address' });
      fireEvent.click(radio('Custom'));
      fireEvent.change(addressField(), { target: { value: 'not an address' } });
      fireEvent.click(saveButton());
      expect((await screen.findByRole('alert')).textContent).toBe('This address is not valid. Enter it as host:port, for example 127.0.0.1:7890.');
      expect(screen.queryByRole('status')).toBeNull();
      expect(addressField().value).toBe('not an address');
      expect(saveButton().disabled).toBe(false);
    });

    it('shows any other resolved failure as a general one', async () => {
      const { proxy } = await renderLoaded(SYSTEM);
      proxy.set.mockResolvedValue({ success: false, error: 'failed' });
      fireEvent.click(radio(NONE_LABEL));
      fireEvent.click(saveButton());
      expect((await screen.findByRole('alert')).textContent).toBe('The proxy could not be saved. Try again.');
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('handles a rejection, also when Electron wraps the invalid address', async () => {
      const { proxy } = await renderLoaded(SYSTEM);
      fireEvent.click(radio(NONE_LABEL));
      proxy.set.mockRejectedValue(new Error('disk'));
      fireEvent.click(saveButton());
      expect((await screen.findByRole('alert')).textContent).toBe('The proxy could not be saved. Try again.');

      proxy.set.mockRejectedValue(new Error("Error invoking remote method 'proxy:set': Error: invalid_address"));
      fireEvent.click(saveButton());
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('This address is not valid'));
    });

    it('clears a message when the choice or the address changes', async () => {
      const { proxy } = await renderLoaded(SYSTEM);
      proxy.set.mockResolvedValue({ success: false, error: 'invalid_address' });
      fireEvent.click(radio('Custom'));
      fireEvent.change(addressField(), { target: { value: 'x' } });
      fireEvent.click(saveButton());
      await screen.findByRole('alert');
      fireEvent.change(addressField(), { target: { value: 'y' } });
      expect(screen.queryByRole('alert')).toBeNull();

      fireEvent.click(saveButton());
      await screen.findByRole('alert');
      fireEvent.click(radio(NONE_LABEL));
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('is disabled while saving and sends one request', async () => {
      const { proxy } = await renderLoaded(SYSTEM);
      let finish;
      proxy.set.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ success: true, proxy: NONE }); }));
      fireEvent.click(radio(NONE_LABEL));
      fireEvent.click(saveButton());
      await waitFor(() => expect(saveButton().disabled).toBe(true));
      fireEvent.click(saveButton());
      expect(proxy.set).toHaveBeenCalledTimes(1);

      await act(async () => { finish(); });
      expect(saveButton().disabled).toBe(false);
      expect(screen.getByRole('status')).toBeTruthy();
    });
  });

  describe('what is used right now', () => {
    it('says no proxy under the Windows choice when the traffic goes direct', async () => {
      await renderLoaded({ mode: 'system', address: null, effective: 'direct' });
      expect(screen.getByText('Right now: no proxy')).toBeTruthy();
      expect(screen.queryByText(/SOCKS/)).toBeNull();
    });

    it.each(['10.0.0.1:3128', 'https://proxy.example.com:443'])('names the proxy %s', async (effective) => {
      await renderLoaded({ mode: 'system', address: null, effective });
      expect(screen.getByText(`Right now: proxy ${effective}`)).toBeTruthy();
      expect(screen.queryByText(/SOCKS/)).toBeNull();
    });

    it.each(['socks5://127.0.0.1:1080', 'socks4://127.0.0.1:1080'])('names a SOCKS proxy (%s) and says what to do about it', async (effective) => {
      await renderLoaded({ mode: 'system', address: null, effective });
      expect(screen.getByText(`Right now: proxy ${effective}`)).toBeTruthy();
      expect(screen.getByText("Model downloads can't use a SOCKS proxy. If your proxy app also has an HTTP port, choose Custom and enter it.")).toBeTruthy();
    });

    it('says nothing when it is not known', async () => {
      await renderLoaded({ mode: 'system', address: null, effective: null });
      expect(screen.queryByText(/Right now/)).toBeNull();
    });

    it('ties the line to the Windows choice and shows it for no other choice', async () => {
      await renderLoaded({ mode: 'system', address: null, effective: '10.0.0.1:3128' });
      const note = screen.getByText('Right now: proxy 10.0.0.1:3128');
      expect(radio(SYSTEM_LABEL).getAttribute('aria-describedby')).toBe(note.parentElement.id);
      expect(radio(NONE_LABEL).hasAttribute('aria-describedby')).toBe(false);
      cleanup();
      await renderLoaded({ ...NONE, effective: 'direct' });
      expect(screen.queryByText(/Right now/)).toBeNull();
      cleanup();
      await renderLoaded(CUSTOM);
      expect(screen.queryByText(/Right now/)).toBeNull();
    });

    it('stays while another choice is picked and not saved, because it is about the saved one', async () => {
      await renderLoaded({ mode: 'system', address: null, effective: '10.0.0.1:3128' });
      fireEvent.click(radio(NONE_LABEL));
      expect(screen.getByText('Right now: proxy 10.0.0.1:3128')).toBeTruthy();
    });

    it('is not shown after saving another choice', async () => {
      const { proxy } = await renderLoaded({ mode: 'system', address: null, effective: '10.0.0.1:3128' });
      proxy.set.mockResolvedValue({ success: true, proxy: NONE });
      fireEvent.click(radio(NONE_LABEL));
      fireEvent.click(saveButton());
      await screen.findByRole('status');
      expect(screen.queryByText(/Right now/)).toBeNull();
    });
  });

  describe('when the window gets the focus back', () => {
    it('reads the proxy again and shows the new state of the Windows settings', async () => {
      const { proxy } = await renderLoaded({ mode: 'system', address: null, effective: 'direct' });
      expect(screen.getByText('Right now: no proxy')).toBeTruthy();
      proxy.get.mockResolvedValue({ mode: 'system', address: null, effective: '127.0.0.1:7890' });
      await focusWindow();
      expect(proxy.get).toHaveBeenCalledTimes(2);
      expect(screen.getByText('Right now: proxy 127.0.0.1:7890')).toBeTruthy();
      expect(screen.queryByText('Right now: no proxy')).toBeNull();
    });

    it('follows the saved choice when the user has changed nothing', async () => {
      const { proxy } = await renderLoaded(SYSTEM);
      proxy.get.mockResolvedValue(CUSTOM);
      await focusWindow();
      expect(radio('Custom').checked).toBe(true);
      expect(addressField().value).toBe('http://127.0.0.1:7890');
    });

    it('keeps a choice and an address that are being edited and not saved', async () => {
      const { proxy } = await renderLoaded({ mode: 'system', address: null, effective: 'direct' });
      fireEvent.click(radio('Custom'));
      fireEvent.change(addressField(), { target: { value: '127.0.0.1:80' } });
      proxy.get.mockResolvedValue({ mode: 'system', address: null, effective: '10.0.0.1:3128' });
      await focusWindow();
      expect(radio('Custom').checked).toBe(true);
      expect(addressField().value).toBe('127.0.0.1:80');
      // Only what is shown as "right now" moved on.
      expect(screen.getByText('Right now: proxy 10.0.0.1:3128')).toBeTruthy();
      // The saved values moved on too: going back to the Windows choice shows the new state, nothing is lost.
      fireEvent.click(radio(SYSTEM_LABEL));
      expect(radio(SYSTEM_LABEL).checked).toBe(true);
    });

    it('keeps a typed address of the Custom choice', async () => {
      const { proxy } = await renderLoaded(CUSTOM);
      fireEvent.change(addressField(), { target: { value: '127.0.0.1:1111' } });
      proxy.get.mockResolvedValue({ ...CUSTOM, address: 'http://127.0.0.1:2222' });
      await focusWindow();
      expect(addressField().value).toBe('127.0.0.1:1111');
    });

    it('keeps the message of the last save', async () => {
      await renderLoaded(SYSTEM);
      fireEvent.click(radio(NONE_LABEL));
      fireEvent.click(saveButton());
      await screen.findByRole('status');
      await focusWindow();
      expect(screen.getByRole('status')).toBeTruthy();
    });

    it('keeps what it shows when the read fails', async () => {
      const { proxy } = await renderLoaded({ mode: 'system', address: null, effective: '10.0.0.1:3128' });
      proxy.get.mockRejectedValue(new Error('ipc'));
      await focusWindow();
      expect(screen.getByText('Right now: proxy 10.0.0.1:3128')).toBeTruthy();
    });

    it('drops a read that was asked for before a save and answers after it', async () => {
      const { proxy } = await renderLoaded(SYSTEM);
      let answer;
      proxy.get.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      await focusWindow();
      proxy.set.mockResolvedValue({ success: true, proxy: NONE });
      fireEvent.click(radio(NONE_LABEL));
      fireEvent.click(saveButton());
      await screen.findByRole('status');
      // The read answers with the state from before the save.
      await act(async () => { answer(SYSTEM); });
      expect(radio(NONE_LABEL).checked).toBe(true);
    });

    it('stops listening when the control goes away', async () => {
      const { proxy, view } = await renderLoaded();
      view.unmount();
      await focusWindow();
      expect(proxy.get).toHaveBeenCalledTimes(1);
    });
  });

  describe('after it was unmounted', () => {
    it('does not set state when the first read answers late', async () => {
      const proxy = installProxy();
      let answer;
      proxy.get.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const view = render(<ProxyControl />);
      view.unmount();
      await act(async () => { answer(CUSTOM); });
      expect(errors).not.toHaveBeenCalled();
    });

    it.each([
      ['answers', (finish) => finish({ success: true, proxy: NONE })],
      ['fails', (finish, fail) => fail(new Error('x'))],
    ])('does not set state when a save %s late', async (_name, settle) => {
      const { proxy, view } = await renderLoaded(SYSTEM);
      let finish;
      let fail;
      proxy.set.mockImplementation(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      fireEvent.click(radio(NONE_LABEL));
      fireEvent.click(saveButton());
      view.unmount();
      await act(async () => { settle(finish, fail); });
      expect(errors).not.toHaveBeenCalled();
    });
  });

  it('is in Chinese too', async () => {
    await i18n.changeLanguage('zh-CN');
    installProxy({ mode: 'system', address: null, effective: 'socks5://127.0.0.1:1080' });
    render(<ProxyControl />);
    await waitFor(() => expect(screen.getByRole('button', { name: '保存' }).disabled).toBe(false));
    expect(screen.getByRole('radiogroup', { name: '代理' })).toBeTruthy();
    expect(screen.getByText('VBLIS 下载更新、AI 引擎和模型时如何连接互联网。本机和家庭网络始终不经过代理。')).toBeTruthy();
    expect(radio('使用 Windows 的设置').checked).toBe(true);
    expect(radio('不使用代理')).toBeTruthy();
    expect(screen.getByText('当前：代理 socks5://127.0.0.1:1080')).toBeTruthy();
    expect(screen.getByText(/模型下载无法使用 SOCKS 代理/)).toBeTruthy();
    fireEvent.click(radio('自定义'));
    expect(screen.getByLabelText('代理地址')).toBeTruthy();
    expect(screen.getByText('HTTP 代理，例如 127.0.0.1:7890。')).toBeTruthy();
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy();
  });
});
