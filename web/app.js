import { DocslyError, ErrorCode, blobSource, inspect, layoutFor, sniffExtension, writeZip, zipItems }
  from '../src/index.js';

const STRINGS = {
  en: {
    title: 'Docsly archive viewer',
    lead: 'Open a .docsly backup or export in this browser. The file and the passphrase never leave this device: the page is not allowed to make network requests.',
    drop: 'Choose a .docsly file, or drop it here',
    passphrase: 'Passphrase',
    open: 'Open',
    downloadAll: 'Download all as ZIP',
    close: 'Close',
    footer: "This page decrypts with your browser's built-in Web Crypto. Source code and the format specification are published with it.",
    reading: 'Reading the file…',
    decrypting: 'Decrypting…',
    openArchive: 'This file was shared without a password: anyone who has it can open it.',
    unprotected: 'This archive comes from an early version of the app and has no password.',
    summary: (docs, folders) => `${docs} documents, ${folders} folders`,
    partial: 'This archive holds part of a vault.',
    view: 'View',
    download: 'Download',
    missing: 'The file for this document is not in the archive.',
    preparing: 'Preparing…',
    done: 'Done.',
    errors: {
      [ErrorCode.NOT_AN_ARCHIVE]: 'This file is not a Docsly archive.',
      [ErrorCode.AUTH_FAILED]: 'Wrong passphrase, or the file is damaged.',
      [ErrorCode.PASSPHRASE_REQUIRED]: 'Enter the passphrase.',
      [ErrorCode.TRUNCATED]: 'The file is incomplete.',
      [ErrorCode.UNSUPPORTED]: 'This archive is not supported by this page.',
      damaged: 'The archive is damaged: part of it fails its integrity check.',
      other: 'The file could not be read.',
    },
  },
  ru: {
    title: 'Просмотр архива Docsly',
    lead: 'Откройте резервную копию или экспорт .docsly в этом браузере. Файл и пароль не покидают устройство: странице запрещено обращаться к сети.',
    drop: 'Выберите файл .docsly или перетащите его сюда',
    passphrase: 'Пароль',
    open: 'Открыть',
    downloadAll: 'Скачать всё в ZIP',
    close: 'Закрыть',
    footer: 'Расшифровка идёт встроенным в браузер Web Crypto. Исходный код и описание формата опубликованы вместе со страницей.',
    reading: 'Чтение файла…',
    decrypting: 'Расшифровка…',
    openArchive: 'Этот файл отправлен без пароля: открыть его может любой, у кого он есть.',
    unprotected: 'Этот архив сделан ранней версией приложения и не защищён паролем.',
    summary: (docs, folders) => `Документов: ${docs}, папок: ${folders}`,
    partial: 'В архиве часть хранилища.',
    view: 'Открыть',
    download: 'Скачать',
    missing: 'Файла этого документа нет в архиве.',
    preparing: 'Подготовка…',
    done: 'Готово.',
    errors: {
      [ErrorCode.NOT_AN_ARCHIVE]: 'Это не архив Docsly.',
      [ErrorCode.AUTH_FAILED]: 'Неверный пароль или файл повреждён.',
      [ErrorCode.PASSPHRASE_REQUIRED]: 'Введите пароль.',
      [ErrorCode.TRUNCATED]: 'Файл неполный.',
      [ErrorCode.UNSUPPORTED]: 'Этот архив не поддерживается страницей.',
      damaged: 'Архив повреждён: часть его не проходит проверку целостности.',
      other: 'Не удалось прочитать файл.',
    },
  },
};

const t = navigator.language?.toLowerCase().startsWith('ru') ? STRINGS.ru : STRINGS.en;
document.documentElement.lang = t === STRINGS.ru ? 'ru' : 'en';
for (const el of document.querySelectorAll('[data-t]')) el.textContent = t[el.dataset.t];
document.title = t.title;

const LABELS = t === STRINGS.ru
  ? { mainVault: 'Основное хранилище', secondVault: 'Второе хранилище', inbox: 'Входящие', untitled: 'Без названия', profile: 'Профиль' }
  : undefined;

const TYPES = { pdf: 'application/pdf', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  heic: 'image/heic', tif: 'image/tiff' };
const VIEWABLE = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif']);

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

