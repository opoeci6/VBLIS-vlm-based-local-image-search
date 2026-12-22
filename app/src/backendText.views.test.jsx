// The places of the window that show the backend's texts, in Chinese.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import i18n from './i18n';
import { FolderPickerModal } from './components/folders/FolderPickerModal';
import { ActiveTaskCard } from './components/queue/ActiveTaskCard';
import { TaskHistoryList } from './components/queue/TaskHistoryList';
import { DownloadErrorBox } from './components/settings/AnimeCharactersNotices';
import { MissingFiles } from './components/settings/PeopleParts';
import { IndexingStatusBar } from './components/status/IndexingStatusBar';
import { useCacheStats } from './hooks/useCacheStats';
import { useFolderContents } from './hooks/useFolderContents';
import { useIndexedFolders } from './hooks/useIndexedFolders';
import { useMediaSearch } from './hooks/useMediaSearch';
import { useModelManager } from './hooks/useModelManager';
import { useTaskQueue } from './hooks/useTaskQueue';
import { requestJson } from './utils/serverRequest';

const API = 'http://127.0.0.1:8000';

const answer = (body, status = 200) => ({
  ok: status < 300, status, statusText: 'Refused', headers: { get: () => null }, json: async () => body,
});

// What the next requests answer: "METHOD path" -> response. Everything else answers an empty success.
let routes;
let setToast;

// src/test/setup.js puts English back after every test
beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  routes = {};
  setToast = vi.fn();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const path = String(url).replace(API, '').split('?')[0];
    return routes[`${init?.method || 'GET'} ${path}`] ?? answer({});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const task = (extra) => ({
  id: 't1', type: 'FIND_FACES', title: 'Find faces in photos', status: 'running', progress: 30, processed_count: 3,
  total_count: 10, error_count: 0, errors: [], ...extra,
});
const finding = { current_item: 'Finding faces (3/10)', current_code: 'finding_faces', current_params: { done: 3, total: 10 } };

describe('the queue and the status bar', () => {
  it('show the running task in Chinese', () => {
    render(<ActiveTaskCard task={task(finding)} />);
    expect(screen.getByText('当前：正在查找人脸（3/10）')).toBeTruthy();
  });

  it('show the errors of a finished task in Chinese, a library text as it is', () => {
    const done = task({
      status: 'completed',
      errors: ['The found faces could not be saved.', 'a.jpg: cannot identify image file'],
      error_codes: [{ code: 'faces_save_failed', params: {} }, null],
    });
    render(<TaskHistoryList history={[done]} onRetry={vi.fn()} onClearHistory={vi.fn()} />);
    fireEvent.click(screen.getByText('2 条错误信息'));
    expect(screen.getByTitle('无法保存找到的人脸。')).toBeTruthy();
    expect(screen.getByTitle('a.jpg: cannot identify image file')).toBeTruthy();
  });

  const queue = (activeTask) => ({
    activeTask, pendingTasks: [], pendingCount: 0, workerState: 'running', modelMismatch: null, activeModel: 'm',
    setIsDrawerOpen: vi.fn(),
  });

  it.each([
    ['the task', task(finding), { current_file: '' }, '正在处理：正在查找人脸（3/10）'],
    ['the status', null, { current_file: 'Reading media details...', current_file_code: 'reading_media' },
      '正在处理：正在读取媒体详情……'],
  ])('show in the status bar what %s says', (_name, active, status, text) => {
    render(<IndexingStatusBar status={{ is_indexing: true, percent: 1, progress: '1/2', ...status }} queue={queue(active)} />);
    expect(screen.getByText(text)).toBeTruthy();
  });

  it('toasts a refused control of the queue in Chinese', async () => {
    routes['POST /queue/t1/cancel'] = answer({ detail: 'Task not found or could not be cancelled.', code: 'task_cancel_failed' }, 404);
    const { result, unmount } = renderHook(() => useTaskQueue(API, setToast));
    await act(async () => { await result.current.cancelTask('t1'); });
    expect(setToast).toHaveBeenCalledWith({ message: '找不到该任务，或无法取消。', type: 'error' });
    unmount();
  });
});

