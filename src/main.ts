import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { loadConfig, configSecrets } from './config.js';
import { StateStore } from './state.js';
import { Telegram, TelegramError } from './telegram.js';
import { Controller } from './controller.js';
import { ClaudeRunner } from './agent.js';
import { poll } from './polling.js';
import { UsageLedger } from './usage.js';
import { settingsLabel } from './settings.js';
import { ChatArchive } from './chats.js';
import { LiveSteerResponder } from './live-steer.js';
import { HaikuTitles } from './titles.js';
import { ResilientRunner } from './recovery.js';
import { acceptance } from './acceptance.js';
import { SharedMemory } from './memory.js';
import { diagnoseFailedSessions } from './diagnostics.js';
import { Automation } from './automation.js';
import { KeyPool, messageProbe } from './key-pool.js';
import { ModelCatalog, fetchModels } from './models.js';
import { PriceBook, fetchPricingPage } from './pricing.js';
import { UpdateClient, updateConfig } from './updater.js';
import { CrashJournal, type PreviousRun } from './crash-journal.js';
import { upgradeSelfCheck, updateVerdict } from './upgrade-check.js';
import { ResponsesBridge, routeLogWriter } from './bridge.js';
import { MiniMaxBridge } from './minimax-bridge.js';

/** W48-09: set once the data folder is known; process-level handlers append to it. */
let journal: CrashJournal | undefined;
/** A fatal line was already written, so the exit handler adds none. */
let fatalRecorded = false;
/** Startup getMe/getWebhookInfo tries on a network error (about 1 minute in total). */
const STARTUP_TELEGRAM_ATTEMPTS = 6;
/** SIGTERM/SIGINT arrived: errors while shutting down are not reported as a crash. */
let shutdownRequested = false;

