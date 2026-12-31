// 端到端接线对账（零依赖，与 verify-exts.js / verify-converter.js / verify-renderer.js 同风格）
// 用法：node verify-wiring.js
//
// 为什么要有它：这个项目是"零构建"的 Electron 应用——主进程、preload、渲染进程、
// 打包清单、HTML 之间的契约全靠手写字符串对齐，没有任何类型系统或打包器帮忙检查。
// 一旦对不上，症状往往是**运行时的静默失效**（调了个不存在的 API → 抛异常被吞掉；
// 监听了主进程从不发送的通道 → 回调永不触发；打包漏了一个文件 → 安装后才崩），
// 而这些都极难靠"打开软件点一点"发现。这里把五组契约全部机器化对账。
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = __dirname;
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const mainSrc = read('main.js');
const preSrc = read('preload.js');
const renSrc = read('renderer.js');
const htmlSrc = read('index.html');
const pkg = JSON.parse(read('package.json'));

// 1) 打包清单必须覆盖所有运行必需文件（漏一个就是"安装后才崩"）
const REQUIRED_IN_PACKAGE = [
  'main.js', 'preload.js', 'renderer.js', 'converter.js', 'updater.js', 'index.html',
  'shared-video-exts.js', 'shared-subtitle-exts.js', 'package.json'
];
const missingPacked = REQUIRED_IN_PACKAGE.filter(f => !pkg.build.files.includes(f));
assert.deepStrictEqual(missingPacked, [], `打包清单 build.files 缺少运行必需文件: ${missingPacked.join(', ')}`);
assert.ok(fs.existsSync(path.join(ROOT, pkg.main)), `package.json 的 main 指向的文件不存在: ${pkg.main}`);