describe('refusals', () => {
  it('of a cache request', async () => {
    routes['POST /video/thumbnails/regenerate'] = answer({ detail: 'x', code: 'server_error' }, 500);
    const { result } = renderHook(() => useCacheStats({ isSettingsOpen: false, status: {}, setToast }));
    await act(async () => { await result.current.handleRebuildVideoThumbnails(); });
    expect(setToast).toHaveBeenCalledWith({ message: '服务器出错。', type: 'error' });
  });

  it('of browsing a folder', async () => {
    routes['GET /index/folder/contents'] = answer({ detail: 'x', code: 'folder_not_accessible' }, 400);
    const { result } = renderHook(() => useFolderContents({ setToast, refreshFolders: vi.fn() }));
    await act(async () => { await result.current.handleBrowseFolderContents({ path: 'D:\\gone' }); });
    expect(setToast).toHaveBeenCalledWith({ message: '文件夹不存在或无法访问。', type: 'error' });
  });

  const reindex = async (body) => {
    routes['POST /index/folder/reindex'] = answer(body, 400);
    const { result } = renderHook(() => useIndexedFolders({ setToast }));
    await act(async () => { await result.current.handleReindexFolder('D:\\a'); });
  };

  it('of re-indexing a folder that is gone, known by the code', async () => {
    await reindex({ detail: 'Words that match nothing', code: 'invalid_directory' });
    expect(setToast).toHaveBeenCalledWith({ message: '仍然无法访问磁盘上的文件夹。请重新连接驱动器后重试。', type: 'error' });
  });

  it('of re-indexing for another reason, whatever its words', async () => {
    await reindex({ detail: 'Folder does not exist', code: 'outside_library' });
    expect(setToast).toHaveBeenCalledWith({ message: '错误：此文件夹不在服务器设置的媒体库文件夹内。', type: 'error' });
  });

  it('of a search', async () => {
    routes['POST /search'] = answer({ detail: 'x', code: 'model_not_loaded' }, 500);
    const { result } = renderHook(() => useMediaSearch({ setToast }));
    await act(async () => { await result.current.searchWith('cat'); });
    expect(setToast).toHaveBeenCalledWith({ message: '尚未加载模型。请先选择并下载一个模型。', type: 'error' });
  });

  it('of requestJson, by the code of the sentence', async () => {
    routes['POST /characters/remove'] = answer(
      { detail: 'x', code: 'busy', message_code: 'characters_still_tagging' }, 409);
    const result = await requestJson('POST', '/characters/remove');
    expect(result.code).toBe('busy');
    expect(result.message).toBe('VBLIS 仍在你的图片中查找动漫角色，请稍后重试。');
  });

  it('in the folder picker', async () => {
    routes['GET /fs/roots'] = answer({ detail: 'Folder not found.', code: 'folder_not_found' }, 404);
    render(<FolderPickerModal onClose={vi.fn()} onAdd={vi.fn()} />);
    expect(await screen.findByText('找不到文件夹。')).toBeTruthy();
  });
});

describe('downloads', () => {
  it('toast and keep why a model did not download', async () => {
    const downloading = { is_downloading: true, download_total_bytes: 10, download_error: null };
    const props = { setStatus: vi.fn(), queue: {}, setToast };
    const { result, rerender, unmount } = renderHook((status) => useModelManager({ ...props, status }),
      { initialProps: downloading });
    rerender({
      is_downloading: false, download_total_bytes: 10, download_error: 'Download cancelled by user',
      download_error_code: 'download_cancelled', download_error_params: null,
    });
    expect(setToast).toHaveBeenCalledWith({ message: '下载失败：用户已取消下载', type: 'error' });
    expect(result.current.modelLoadError.message).toBe('用户已取消下载');
    unmount();
  });

  const failed = {
    error: 'failed',
    error_detail: 'No pinned download is defined for model m.',
    error_detail_code: 'download_no_pin',
    error_detail_params: { model: 'm' },
  };

  it.each([
    ['the anime characters', <DownloadErrorBox key="a" assets={failed} />],
    ['People in photos', <MissingFiles key="p" assets={failed} onDownload={vi.fn()} />],
  ])('show in Settings why the files of %s did not download', (_name, element) => {
    render(element);
    expect(screen.getByText('没有为模型 m 指定可下载的版本。')).toBeTruthy();
  });
});