async function main(): Promise<void> {
  const config = loadConfig();
  if (process.argv.includes('--check')) {
    console.log(`Configuration valid: ${settingsLabel(config)}, auto; private owner configured. No network calls made.`);
    return;
  }
  const minimaxBridge = config.brainMode === 'minimax' ? new MiniMaxBridge() : undefined;
  if (minimaxBridge) {
    await mkdir(path.join(config.dataDir, 'bot'), { recursive: true, mode: 0o700 });
    await minimaxBridge.start();
    config.minimaxBridge = minimaxBridge;
  }
  const bridge = !minimaxBridge && !config.apiKey && !config.oauthToken ? new ResponsesBridge(fetch, routeLogWriter(path.join(config.dataDir, 'bot', 'bridge-routes.jsonl'))) : undefined;
  if (bridge) {
    await mkdir(path.join(config.dataDir, 'bot'), { recursive: true, mode: 0o700 });
    await bridge.start();
    config.bridge = bridge;
  }
  for (const dir of ['home', 'claude', 'workspaces', 'bot']) await mkdir(path.join(config.dataDir, dir), { recursive: true, mode: 0o700 });
  journal = new CrashJournal(path.join(config.dataDir, 'bot', 'crash.log'), configSecrets(config));
  const previousRun: PreviousRun = journal.previousRun();
  journal.record('start');
  if (previousRun.abnormal) console.warn(`Previous run ended abnormally: ${previousRun.reason ?? 'unknown'}.`);
  const store = await StateStore.open(path.join(config.dataDir, 'bot', 'state.json'));
  const chats = new ChatArchive(path.join(config.dataDir, 'bot', 'chats'), configSecrets(config));
  const recovered = await chats.importHistory(path.join(config.dataDir, 'claude', 'projects'), [...(store.data.purgedSessions ?? []), ...store.data.conversations!.filter(s => s.trashedAt).map(s => s.id)]);
  for (const chat of recovered) {
    if (!store.data.conversations?.some(x => x.id === chat.id)) (store.data.conversations ??= []).push(chat);
  }
  await store.save();
  const memoryStats = await new SharedMemory(config.dataDir, configSecrets(config)).list();
  console.log(JSON.stringify({ event: 'memory_storage_ready', topics: memoryStats.totalTopics, bytes: memoryStats.totalBytes, applicationStorageCap: null }));
  try { for (const diagnostic of await diagnoseFailedSessions(config.dataDir, store.data)) console.log(JSON.stringify({ event: 'session_failure_diagnostic', ...diagnostic })); } catch { console.warn('Historical failure diagnostics unavailable; existing data is kept.'); }
  const ledger = await UsageLedger.open(path.join(config.dataDir, 'bot', 'usage.jsonl'));
  await ledger.importHistory(path.join(config.dataDir, 'claude', 'projects'));
  const totals = ledger.totals();
  console.log(`Usage ledger ready: sessions=${totals.sessions}; partial=${totals.partial}.`);
  const telegram = new Telegram(config.token, configSecrets(config));
  telegram.timeline = store;
  // A network blip right after a deploy (status 0: Telegram not reachable yet) must not kill the new version:
  // the startup calls are retried with backoff for about a minute before giving up.
  const startupCall = async <T,>(method: string): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try { return await telegram.call<T>(method); }
      catch (error) {
        if (!(error instanceof TelegramError) || error.code !== 0 || attempt >= STARTUP_TELEGRAM_ATTEMPTS) throw error;
        console.warn(`Telegram not reachable at startup (${method}, try ${attempt}/${STARTUP_TELEGRAM_ATTEMPTS}, network ${error.networkCode ?? 'unknown'}); retrying.`);
        await new Promise(resolve => setTimeout(resolve, Math.min(15_000, 2_000 * 2 ** (attempt - 1))));
      }
    }
  };
  await startupCall('getMe');
  const webhook = await startupCall<{ url?: string }>('getWebhookInfo');
  if (webhook.url) throw new Error('This bot already has a webhook. Remove it explicitly or use a dedicated bot before starting polling.');
  const keys = new KeyPool(config, store, messageProbe(ledger));
  await keys.initialize();
  console.log(`API key pool ready: configured=${keys.list().length}; automaticChecks=true.`);
  // Model list: refreshed at startup when stale and every 12 h; the last good copy or the built-in list is used meanwhile.
  const models = new ModelCatalog(store, config.modelFamilies, () => fetchModels((keys.selectedConfig() ?? config).apiKey));
  // Prices: the pricing page is read only when a current model has no saved price; a failure retries at the next check.
  ledger.prices = new PriceBook(store, () => fetchPricingPage());
  const checkPrices = () => ledger.prices.ensure([...models.current().values()].map(m => m.id)).catch(() => false);
  let announce = () => Promise.resolve();
  const refreshModels = () => { if (models.due()) void models.refresh().then(() => Promise.all([announce(), checkPrices()])).catch(() => {}); };
  refreshModels();
  const modelTimer = setInterval(refreshModels, 60 * 60_000); modelTimer.unref();
  // Claude only: the key pool rotates and rechecks Anthropic keys; API pauses and saved-task re-runs live in the controller.
  const claudeRunner = new ResilientRunner(config, store, undefined, undefined, keys);
  const controller = new Controller(config, store, telegram, claudeRunner, ledger, new HaikuTitles(config, ledger, undefined, () => keys.selectedConfig()), keys, undefined, new LiveSteerResponder(config, ledger, undefined, () => keys.selectedConfig()));
  controller.models = models;
  controller.crashJournal = journal;
  const updates = updateConfig(process.env); if (updates) controller.updates = new UpdateClient(updates);
  announce = () => controller.announceModelChanges().catch(() => {});
  const shutdown = new AbortController();
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    shutdown.abort();
    clearInterval(modelTimer);
    void keys.stop().catch(() => {});
    const forcedExit = setTimeout(() => { fatalRecorded = true; journal?.record('forced_exit', 'shutdown took longer than 25 s'); process.exit(1); }, 25_000);
    forcedExit.unref();
    void controller.stop().catch(() => {}).finally(() => clearTimeout(forcedExit));
  };
  // W48-09: a requested shutdown leaves a clean marker, so the next start knows this was not a crash.
  const onSignal = (signal: NodeJS.Signals) => { if (!stopping) journal?.record('clean_shutdown', signal); shutdownRequested = true; stop(); };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  process.on('exit', code => {
    if (stopping) return;
    console.error(`Worker exited without a shutdown request (code ${code}).`);
    if (!fatalRecorded) journal?.record('exit', `exit without a shutdown request (code ${code})`);
  });
  try {
    await controller.prepareSessions(shutdown.signal);
    const checkId = process.env.VERIFY_AGENT_CHECK_ID ?? 'initial-upgrade';
    // The new version after /update: Render sets RENDER_GIT_COMMIT for the running deploy.
    const runningCommit = process.env.RENDER_GIT_COMMIT?.trim();
    const updated = !!runningCommit && store.data.update?.targetCommit === runningCommit && !store.data.update.reportedAt;
    let agentPassed: boolean | undefined, unverified: string | undefined;
    if (process.env.VERIFY_AGENT_ON_UPGRADE === 'true'
      && (updated || !store.data.upgradeCheck?.attempted || (store.data.upgradeCheck.checkId ?? 'initial-upgrade') !== checkId)) {
      // Explicit rollout acceptance check; one short request, once per data disk.
      // Count its usage in the same ledger and never poll Telegram twice.
      store.data.upgradeCheck = { attempted: true, passed: false, checkId };
      await store.save();
      const dir = path.join(config.dataDir, 'bot', 'verification');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // R2-9: the probe runs through the key pool (selected key); acceptance/backup/API problems only make it unverified.
      const check = await upgradeSelfCheck({
        acceptance, backup: config.backupEncryptionKey ? () => controller.exportBackup() : undefined,
        runner: new ResilientRunner({ ...config, maxTurns: 5 }, store, c => new ClaudeRunner({ ...c, maxTurns: 5 }), 2000, keys),
        request: async () => {
          const checks = await StateStore.open(path.join(dir, 'state.json'));
          return { prompt: 'Deployment verification: call mcp__workspace__clock once, then mcp__workspace__validate_bill with one synthetic item: quantity 2, rate 10, amount 20, total 20, no uncertainty. Reply with the single word READY. Do not use other tools or read/change files.',
            cwd: dir, memoryEnabled: false,
            workspace: { root: dir, project: 'default', automation: new Automation(checks), deliver: async () => { throw new Error('Delivery is disabled for this probe.'); }, backup: async () => { throw new Error('Backup is disabled for this probe.'); } } };
        },
        onEvent: async event => {
          if (event.type === 'usage') await ledger.recordResult(event.session, event.id, event.models, event.cost);
          if (event.type === 'step') {
            await ledger.recordStep(event.session, event.id, event.model, event.usage, event.complete);
            if (typeof event.usage.speed === 'string') store.data.upgradeCheck!.actualSpeed = event.usage.speed;
          }
          if (event.type === 'speed') store.data.lastSpeed = event.state;
        },
      }).catch(() => ({ agentPassed: undefined, unverified: 'the self-check could not run', tools: new Set<string>(), speed: undefined }));
      const calledTools = check.tools;
      store.data.upgradeCheck.passed = store.data.upgradeCheck.actualSpeed === 'fast' && calledTools.has('mcp__workspace__clock') && calledTools.has('mcp__workspace__validate_bill');
      await store.save().catch(() => {});
      if (check.unverified) console.warn(`Upgrade model check unverified: ${check.unverified}. No automatic rollback.`);
      // Self-check after /update: only a failed agent run (not an API error) rolls back; speed is not required.
      if (updated) ({ agentPassed, unverified } = updateVerdict(check));
      console.log(`Upgrade model check: passed=${store.data.upgradeCheck.passed}; model=${config.model}; effort=${config.effort}; actualSpeed=${store.data.upgradeCheck.actualSpeed ?? 'unconfirmed'}.`);
      console.log(`Upgrade workspace tools: clock=${calledTools.has('mcp__workspace__clock')}; billValidation=${calledTools.has('mcp__workspace__validate_bill')}.`);
    }
    await telegram.call('setMyCommands', { commands: [
      { command: 'help', description: 'Commands and capabilities' },
      { command: 'menu', description: 'Open control panel' },
      { command: 'model', description: 'Choose AI model' },
      { command: 'efforts', description: 'Choose reasoning effort' },
      { command: 'fast', description: 'Fast mode on or off (supported models)' },
      { command: 'session', description: 'Saved chats and resume' },
      { command: 'rename', description: 'Rename the current chat' },
      { command: 'memory', description: 'Shared long-term memory' },
      { command: 'token', description: 'Lifetime tokens by model' },
      { command: 'cost', description: 'Lifetime estimated Claude cost' },
      { command: 'status', description: 'Current task and execution limits' },
      { command: 'stop', description: 'Stop current task' },
      { command: 'kill', description: 'Shut down Myra (bot, workers, schedules, all)' },
      { command: 'pc', description: 'Remote PC status / connect / disconnect' },
      { command: 'plan', description: 'Plan a task first, approve before changes' },
      { command: 'update', description: 'Update the bot to the newest main' },
      { command: 'de_update', description: 'Roll back the last update' },
      { command: 'new', description: 'Fresh conversation, keep files' },
      { command: 'fresh', description: 'New conversation with completed-work summary' },
      { command: 'project', description: 'Create or switch project' },
      { command: 'projects', description: 'Projects, archive, restore and Trash' },
      { command: 'files', description: 'List project files' },
      { command: 'get', description: 'Download a project file' },
      { command: 'batch', description: 'Collect photos and files in a batch' },
      { command: 'process', description: 'Process waiting photos and files' },
      { command: 'queue', description: 'Tasks, priority, pause and retry' },
      { command: 'schedules', description: 'Reminders and recurring tasks' },
      { command: 'background', description: 'Background scripts, output and stop controls' },
      { command: 'clock', description: 'Current India time' },
      { command: 'games', description: 'Quiz, rapid fire, tic tac toe, hangman' },
      { command: 'trash', description: 'Restore deleted chats within 48 hours' },
      { command: 'backup', description: 'Encrypted export and restore' },
      { command: 'health', description: 'API, Telegram, disk and queue health' },
      { command: 'keys', description: 'API key status and recovery history' },
    ], scope: { type: 'chat', chat_id: config.owner } }).catch(() => {});
    await telegram.call('setChatMenuButton', { chat_id: config.owner, menu_button: { type: 'commands' } }).catch(() => {});
    await controller.cleanIndicators();
    if (process.env.RESET_CHAT_ON_UPGRADE === 'true' && !store.data.chatUiResetDone) {
      const cleared = await telegram.clear(config.owner, true);
      delete store.data.sessions[store.data.project];
      store.data.chatUiResetDone = true;
      await store.save();
      console.log(`Telegram upgrade reset: cleared=${cleared}; recoveredChats=${recovered.length}.`);
      if (!cleared) await telegram.send(config.owner, 'Your new chat is ready. Telegram could not remove some older messages. Saved chats are in Sessions.');
    }
    await controller.menu();
    // Config, state and Telegram checks passed to get here.
    if (updated) {
      await controller.reportUpdate(runningCommit, agentPassed);
      if (unverified) await telegram.send(config.owner, `Agent self-check unverified: ${unverified}. No automatic rollback was made; /de_update goes back if anything looks wrong.`).catch(() => {});
    }
    await announce();
    void checkPrices();
    await controller.restartNotice(previousRun).catch(() => {});
    console.log('Private Telegram worker started.');
    controller.start();
    keys.start();
    // Every background timer is unref'd, so an update handler awaiting one of them could let Node
    // exit silently with polling unfinished. This handle keeps the worker alive until shutdown.
    keepAlive = setInterval(() => {}, 2 ** 30);
    await poll(telegram, store, message => controller.handle(message), shutdown.signal, callback => controller.callback(callback), async (_failures, outage) => {
      await telegram.send(config.owner, `Telegram connection recovered after ${Math.ceil(outage.durationMs / 1000)}s. Queued work and stored files are preserved. Check /health for the latest status.`);
    }, { onConflict: () => telegram.send(config.owner, 'Another process is polling this bot (Telegram 409 conflict: a second getUpdates poller or a webhook uses the bot token). This bot keeps running and retries with backoff, but new messages may be delayed. Stop the other process (for example a bot clone or script started with MYRA_TELEGRAM_BOT_TOKEN) or remove its webhook.') }, answer => controller.pollAnswer(answer));
  } finally {
    clearInterval(keepAlive);
    stop();
    await controller.stop();
    await keys.stop();
    await bridge?.stop();
    await minimaxBridge?.stop();
  }
}

