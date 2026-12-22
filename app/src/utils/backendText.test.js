import { afterEach, describe, expect, it } from 'vitest';
import i18n from '../i18n';
import python from '../../../api/messages.py?raw';
import en from '../i18n/locales/en/backend.json';
import session from '../i18n/locales/en/session.json';
import zh from '../i18n/locales/zh-CN/backend.json';
import { assetErrorText, downloadErrorText, errorText, progressText, statusFileText, taskErrorTexts } from './backendText';

const GROUPS = { errors: 'ERRORS', progress: 'PROGRESS', task: 'TASK', download: 'DOWNLOAD' };
const ENTRY = /"(\w+)":\s*((?:"(?:[^"\\\n]|\\.)*"\s*)+),/g;
const LITERAL = /"(?:[^"\\\n]|\\.)*"/g;

// { code: English template } of one dictionary of api/messages.py, and what of it was not understood.
const dictionary = (name) => {
  const source = python.replace(/\r\n/g, '\n');
  const block = new RegExp(`^${name} = \\{\\n([\\s\\S]*?)\\n\\}`, 'm').exec(source)?.[1] ?? '';
  const body = `${block.replace(/^\s*#.*$/gm, '')}\n`;
  const entries = [...body.matchAll(ENTRY)].map(([, code, value]) => (
    [code, value.match(LITERAL).map((part) => JSON.parse(part)).join('')]
  ));
  return { entries, rest: body.replace(ENTRY, '').trim() };
};

const params = (text) => [...text.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((match) => match[1]).sort();

describe('the catalogs against api/messages.py', () => {
  it.each(Object.entries(GROUPS))('reads all of %s', (group, name) => {
    const { entries, rest } = dictionary(name);
    expect(rest).toBe('');
    expect(entries.length).toBeGreaterThan(3);
  });

  it.each(Object.entries(GROUPS))('has the %s codes in English, word for word', (group, name) => {
    const expected = Object.fromEntries(
      dictionary(name).entries.map(([code, text]) => [code, text.replace(/\{(\w+)\}/g, '{{$1}}')]),
    );
    expect(en[group]).toEqual(expected);
  });

  it.each(Object.keys(GROUPS))('has the same %s codes and params in Chinese', (group) => {
    expect(Object.keys(zh[group]).sort()).toEqual(Object.keys(en[group]).sort());
    for (const [code, text] of Object.entries(en[group])) {
      expect(params(zh[group][code]), code).toEqual(params(text));
    }
  });

  it('gives no code two meanings', () => {
    const codes = Object.values(GROUPS).flatMap((name) => dictionary(name).entries.map(([code]) => code));
    expect(new Set(codes).size).toBe(codes.length);
    // The sentences of session:server.errors.codes are looked at first
    expect(codes.filter((code) => code in session.server.errors.codes)).toEqual([]);
  });
});

describe('the texts', () => {
  const chinese = () => i18n.changeLanguage('zh-CN');
  afterEach(() => i18n.changeLanguage('en'));

  it('translates a refusal by its code, with its params', async () => {
    const body = { detail: 'Not a folder: D:\\x & y', code: 'not_a_folder', params: { path: 'D:\\x & y' } };
    expect(errorText(body, 'nothing')).toBe('Not a folder: D:\\x & y');
    await chinese();
    expect(errorText(body, 'nothing')).toBe('不是文件夹：D:\\x & y');
  });

  it('puts the message_code before the code', async () => {
    await chinese();
    const body = { detail: 'x', code: 'busy', message_code: 'faces_still_scanning' };
    expect(errorText(body, 'nothing')).toBe('VBLIS 仍在你的照片中查找人脸，请稍后重试。');
  });

  it('keeps the server sentences of the session namespace first', () => {
    expect(errorText({ detail: 'raw', code: 'too_short' }, 'nothing')).toBe('The password is too short.');
  });

  it('shows the English detail for a code it does not know and for no code, else the fallback', async () => {
    await chinese();
    expect(errorText({ detail: 'From a newer server', code: 'brand_new' }, 'nothing')).toBe('From a newer server');
    expect(errorText({ detail: 'boom' }, 'nothing')).toBe('boom');
    expect(errorText({ detail: [{ msg: 'field required' }] }, 'nothing')).toBe('nothing');
    expect(errorText(null, 'nothing')).toBe('nothing');
  });

  it('never takes a param for an option of i18next', () => {
    const body = { detail: 'x', code: 'model_load_failed', params: { error: 'boom', count: 2, lng: 'zh-CN' } };
    expect(errorText(body, 'nothing')).toBe('Model not found locally: boom');
  });

  it('translates what a task is doing', async () => {
    const task = { current_item: 'Finding faces (3/10)', current_code: 'finding_faces', current_params: { done: 3, total: 10 } };
    expect(progressText(task)).toBe('Finding faces (3/10)');
    await chinese();
    expect(progressText(task)).toBe('正在查找人脸（3/10）');
    expect(progressText({ current_item: 'a.jpg', current_code: null })).toBe('a.jpg');
    expect(progressText({ current_item: 'New text', current_code: 'brand_new' })).toBe('New text');
    expect(progressText(undefined)).toBe('');
  });

  it('translates the current file of the status', async () => {
    await chinese();
    expect(statusFileText({ current_file: 'Reading media details...', current_file_code: 'reading_media' }))
      .toBe('正在读取媒体详情……');
    expect(statusFileText({ current_file: 'D:\\a.jpg', current_file_code: null })).toBe('D:\\a.jpg');
    expect(statusFileText({})).toBe('');
  });

  it('translates task errors one by one, the texts of refused requests included', async () => {
    await chinese();
    const task = {
      errors: ['No active collection.', 'a.jpg: cannot identify image file', 'Model not loaded.', 'b.mp4: no frames'],
      error_codes: [
        { code: 'no_active_collection', params: {} },
        null,
        { code: 'model_not_loaded', params: {} },
        { code: 'file_no_video_frames', params: { file: 'b.mp4' } },
      ],
    };
    expect(taskErrorTexts(task)).toEqual([
      '没有正在使用的索引。',
      'a.jpg: cannot identify image file',
      '尚未加载模型。请先选择并下载一个模型。',
      'b.mp4：在视频中没有找到可解码的帧。',
    ]);
    // A queue from an older server
    expect(taskErrorTexts({ errors: ['old'] })).toEqual(['old']);
  });

  it('translates why a download failed', async () => {
    await chinese();
    expect(downloadErrorText({ download_error: 'Download cancelled by user', download_error_code: 'download_cancelled' }))
      .toBe('用户已取消下载');
    expect(downloadErrorText({ download_error: 'HTTP 404', download_error_code: null })).toBe('HTTP 404');
    expect(downloadErrorText({ download_error: null })).toBe('');
    expect(assetErrorText({
      error_detail: 'x', error_detail_code: 'faces_model_damaged', error_detail_params: { file: 'yunet.onnx' },
    })).toBe('yunet.onnx 已损坏：校验和不符');
    expect(assetErrorText({ error_detail: 'the network is down' })).toBe('the network is down');
    expect(assetErrorText({ error_detail: null })).toBe('');
  });
});
