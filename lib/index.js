import { homedir } from 'node:os';
import { join } from 'node:path';
import { readText, ruleStore } from './local-rules.js';
import { runtimeVersionTracker } from './runtime-version.js';
import { originalPanel, buildMobilePayload } from './mobile-native-view.js';
import * as engine from './engine.js';
import { installPromptSection } from './runtime-inject.js';

export const name = 'dsh-purge';

// The prompt section is registered against the systemPrompt service, not dshGo: it
// must work even when the phone bridge is absent (desktop, headless, remote hosts).
export const inject = ['systemPrompt'];

const emptyState = { applied:0,total:0,pending:0,skipped:0,na:0,attention:0,groups:[],waiting:[],tally:{},missingBase:true };

function payload(snapshot, en) {
  const t = (zh, english) => en ? english : zh;
  const data = snapshot.data || emptyState;
  const receipt = engine.busy() ? { state:'running', startedAt:null } : snapshot.receipt;
  const runtime = runtimeVersionTracker.status();
  const prompt = snapshot.prompt ? { lines:snapshot.prompt.lines } : null;
  const built = buildMobilePayload({
    ...data,
    receipt,
    prompt,
    runtime,
    hasBackup:Boolean(data.hasBackup),
    maintenanceUpdate: data.maintenanceUpdate || null,
  }, en);
  return built;
}

function stateText(patch, snapshot, toast, en) {
  const t = (zh, english) => en ? english : zh;
  const reason = snapshot.failure ? t(`状态读取失败：${snapshot.failure}`, `State read failed: ${snapshot.failure}`) : '';
  const head = toast ? `${toast}\n` : '';
  return `${head}${patch.summaryText}${reason ? `\n${reason}` : ''}\n${snapshot.checkedAt}`;
}