// Never let Node dump an error object (it may carry request secrets); log only its name and code frames.
function crashLine(kind: string, error: unknown): string {
  const frames = error instanceof Error ? (error.stack ?? '').split('\n').filter(line => /^\s+at /.test(line)).slice(0, 3).map(line => line.trim().replace(/\(.*[\\/]((?:src|dist)[\\/][^)]+)\)/, '($1)')).join(' | ') : '';
  return `${kind}: ${error instanceof Error ? error.name : typeof error}${frames ? ' ' + frames : ''}`;
}
process.on('unhandledRejection', error => { console.error(crashLine('Unhandled async error; the worker keeps running', error)); journal?.record('unhandledRejection', error); });
process.on('uncaughtException', error => { console.error(crashLine('Uncaught error; the worker restarts', error)); fatalRecorded = true; journal?.record('uncaughtException', error); process.exit(1); });

main().catch(error => {
  if (!fatalRecorded && !shutdownRequested) { fatalRecorded = true; journal?.record('fatal', error); }
  // Never dump SDK, fetch, or Telegram error objects containing request secrets.
  if (error instanceof TelegramError) console.error(`${error.message} Network: ${error.networkCode ?? 'none'}.`);
  else if (error instanceof Error && /^(Set |Invalid TELEGRAM|CLAUDE_|MAX_|JOB_TIMEOUT|This bot already|Cannot load bot state)/.test(error.message)) console.error(error.message);
  else console.error('Startup/runtime failed. Check configuration, credentials and persistent storage.');
  process.exitCode = 1;
});
