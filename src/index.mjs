import { loadConfig } from './config.mjs';
import { Logger } from './logger.mjs';
import { ServerState } from './state.mjs';
import { ShellExecutor } from './executor.mjs';
import { createApiServer } from './api-server.mjs';
import { createDashboardServer } from './dashboard-server.mjs';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`\x1b[31m[启动失败]\x1b[0m ${err.message}`);
  process.exit(1);
}

const logger = new Logger(config.logsDir, {
  retentionDays: config.logRetentionDays,
});
const state = new ServerState(config, logger);
const executor = new ShellExecutor(config, logger);

const apiServer = createApiServer({ state, logger, executor });
const dashboardServer = createDashboardServer({ state, logger, executor });

function printBanner() {
  const snap = state.getSnapshot();
  console.log('');
  console.log('========================================================================');
  console.log('  Muse AI Local MCP Server 已启动');
  console.log('------------------------------------------------------------------------');
  console.log(`  Tailscale API : ${snap.apiUrl}  (仅私有网络可达)`);
  console.log(`  本地控制台 UI : ${snap.dashboardUrl}  (仅本机浏览器访问)`);
  console.log(`  当前项目目录  : ${snap.activeRoot}`);
  console.log(`  日志落盘目录  : ${snap.logsDir}`);
  console.log('------------------------------------------------------------------------');
  console.log(`  只读 Token (x-token)       : ${snap.readToken}`);
  console.log(`  写入 Token (x-write-token) : ${snap.writeToken}`);
  console.log(`  写入权限: ${snap.writeEnabled ? '开启' : '关闭'} | Shell 执行权限: ${snap.execEnabled ? '开启' : '关闭'}`);
  console.log('========================================================================');
  console.log('  提示: 打开本地控制台可一键复制给大肥鱼、热切换项目目录、实时查看 Shell 日志');
  console.log('  按 Ctrl+C 停止服务。');
  console.log('');
}

let readyCount = 0;
function onReady() {
  readyCount += 1;
  if (readyCount === 2) {
    printBanner();
    logger.info('system', '服务启动完成', {
      apiUrl: `http://${config.bind}:${config.port}`,
      dashboardUrl: `http://${config.dashboardHost}:${config.dashboardPort}`,
      root: state.activeRoot,
    });
  }
}

apiServer.on('error', (err) => {
  logger.error('system', `API 服务监听失败 (${config.bind}:${config.port}): ${err.message}`);
  process.exit(1);
});

dashboardServer.on('error', (err) => {
  logger.error(
    'system',
    `控制台服务监听失败 (${config.dashboardHost}:${config.dashboardPort}): ${err.message}`
  );
  process.exit(1);
});

apiServer.listen(config.port, config.bind, onReady);
dashboardServer.listen(config.dashboardPort, config.dashboardHost, onReady);

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.warn('system', `收到 ${signal} 信号，正在优雅关闭服务...`);
  executor.killAll();
  apiServer.close();
  dashboardServer.close();
  setTimeout(() => process.exit(0), 300).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