export function apply(ctx, options = {}) {
  const home = options.nativeToolkit?.home || process.env.DSH_HOME || join(homedir(), '.dsh');
  // Prompt injection no longer depends on patched host source: the old chain
  // (#40/#55/#72/#74/#87/#88) lost every anchor when DSH 0.3 rewrote prompt assembly.
  const uninstallInject = installPromptSection(ctx, home);
  ctx.effect?.(() => () => { try { uninstallInject(); } catch { /* already gone */ } });
  ctx.inject(['dshGo'], host => {
    const store = ruleStore(home);
    const feeds = new Set();
    const confirmations = new Set();
    const key = scope => scope?.sessionId || 'global';
    let pending, timer, disposed = false, snapshot;
    const emit = (feed, patch) => { if (!disposed && feeds.has(feed)) feed.emit(patch); };
    const publish = (patch, en) => { for (const feed of feeds) emit(feed, payload(patch, en ?? feed.en)); };

    async function readSnapshot({ fresh = false, discover = false } = {}) {
      const [engineSnapshot, prompt] = await Promise.allSettled([
        engine.snapshot({ fresh, discover }),
        store.current(),
      ]);
      const base = engineSnapshot.value || { base:null, data:null, prompt:null, failure:'read_failed' };
      const promptValue = prompt.value?.text;
      const lines = promptValue ? promptValue.split('\n').filter(line => line.trim()).length : null;
      const checkedAt = new Date().toTimeString().slice(0, 8);
      return {
        ...base,
        prompt: lines === null ? null : { lines },
        receipt: await engine.readReceipt(),
        checkedAt,
        changed: snapshot ? JSON.stringify([base.data?.tally, base.base, lines, base.failure]) !== JSON.stringify([snapshot.data?.tally, snapshot.base, snapshot.prompt?.lines, snapshot.failure]) : null,
      };
    }

    function refresh() {
      if (pending) return pending;
      clearTimeout(timer);
      pending = readSnapshot().then(next => {
        if (disposed) return;
        snapshot = next;
        publish(next);
        return next;
      }).finally(() => {
        pending = undefined;
        if (!disposed && feeds.size) { timer = setTimeout(refresh, 45000); timer.unref?.(); }
      });
      return pending;
    }

    function outcomeText(result, en, mode = 'apply') {
      const t = (zh, english) => en ? english : zh;
      const names = {
        no_base: t('没找到宿主 @deepseek-ai 目录，未改动任何文件', 'Host @deepseek-ai root not found; nothing was changed'),
        no_prompt: t('提示词为空，清洗未执行', 'Prompt is empty; nothing was applied'),
        locked: t('上一次维护还在进行，本次未启动', 'The previous maintenance run is still active'),
        running: t('正在执行，请稍等', 'Already running; wait for it to finish'),
        invalid_mode: t('操作类型无效', 'Invalid operation'),
        cancelled: t('已取消，未改动宿主', 'Cancelled; the host was left untouched'),
        error: t('执行失败，请查看回执', 'Failed; check the receipt'),
      };
      if (result.ok) {
        if (mode === 'revert') {
          const n = result.counts?.reverted || 0;
          return t(`还原完成，已恢复 ${n} 个文件，重启 DSH 生效`, `Reverted ${n} file(s); restart DSH to take effect`);
        }
        const hosts = result.receipt?.hosts?.length ? t(` · ${result.receipt.hosts.length} 个宿主`, ` · ${result.receipt.hosts.length} host(s)`) : '';
        return t(`清洗完成${hosts}，重启 DSH 生效`, `Applied${hosts}; restart DSH to take effect`);
      }
      return names[result.why] || t('操作未完成', 'Operation did not complete');
    }

    async function operate(mode, signal, en) {
      if (signal?.aborted) return { toast: transaction('cancelled', en) };
      const result = await engine.runOperation(mode, { signal });
      if (disposed) return { toast: outcomeText(result, en, mode) };
      const fresh = await readSnapshot({ fresh:true });
      snapshot = fresh;
      const patch = payload(fresh, en);
      publish(patch, en);
      const toast = outcomeText(result, en, mode);
      return { patch:{ ...patch, stateText: stateText(patch, fresh, toast, en) }, toast };
    }

    function transaction(why, en) {
      const t = (zh, english) => en ? english : zh;
      if (why === 'cancelled') return t('操作已取消', 'Cancelled');
      if (why === 'running') return t('正在执行，请稍等', 'Already running; wait for it to finish');
      if (why === 'idle') return t('当前没有正在执行的维护操作', 'No maintenance operation is running');
      return t('操作未完成', 'Operation did not complete');
    }

    const unregister = host.dshGo.panel('purge', {
      view: (scope, caps) => originalPanel(confirmations.has(key(scope)))(scope, caps),
      data(scope, emitFn, caps = {}) {
        const feed = { emit:emitFn, en:String(caps.locale || '').startsWith('en') };
        feeds.add(feed);
        if (snapshot) emit(feed, payload(snapshot, feed.en));
        void refresh();
        return () => { feeds.delete(feed); if (!feeds.size) { clearTimeout(timer); snapshot = undefined; } };
      },
      actions: {
        refresh: async (scope, event) => {
          const en = String(event?.locale || '').startsWith('en');
          if (pending) await pending;
          if (disposed || event?.signal?.aborted) return { toast:'操作已取消' };
          const fresh = await readSnapshot();
          if (!fresh) return { toast:'面板已关闭' };
          snapshot = fresh;
          const patch = payload(fresh, en);
          const t = (zh, english) => en ? english : zh;
          const toast = fresh.failure ? t('状态读取失败，请查看原因', 'State read failed; see the reason')
            : fresh.changed === false ? t('已刷新，数据无变化', 'Refreshed, no changes')
            : t('已更新面板数据', 'Panel updated');
          return { patch:{ ...patch, stateText: stateText(patch, fresh, toast, en) }, toast };
        },
        apply: (scope, event) => {
          const en = String(event?.locale || '').startsWith('en');
          if (engine.busy()) return { toast: transaction('running', en) };
          return {
            pending: { label: en ? 'Applying patches' : '正在清洗宿主', timeoutMs: 60000 },
            result: signal => operate('apply', signal, en),
          };
        },
        'cancel-operation': (scope, event) => {
          const en = String(event?.locale || '').startsWith('en');
          return { toast: engine.busy() ? transaction('running', en) : transaction('idle', en), refresh:true };
        },
        'copy-prompt': async () => {
          const text = await store.current().then(doc => doc?.text, () => null);
          if (!text) return { toast:'提示词是空的或尚未读取' };
          const copy = Array.from(text).slice(0, 8000).join('');
          return { copy, toast: copy.length < text.length ? '已复制前8000字' : '已复制' };
        },
        'copy-report': async () => {
          await refresh();
          if (!snapshot) return { toast:'还没读到数据' };
          const data = payload(snapshot, false);
          return {
            copy:[
              'dsh-purge',
              data.stateText,
              data.receiptError,
              `宿主 ${snapshot.base || '未找到'}`,
              `更新来源 ${data.sourceText}`,
              `运行 ${data.runningVersion} / 磁盘 ${data.diskVersion}`,
              `回执 ${data.receiptText} · ${data.operationText}`,
              data.endedText,
            ].filter(Boolean).join('\n').slice(0, 8000),
            toast:'报告已复制',
          };
        },
        'request-revert': scope => {
          if (confirmations.size >= 64) confirmations.delete(confirmations.values().next().value);
          confirmations.add(key(scope));
          return { refresh:true };
        },
        revert: (scope, event) => {
          const en = String(event?.locale || '').startsWith('en');
          const requested = confirmations.delete(key(scope));
          if (!requested || event?.value?.confirmed !== true) return { toast:'已取消', refresh:true };
          if (engine.busy()) return { toast: transaction('running', en), refresh:true };
          return {
            pending: { label: en ? 'Reverting patches' : '正在还原宿主', timeoutMs: 60000 },
            result: signal => operate('revert', signal, en),
          };
        },
      },
    });

    function dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      feeds.clear();
      confirmations.clear();
      snapshot = undefined;
      if (typeof unregister === 'function') unregister();
    }
    host.effect?.(() => dispose);
    return dispose;
  });
}