let session = null; // { archive, zip, vault, layout, urls: Set }
let unlocked = false;
let busy = false;
let generation = 0; // bumped by reset(), so an action of a closed archive cannot touch the next one

function status(text, isError = false) {
  $('status').textContent = text ?? '';
  $('status').classList.toggle('error', isError);
}

function explain(e) {
  if (!(e instanceof DocslyError)) {
    console.error(e);
    return t.errors.other;
  }
  // Once the passphrase is proven, or when there is none to get wrong, a failed tag is damage.
  const noPassphrase = session?.archive && !session.archive.needsPassphrase;
  if ((unlocked || noPassphrase) && e.code === ErrorCode.AUTH_FAILED) return t.errors.damaged;
  return t.errors[e.code] ?? t.errors.other;
}

function reset() {
  for (const url of session?.urls ?? []) URL.revokeObjectURL(url);
  session = null;
  unlocked = false;
  // An action still running belongs to the session just closed; it must not block the next one.
  busy = false;
  generation++;
  $('passphrase').value = '';
  $('file').value = '';
  $('tree').replaceChildren();
  $('unlock').hidden = true;
  $('contents').hidden = true;
  $('pick').hidden = false;
  $('progress').hidden = true;
  status('');
}

async function choose(file) {
  reset();
  status(t.reading);
  try {
    const archive = await inspect(blobSource(file));
    session = { archive, urls: new Set() };
    $('pick').hidden = true;
    $('file-name').textContent = file.name;
    if (archive.needsPassphrase) {
      $('unlock').hidden = false;
      status('');
      $('passphrase').focus();
    } else if (await unlock(undefined)) {
      if (archive.open) status(t.openArchive);
      else if (archive.unprotected) status(t.unprotected);
    } else {
      // Nothing to type for this file, so back to choosing one, with the reason left on screen.
      const reason = $('status').textContent;
      reset();
      status(reason, true);
    }
  } catch (e) {
    reset();
    status(explain(e), true);
  }
}

/** Resolves to whether the archive opened; on failure the reason is on screen. */
async function unlock(passphrase) {
  if (busy) return false;
  busy = true;
  const button = $('unlock-form').querySelector('button');
  button.disabled = true;
  status(t.decrypting);
  try {
    const { zip, vault } = await session.archive.unlock(passphrase);
    unlocked = true;
    $('passphrase').value = '';
    // Names come from the files' contents, as in the ZIP download, so the two always agree.
    const layout = await layoutFor(zip, vault, { labels: LABELS });
    Object.assign(session, { zip, vault, layout });
    $('unlock').hidden = true;
    show();
    status('');
    return true;
  } catch (e) {
    status(explain(e), true);
    return false;
  } finally {
    busy = false;
    button.disabled = false;
  }
}

