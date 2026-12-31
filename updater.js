// 启动时静默检查 GitHub 最新 Release：只有确实存在正式新版本才通知窗口弹窗。
// 断网 / 超时 / 被限流 / 解析异常一律只写日志，不影响播放，也不弹错误框。
// 不做后台自动下载或自动安装：用户点击“前往更新”后直接打开 Releases 网页手动下载。
'use strict';

const RELEASE_API = 'https://api.github.com/repos/HaiSeaman/BBPlayer/releases/latest';
const RELEASES_URL = 'https://github.com/HaiSeaman/BBPlayer/releases/latest';
const REQUEST_HEADERS = { 'User-Agent': 'BBPlayer', Accept: 'application/vnd.github+json' };

// 版本号按数字段比较（1.10.3.1 > 1.10.3、1.9.10 > 1.9.9）；
// 忽略 v 前缀与 +build 构建元数据；带 -alpha/-beta/-rc 等预发布后缀时视作非正式版不提醒
function isPrereleaseTag(v) {
  const s = String(v || '').trim().replace(/^v/i, '');
  const withoutBuild = s.split('+')[0];
  return withoutBuild.includes('-');
}

function parseVersion(v) {
  return String(v || '').trim().replace(/^v/i, '').split(/[-+]/)[0]
    .split('.').map((n) => parseInt(n, 10) || 0);
}

function isNewer(remote, current) {
  if (!remote || isPrereleaseTag(remote)) return false;
  const a = parseVersion(remote);
  const b = parseVersion(current);
  const len = Math.max(a.length, b.length, 3);
  for (let i = 0; i < len; i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

function isSafeHttpsUrl(url) {
  try {
    return new URL(String(url || '')).protocol === 'https:';
  } catch (_) {
    return false;
  }
}

async function fetchLatestRelease() {
  const { net } = require('electron');
  // 超时保护：GitHub 不可达时不要一直挂着
  const res = await net.fetch(RELEASE_API, { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
  return res.json();
}

// 固定打开仓库 Releases 最新版页面：不直接使用网络返回的 URL，避免接口被篡改跳转钓鱼页
function openReleasesPage() {
  if (!isSafeHttpsUrl(RELEASES_URL)) return false;
  const { shell } = require('electron');
  shell.openExternal(RELEASES_URL).catch((err) => {
    console.warn('[BBPlayer] 打开更新页面失败:', err && err.message);
  });
  return true;
}

function pickAliveWindow(preferredWin, BrowserWindow) {
  if (preferredWin && !preferredWin.isDestroyed()) return preferredWin;
  const list = BrowserWindow.getAllWindows();
  return list.find((w) => w && !w.isDestroyed()) || null;
}

async function checkForUpdates(win) {
  try {
    const { app, BrowserWindow } = require('electron');
    const current = app.getVersion();
    const release = await fetchLatestRelease();
    if (!release || !release.tag_name || release.draft || release.prerelease) return;
    if (!isNewer(release.tag_name, current)) return;

    const targetWin = pickAliveWindow(win, BrowserWindow);
    if (!targetWin || !targetWin.webContents || targetWin.webContents.isDestroyed()) return;

    const payload = {
      current: String(current || '').trim().replace(/^v/i, ''),
      latest: String(release.tag_name).trim().replace(/^v/i, '')
    };
    const send = () => {
      if (!targetWin.isDestroyed() && targetWin.webContents && !targetWin.webContents.isDestroyed()) {
        targetWin.webContents.send('update-available', payload);
      }
    };
    if (targetWin.webContents.isLoading()) {
      targetWin.webContents.once('did-finish-load', send);
    } else {
      send();
    }
  } catch (e) {
    // 检查更新只算锦上添花，任何失败都静默跳过
    console.warn('[BBPlayer] 检查更新失败（已忽略）:', e && e.message);
  }
}

module.exports = { RELEASES_URL, checkForUpdates, isNewer, isSafeHttpsUrl, openReleasesPage };
