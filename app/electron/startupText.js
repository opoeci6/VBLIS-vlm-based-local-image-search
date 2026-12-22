// The texts of the dialogs that main.js shows before there is a window (and so without the interface
// translations of src/i18n): Simplified Chinese when Windows is in Chinese, else English. Pure.
const EN = {
  cannotStart: (dir) => ({
    title: "VBLIS can't start",
    message:
      `VBLIS keeps its data in\n${dir}\nbut can't write there.\n\n` +
      'If this is the portable version, move its folder somewhere you can write to (not Program Files), or use the installer.',
  }),
  dataReadOnly: (dir) => ({
    title: "VBLIS can't start",
    message:
      `Your VBLIS data is in\n${dir}\nbut VBLIS can't write there.\n\n` +
      'Move the whole VBLIS folder, with VBLIS-data in it, to a place you can write to (not Program Files), and start it again.',
  }),
  portInUse: (port) => ({
    title: 'VBLIS is already running',
    message:
      `Port ${port} is in use, so VBLIS can't start its search service.\n\n` +
      'Another copy of VBLIS (installed, portable or dev) is probably open: close it and start VBLIS again. ' +
      `If none is open, another program is using port ${port}.`,
  }),
  fallbackNotice: (dir) => ({
    title: 'VBLIS',
    message: "VBLIS can't write to its own folder",
    detail:
      `It will keep its data (models, search index and settings) in\n${dir}\n\n` +
      'To keep everything in one folder, choose Quit, move the VBLIS folder somewhere you can write to (not Program Files), and start it again.',
    buttons: ['Continue', 'Quit'],
  }),
};

const ZH_CN = {
  cannotStart: (dir) => ({
    title: 'VBLIS 无法启动',
    message:
      `VBLIS 将数据保存在\n${dir}\n但无法写入该文件夹。\n\n` +
      '如果你使用的是便携版，请将它的文件夹移到你有写入权限的位置（不要放在 Program Files 中），或改用安装版。',
  }),
  dataReadOnly: (dir) => ({
    title: 'VBLIS 无法启动',
    message:
      `你的 VBLIS 数据在\n${dir}\n但 VBLIS 无法写入该文件夹。\n\n` +
      '请将整个 VBLIS 文件夹（连同其中的 VBLIS-data）移到你有写入权限的位置（不要放在 Program Files 中），然后重新启动。',
  }),
  portInUse: (port) => ({
    title: 'VBLIS 已在运行',
    message:
      `端口 ${port} 已被占用，VBLIS 无法启动搜索服务。\n\n` +
      '可能已经打开了另一个 VBLIS（安装版、便携版或开发版）：请将其关闭，然后重新启动 VBLIS。' +
      `如果没有打开其他 VBLIS，则是别的程序占用了端口 ${port}。`,
  }),
  fallbackNotice: (dir) => ({
    title: 'VBLIS',
    message: 'VBLIS 无法写入自己所在的文件夹',
    detail:
      `它将把数据（模型、搜索索引和设置）保存在\n${dir}\n\n` +
      '如果想把所有内容放在同一个文件夹中，请点击“退出”，将 VBLIS 文件夹移到你有写入权限的位置（不要放在 Program Files 中），然后重新启动。',
    buttons: ['继续', '退出'],
  }),
};

/**
 * `getLanguages` is () => app.getPreferredSystemLanguages(): it works before the app is ready, unlike
 * app.getLocale(), and its first entry is the Windows display language (e.g. "zh-Hans-CN"). Not Intl,
 * which follows the regional format. A failure must not keep a dialog from showing: English.
 */
export function startupText(getLanguages) {
  let language = '';
  try {
    language = String(getLanguages()[0] ?? '');
  } catch {
    // English
  }
  return /^zh(?:$|[-_])/i.test(language) ? ZH_CN : EN;
}
