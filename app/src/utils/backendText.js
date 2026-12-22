import i18n from '../i18n';

// The backend's texts in the window's language. It sends each of its own texts with a code (api/messages.py), and the
// namespace `backend` holds the sentences by code. A code that isn't known here (a newer server), or no code at all
// (a library's text, an older server), leaves the English text the backend sent.

// The sentence of `code` in the first of `groups` that has it, else null.
const translate = (groups, code, params) => {
  if (typeof code !== 'string' || !code) return null;
  const group = groups.find((name) => i18n.exists(`backend:${name}.${code}`));
  // `replace`: a param must never be taken for an option of i18next (count, context, ...)
  return group ? i18n.t(`backend:${group}.${code}`, { replace: params ?? {} }) : null;
};

// The sentence for a refused request's JSON body: the server's sign-in and sharing sentences by `code`, else the
// backend's by `message_code` or `code`, else its English `detail`, else `fallback`.
export const errorText = (body, fallback) => {
  const key = `session:server.errors.codes.${body?.code}`;
  if (body?.code && i18n.exists(key)) return i18n.t(key);
  const translated = translate(['errors'], body?.message_code ?? body?.code, body?.params);
  if (translated !== null) return translated;
  return typeof body?.detail === 'string' && body.detail ? body.detail : fallback;
};

// What a task says it is doing; '' when it says nothing.
export const progressText = (task) => (
  translate(['progress'], task?.current_code, task?.current_params) ?? task?.current_item ?? ''
);

// The same for the `current_file` of GET /status, which is a path or one of the backend's own texts.
export const statusFileText = (status) => (
  translate(['progress'], status?.current_file_code, status?.current_file_params) ?? status?.current_file ?? ''
);

export const taskErrorTexts = (task) => (task?.errors ?? []).map((text, index) => {
  const found = task.error_codes?.[index];
  // A task can also collect the text of a refused model or search
  return translate(['task', 'errors'], found?.code, found?.params) ?? text;
});

// Why the model download of GET /status failed; '' when it did not.
export const downloadErrorText = (status) => (
  translate(['download'], status?.download_error_code, status?.download_error_params) ?? status?.download_error ?? ''
);

// The same for the `error_detail` of the files of the anime characters and of People in photos, which also says why
// files that are there do not load.
export const assetErrorText = (assets) => (
  translate(['download', 'errors'], assets?.error_detail_code, assets?.error_detail_params)
  ?? (typeof assets?.error_detail === 'string' ? assets.error_detail : '')
);
