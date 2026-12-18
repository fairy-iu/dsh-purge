import { constants as flags, promises as fs } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { acquireMaintenanceLock, assertNoSymlinks } from './maintenance-lock.js';

const hash = body => createHash('sha256').update(body).digest('hex');
const maxBytes = 256 * 1024;
const valid = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,47}$/u;
const readable = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}|[\p{L}\p{N}][\p{L}\p{N}_.-]{0,47})$/u;
const snapshot = /^\d{13}-[a-f0-9]{64}$/;
export function check(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { notice: message });
}
export async function readText(file) {
  let handle;
  try {
    await assertNoSymlinks(file);
    handle = await fs.open(file, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
    const stat = await handle.stat();
    check(stat.isFile() && stat.nlink === 1 && stat.size <= maxBytes, '文件类型或大小不支持');
    const bytes = await handle.readFile();
    const text = bytes.toString('utf8');
    check(bytes.length <= maxBytes && Buffer.from(text).equals(bytes) && !text.includes('\0'), '需要 UTF-8 文本');
    return { text, id: hash(bytes), size: bytes.length, mode: stat.mode & 0o777 };
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  finally { await handle?.close(); }
}
async function entries(dir, accept) {
  try {
    await assertNoSymlinks(dir);
    return (await fs.readdir(dir, { withFileTypes: true })).filter(e => e.isFile() && e.name.endsWith('.md'))
      .map(e => e.name.slice(0, -3)).filter(id => accept.test(id)).sort();
  } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
async function write(file, text, expected, mode = 0o600) {
  check(Buffer.byteLength(text) <= maxBytes && text.isWellFormed() && !text.includes('\0'), '内容过长或格式不支持');
  await assertNoSymlinks(file, { allowMissing: true });
  await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = join(dirname(file), `.purge-${randomUUID()}.tmp`);
  const fd = await fs.open(temp, 'wx', 0o600);
  try {
    try { await fd.writeFile(text); await fd.chmod(mode); await fd.sync(); } finally { await fd.close(); }
    check(((await readText(file))?.id ?? null) === expected, '原文件已变化，请重新打开');
    if (expected === null) await fs.link(temp, file);
    else await fs.rename(temp, file);
  } finally { await fs.unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
  check((await readText(file))?.id === hash(text), '写后校验失败，请检查文件');
}
export function parts(text, width = 900) {
  check(Number.isInteger(width) && width >= 4,'无效分段长度');
  const result = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + width, text.length);
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end - 1);
      if (nl > start + width / 2) end = nl + 1;
      if (/[\uD800-\uDBFF\r]/.test(text[end - 1])) end--;
    }
    result.push(text.slice(start, end)); start = end;
  }
  return result.length ? result : [''];
}
export function ruleStore(home) {
  const file = join(home, 'prompt-inject.md');
  const root = join(home, 'dsh-purge', 'mobile-prompts');
  const library = join(home, 'rules');
  const archive = join(root, 'history');
  const current = () => readText(file);
  const rules = () => entries(library, readable);
  async function label(name) {
    check(typeof name === 'string' && readable.test(name), '规则名称无效');
    try {
      const meta = JSON.parse((await readText(join(library, name + '.json')))?.text || '{}');
      if (typeof meta?.name === 'string') return meta.name.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,64).toWellFormed() || name;
    } catch { /* Older versions allowed plain Markdown without metadata. */ }
    return name;
  }
  const history = async () => (await entries(archive, snapshot)).reverse();
  async function load(kind, name) {
    const isBackup = kind === 'backup';
    check((isBackup || kind === 'rule') && typeof name === 'string' && (isBackup ? snapshot : readable).test(name), '无效的条目');
    const item = await readText(join(isBackup ? archive : library, `${name}.md`));
    check(item, '条目已不存在');
    check(!isBackup || name.endsWith('-' + item.id), '备份校验不通过');
    return item;
  }
  async function locked(fn) {
    const lock = await acquireMaintenanceLock({ directory: root, resource: 'mobile-prompts' });
    try { return await fn(); } finally { check((await lock.release()).ok, '锁释放失败，请检查当前状态'); }
  }
  async function backup(item) {
    check(item, '当前没有提示词文件');
    const list = await history();
    if (list[0]?.endsWith('-' + item.id)) { await load('backup', list[0]); return list[0]; }
    check(list.length < 100, '备份已满，请先整理历史文件');
    const name = `${Date.now()}-${item.id}`;
    await write(join(archive, name + '.md'), item.text, null);
    return name;
  }
  return { current, rules, history, load, label,
    backup: () => locked(async () => backup(await current())),
    saveRule: name => locked(async () => {
      check(typeof name === 'string' && valid.test(name), '名称限 1–48 字，首字用文字或数字');
      const item = await current(); check(item, '没有可另存的提示词');
      check(!(await readText(join(library, name + '.md'))), '规则已存在，请换一个名称');
      await write(join(library, name + '.md'), item.text, null);
    }),
    replace: (text, expected) => locked(async () => {
      const old = await current();
      check((old?.id ?? null) === expected, '原文件已变化，请重新打开');
      check(typeof text === 'string' && text.trim().length > 0, '空白内容未写入');
      if (old?.text === text) return false;
      if (old) await backup(old);
      await write(file, text, expected, old?.mode);
      return true;
    }),
  };
}