function size(bytes) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`;
}

function show() {
  const { vault, layout } = session;
  $('summary').textContent = t.summary(vault.documentCount, vault.folderCount) + (vault.metadata.partial ? ` ${t.partial}` : '');

  // The layout is flat paths; the tree is rebuilt from them.
  const root = { dirs: new Map(), files: [] };
  const dirAt = (path) => path.reduce((node, part) => {
    if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
    return node.dirs.get(part);
  }, root);
  for (const d of layout.directories) dirAt(d);
  for (const f of layout.files) dirAt(f.path.slice(0, -1)).files.push(f);

  const render = (node) => {
    const items = [];
    for (const [name, child] of node.dirs) {
      const details = el('details', {}, el('summary', { textContent: name }));
      details.open = true;
      details.append(el('ul', {}, ...render(child)));
      items.push(el('li', {}, details));
    }
    for (const f of node.files) items.push(el('li', {}, fileRow(f)));
    return items;
  };

  const missing = layout.missing.map((m) => el('li', {},
    el('div', { className: 'doc' }, el('span', { className: 'name', textContent: m.document.name }),
      el('span', { className: 'missing', textContent: t.missing }))));
  $('tree').replaceChildren(...render(root), ...missing);
  $('contents').hidden = false;
}

function fileRow(f) {
  const name = f.path[f.path.length - 1];
  const view = el('button', { type: 'button', className: 'link', textContent: t.view });
  const download = el('button', { type: 'button', className: 'link', textContent: t.download });
  view.addEventListener('click', () => {
    // Opened before the decryption so the browser still counts it as the user's click; the
    // content is attached once it is ready.
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    guarded(async () => {
      const blob = await blobFor(f);
      if (!VIEWABLE.has(blob.type)) {
        tab?.close();
        save(blob, name);
        return;
      }
      const url = remember(URL.createObjectURL(blob));
      if (tab) tab.location.href = url;
      else save(blob, name);
    }).then((ok) => { if (!ok) tab?.close(); });
  });
  download.addEventListener('click', () => guarded(async () => save(await blobFor(f), name)));
  return el('div', { className: 'doc' },
    el('div', {}, el('div', { className: 'name', textContent: name }), el('div', { className: 'meta', textContent: size(f.size) })),
    el('div', { className: 'buttons' }, view, download));
}

async function headOf(entry) {
  const reader = session.zip.stream(entry).getReader();
  try {
    const { value } = await reader.read();
    return value ?? new Uint8Array(0);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Only what the file's own bytes show to be a PDF or an image is opened in a tab. Anything else is
 * downloaded: a document that is really HTML must never run as this page's origin.
 */
async function blobFor(f) {
  const ext = sniffExtension(await headOf(f.entry));
  const type = TYPES[ext] ?? 'application/octet-stream';
  return new Response(session.zip.stream(f.entry), { headers: { 'content-type': type } }).blob();
}

function remember(url) {
  session.urls.add(url);
  return url;
}

function save(blob, name) {
  const url = remember(URL.createObjectURL(blob));
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
}

/** Runs one action at a time and reports its failure; resolves to whether it completed. */
async function guarded(action) {
  if (busy) return false;
  busy = true;
  const mine = generation;
  try {
    await action();
    if (mine !== generation) return false;
    status('');
    return true;
  } catch (e) {
    if (mine === generation) status(explain(e), true);
    return false;
  } finally {
    if (mine === generation) busy = false;
  }
}

async function downloadAll() {
  let cancelled = false;
  const mine = generation;
  const ok = await guarded(async () => {
    status(t.preparing);
    const progress = $('progress');
    const items = zipItems(session.zip, session.layout);
    const base = ($('file-name').textContent.replace(/\.[^.]*$/, '') || 'docsly') + '.zip';
    progress.hidden = false;
    progress.value = 0;
    // Closing the archive stops the download: nothing more is written, and nothing is saved.
    const stillOpen = () => {
      if (mine !== generation) throw new DOMException('The archive was closed', 'AbortError');
    };
    const onProgress = (done, total) => {
      stillOpen();
      progress.value = total ? done / total : 1;
    };

    if (window.showSaveFilePicker) {
      let handle;
      try {
        handle = await window.showSaveFilePicker({ suggestedName: base });
      } catch (e) {
        if (e.name === 'AbortError') {
          cancelled = true;
          progress.hidden = true;
          return;
        }
        throw e;
      }
      const writable = await handle.createWritable();
      try {
        await writeZip(items, { write: (b) => { stillOpen(); return writable.write(b); } }, onProgress);
        stillOpen();
        await writable.close();
      } catch (e) {
        await writable.abort().catch(() => {});
        throw e;
      }
    } else {
      const parts = [];
      await writeZip(items, { write: async (b) => { stillOpen(); parts.push(b.slice()); } }, onProgress);
      stillOpen();
      save(new Blob(parts, { type: 'application/zip' }), base);
    }
    progress.hidden = true;
  });
  if (mine !== generation) return;
  if (ok && !cancelled) status(t.done);
  if (!ok) $('progress').hidden = true;
}

$('file').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) choose(file);
});
const drop = $('drop');
drop.addEventListener('dragover', (e) => {
  e.preventDefault();
  drop.classList.add('over');
});
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  const file = e.dataTransfer?.files?.[0];
  if (file) choose(file);
});
$('unlock-form').addEventListener('submit', (e) => {
  e.preventDefault();
  unlock($('passphrase').value);
});
$('download-all').addEventListener('click', downloadAll);
$('close').addEventListener('click', reset);