// 2) 主进程 require 的本地模块必须都存在
const mainRequires = [...mainSrc.matchAll(/require\('(\.\/[^']+)'\)/g)].map(m => m[1]);
const missingDeps = mainRequires.filter((m) => {
  const p = path.join(ROOT, m);
  return !fs.existsSync(p) && !fs.existsSync(p + '.js');
});
assert.deepStrictEqual(missingDeps, [], `主进程依赖缺失: ${missingDeps.join(', ')}`);

// 3) renderer 调用的 electronAPI 方法，preload 必须真的暴露了
const exposed = new Set([...preSrc.matchAll(/^\s{2}([A-Za-z_]\w*):/gm)].map(m => m[1]));
const called = new Set([...renSrc.matchAll(/electronAPI\.([A-Za-z_]\w*)/g)].map(m => m[1]));
const notExposed = [...called].filter(c => !exposed.has(c));
assert.deepStrictEqual(notExposed, [], `renderer 调用了 preload 未暴露的 API: ${notExposed.join(', ')}`);

// 4) IPC 通道对账：preload 发的通道主进程要处理；preload 监听的通道主进程要发
const handled = new Set([
  ...[...mainSrc.matchAll(/ipcMain\.handle\('([^']+)'/g)].map(m => m[1]),
  ...[...mainSrc.matchAll(/ipcMain\.on\('([^']+)'/g)].map(m => m[1])
]);
const sent = new Set([...(mainSrc + '\n' + read('updater.js')).matchAll(/webContents\.send\('([^']+)'/g)].map(m => m[1]));
const invoked = new Set([
  ...[...preSrc.matchAll(/invoke\('([^']+)'/g)].map(m => m[1]),
  ...[...preSrc.matchAll(/ipcRenderer\.send\('([^']+)'/g)].map(m => m[1])
]);
const listened = new Set([...preSrc.matchAll(/makeIdempotentSubscriber\('([^']+)'\)/g)].map(m => m[1]));
const noHandler = [...invoked].filter(c => !handled.has(c));
assert.deepStrictEqual(noHandler, [], `preload 发出但主进程没有处理器的通道（调用会挂住/报错）: ${noHandler.join(', ')}`);
const noSender = [...listened].filter(c => !sent.has(c));
assert.deepStrictEqual(noSender, [], `preload 监听但主进程从不发送的通道（回调永不触发）: ${noSender.join(', ')}`);

// 5) HTML 引用的本地资源必须存在
const htmlRefs = [...htmlSrc.matchAll(/src="([^"]+)"/g)].map(m => m[1]).filter(s => !/^https?:/.test(s));
const missingRefs = htmlRefs.filter(r => !fs.existsSync(path.join(ROOT, r)));
assert.deepStrictEqual(missingRefs, [], `index.html 引用了不存在的文件: ${missingRefs.join(', ')}`);

// 6) 主进程两条"容易改回去"的防御性修复，用静态契约盯住
//    —— 它们都不会报错、只会让用户遇到"关不掉窗口"/"文件莫名消失"，必须有人看着。
{
  // 6b) 目录扫描深度超限必须标记 truncated：此前直接 return，深层视频静默消失，
  //     用户以为"文件夹就这些片子"，而数量触顶却会如实提示 —— 两种"没扫全"应同等待遇。
  const walkIdx = mainSrc.indexOf('async function walk(dir, depth)');
  assert.ok(walkIdx > 0, '必须能找到 scanDirectorySafe 的 walk 函数');
  const walkBody = mainSrc.slice(walkIdx, walkIdx + 400);
  const depthReturnIdx = walkBody.indexOf('if (depth > maxDepth)');
  assert.ok(depthReturnIdx >= 0, '必须能找到深度上限判断');
  const depthBlock = walkBody.slice(depthReturnIdx, depthReturnIdx + 80);
  assert.ok(/truncated = true/.test(depthBlock),
    '目录扫描深度超限时必须置 truncated=true（否则深层视频静默丢失，用户不会知道）');
}

// 7) 控制栏收起时必须关掉毛玻璃（GPU 开销约束，用静态契约盯住）
//    —— 毛玻璃 backdrop-filter 在背后画面变化时每帧都要重算；视频播放期控制栏若一直亮着，
//       它就是持续 GPU 开销。收起态（.hide）必须显式置 backdrop-filter: none。
//    这条规则只在 .hide 生效，静态截图/肉眼打开页面都验不出来，必须用契约盯住。
{
  const hideIdx = htmlSrc.indexOf('#controls-overlay.hide');
  assert.ok(hideIdx > 0, '必须能找到 #controls-overlay.hide 规则（控制栏收起态）');
  const hideBlock = htmlSrc.slice(hideIdx, hideIdx + 600);
  const blockEnd = hideBlock.indexOf('}');
  assert.ok(blockEnd > 0, '#controls-overlay.hide 规则必须有完整的 { } 块');
  assert.ok(/backdrop-filter:\s*none/.test(hideBlock.slice(0, blockEnd)),
    '控制栏收起(.hide)时必须 backdrop-filter: none（否则播放期毛玻璃每帧重算，白白烧 GPU）');
  // 同时盯住：renderer 的 play 事件必须真的调用自动收起函数（改了 CSS 却没接线 = 白改）
  assert.ok(/hideControlsIfUnused/.test(renSrc), 'renderer 必须定义并调用 hideControlsIfUnused（播放开始自动收起控制栏）');
  const playIdx = renSrc.indexOf("video.addEventListener('play'");
  assert.ok(playIdx > 0, '必须能找到 video 的 play 监听');
  assert.ok(/hideControlsIfUnused\(\)/.test(renSrc.slice(playIdx, playIdx + 800)),
    'video 的 play 监听里必须调用 hideControlsIfUnused()，否则控制栏永远不自动收起');
}

// 8) 本轮审查修复的 4 条"改了但容易改回去"的问题，用静态契约盯住
{
  // 8a) loadWindowState 的尺寸钳制必须**无条件**执行。
  //     可见性校验会 delete x/y；若尺寸钳制挂在 hasPos 条件里，最需要钳制的场景反而被跳过。
  const hasPosIdx = mainSrc.indexOf('const hasPos');
  const clampMatch = /state\.width = Math\.max\([^;]*Math\.min\(state\.width, wa\.width\)/.exec(mainSrc);
  const clampIdx = clampMatch ? clampMatch.index : -1;
  const posGuardIdx = mainSrc.indexOf('if (hasPos) {');
  assert.ok(hasPosIdx > 0 && clampIdx > 0 && posGuardIdx > 0, '必须能找到 hasPos / 尺寸钳制 / hasPos 分支');
  assert.ok(clampIdx < posGuardIdx, '尺寸钳制必须排在 if (hasPos) 之前（无条件执行），否则存档位置无效时窗口会宽出屏幕、关不掉');
  assert.ok(/screen\.getPrimaryDisplay\(\)\.workArea/.test(mainSrc), 'x/y 被删时必须退回主显示器工作区钳制尺寸');
  // 8b) keydown 不得对 button 一刀切放行（否则点过按钮后方向键/F11/S/M 全部失效）
  assert.ok(!/'input, button, textarea, select'/.test(renSrc),
    'keydown 不能把 button 一并 return（按钮聚焦会吞掉全部快捷键）');
  assert.ok(/closest\('button'\)\s*&&\s*\(e\.code === 'Space' \|\| e\.code === 'Enter'\)/.test(renSrc),
    'button 只应在 Space/Enter 上让行（避免与按钮自身 click 双重触发）');
  // 8c) 程序化挪窗不得写进窗口状态记忆
  assert.ok(/programmaticMoveTargets/.test(mainSrc), '必须存在 programmaticMoveTargets（区分程序化挪窗与用户挪窗）');
  assert.ok(!/win\.on\('move', scheduleStateSave\)/.test(mainSrc),
    "move 不能无条件 scheduleStateSave（换片自动贴合的位置会覆盖用户偏好）");
  // 8d) 多文件开窗（second-instance / 冷启动）必须同样受窗口上限约束
  //     统计前先剥掉注释：注释里提到常量名不算真实守卫，避免"删了守卫还剩 5 处"的假绿
  const mainCode = mainSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const limitUses = (mainCode.match(/MAX_PLAYER_WINDOWS/g) || []).length;
  assert.ok(limitUses >= 5, `代码里 MAX_PLAYER_WINDOWS 至少要在 5 处被引用（定义 1 + openInNewWindow 2 + second-instance 1 + 冷启动 1），实际 ${limitUses}`);
  // 8e) 多余导出已移除（内部仍在使用这些常量，只是不再对外暴露）
  const convSrc = read('converter.js');
  const expIdx = convSrc.indexOf('module.exports = {');
  assert.ok(expIdx > 0, '必须能找到 converter.js 的 module.exports');
  const expBlock = convSrc.slice(expIdx, convSrc.indexOf('};', expIdx));
  for (const sym of ['NATIVE_CONTAINERS', 'OK_VIDEO', 'OK_AUDIO', 'PIPELINE_VERSION']) {
    assert.ok(!expBlock.includes(sym), `${sym} 不应再出现在导出里（无任何消费者）`);
  }
  assert.ok(expBlock.includes('NATIVE_EXTS'), 'NATIVE_EXTS 必须保留导出（verify-converter.js 在用）');
}

// 9) 更新检查：只做后台静默比对并打开固定 Releases 网页手动下载（不做自动下载/安装）。
//    验证版本比较纯函数、安全跳转边界，以及主进程/渲染端接线。
{
  const updater = require('./updater');
  assert.strictEqual(updater.RELEASES_URL, 'https://github.com/HaiSeaman/BBPlayer/releases/latest',
    '跳转地址必须是主人指定的 Releases 最新版页面');
  assert.strictEqual(updater.isNewer('1.10.0', '1.9.2'), true, '1.10.0 应比 1.9.2 新');
  assert.strictEqual(updater.isNewer('1.9.10', '1.9.9'), true, '1.9.10 应比 1.9.9 新（按数字段比较）');
  assert.strictEqual(updater.isNewer('1.10.3.1', '1.10.3'), true, '4 段修订号也应正确识别为新版本');
  assert.strictEqual(updater.isNewer('v1.9.3', '1.9.2'), true, 'v 前缀与稍高版本应判定为新');
  assert.strictEqual(updater.isNewer('1.9.2', '1.9.2'), false, '同版本必须判定为无更新（否则每次启动都弹窗）');
  assert.strictEqual(updater.isNewer('1.9.1', '1.9.2'), false, '旧版本不能判定为新');
  assert.strictEqual(updater.isNewer('1.10.5-beta', '1.10.4'), false, '预发布版本不应提醒普通用户更新');
  assert.strictEqual(updater.isNewer('1.10.5+build.1', '1.10.4'), true, '纯构建元数据不应被误判为预发布版');
  assert.strictEqual(updater.isSafeHttpsUrl('https://github.com/a/b'), true, 'https URL 应放行');
  assert.strictEqual(updater.isSafeHttpsUrl('http://github.com/a/b'), false, 'http 非加密 URL 必须拒绝');
  assert.strictEqual(updater.isSafeHttpsUrl('javascript:alert(1)'), false, '危险伪协议必须拒绝');
  assert.strictEqual(updater.isSafeHttpsUrl(''), false, '空 URL 必须拒绝');
  assert.ok(/updater\.checkForUpdates\(mainWindow\)/.test(mainSrc),
    'main.js 启动流程必须真的调用 updater.checkForUpdates(mainWindow)');
  assert.ok(/ipcMain\.on\('updater:openReleases'/.test(mainSrc) && /updater\.openReleasesPage\(\)/.test(mainSrc),
    'main.js 必须通过受信任 IPC 打开固定 Releases 页面');
  assert.ok(/activePreparePath/.test(mainSrc),
    'main.js media:prepare 必须用 activePreparePath 挡住过期兜底 force 请求串台');
  const upSrc = read('updater.js');
  assert.ok(/shell\.openExternal\(RELEASES_URL\)/.test(upSrc),
    'updater 必须使用写死的 RELEASES_URL 打开浏览器（不直接使用网络返回的 URL）');
  assert.ok(!/createWriteStream|app\.relaunch|spawn\(|pickAsset/.test(upSrc),
    'updater 不应再保留自动下载/安装/重启逻辑');
  assert.ok(/update-available/.test(upSrc) && /onUpdateAvailable/.test(renSrc) && /openReleasesPage/.test(renSrc),
    '主进程更新提醒与渲染端弹窗按钮必须完整接线');
}

// 10) 本次全局优化新增的关键防御、缓存与界面同步契约
{
  const convSrc = read('converter.js');
  assert.ok(/programmaticResizeTargets/.test(mainSrc) && /cachedDisplayUnion/.test(mainSrc),
    'main.js 必须保留精确缩放比对表 programmaticResizeTargets 与工作区缓存 cachedDisplayUnion');
  assert.ok(!/existsSync\(/.test(mainSrc.slice(mainSrc.indexOf("ipcMain.handle('file:findCover'"), mainSrc.indexOf("ipcMain.handle('file:findCover'") + 1200)),
    'file:findCover 不得回退为串行同步 existsSync 检查');
  assert.ok(/availablePending/.test(convSrc) && /encodersPending/.test(convSrc) && /activeProbes/.test(convSrc),
    'converter.js 必须保留并发检测去重与在途探测进程登记');
  assert.ok(!/fs\.existsSync/.test(convSrc), 'converter.js cleanup/缓存检查不得使用阻塞 fs.existsSync');
  assert.ok(/id="custom-subtitle-text"\s+class="hidden"/.test(htmlSrc) && /#custom-subtitle-text\.hidden/.test(htmlSrc),
    'index.html 字幕占位节点必须使用 .hidden 类控制初态');
  assert.ok(!/customSubtitle\.style\.display/.test(renSrc) && /customSubtitle\.classList/.test(renSrc),
    'renderer.js 必须统一通过 classList(.hidden) 显隐字幕，不可再混写 style.display');
  assert.ok(/transform:\s*translateX\(100%\)/.test(htmlSrc) && !/right:\s*-320px/.test(htmlSrc),
    '播放列表抽屉必须使用 GPU 合成 transform 位移');
  // 启动期不得做非必要重活：不预探测 ffmpeg、不在启动阶段创建 AudioContext
  assert.ok(!/converter\.isAvailable\(\)/.test(mainSrc),
    '启动流程不得预探测 ffmpeg（converter.prepare 首次真正需要转换时再惰性检查）');
  assert.ok(/setTimeout\(\(\) => converter\.cleanup\(true\),/.test(mainSrc),
    '转换缓存清理必须延后执行（不得在启动关键路径同步发起）');
  assert.ok(!/scheduleAudioPipelineInit/.test(renSrc) && /function ensureAudioPipeline\(\)/.test(renSrc),
    '音频增益管线必须由 ensureAudioPipeline 在首次播放/调音量时惰性建立，启动阶段不得自动创建 AudioContext');
  // 空状态必须自带主题底色（否则浅色主题的深色文字叠在纯黑 video 上看不见）
  assert.ok(/#empty-state\s*\{[\s\S]{0,260}background-color:\s*var\(--bg-obsidian\)/.test(htmlSrc),
    '#empty-state 必须铺满并带主题底色（浅色主题下空状态文字不能叠在纯黑 video 上）');
  // 空状态铺满整窗，绝不能带 OS 级 -webkit-app-region: drag：实测（WM_NCHITTEST）它会盖住
  // 标题栏的 no-drag，让右上角最小化/最大化/关闭命中成 HTCAPTION（点击被吞、窗口按钮全失效）。
  // 拖拽必须走 renderer.js 的 bindWindowDrag（并与 .empty-actions 排除按钮区）。
  const emptyStateRule = /#empty-state\s*\{([\s\S]*?)\}/.exec(htmlSrc);
  assert.ok(emptyStateRule, '必须能找到 #empty-state 的 CSS 规则块');
  const emptyStateDecls = emptyStateRule[1].replace(/\/\*[\s\S]*?\*\//g, ''); // 去注释只看真实声明
  assert.ok(/-webkit-app-region:\s*no-drag/.test(emptyStateDecls),
    '#empty-state 必须为 no-drag（整窗 drag 会吞掉标题栏窗口按钮点击）');
  assert.ok(!/-webkit-app-region:\s*drag\b/.test(emptyStateDecls),
    '#empty-state 规则内不得出现 -webkit-app-region: drag（会让右上角窗口按钮点不动）');
  assert.ok(/bindWindowDrag\(emptyState,\s*\{[\s\S]{0,200}empty-actions/.test(renSrc),
    '空状态背景必须用 bindWindowDrag 拖窗，并排除 .empty-actions 按钮区');
  // 减少动态效果时必须限制无限动画只跑一次，否则 0.01ms 无限循环会每帧乱跳
  assert.ok(/animation-iteration-count:\s*1\s*!important/.test(htmlSrc),
    'prefers-reduced-motion 必须把 animation-iteration-count 压到 1（避免无限动画被加速成逐帧乱跳）');
  // 隐藏的标题栏/功能栏/抽屉必须移出 Tab 顺序（visibility: hidden），防止误触隐藏按钮
  assert.ok(/visibility:\s*hidden/.test(htmlSrc) && /#titlebar\.hide[\s\S]{0,160}visibility:\s*hidden/.test(htmlSrc),
    '隐藏的标题栏/功能栏/抽屉必须设置 visibility:hidden，避免键盘 Tab 聚焦隐藏按钮误触发');
  // main.js 竞态与窗口状态保护
  assert.ok(/prepareSeq\.get\(key\) !== mySeq/.test(mainSrc),
    'media:prepare 必须用请求序号挡住 await 期间被更新的选择取代的旧请求（否则旧片会抢跑转码/串台进度）');
  assert.ok(/isMaximized\(\) \|\| win\.isMinimized\(\)/.test(mainSrc),
    '窗口状态落盘对最大化/最小化都要用 getNormalBounds（最小化 getBounds 是占位坐标，会丢记住的位置）');
  assert.ok(/resolveMediaPath\(arg, workingDirectory\)/.test(mainSrc),
    'second-instance 必须按发起实例的工作目录解析相对路径');
  // 文档声称第 10 节守护的几类关键约束，逐条补真（避免文档写了、测试没测）
  assert.ok(/content-visibility:\s*auto/.test(htmlSrc), '播放列表条目必须启用 content-visibility: auto');
  assert.ok(/audioCtxIdleTimer/.test(renSrc) && /audioCtx\.suspend\(\)/.test(renSrc),
    'AudioContext 暂停 8 秒自动挂起机制必须存在');
  assert.ok(/dataset\.historyPath/.test(renSrc) && /playlistItemsContainer\.addEventListener\('click'/.test(renSrc),
    '历史视图必须走列表容器单一事件委托（dataset.historyPath）');
  const writeSyncCount = (mainSrc.match(/writeFileSync\(/g) || []).length;
  assert.ok(writeSyncCount <= 1, `主进程只允许关窗时窗口状态同步落盘（writeFileSync 至多 1 处），实际 ${writeSyncCount} 处`);
  // Issue #1：禁止回退为 win.setPosition（Electron v44.7.0 内部调 SetBounds(pos, GetSize())，非整数 DPI 会越拖越大）
  const mainCodeNoComments = mainSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/\.setPosition\s*\(/.test(mainCodeNoComments),
    'main.js 不得再调用 win.setPosition（会触发非整数 DPI 下尺寸累积变大，统一用基准宽高 + setBounds）');
  for (const sym of ['windowLogicalSizes', 'userResizingWindows', 'inProgrammaticMove', 'getStableWindowSize']) {
    assert.ok(mainCodeNoComments.includes(sym), `main.js 必须保留基准尺寸防漂移机制符号: ${sym}`);
  }
  const moveIdx = mainCodeNoComments.indexOf("ipcMain.on('window-move'");
  assert.ok(moveIdx > 0, '必须能找到 window-move 处理器');
  const moveBody = mainCodeNoComments.slice(moveIdx, moveIdx + 900);
  assert.ok(!/win\.getBounds\s*\(/.test(moveBody) && /win\.setBounds\s*\(/.test(moveBody),
    'window-move 必须使用基准宽高调用 setBounds，不得每帧重读 win.getBounds()');
}

console.log(`[OK] 端到端接线对账通过：打包清单 ${REQUIRED_IN_PACKAGE.length} 个必需文件齐全；` +
  `renderer 调用的 ${called.size} 个 API 全部已暴露；` +
  `IPC 通道 ${invoked.size} 发/${listened.size} 收全部对得上；` +
  `HTML 引用 ${htmlRefs.length} 个本地资源均存在；` +
  `全部防御性修复与架构契约到位`);
