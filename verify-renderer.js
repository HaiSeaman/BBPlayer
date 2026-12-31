// renderer.js 无界面自检（零依赖，与 verify-exts.js / verify-converter.js 同风格）
// 用法：node verify-renderer.js
//
// 为什么要有它：renderer.js 是 index.html 底部**同步执行的经典脚本**，2500+ 行、
// 单文件策略，没有任何模块化边界可以单独 require 进来测。一旦顶层脚本求值时抛错
// （例如本项目踩过的暂时性死区 TDZ），整块界面逻辑静默失效，而"打开软件看一眼"
// 这种人工验证既不可靠也没法回归。
//
// 做法：用 Node 的 vm 模块 + 一套 DOM/Electron 桩，**真实执行 renderer.js 的顶层脚本**
// 与后续事件回调，再用断言检查行为。测的是真代码，不是复制出来的副本。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0;
const failures = [];
function ok(name, fn) {
  try {
    fn();
    passed++;
    console.log('[通过] ' + name);
  } catch (e) {
    failures.push({ name, err: e });
    console.log('[失败] ' + name + '\n        ' + (e && e.message));
  }
}
async function okAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log('[通过] ' + name);
  } catch (e) {
    failures.push({ name, err: e });
    console.log('[失败] ' + name + '\n        ' + (e && e.message));
  }
}

const ROOT = __dirname;
const RENDERER_SRC = fs.readFileSync(path.join(ROOT, 'renderer.js'), 'utf8');

// ============ DOM / Electron 桩 ============

// 一个最小可用的元素桩：支持 classList / dataset / style / 事件 / 子元素查询
function makeElement(tag = 'div', id = '') {
  const el = {
    tagName: String(tag).toUpperCase(),
    id,
    children: [],
    parentNode: null,
    dataset: {},
    _classes: new Set(),
    _attrs: {},
    _listeners: {},
    style: {
      _props: {},
      setProperty(k, v) { this._props[k] = v; },
      removeProperty(k) { delete this._props[k]; },
      getPropertyValue(k) { return this._props[k]; }
    },
    _text: '',
    title: '',
    value: '',
    src: '',
    width: 0,
    height: 0,
    clientWidth: 1280,
    clientHeight: 720,
    offsetWidth: 1280,
    offsetHeight: 720,
    // 事件
    addEventListener(type, fn) {
      (this._listeners[type] = this._listeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = this._listeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatch(type, ev) {
      const arr = (this._listeners[type] || []).slice();
      const event = Object.assign({
        type,
        target: this,
        preventDefault() {},
        stopPropagation() {},
        clientX: 0, clientY: 0, buttons: 0,
        ctrlKey: false, altKey: false, metaKey: false, shiftKey: false
      }, ev || {});
      for (const fn of arr) fn(event);
      return event;
    },
    // 选择器：只支持本桩用得到的几种形式
    querySelector(sel) { return queryIn(this, sel); },
    querySelectorAll(sel) { return queryAllIn(this, sel); },
    closest(sel) {
      let node = this;
      while (node) {
        if (matches(node, sel)) return node;
        node = node.parentNode;
      }
      return null;
    },
    contains(other) {
      let node = other;
      while (node) {
        if (node === this) return true;
        node = node.parentNode;
      }
      return false;
    },
    appendChild(child) {
      // 语义对齐真实浏览器：DocumentFragment 被挂载时是其子节点平铺进容器（renderPlaylist 依赖）
      if (child && child.tagName === 'FRAGMENT') {
        for (const c of [...child.children]) this.appendChild(c);
        child.children.length = 0;
        return child;
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      child.parentNode = null;
      return child;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, right: this.clientWidth, bottom: this.clientHeight, width: this.clientWidth, height: this.clientHeight };
    },
    getContext() { return makeCanvasCtx(); },
    toBlob(cb) { cb({ arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) }); },
    focus() {},
    click() { this.dispatch('click'); },
    setAttribute(k, v) { this._attrs = this._attrs || {}; this._attrs[k] = String(v); },
    getAttribute(k) { return (this._attrs && this._attrs[k]) || null; },
    matches(sel) { return matches(this, sel); },
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v); },
    // innerHTML 语义对齐真实浏览器：任何赋值都替换全部子节点（空列表占位 div / 全量重建都依赖）
    get innerHTML() { return this._innerHTML || ''; },
    set innerHTML(v) {
      this._innerHTML = String(v);
      this.children.length = 0;
      if (this._innerHTML) {
        // 非空 innerHTML：合成一个占位子节点，保持 children 数量语义
        const ph = makeElement('span', '');
        ph._text = this._innerHTML;
        this.children.push(ph);
      }
    },
    set className(v) {
      this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
    },
    get className() { return [...this._classes].join(' '); }
  };
  el.classList = {
    add: (...cs) => cs.forEach(c => el._classes.add(c)),
    remove: (...cs) => cs.forEach(c => el._classes.delete(c)),
    toggle: (c, force) => {
      const want = force === undefined ? !el._classes.has(c) : !!force;
      if (want) el._classes.add(c); else el._classes.delete(c);
      return want;
    },
    contains: (c) => el._classes.has(c)
  };
  return el;
}

function matches(el, sel) {
  if (!el || !sel) return false;
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) return el._classes.has(sel.slice(1));
  return el.tagName === sel.toUpperCase();
}

// 支持 '#id'、'.class'、'tag'，以及逗号分隔的多选择器
function queryAllIn(root, sel) {
  const parts = String(sel).split(',').map(s => s.trim()).filter(Boolean);
  const out = [];
  const walk = (node) => {
    for (const c of node.children) {
      if (parts.some(p => matches(c, p))) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}
function queryIn(root, sel) { return queryAllIn(root, sel)[0] || null; }

function makeCanvasCtx() {
  return {
    save() {}, restore() {}, translate() {}, rotate() {}, scale() {},
    clearRect() {}, fillRect() {}, drawImage() {},
    beginPath() {}, fill() {}, roundRect() {},
    createLinearGradient() { return { addColorStop() {} }; },
    getImageData(x, y, w, h) { return { data: new Uint8ClampedArray(w * h * 4).fill(128) }; },
    fillStyle: '', globalAlpha: 1
  };
}

// video 元素：renderer.js 大量依赖它的属性与事件
function makeVideoElement() {
  const el = makeElement('video', 'main-video');
  const state = {
    paused: true, ended: false, currentTime: 0, duration: 0,
    videoWidth: 0, videoHeight: 0, playbackRate: 1, volume: 1,
    webkitAudioDecodedByteCount: 0
  };
  Object.defineProperties(el, {
    paused: { get: () => state.paused, set: v => { state.paused = v; } },
    ended: { get: () => state.ended, set: v => { state.ended = v; } },
    currentTime: { get: () => state.currentTime, set: v => { state.currentTime = v; } },
    duration: { get: () => state.duration, set: v => { state.duration = v; } },
    videoWidth: { get: () => state.videoWidth, set: v => { state.videoWidth = v; } },
    videoHeight: { get: () => state.videoHeight, set: v => { state.videoHeight = v; } },
    playbackRate: { get: () => state.playbackRate, set: v => { state.playbackRate = v; } },
    volume: { get: () => state.volume, set: v => { state.volume = v; } },
    webkitAudioDecodedByteCount: { get: () => state.webkitAudioDecodedByteCount, set: v => { state.webkitAudioDecodedByteCount = v; } }
  });
  el.play = () => { state.paused = false; el.dispatch('play'); return Promise.resolve(); };
  el.pause = () => { state.paused = true; el.dispatch('pause'); };
  el.load = () => {};
  el._state = state;
  return el;
}

// 假 Web Audio：只实现 renderer.js 用到的节点，并记录构造次数与增益目标值
function makeFakeAudioContext() {
  const state = { instances: 0, gainTargets: [], gainValuesAtApply: [], sources: 0, resumes: 0, suspends: 0, last: null };
  class FakeAudioContext {
    constructor() {
      state.instances++;
      state.last = this;
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
    }
    createMediaElementSource() { state.sources++; return { connect() {} }; }
    createGain() {
      const gain = {
        value: 1,
        cancelScheduledValues() {},
        setTargetAtTime(v) {
          state.gainTargets.push(v);
          state.gainValuesAtApply.push(gain.value); // 应用目标前的当前增益值（查首次是否从 1.0 滑到目标）
        }
      };
      return { gain, connect() {} };
    }
    createAnalyser() { return { fftSize: 0, smoothingTimeConstant: 0, frequencyBinCount: 0, connect() {} }; }
    createDynamicsCompressor() {
      const param = () => ({ setValueAtTime() {} });
      return { threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(), connect() {} };
    }
    resume() { state.resumes++; this.state = 'running'; return Promise.resolve(); }
    suspend() { state.suspends++; this.state = 'suspended'; return Promise.resolve(); }
  }
  return { FakeAudioContext, state };
}

// ============ 构建执行环境 ============

function buildEnv(opts = {}) {
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement('div', id));
    return elements.get(id);
  };

  const documentElement = makeElement('html');
  const body = makeElement('body');

  const document = {
    documentElement,
    body,
    _listeners: {},
    getElementById: (id) => (id === 'main-video' ? videoEl : byId(id)),
    createElement: (tag) => (tag === 'video' ? makeVideoElement() : makeElement(tag)),
    createDocumentFragment: () => makeElement('fragment'),
    querySelector: (sel) => {
      if (sel === '#main-video') return videoEl;
      if (sel.startsWith('#')) return byId(sel.slice(1));
      return queryIn(body, sel);
    },
    querySelectorAll: (sel) => (sel.startsWith('#') ? [byId(sel.slice(1))].filter(Boolean) : queryAllIn(body, sel)),
    addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const arr = this._listeners[type];
      if (arr) { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1); }
    },
    dispatch(type, ev) {
      for (const fn of (this._listeners[type] || []).slice()) fn(Object.assign({ type, target: body, preventDefault() {}, stopPropagation() {} }, ev || {}));
    }
  };

  const videoEl = makeVideoElement();

  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
    clear: () => storage.clear(),
    _dump: () => Object.fromEntries(storage)
  };

  // IPC 记录器：测试据此断言 renderer 究竟请求了什么
  const ipcCalls = [];
  const ipcHandlers = {
    // 扩展名桩直接用共享模块（单一事实来源）：避免测试里再手抄一份、源清单改了测试还绿
    getVideoExtensions: () => Promise.resolve(opts.extensions || {
      ...require('./shared-video-exts.js'),
      subtitle: require('./shared-subtitle-exts.js')
    }),
    prepareMedia: (p, f) => { ipcCalls.push(['prepareMedia', p, f]); return Promise.resolve(opts.prepareMedia ? opts.prepareMedia(p, f) : 'file:///D:/v/a.mp4'); },
    probeMedia: (p) => { ipcCalls.push(['probeMedia', p]); return Promise.resolve(opts.probeMedia ? opts.probeMedia(p) : null); },
    findCover: (p) => { ipcCalls.push(['findCover', p]); return Promise.resolve(null); },
    readTextFile: (p) => { ipcCalls.push(['readTextFile', p]); return Promise.resolve(opts.readTextFile ? opts.readTextFile(p) : null); },
    decodeSubtitleBuffer: (b) => { ipcCalls.push(['decodeSubtitleBuffer']); return Promise.resolve(opts.decodeSubtitleBuffer ? opts.decodeSubtitleBuffer(b) : ''); },
    openFileDialog: () => Promise.resolve(opts.openFileDialog ? opts.openFileDialog() : null),
    openSubtitleDialog: () => { ipcCalls.push(['openSubtitleDialog']); return Promise.resolve(opts.openSubtitleDialog ? opts.openSubtitleDialog() : null); },
    openFolderDialog: () => Promise.resolve(opts.openFolderDialog ? opts.openFolderDialog() : null),
    saveScreenshot: () => Promise.resolve(true),
    isFullScreen: () => Promise.resolve(false),
    resizeToVideo: () => Promise.resolve(true),
    minimizeWindow() {}, maximizeWindow() {}, closeWindow() {}, fullscreenWindow() {},
    openInNewWindow: (p) => { ipcCalls.push(['openInNewWindow', p]); },
    moveWindow() {},
    getFilePath: (f) => (opts.getFilePath ? opts.getFilePath(f) : (f && f._path) || ''),
    onOpenFile: (cb) => { subscribers.openFile = cb; },
    onConvertProgress: (cb) => { subscribers.convertProgress = cb; },
    onConvertFailed: (cb) => { subscribers.convertFailed = cb; },
    onWindowMinimized: (cb) => { subscribers.windowMinimized = cb; },
    onWindowRestored: (cb) => { subscribers.windowRestored = cb; },
    onUpdateAvailable: (cb) => { subscribers.updateAvailable = cb; },
    openReleasesPage: () => { ipcCalls.push(['openReleasesPage']); }
  };
  const subscribers = {};

  const electronAPI = new Proxy({}, {
    get(_, prop) {
      if (prop in ipcHandlers) return ipcHandlers[prop];
      return () => Promise.resolve(null);
    }
  });

  const timers = { timeouts: new Map(), intervals: new Map(), nextId: 1 };
  const windowListeners = {};
  let rafId = 1;

  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {} },
    document,
    localStorage,
    setTimeout: (fn, ms) => { const id = timers.nextId++; timers.timeouts.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timers.timeouts.delete(id); },
    setInterval: (fn, ms) => { const id = timers.nextId++; timers.intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { timers.intervals.delete(id); },
    requestAnimationFrame: (fn) => { const id = rafId++; Promise.resolve().then(() => fn()); return id; },
    cancelAnimationFrame: () => {},
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL() {} },
    File: class File {
      constructor(parts, name) { this.name = name; this.size = 1; this.type = ''; this._parts = parts; }
      arrayBuffer() { return Promise.resolve(new ArrayBuffer(4)); }
    },
    TextDecoder: require('util').TextDecoder,
    Uint8Array, Uint8ClampedArray, ArrayBuffer, Set, Map, Promise, Math, Date, JSON, Number, String, Boolean, Object, Array, Error, parseInt, parseFloat, isFinite, isNaN,
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 720,
    screenX: 0,
    screenY: 0,
    AudioContext: opts.AudioContext, // 默认不给 Web Audio：验证降级路径
    addEventListener(type, fn) { (windowListeners[type] = windowListeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const arr = windowListeners[type];
      if (arr) { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1); }
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.electronAPI = electronAPI;
  sandbox.window.electronAPI = electronAPI;

  return { sandbox, elements, byId, videoEl, ipcCalls, subscribers, timers, storage, document, windowListeners };
}

// 执行 renderer.js 顶层脚本，返回环境
function loadRenderer(opts = {}) {
  const env = buildEnv(opts);
  const context = vm.createContext(env.sandbox);
  env.context = context;
  try {
    vm.runInContext(RENDERER_SRC, context, { filename: 'renderer.js' });
  } catch (e) {
    env.topLevelError = e;
  }
  return env;
}

// 读取 renderer.js 顶层 let/const 变量的当前值（vm 的全局词法作用域访问方式）
function readVar(env, name) {
  return vm.runInContext(name, env.context);
}
function callFn(env, expr) {
  return vm.runInContext(expr, env.context);
}
// 执行到期的 setTimeout 回调（桩里的定时器不会自己跑，测试据此驱动异步分支）
function runTimers(env, maxDelay = Infinity) {
  let ran = 0;
  const entries = [...env.timers.timeouts.entries()].sort((a, b) => a[1].ms - b[1].ms);
  for (const [id, t] of entries) {
    if (t.ms <= maxDelay) {
      env.timers.timeouts.delete(id);
      t.fn();
      ran++;
    }
  }
  return ran;
}
function hasTimer(env, ms) {
  for (const t of env.timers.timeouts.values()) if (t.ms === ms) return true;
  return false;
}

// ============ 第一组：顶层脚本必须无错执行（TDZ / ReferenceError 门禁） ============

console.log('=== renderer.js 顶层脚本执行 ===');

const bootEnv = loadRenderer();
ok('顶层脚本求值全程无异常（挡住暂时性死区 TDZ 这类静默失效）', () => {
  if (bootEnv.topLevelError) {
    throw new Error(`${bootEnv.topLevelError.constructor.name}: ${bootEnv.topLevelError.message}`);
  }
});

// restoreSettings 是最容易踩 TDZ 的地方：它在脚本求值阶段同步执行，
// 一旦它抛错就被自身 try/catch 吞掉，导致其后所有设置恢复静默失效。
ok('设置恢复链路真的跑完了（音量/倍速/字号都从存档恢复，而不是中途抛错中断）', () => {
  const storage = new Map();
  storage.set('bb_player_settings', JSON.stringify({
    volume: 1.5, speed: 1.25, subtitleOffset: 2, subtitleFontSize: 30,
    subtitleVisible: false, playMode: 'random', appearance: 'light'
  }));
  const env = buildEnv();
  env.sandbox.localStorage.getItem = (k) => (storage.has(k) ? storage.get(k) : null);
  const context = vm.createContext(env.sandbox);
  let err = null;
  try { vm.runInContext(RENDERER_SRC, context, { filename: 'renderer.js' }); } catch (e) { err = e; }
  if (err) throw new Error('顶层执行抛错: ' + err.message);

  // 逐个断言"恢复点之后"的状态，任一处中断都会被这条抓住
  assert.strictEqual(vm.runInContext('masterVolume', context), 1.5, '音量未恢复（恢复链路后半段被异常中断）');
  assert.strictEqual(vm.runInContext('currentSpeed', context), 1.25, '倍速未恢复');
  assert.strictEqual(vm.runInContext('subtitleOffset', context), 2, '字幕偏移未恢复');
  assert.strictEqual(vm.runInContext('currentSubtitleFontSize', context), 30, '字幕字号未恢复');
  assert.strictEqual(vm.runInContext('isSubtitleVisible', context), false, '字幕显隐未恢复');
  assert.strictEqual(vm.runInContext('playMode', context), 'random', '播放模式未恢复');
  assert.strictEqual(env.sandbox.document.documentElement.dataset.theme, 'light', '外观主题未恢复');
  // 菜单文案同步（位于 applyMasterVolume 之后，最能说明"整条链路跑完"）
  assert.strictEqual(env.byId('btn-toggle-sub').textContent, '显示字幕', '字幕开关文案未同步');
  assert.strictEqual(env.byId('btn-speed').textContent, '1.25x', '倍速按钮文案未同步');
});

ok('存档数据损坏时不会抛错，且非法值被钳制回安全范围', () => {
  const storage = new Map();
  storage.set('bb_player_settings', JSON.stringify({ volume: 999, speed: -5, subtitleFontSize: 9999, subtitleOffset: 9999 }));
  const env = buildEnv();
  env.sandbox.localStorage.getItem = (k) => (storage.has(k) ? storage.get(k) : null);
  const context = vm.createContext(env.sandbox);
  vm.runInContext(RENDERER_SRC, context, { filename: 'renderer.js' });
  assert.strictEqual(vm.runInContext('masterVolume', context), 2, '音量上限应钳到 2');
  assert.strictEqual(vm.runInContext('currentSpeed', context), 1, '非法倍速应保持默认 1');
  assert.strictEqual(vm.runInContext('currentSubtitleFontSize', context), 48, '字号上限应钳到 48');
  assert.strictEqual(vm.runInContext('subtitleOffset', context), 60, '偏移上限应钳到 60');
});

ok('启动阶段不创建 AudioContext，首次播放/调音量时才惰性建立音频增益管线', () => {
  const fake = makeFakeAudioContext();
  const env = buildEnv({ AudioContext: fake.FakeAudioContext });
  env.sandbox.localStorage.setItem('bb_player_settings', JSON.stringify({ volume: 0.3 }));
  const context = vm.createContext(env.sandbox);
  env.context = context;
  vm.runInContext(RENDERER_SRC, context, { filename: 'renderer.js' });
  assert.strictEqual(fake.state.instances, 0, '启动阶段不得创建 AudioContext（否则首帧后卡顿 80~90ms）');
  env.videoEl.play();
  assert.strictEqual(fake.state.instances, 1, '首次播放应建立音频增益管线');
  assert.strictEqual(fake.state.sources, 1, '同一个 video 的音源只能绑定一次');
  assert.strictEqual(fake.state.gainTargets[0], 0.3, '恢复出来的 30% 音量必须作用到 gainNode');
  assert.strictEqual(fake.state.gainValuesAtApply[0], 0.3,
    '首次应用前增益初值必须已对齐存档音量，不能从 1.0 滑到 0.3（否则低音量/静音用户首播会爆音）');
  callFn(env, 'updateVolume(1.5)');
  assert.strictEqual(fake.state.instances, 1, '再次调音量不得重复创建 AudioContext');
  assert.ok(fake.state.gainTargets.includes(1.5), '150% 增益档位必须真正作用到 gainNode');
});

ok('暂停休眠后调音量不唤醒 AudioContext，恢复播放时才唤醒', () => {
  const fake = makeFakeAudioContext();
  const env = buildEnv({ AudioContext: fake.FakeAudioContext });
  env.context = vm.createContext(env.sandbox);
  vm.runInContext(RENDERER_SRC, env.context, { filename: 'renderer.js' });
  env.videoEl.play();
  env.videoEl.pause();
  runTimers(env, 8000);
  assert.strictEqual(fake.state.suspends, 1, '暂停满 8 秒应自动挂起 AudioContext');
  const resumesBefore = fake.state.resumes;
  callFn(env, 'updateVolume(0.3)');
  assert.strictEqual(fake.state.resumes, resumesBefore, '暂停态调音量不得唤醒已休眠的 AudioContext');
  assert.strictEqual(fake.state.last.state, 'suspended');
  env.videoEl.play();
  assert.ok(fake.state.resumes > resumesBefore, '恢复播放时必须重新唤醒 AudioContext');
});

// ============ 第二组：纯逻辑函数 ============

console.log('\n=== 纯逻辑 ===');

ok('formatTime：Infinity / NaN / 负数都兜底，不产生 "Infinity:NaN:NaN"', () => {
  const f = callFn(bootEnv, 'formatTime');
  assert.strictEqual(f(Infinity), '00:00');
  assert.strictEqual(f(NaN), '00:00');
  assert.strictEqual(f(-5), '00:00');
  assert.strictEqual(f(0), '00:00');
  assert.strictEqual(f(65), '01:05');
  assert.strictEqual(f(3661), '01:01:01');
});

ok('formatSpeed：1.25x 不被四舍五入成 1.3x', () => {
  const f = callFn(bootEnv, 'formatSpeed');
  assert.strictEqual(f(1), '1.0x');
  assert.strictEqual(f(1.25), '1.25x');
  assert.strictEqual(f(0.5), '0.5x');
  assert.strictEqual(f(3), '3.0x');
});

ok('parseSubtitleTime：常见与畸形时间轴都能解析或明确判废', () => {
  const f = callFn(bootEnv, 'parseSubtitleTime');
  assert.strictEqual(f('00:00:01,500'), 1.5);
  assert.strictEqual(f('00:00:01.500'), 1.5);
  assert.strictEqual(f('01:02:03'), 3723);
  assert.strictEqual(f('01:30'), 90, 'mm:ss 应补齐为 0:01:30');
  assert.strictEqual(f('00:00:05.5'), 5.5, '毫秒不足三位应右侧补零');
  assert.ok(Number.isNaN(f('')), '空串应判废');
  assert.ok(Number.isNaN(f('abc')), '非数字应判废');
  assert.ok(Number.isNaN(f('00:xx:01,000')), '分钟非数字应判废');
  // VTT 时间轴常带位置参数，取第一段
  assert.strictEqual(f('00:00:02.000 align:start position:0%'), 2);
});

ok('stripInlineTags：剥离 SRT/VTT 内联标签，但不误伤正文比较符号', () => {
  const f = callFn(bootEnv, 'stripInlineTags');
  assert.strictEqual(f('<i>斜体</i>'), '斜体');
  assert.strictEqual(f('<font color="#fff">彩色</font>'), '彩色');
  assert.strictEqual(f('a < b 且 c > d'), 'a < b 且 c > d', '数学比较符号必须保留');
});

ok('stripAssTags：剥离 ASS 覆盖标签并把 \\N 换成换行', () => {
  const f = callFn(bootEnv, 'stripAssTags');
  assert.strictEqual(f('{\\pos(1,2)}你好'), '你好');
  assert.strictEqual(f('第一行\\N第二行'), '第一行\n第二行');
});

ok('randomIndexExcluding：列表只有 1 项时返回 0，不会返回 undefined', () => {
  const env = loadRenderer();
  vm.runInContext('playlist = [{key:"a",name:"a",target:"a"}]', env.context);
  assert.strictEqual(callFn(env, 'randomIndexExcluding(0)'), 0);
  vm.runInContext('playlist = [{key:"a"},{key:"b"},{key:"c"}]', env.context);
  for (let i = 0; i < 30; i++) {
    const r = callFn(env, 'randomIndexExcluding(1)');
    assert.ok(r === 0 || r === 2, '随机结果必须排除传入的索引，实际得到 ' + r);
  }
});

ok('findActiveSubtitle：二分命中与重叠时间轴向前回扫', () => {
  const env = loadRenderer();
  vm.runInContext(`
    currentSubtitleData = [
      { start: 0, end: 10, text: '长字幕跨全段' },
      { start: 1, end: 2, text: 'A' },
      { start: 3, end: 4, text: 'B' },
      { start: 20, end: 21, text: 'C' }
    ];
  `, env.context);
  const find = callFn(env, 'findActiveSubtitle');
  // 重叠场景：起点回扫必须能找到那条"长字幕"
  assert.strictEqual(find(1.5).text, 'A', '短字幕应优先命中（回扫取最近起点）');
  assert.strictEqual(find(3.5).text, 'B');
  assert.strictEqual(find(5).text, '长字幕跨全段', '只有长字幕覆盖该时刻时必须回扫命中');
  assert.strictEqual(find(20.5).text, 'C');
  assert.strictEqual(find(100), null, '无字幕覆盖时应返回 null');
});

// 注：isAudioExt 依赖经 IPC 异步下发的扩展名清单，必须等它落地后才能测（见下方异步段）

ok('canOpenInNewWindow：只认盘符与 UNC 路径', () => {
  const f = callFn(bootEnv, 'canOpenInNewWindow');
  assert.strictEqual(f('D:\\v\\a.mp4'), true);
  assert.strictEqual(f('\\\\nas\\share\\a.mp4'), true);
  assert.strictEqual(f('a.mp4'), false, '相对路径不能在新窗口打开');
  assert.strictEqual(f(''), false);
});

// ============ 第三组：字幕加载（manualSubtitleFor 拦截） ============

console.log('\n=== 字幕加载 ===');

const SUB_SRT = '1\n00:00:01,000 --> 00:00:03,000\n第一句\n\n2\n00:00:04,000 --> 00:00:06,000\n第二句\n';

// 等到扩展名清单（IPC 异步下发）真的落地，否则概率性地测到空清单
async function waitForExtensions(env) {
  for (let i = 0; i < 50; i++) {
    const list = readVar(env, 'mediaExtensions');
    if (list && Array.isArray(list.audio) && list.audio.length > 0 && Array.isArray(list.subtitle) && list.subtitle.length > 0) return list;
    await new Promise(r => setTimeout(r, 2));
  }
  throw new Error('扩展名清单未下发（桩环境异常），无法继续');
}

async function audioExtTest() {
  const env = loadRenderer();
  await waitForExtensions(env);
  ok('isAudioExt / mediaExtOf：音频扩展名判断不受路径中的点干扰', () => {
    const isAudio = callFn(env, 'isAudioExt');
    assert.strictEqual(isAudio('D:\\music\\song.mp3'), true);
    assert.strictEqual(isAudio('D:\\music\\song.MP3'), true, '大写扩展名也要认出');
    assert.strictEqual(isAudio('D:\\v\\clip.mp4'), false);
    assert.strictEqual(isAudio(''), false);
    assert.strictEqual(isAudio(null), false);
    const extOf = callFn(env, 'mediaExtOf');
    assert.strictEqual(extOf('D:\\a.b\\movie'), '', '目录名含点不算扩展名');
    assert.strictEqual(extOf('D:\\a\\movie.MKV'), 'mkv');
  });
}

async function subtitleTest() {
  // 场景：先拖入一个字幕（manualSubtitleFor 被设为当前视频），
  // 再从菜单里手动选择另一个字幕文件 —— 用户主动操作必须生效。
  const env = loadRenderer({
    readTextFile: () => SUB_SRT,
    openSubtitleDialog: () => 'D:\\v\\another.srt'
  });
  await waitForExtensions(env);

  // 建立"当前正在播放的视频"
  vm.runInContext(`
    currentFilePath = 'D:\\\\v\\\\movie.mp4';
    hasRealPath = true;
    isVideoLoaded = true;
  `, env.context);
  // 模拟"用户拖入过字幕"：manualSubtitleFor 已指向当前视频
  vm.runInContext(`manualSubtitleFor = currentFilePath;`, env.context);

  // 走菜单加载路径
  env.byId('btn-load-sub').dispatch('click');
  await new Promise(r => setTimeout(r, 30));

  const data = readVar(env, 'currentSubtitleData');
  assert.ok(Array.isArray(data) && data.length === 2,
    '菜单里手动选择的字幕必须能被加载（实际加载到 ' + (data ? data.length : 0) + ' 条）—— ' +
    '被 manualSubtitleFor 的"同名字幕自动加载"拦截误伤了');

  // 反面：该标记仍然要保护"手动配好的字幕不被同名字幕自动加载顶掉"
  const env2 = loadRenderer({ readTextFile: () => SUB_SRT });
  await waitForExtensions(env2);
  vm.runInContext(`
    currentFilePath = 'D:\\\\v\\\\movie.mp4';
    hasRealPath = true;
    isVideoLoaded = true;
    manualSubtitleFor = currentFilePath;
  `, env2.context);
  await callFn(env2, 'checkAndAutoLoadSubtitles')('D:\\v\\movie');
  assert.strictEqual(readVar(env2, 'currentSubtitleData').length, 0,
    '手动配过字幕的视频，同名字幕自动加载必须让位（手动优先契约）');

  return env;
}

// ============ 第四组：播放列表与失败熔断 ============

console.log('\n=== 播放列表 ===');

async function playlistTest() {
  const env = loadRenderer({ prepareMedia: () => 'file:///D:/v/a.mp4' });
  await new Promise(r => setTimeout(r, 10));

  ok('addFilesToPlaylist：同批次重复与跨批次重复都被去重', () => {
    vm.runInContext('playlist = []; currentPlaylistIndex = -1; isVideoLoaded = false;', env.context);
    const add = callFn(env, 'addFilesToPlaylist');
    assert.strictEqual(add(['D:\\v\\a.mp4', 'D:\\v\\a.mp4', 'D:\\v\\b.mp4']), 2, '同一批次内的重复必须拦掉');
    assert.strictEqual(add(['D:\\v\\a.mp4']), 0, '已在列表中的必须拦掉');
    assert.strictEqual(readVar(env, 'playlist').length, 2);
  });

  ok('removePlaylistItem：删除当前项之前的条目后，当前索引正确左移', () => {
    vm.runInContext(`
      playlist = [{key:'a',name:'a',target:'a'},{key:'b',name:'b',target:'b'},{key:'c',name:'c',target:'c'}];
      currentPlaylistIndex = 2;
    `, env.context);
    callFn(env, 'removePlaylistItem')(0);
    assert.strictEqual(readVar(env, 'currentPlaylistIndex'), 1, '删掉前面的条目后，当前索引必须减 1，否则高亮会指错条目');
    assert.strictEqual(readVar(env, 'playlist').length, 2);
    assert.strictEqual(callFn(env, 'playlistItemsContainer.children.length'), 2,
      '删除条目后 DOM 必须同步缩到 2 条（增量渲染改造后删除走全量重建路径）');
  });

  ok('removePlaylistItem：删掉最后一条后进入空状态，不残留索引', () => {
    vm.runInContext(`
      playlist = [{key:'a',name:'a',target:'a'}];
      currentPlaylistIndex = 0;
    `, env.context);
    callFn(env, 'removePlaylistItem')(0);
    assert.strictEqual(readVar(env, 'playlist').length, 0);
    assert.strictEqual(readVar(env, 'currentPlaylistIndex'), -1, '列表空了索引必须复位为 -1');
  });

  ok('removePlaylistItem：删除失败过的条目会解除拉黑，重新添加可正常播放', () => {
    vm.runInContext(`
      playlist = [{key:'a',name:'a',target:'a'},{key:'b',name:'b',target:'b'}];
      currentPlaylistIndex = 0;
      failedPlaylistKeys.clear(); failedPlaylistKeys.add('b');
    `, env.context);
    callFn(env, 'removePlaylistItem')(1);
    assert.strictEqual(readVar(env, 'failedPlaylistKeys').has('b'), false, '删掉的条目必须解除失败标记');
  });

  ok('均衡器暂停指示只标在当前条目上（不把整个列表容器标成暂停）', () => {
    // 造一个真实的两条列表 DOM
    const container = env.byId('playlist-items');
    container.children.length = 0;
    const mk = (active) => {
      const el = makeElement('div', '');
      el._classes.add('playlist-item');
      if (active) el._classes.add('active');
      container.appendChild(el);
      return el;
    };
    const first = mk(true);
    const second = mk(false);
    vm.runInContext(`
      playlist = [{key:'a',name:'a',target:'a'},{key:'b',name:'b',target:'b'}];
      currentPlaylistIndex = 0;
    `, env.context);

    env.videoEl._state.paused = true;
    callFn(env, 'syncPlaylistPauseIndicator')();
    assert.strictEqual(container.classList.contains('is-paused'), false,
      'is-paused 不能挂在列表容器上——那会让全列表每条（500 条=1500 个元素）的动画样式全部重算');
    assert.strictEqual(first.classList.contains('is-paused'), true, '暂停时当前条目应标记暂停');
    assert.strictEqual(second.classList.contains('is-paused'), false, '非当前条目不该带暂停标记');

    env.videoEl._state.paused = false;
    callFn(env, 'syncPlaylistPauseIndicator')();
    assert.strictEqual(first.classList.contains('is-paused'), false, '播放中当前条目应恢复跳动');
  });

  ok('syncPlaylistPauseIndicator：列表重建后暂停状态能重新挂上（新条目不能丢标记）', () => {
    // 模拟"暂停状态下切换了条目"：新 active 条目上必须重新出现暂停标记
    const container = env.byId('playlist-items');
    container.children.length = 0;
    const a = makeElement('div', ''); a._classes.add('playlist-item');
    const b = makeElement('div', ''); b._classes.add('playlist-item'); b._classes.add('active');
    container.appendChild(a); container.appendChild(b);
    env.videoEl._state.paused = true;
    callFn(env, 'syncPlaylistPauseIndicator')();
    assert.strictEqual(b.classList.contains('is-paused'), true, '重建/切换后新条目必须带上暂停标记，否则暂停时均衡器仍在空转');
    assert.strictEqual(a.classList.contains('is-paused'), false, '旧条目必须清掉标记');
  });

  ok('skipPlaylist：未播放任何条目时按"上一个"不会跳到错误的条目', () => {
    vm.runInContext(`
      playlist = [{key:'a',name:'a',target:'a'},{key:'b',name:'b',target:'b'}];
      currentPlaylistIndex = -1;
      playMode = 'list-loop';
    `, env.context);
    // 用真实函数跑：playPlaylistItem 会调用 loadAndPlayVideo（异步），这里只检查索引参数
    vm.runInContext(`
      _testPlayedIndex = null;
      loadAndPlayVideo = async (t) => { _testPlayedIndex = t; };
    `, env.context);
    callFn(env, 'skipPlaylist')(-1);
    const idx = readVar(env, '_testPlayedIndex');
    assert.strictEqual(idx, 'b', 'currentPlaylistIndex=-1 时按"上一个"应落到末尾条目，实际 ' + idx);
  });

  return env;
}

// ============ 第五组：运行时兜底与状态机 ============

console.log('\n=== 运行时兜底 ===');

async function fallbackTest() {
  // 注意：这两个用例的 fn 是 async，必须走 okAsync（旧的 ok() 不 await，断言失败会被吞成
  // unhandled rejection，测试照样显示"通过"）
  await okAsync('tryConvertFallback：同一个文件只兜底一次（避免转完还是不行→来回折腾）', async () => {
    const env = loadRenderer();
    await new Promise(r => setTimeout(r, 10));
    vm.runInContext(`
      currentFilePath = 'D:\\\\v\\\\bad.mp4';
      hasRealPath = true;
      isVideoLoaded = true;
      convertFallbackTried.clear();
    `, env.context);
    const fn = callFn(env, 'tryConvertFallback');
    await fn('transcode');
    const afterFirst = env.ipcCalls.filter(c => c[0] === 'prepareMedia').length;
    await fn('transcode');
    const afterSecond = env.ipcCalls.filter(c => c[0] === 'prepareMedia').length;
    assert.strictEqual(afterFirst, 1, '第一次应发起一次兜底转换');
    assert.strictEqual(afterSecond, 1, '第二次必须被拦下（每文件只兜一次）');
  });

  await okAsync('tryConvertFallback：清空播放器后慢兜底结果回来，不得把已清空的播放器重新绑上旧文件', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const env = loadRenderer({
      prepareMedia: () => gate.then(() => 'file:///D:/v/converted.mp4')
    });
    await new Promise(r => setTimeout(r, 10));
    vm.runInContext(`
      currentFilePath = 'D:\\\\v\\\\slow.mp4';
      hasRealPath = true;
      isVideoLoaded = true;
      convertFallbackTried.clear();
      loadSequence = 5;
    `, env.context);
    const promise = callFn(env, 'tryConvertFallback')('transcode');
    // 转换还没回来时，用户清空了播放器
    callFn(env, 'resetPlayerToEmpty')();
    release();
    await promise;
    assert.strictEqual(env.videoEl.src, '', '兜底结果回来时播放器已被清空，绝不能把旧文件重新绑上去');
  });

  return null;
}

// 兜底换源后必须恢复播放：实测 Chromium 改 src + load() 不会触发 pause 事件，
// 代码若只换源不 play()，转换完成后画面会停在第一帧、图标却还显示"播放中"。
async function fallbackResumePlaybackTest() {
  const env = loadRenderer();
  await new Promise(r => setTimeout(r, 10));
  vm.runInContext(`
    currentFilePath = 'D:\\\\v\\\\a.avi';
    hasRealPath = true;
    isVideoLoaded = true;
    convertFallbackTried.clear();
  `, env.context);
  let plays = 0;
  const origPlay = env.videoEl.play;
  env.videoEl.play = () => { plays++; return origPlay(); };
  env.videoEl._state.paused = false; // 换源前正在播放
  await callFn(env, 'tryConvertFallback')('transcode');
  assert.strictEqual(plays, 1, '播放中换源后必须重新播放（否则转码完成画面停住）');
  assert.strictEqual(env.videoEl.paused, false, '换源后应处于播放态');

  // 本来就是暂停态时，不得擅自开始播放
  const env2 = loadRenderer();
  await new Promise(r => setTimeout(r, 10));
  vm.runInContext(`
    currentFilePath = 'D:\\\\v\\\\b.avi';
    hasRealPath = true;
    isVideoLoaded = true;
    convertFallbackTried.clear();
  `, env2.context);
  let plays2 = 0;
  const origPlay2 = env2.videoEl.play;
  env2.videoEl.play = () => { plays2++; return origPlay2(); };
  env2.videoEl._state.paused = true;
  await callFn(env2, 'tryConvertFallback')('transcode');
  assert.strictEqual(plays2, 0, '暂停时换源不得自动播放');
}

// 双击/选择文件打开必须立即播放；同时"空列表自动播放"与"显式切播"不能叠加成两次加载
// （重复加载 = 白跑两遍 prepareMedia，转码文件要等两遍）。
async function openFileSingleLoadTest() {
  // 场景一：空列表冷启动双击文件
  const env = loadRenderer();
  await new Promise(r => setTimeout(r, 10));
  vm.runInContext('playlist = []; isVideoLoaded = false;', env.context);
  env.subscribers.openFile('D:\\v\\cold.mp4');
  await new Promise(r => setTimeout(r, 20));
  const p1 = env.ipcCalls.filter(c => c[0] === 'prepareMedia').length;
  assert.strictEqual(p1, 1, `空列表双击文件应只加载一次（实际 prepareMedia ${p1} 次）`);

  // 场景二：已有片在播时双击新文件 → 必须切过去播（旧实现只会静默入列）
  const env2 = loadRenderer();
  await new Promise(r => setTimeout(r, 10));
  vm.runInContext('playlist = []; isVideoLoaded = true;', env2.context);
  env2.subscribers.openFile('D:\\v\\second.mp4');
  await new Promise(r => setTimeout(r, 20));
  const p2 = env2.ipcCalls.filter(c => c[0] === 'prepareMedia').length;
  assert.strictEqual(p2, 1, `已有片在播时双击新文件应切播且只加载一次（实际 ${p2} 次）`);
  assert.strictEqual(readVar(env2, 'currentPlaylistIndex'), 0, '双击新文件后应切到该文件播放');
}

// 切播时旧画面挂起的 250ms 单击回调必须作废：否则会在新片自动播放后 250ms 把它误暂停/误播放
async function pendingClickCancelOnLoadTest() {
  const env = loadRenderer();
  await new Promise(r => setTimeout(r, 10));
  let fired = 0;
  env.sandbox.__markClick = () => { fired++; };
  callFn(env, `clickTimer = setTimeout(() => { __markClick(); }, 250);`);
  await callFn(env, "loadAndPlayVideo('D:/v/next.mp4')");
  assert.strictEqual(readVar(env, 'clickTimer'), null, '切播后必须清掉挂起的画面单击计时器');
  runTimers(env, 250);
  assert.strictEqual(fired, 0, '旧画面单击的延时回调不得在新片加载后执行');
}

// 清空播放器后必须判定为"无媒体"：Chromium 会把空 src 解析成文档地址（实测拿回 index.html），
// 旧实现用 !!video.src 判断，导致空窗口里标题栏也会自动隐藏。
function emptyStateHasNoMediaTest() {
  const env = loadRenderer();
  vm.runInContext(`currentFilePath = 'D:\\\\v\\\\a.mp4'; isVideoLoaded = true;`, env.context);
  assert.strictEqual(callFn(env, 'hasMediaLoaded')(), true, '有片时应判定为已加载媒体');
  callFn(env, 'resetPlayerToEmpty')();
  // 复刻浏览器行为：src 属性读回来是文档地址，仍然非空
  vm.runInContext(`video.src = 'file:///D:/index.html';`, env.context);
  assert.strictEqual(callFn(env, 'hasMediaLoaded')(), false,
    '清空后即使 video.src 非空也必须判定为无媒体（空状态标题栏要常驻）');
}

// ============ 第二组之二：字幕解析（真实世界的畸形写法） ============

async function subtitleParseTest() {
  const env = loadRenderer();
  await new Promise(r => setTimeout(r, 5));
  const parse = callFn(env, 'parseAndApplySubtitle');
  const read = () => readVar(env, 'currentSubtitleData');

  const cases = [
    ['标准 SRT', '1\n00:00:01,000 --> 00:00:03,000\n你好\n', 1],
    ['无序号 SRT', '00:00:01,000 --> 00:00:03,000\n没有序号\n', 1],
    ['VTT 时间轴带位置参数', '1\n00:00:01.000 --> 00:00:03.000 align:start position:50%\n带参数\n', 1],
    ['SRT 用点分隔毫秒', '1\n00:00:01.000 --> 00:00:03.000\n点分隔\n', 1],
    ['CRLF 换行', '1\r\n00:00:01,000 --> 00:00:03,000\r\n回车换行\r\n', 1],
    ['带 UTF-8 BOM', '\uFEFF1\n00:00:01,000 --> 00:00:03,000\n带BOM\n', 1],
    ['多行文本', '1\n00:00:01,000 --> 00:00:03,000\n第一行\n第二行\n', 1],
    ['标准 ASS', 'Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,你好\n', 1],
    ['小写 dialogue（v1.7.0 修过的坑）', 'dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,小写\n', 1],
    ['ASS 文本内含逗号', 'Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,你好,世界\n', 1]
  ];

  for (const [label, text, expect] of cases) {
    vm.runInContext('currentSubtitleData = [];', env.context);
    parse(text);
    const data = read();
    assert.strictEqual(data.length, expect, `${label}：应解析出 ${expect} 条，实际 ${data.length} 条`);
  }

  // 多行文本必须原样保留两行（不能只留一行）
  vm.runInContext('currentSubtitleData = [];', env.context);
  parse('1\n00:00:01,000 --> 00:00:03,000\n第一行\n第二行\n');
  const multi = read()[0];
  assert.ok(multi.text.includes('第一行') && multi.text.includes('第二行'), '多行字幕必须保留全部行，实际 ' + JSON.stringify(multi.text));

  // ASS 文本里的逗号不能被当字段分隔符截断
  vm.runInContext('currentSubtitleData = [];', env.context);
  parse('Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,你好,世界\n');
  assert.strictEqual(read()[0].text, '你好,世界', 'ASS 第 10 个字段起的逗号属于正文，不能被截断');

  // 坏时间轴必须被丢弃，不能被当成 0 秒显示
  vm.runInContext('currentSubtitleData = [];', env.context);
  parse('1\n坏时间轴 --> 也是坏的\n正文\n');
  assert.strictEqual(read().length, 0, '坏时间轴的条目必须丢弃（否则会以 0 秒显示在开头）');
}

// ============ 第五组之二：失败熔断与自动跳集 ============

async function failureFallbackTest() {
  const env = loadRenderer({ prepareMedia: () => 'file:///D:/v/a.mp4' });
  await waitForExtensions(env);

  ok('播放失败自动跳集：全部条目都失败过就停下，不会无限循环切换', () => {
    vm.runInContext(`
      playlist = [
        {key:'a.mp4',name:'a.mp4',target:'a.mp4'},
        {key:'b.mp4',name:'b.mp4',target:'b.mp4'}
      ];
      currentPlaylistIndex = 0;
      currentFilePath = 'a.mp4';
      isVideoLoaded = true;
      playMode = 'list-loop';
      failedPlaylistKeys.clear();
      clearAutoNextTimer();
    `, env.context);

    // 第一个文件失败 → 应挂起"1.5 秒后跳下一个"
    env.videoEl.dispatch('error');
    assert.ok(hasTimer(env, 1500), '单个文件失败后应挂起自动跳集定时器');
    assert.strictEqual(readVar(env, 'failedPlaylistKeys').has('a.mp4'), true, '失败的文件必须被记入拉黑集合');

    // 跳到第二个，它也失败 → 此时两条都已失败，必须停止（不再挂定时器）
    vm.runInContext(`
      clearAutoNextTimer();
      currentPlaylistIndex = 1;
      currentFilePath = 'b.mp4';
    `, env.context);
    env.videoEl.dispatch('error');
    assert.strictEqual(hasTimer(env, 1500), false,
      '列表中所有条目都失败过之后必须停止自动跳转，否则会 1.5 秒一轮无限切换');
  });

  ok('单个循环模式下播放失败不自动跳集（用户明确要求只播这一个）', () => {
    vm.runInContext(`
      playlist = [{key:'a.mp4',name:'a.mp4',target:'a.mp4'},{key:'b.mp4',name:'b.mp4',target:'b.mp4'}];
      currentPlaylistIndex = 0;
      currentFilePath = 'a.mp4';
      isVideoLoaded = true;
      playMode = 'single-loop';
      failedPlaylistKeys.clear();
      clearAutoNextTimer();
    `, env.context);
    env.videoEl.dispatch('error');
    assert.strictEqual(hasTimer(env, 1500), false, '单个循环模式下不该自动跳到别的视频');
  });

  ok('换片成功加载元数据后解除该文件的失败标记（失败过的文件重开能正常播）', () => {
    vm.runInContext(`
      currentFilePath = 'a.mp4';
      isVideoLoaded = true;
      failedPlaylistKeys.clear(); failedPlaylistKeys.add('a.mp4'); failedPlaylistKeys.add('b.mp4');
    `, env.context);
    env.videoEl.dispatch('loadedmetadata');
    assert.strictEqual(readVar(env, 'failedPlaylistKeys').has('a.mp4'), false, '当前文件的失败标记必须解除');
    assert.strictEqual(readVar(env, 'failedPlaylistKeys').has('b.mp4'), true,
      '不能清空整个集合——否则两个"能读时长但解码报错"的坏文件会互相清除标记，熔断永远达不到');
  });
}

// ============ 第五组之三：纯音频音乐模式与时长兜底 ============

async function musicAndDurationTest() {
  // 纯音频判定走的是 loadedmetadata → enterMusicMode（async，内部会 await 找封面），
  // 必须给它一个 tick 让异步分支落地后再断言
  await okAsync('纯音频判定：音频扩展名 + 无画面尺寸 → 进入音乐模式', async () => {
    const env = loadRenderer();
    await waitForExtensions(env);
    vm.runInContext(`
      currentFilePath = 'D:\\\\music\\\\song.mp3';
      hasRealPath = true;
      isVideoLoaded = true;
      isMusicMode = false;
    `, env.context);
    // 音频文件：duration 有值，但画面尺寸为 0
    env.videoEl._state.duration = 200;
    env.videoEl._state.videoWidth = 0;
    env.videoEl._state.videoHeight = 0;
    env.videoEl.dispatch('loadedmetadata');
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(readVar(env, 'isMusicMode'), true, '无画面的音频文件必须进入音乐模式');
  });

  ok('音乐模式误判自愈：loadeddata 拿到画面尺寸后立即退出音乐模式', () => {
    const env = loadRenderer();
    vm.runInContext(`
      currentFilePath = 'D:\\\\v\\\\movie.mkv';
      hasRealPath = true;
      isVideoLoaded = true;
      isMusicMode = true;
    `, env.context);
    env.videoEl._state.videoWidth = 1920;
    env.videoEl._state.videoHeight = 1080;
    env.videoEl.dispatch('loadeddata');
    assert.strictEqual(readVar(env, 'isMusicMode'), false,
      'loadeddata 发现有画面就必须退出音乐模式，否则界面会被效果层永久盖住、字幕截图按钮也回不来');
  });

  ok('时长不可用（Infinity/0/NaN）时进度与 seek 一律不动，不写入无效值', () => {
    const env = loadRenderer();
    const progress = env.byId('progress-container');
    const hasSeekable = callFn(env, 'hasSeekableDuration');
    for (const bad of [Infinity, NaN, 0, -1]) {
      env.videoEl._state.duration = bad;
      assert.strictEqual(hasSeekable(), false, `时长 ${bad} 不该被当成可 seek`);
      env.videoEl._state.currentTime = 5;
      env.videoEl.dispatch('timeupdate');
      const written = progress.style.getPropertyValue('--progress');
      assert.ok(written === undefined,
        `时长 ${bad} 时不能把无效值写进 --progress（实际写入 ${JSON.stringify(written)}）`);
    }
    env.videoEl._state.duration = 100;
    assert.strictEqual(hasSeekable(), true, '正常时长必须可 seek');
  });

  ok('音乐模式不显示外挂字幕（无画面音轨的 mp4 不把字幕叠在封面层上）', () => {
    const env = loadRenderer();
    callFn(env, `
      isMusicMode = true;
      currentSubtitleData = [{ start: 0, end: 10, text: '不该出现' }];
      isSubtitleVisible = true;
      customSubtitle.classList.remove('hidden');
      lastRenderedSubText = '不该出现';
      renderSubtitlesAt(1);
    `);
    assert.strictEqual(callFn(env, "customSubtitle.classList.contains('hidden')"), true,
      '音乐模式下字幕必须保持隐藏');
    assert.strictEqual(readVar(env, 'lastRenderedSubText'), null,
      '音乐模式收起字幕后必须清空文字缓存，退出音乐模式时才能重新显示');
  });
}

// ============ 第五组之四：播放开始自动收起控制栏（GPU 开销收敛） ============

// 控制栏的毛玻璃在视频播放期每帧都要重算，是 GPU 主要开销。播放开始时若鼠标不在底部
// 感应区，必须把它收起（收起态会同时关闭毛玻璃，见 index.html 的 #controls-overlay.hide）。
function controlsAutoHideTest() {
  const inHotzoneY = 700;  // 底部感应区（容器高 720，感应区高 120）
  const awayY = 100;       // 远离底部

  ok('播放开始自动收起控制栏：指针不在底部感应区时收起', () => {
    const env = loadRenderer();
    env.videoEl.dispatch('play', {}); // 先触发一次，确保监听已挂
    vm.runInContext(`lastPointerClientY = ${awayY};`, env.context);
    callFn(env, 'hideControlsIfUnused')();
    assert.strictEqual(env.byId('controls-overlay').classList.contains('hide'), true,
      '指针远离底部时必须收起控制栏，否则毛玻璃会在播放全程每帧重算');
  });

  ok('指针停在底部感应区内时不收起控制栏', () => {
    const env = loadRenderer();
    vm.runInContext(`lastPointerClientY = ${inHotzoneY};`, env.context);
    callFn(env, 'hideControlsIfUnused')();
    assert.strictEqual(env.byId('controls-overlay').classList.contains('hide'), false,
      '指针正在底部感应区时不能收起，否则用户正在操作却被藏掉');
  });

  ok('鼠标正悬停在功能栏上时不收起控制栏', () => {
    const env = loadRenderer();
    const bar = env.byId('controls-overlay');
    vm.runInContext(`lastPointerClientY = ${awayY};`, env.context);
    const orig = bar.matches;
    bar.matches = (sel) => (sel === ':hover' ? true : orig.call(bar, sel)); // 模拟真实悬停
    callFn(env, 'hideControlsIfUnused')();
    assert.strictEqual(bar.classList.contains('hide'), false,
      '鼠标停在功能栏本身上时必须保持显示（与 showControls 的悬停契约一致）');
  });

  ok('控制栏已显示时，播放开始能把它收起（play 事件接线正确）', () => {
    const env = loadRenderer();
    const bar = env.byId('controls-overlay');
    vm.runInContext(`lastPointerClientY = ${awayY};`, env.context);
    assert.strictEqual(bar.classList.contains('hide'), false, '初始应可见');
    env.videoEl.play(); // 触发 play 事件 → hideControlsIfUnused
    assert.strictEqual(bar.classList.contains('hide'), true,
      'play 事件必须触发自动收起（接线断了就白改）');
  });

  ok('收起后控制栏能被重新唤出（去 hide 后不再隐藏）', () => {
    const env = loadRenderer();
    const bar = env.byId('controls-overlay');
    vm.runInContext(`lastPointerClientY = ${awayY};`, env.context);
    callFn(env, 'hideControlsIfUnused')();
    assert.strictEqual(bar.classList.contains('hide'), true, '先收起');
    callFn(env, 'showControls')();
    assert.strictEqual(bar.classList.contains('hide'), false, 'showControls 必须能重新显示控制栏');
  });
}

// ============ 第五组之五：历史视图 ↔ 列表视图切换不串台 ============

// 历史条目与列表条目共用 .playlist-item 类，但只有列表条目设 dataset.index。
// 从历史视图切回列表时，若增量分支只认 class 不认 dataset.index，会把残余历史条目
// 误当成"已有列表项"从而只做增量追加 → 列表前几行仍是历史条目（无序号/均衡器，点击跳历史）。
async function playlistViewSwitchTest() {
  const env = loadRenderer();
  await waitForExtensions(env);
  vm.runInContext(`
    playlist = [
      { target: 'D:\\\\v\\\\a.mp4', name: 'a.mp4', key: 'D:\\\\v\\\\a.mp4' },
      { target: 'D:\\\\v\\\\b.mp4', name: 'b.mp4', key: 'D:\\\\v\\\\b.mp4' },
      { target: 'D:\\\\v\\\\c.mp4', name: 'c.mp4', key: 'D:\\\\v\\\\c.mp4' }
    ];
    currentPlaylistIndex = 0;
    localStorage.setItem('bb_player_history', JSON.stringify({
      'D:\\\\v\\\\x.mp4': { t: 100, ts: 2000 },
      'D:\\\\v\\\\y.mp4': { t: 200, ts: 1000 }
    }));
    playlistView = 'list';
    renderPlaylist();
  `, env.context);

  ok('列表视图：条目带 dataset.index（作为后续断言的前提）', () => {
    const idx = vm.runInContext(`playlistItemsContainer.children[0].dataset.index`, env.context);
    assert.strictEqual(idx, '0', '列表条目必须带 dataset.index');
  });

  ok('切到历史视图再切回列表：首行必须是列表条目（不得残留历史条目）', () => {
    vm.runInContext(`playlistView = 'list';`, env.context);
    vm.runInContext(`togglePlaylistView();`, env.context); // list → history
    const histFirst = vm.runInContext(`playlistItemsContainer.children[0].dataset.index`, env.context);
    assert.strictEqual(histFirst, undefined, '历史条目不应带 dataset.index（前提校验）');
    vm.runInContext(`togglePlaylistView();`, env.context); // history → list
    const firstIdx = vm.runInContext(`playlistItemsContainer.children[0].dataset.index`, env.context);
    assert.strictEqual(firstIdx, '0',
      '切回列表视图后首行必须是列表条目；若为 undefined 说明增量分支把历史条目误当成了列表项');
    const count = vm.runInContext(`playlistItemsContainer.children.length`, env.context);
    assert.strictEqual(count, 3, '列表条目数必须与 playlist 一致（3 条）');
  });
}

// 拖入字幕的令牌校验：解码是两次 await 的异步链，期间用户可能已切到别的视频。
// 拖入时记下当时的视频路径，应用前不一致必须丢弃，且不得污染 manualSubtitleFor
// （否则新片的同名自动字幕会被永久压制）。
async function dragSubtitleRaceTest() {
  // 桩返回真实字幕文本，确保走进"仅拖字幕 → 直接应用"分支
  const env = loadRenderer({ decodeSubtitleBuffer: () => '1\n00:00:01,000 --> 00:00:02,000\n旧视频的字幕' });
  assert.ok(!env.topLevelError, '顶层脚本必须无错');

  let parsedText = null;
  await callFn(env, `
    (async () => {
      currentFilePath = 'D:/media/videoA.mkv';
      isVideoLoaded = true;
      const savedParse = parseAndApplySubtitle;
      parseAndApplySubtitle = (t) => { parsedText = t; };
      try {
        const p = loadDraggedSubtitle({ arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) }, null);
        currentFilePath = 'D:/media/videoB.mkv';   // 解码期间换片
        await p;
      } finally { parseAndApplySubtitle = savedParse; }
    })()
  `);
  const manualFor = readVar(env, 'manualSubtitleFor');
  assert.strictEqual(parsedText, null,
    `换片后旧字幕文本仍被应用（实际应用了 ${JSON.stringify(parsedText)}）`);
  assert.ok(manualFor !== 'D:/media/videoB.mkv',
    `换片后 manualSubtitleFor 被污染为新片路径 ${JSON.stringify(manualFor)}`);
}

// 多窗口共享 localStorage：设置只合并本窗口改动的字段；另一窗口清空/删除历史后，
// 正在播的窗口下一次打卡必须被压制，否则清空/删除会立刻被写回（假成功）。
function multiWindowStorageTest() {
  const shared = new Map();
  const envs = [buildEnv(), buildEnv()];
  for (const env of envs) {
    const ls = env.sandbox.localStorage;
    ls.getItem = (k) => (shared.has(k) ? shared.get(k) : null);
    ls.setItem = (k, v) => shared.set(k, String(v));
    ls.removeItem = (k) => shared.delete(k);
    env.context = vm.createContext(env.sandbox);
    vm.runInContext(RENDERER_SRC, env.context, { filename: 'renderer.js' });
  }
  const [a, b] = envs;
  callFn(a, 'updateVolume(0.5)');
  callFn(b, "currentSpeed = 1.5; playMode = 'random'; persistSettings();");
  const settings = JSON.parse(shared.get('bb_player_settings'));
  assert.strictEqual(settings.volume, 0.5, '窗口 B 写设置不得覆盖窗口 A 改过的音量');
  assert.strictEqual(settings.speed, 1.5);
  assert.strictEqual(settings.playMode, 'random');

  callFn(a, `
    currentFilePath = 'D:/v/a.mp4'; hasRealPath = true; isVideoLoaded = true;
    video._state.paused = false; video._state.duration = 100; video._state.currentTime = 20;
    lastSavedProgressSec = -1;
    saveCurrentProgress();
  `);
  assert.ok((shared.get('bb_player_history') || '').includes('D:/v/a.mp4'), '窗口 A 正常打卡应写入历史');
  callFn(b, `playlistView = 'history'; playlistClearBtn.click();`);
  callFn(a, `
    video._state.currentTime = 25; lastSavedProgressSec = -1;
    saveCurrentProgress();
  `);
  const histRaw = shared.get('bb_player_history');
  const hist = histRaw ? JSON.parse(histRaw) : {};
  assert.strictEqual(hist['D:/v/a.mp4'], undefined, '另一窗口清空历史后，正在播的窗口不得再把该条写回');
  assert.strictEqual(readVar(a, 'historySuppressedKey'), 'D:/v/a.mp4');
}

// 空列表时从历史视图点条目：空占位 div 也是 1 个 children，playPlaylistItem 的轻量高亮路径
// 若只比 children.length 会误判 DOM 已同步 → 给占位 div 挂 active 而不重建真实列表项。
async function historyClickEmptyPlaylistTest() {
  const env = loadRenderer();
  await waitForExtensions(env);
  callFn(env, `
    playlist = [];
    playlistView = 'history';
    currentPlaylistIndex = -1;
    localStorage.setItem('bb_player_history', JSON.stringify({ 'D:/v/h.mp4': { t: 30, ts: 100 } }));
    renderHistoryView();
    playlistItemsContainer.dispatch('click', { target: playlistItemsContainer.children[0] });
  `);
  await Promise.resolve(); await Promise.resolve();
  assert.strictEqual(callFn(env, 'playlistView'), 'list', '点历史条目后应切回列表视图');
  assert.strictEqual(callFn(env, 'playlist.length'), 1, '历史条目应加入播放列表');
  assert.strictEqual(callFn(env, 'playlistItemsContainer.children.length'), 1);
  assert.strictEqual(callFn(env, "playlistItemsContainer.children[0].classList.contains('playlist-item')"), true,
    '点历史条目后必须渲染真实列表项（不得把空占位当条目高亮）');
  assert.strictEqual(callFn(env, "playlistItemsContainer.children[0].dataset.index"), '0', '列表项必须带 dataset.index');
  assert.strictEqual(callFn(env, "playlistItemsContainer.children[0].classList.contains('active')"), true, '当前项必须高亮');
}

// 切到一个解析失败的媒体（prepareMedia 返回空串）：旧片仍在播，状态不得被半截清掉。
// 特别是 hasRealPath 必须在加载成功后才更新，否则旧片的历史打卡/运行时兜底全部静默失效。
async function failedSwitchKeepsStateTest() {
  const env = loadRenderer({ prepareMedia: (p) => (String(p).includes('good') ? 'file:///D:/v/good.mp4' : '') });
  await waitForExtensions(env);
  await callFn(env, `
    (async () => {
      playlist = [
        { target: 'D:/v/good.mp4', name: 'good.mp4', key: 'D:/v/good.mp4' },
        { target: 'D:/v/bad.avi', name: 'bad.avi', key: 'D:/v/bad.avi' }
      ];
      currentPlaylistIndex = 0;
      renderPlaylist();
      await loadAndPlayVideo('D:/v/good.mp4');
      playPlaylistItem(1);          // 播放 A 时点 B（B 解析失败）
      await Promise.resolve();
      await Promise.resolve();
    })()
  `);
  assert.strictEqual(readVar(env, 'currentFilePath'), 'D:/v/good.mp4', '失败切换不得覆盖当前播放路径');
  assert.strictEqual(readVar(env, 'hasRealPath'), true, '失败切换不得把旧片 hasRealPath 冲成 false');
  assert.strictEqual(readVar(env, 'currentPlaylistIndex'), 0, '失败后必须回滚到最近一次成功加载的索引');
  assert.strictEqual(callFn(env, "playlistItemsContainer.children[0].classList.contains('active')"), true,
    '回滚后高亮必须回到正在播放的条目 A（不能停在失败的 B）');
  assert.strictEqual(callFn(env, "playlistItemsContainer.children[1].classList.contains('active')"), false);
}

// 混拖（视频+字幕）时字幕读取/解码失败也必须有 Toast 反馈（不能只对纯拖字幕提示）
async function mixedDragSubtitleFailureToastTest() {
  const env = loadRenderer();
  callFn(env, `loadDraggedSubtitle({ arrayBuffer: () => Promise.reject(new Error('decode failed')) }, 'D:/v/a.mp4');`);
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.ok(env.byId('global-toast').textContent.includes('读取字幕文件失败'),
    '混拖字幕解码失败必须弹出失败提示（实际提示：' + env.byId('global-toast').textContent + '）');
}

// 空播放器拖入字幕：没有视频可挂，不得把字幕渲染到空状态上
function dragSubtitleNoVideoTest() {
  const env = loadRenderer({ decodeSubtitleBuffer: () => '不应被调用' });
  callFn(env, `
    currentFilePath = '';
    isVideoLoaded = false;
    loadDraggedSubtitle({ arrayBuffer: () => { throw new Error('空播放器不应读取字幕文件'); } }, null);
  `);
  assert.ok(env.byId('global-toast').textContent.includes('当前没有正在播放的视频'),
    '空播放器拖入字幕必须给出明确提示');
}

// 字幕对话框打开前锁定目标视频：对话框期间自动切集后，旧字幕不得挂到新片上
async function subtitleDialogTokenTest() {
  let resolveDialog = null;
  const gate = new Promise((resolve) => { resolveDialog = resolve; });
  const env = loadRenderer({
    openSubtitleDialog: () => gate,
    readTextFile: () => '1\n00:00:01,000 --> 00:00:02,000\n字幕'
  });
  await waitForExtensions(env);
  callFn(env, `
    window.__parsedSubtitle = null;
    currentFilePath = 'D:/v/A.mp4';
    isVideoLoaded = true;
    parseAndApplySubtitle = (t) => { window.__parsedSubtitle = t; };
    loadSubBtn.click();
  `);
  await Promise.resolve();
  callFn(env, "currentFilePath = 'D:/v/B.mp4';");
  resolveDialog('D:/v/sub.srt');
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.strictEqual(env.sandbox.__parsedSubtitle, null, '对话框期间切片后旧字幕不得挂到新片上');
  assert.strictEqual(readVar(env, 'manualSubtitleFor'), null, '被丢弃的字幕不得污染手动优先标记');
}


// renderer.js 全靠 getElementById 抓元素，一旦 index.html 里的 id 被改名/删掉，
// 对应的功能就会静默失效（拿不到元素 → 那段逻辑静默跳过，没有任何报错）。
// 这条把"renderer.js 引用了哪些 id"和"index.html 实际有哪些 id"对账。
function checkDomContract() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  const src = RENDERER_SRC;
  // renderer.js 里所有 getElementById('xxx') 的引用
  const used = new Set([...src.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)].map(m => m[1]));
  const missing = [...used].filter(id => !htmlIds.has(id));
  assert.deepStrictEqual(missing, [],
    'renderer.js 引用了 index.html 里不存在的元素 id（功能会静默失效）: ' + missing.join(', '));
  assert.ok(htmlIds.size > 20, 'index.html 的 id 数量异常（只找到 ' + htmlIds.size + ' 个），文件可能被破坏');
}

// scheduleAudioCheck 的序号校验：同一路径被重新加载（失败自动跳转回来 / 清空后重开）时，
// 仅比较 currentFilePath 不足以识别"新的一次加载"，3 秒后的探测会落在新的加载序列上。
// 必须像兄弟函数 scheduleNoPictureCheck 一样核对 loadSequence。
async function audioCheckSequenceTest() {
  const env = loadRenderer({ probeMedia: () => ({ container: 'mp4', video: 'h264', audio: 'aac', duration: 100, hasAudio: true }) });
  assert.ok(!env.topLevelError, '顶层脚本必须无错');

  await callFn(env, `
    (async () => {
      currentFilePath = 'D:/media/same.mp4';
      isVideoLoaded = true;
      video._state.paused = false;
      video._state.currentTime = 5;
      video._state.videoWidth = 1920;      // 画面正常
      video._state.webkitAudioDecodedByteCount = 0;  // 但音频 0 字节
      loadSequence = 7;                    // 第一代加载
      scheduleAudioCheck();
    })()
  `);
  // 探测前：同一路径但已是新的一次加载（loadSequence 变了）
  await callFn(env, `loadSequence = 8;`);
  runTimers(env, 3000);   // 触发 3 秒后的检查
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();  // 排空探测微任务
  const calls = env.ipcCalls.filter(c => c[0] === 'probeMedia');
  assert.strictEqual(calls.length, 0,
    `loadSequence 已变（同路径重新加载）时不应再发 probeMedia（实际发了 ${calls.length} 次）`);
}

// loadAndPlayVideo 的临时监听器泄漏：hasRealPath 分支每次加载注册一对
// loadedmetadata/error 监听器，靠这两个事件触发 cleanup。但"旧加载被新加载打断"时
// （真实浏览器换 src 只触发 abort/emptied，不触发 loadedmetadata/error），
// 旧的那对监听器永远等不到自己的事件，残留累积：快速连切 N 个视频后每次
// loadedmetadata 都有 N 对回调空跑（绝大多数 token 比对失败白跑一遍）。
async function loadListenerLeakTest() {
  const env = loadRenderer();
  assert.ok(!env.topLevelError, '顶层脚本必须无错');

  const count = (t) => (env.videoEl._listeners[t] || []).length;
  const before = count('loadedmetadata') + count('error');

  // loadAndPlayVideo 是 async：监听器注册在 await prepareMedia 之后，
  // 必须等每次调用走完同步段再发起下一次（真实用户切台就是这样的时序）
  await callFn(env, `
    (async () => {
      for (let i = 0; i < 20; i++) {
        const p = loadAndPlayVideo('D:/media/quick' + i + '.mp4');
        await p.catch(() => {});
        // 不触发 loadedmetadata/error：模拟"下一次加载打断上一次"
      }
    })()
  `);
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

  const after = count('loadedmetadata') + count('error');
  const leaked = after - before - 2;   // 最后一次加载自己的 1 对（loadedmetadata+error）是合法在挂
  console.log('        [诊断] 加载前监听器: ' + before + '，20 次完整注册+打断后: ' + after + '（净泄漏 ' + leaked + ' 个，允许 0）');
  assert.strictEqual(leaked, 0,
    `20 次被中断的加载后监听器应零残留（最后 1 对属当前加载，实际净泄漏 ${leaked} 个）`);
}


// 单例修复的行为锁：泄漏修复不得把续播功能修坏——
// 正常加载（未被中断）触发 loadedmetadata 时，最后一对的 onMeta 必须仍能走到 checkHistoryResume。
async function resumeStillWorksTest() {
  const env = loadRenderer();
  assert.ok(!env.topLevelError, '顶层脚本必须无错');
  // 预置历史：video 存过 120s 位置（键名与 renderer.js 的 HISTORY_KEY 一致）
  env.storage.set('bb_player_history', JSON.stringify({ 'D:/media/resume.mp4': { t: 120, d: 600 } }));
  await callFn(env, `
    (async () => {
      await loadAndPlayVideo('D:/media/resume.mp4').catch(() => {});
    })()
  `);
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  // 触发 loadedmetadata（此时 duration 已可用：设置 duration 再派发）
  await callFn(env, `
    (async () => {
      video._state.duration = 600;
      video.dispatch('loadedmetadata');
    })()
  `);
  const pendingResume = readVar(env, 'pendingResumeTime');
  assert.strictEqual(pendingResume, 120,
    `有历史记录的视频在 loadedmetadata 后应触发续播提示（pendingResumeTime 应为 120，实际 ${pendingResume}）`);
}

// 续播提示的自动消失规则：10 秒无操作隐藏；鼠标悬停暂停倒计时，移开重新计时；
// 手动隐藏/重新显示都不能残留旧计时器（否则新提示会被旧计时器提前关掉）。
function resumeToastAutoHideTest() {
  const env = loadRenderer();
  assert.ok(!env.topLevelError, '顶层脚本必须无错');
  const toast = env.byId('resume-toast');
  assert.ok(toast, '续播提示元素必须存在');

  callFn(env, 'showResumeToast()');
  assert.strictEqual(toast.style.display, 'flex', '显示后应为 flex');
  assert.ok(hasTimer(env, 10000), '显示后应挂上 10 秒自动隐藏计时器');

  toast.dispatch('mouseenter');
  assert.ok(!hasTimer(env, 10000), '鼠标悬停时应暂停倒计时');

  toast.dispatch('mouseleave');
  assert.ok(hasTimer(env, 10000), '鼠标移开后应重新开始 10 秒倒计时');
  runTimers(env, 10000);
  assert.strictEqual(toast.style.display, 'none', '10 秒到期后应自动隐藏');

  callFn(env, 'showResumeToast()');
  callFn(env, 'hideResumeToast()');
  assert.ok(!hasTimer(env, 10000), '手动隐藏应清掉计时器');
}


// renderPlaylist 的增量渲染：向已有列表追加新条目时，已有条目的 DOM 节点必须原样保留
// （节点身份不变），只有新条目被 append。全量 innerHTML='' 重建会：
// 1) 大列表拖入秒级卡顿（每条目 10 个节点 + 3 段 SVG 字符串重复解析）；
// 2) 已挂的 active/is-paused 标记全靠重挂，多一次全列表样式重算。
async function playlistIncrementalRenderTest() {
  const env = loadRenderer();
  assert.ok(!env.topLevelError, '顶层脚本必须无错');

  callFn(env, `
    (function () {
      playlist = [];
      currentPlaylistIndex = -1;
      isVideoLoaded = false;
      _t_children = () => playlistItemsContainer.children.length;
      _t_add = addFilesToPlaylist;
    })()
  `);
  callFn(env, `_t_add(['D:/media/a.mp4', 'D:/media/b.mp4', 'D:/media/c.mp4'])`);
  const step1 = readVar(env, '_t_children')();
  callFn(env, 'video.pause()');
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

  const firstCount = readVar(env, '_t_children')();
  const playlistLen = callFn(env, `playlist.length`);
  const curIdx = readVar(env, `currentPlaylistIndex`);
  console.log('        [诊断] 同步返回时 children=' + step1 + '；稳定后 playlist.length=' + playlistLen + '，children=' + firstCount + '，currentIdx=' + curIdx);
  const nodeA = callFn(env, `playlistItemsContainer.children[0]`);
  const nodeB = callFn(env, `playlistItemsContainer.children[1]`);
  const nodeC = callFn(env, `playlistItemsContainer.children[2]`);
  assert.strictEqual(firstCount, 3, `初始应渲染 3 条（实际 ${firstCount}）`);
  assert.ok(nodeA && nodeB && nodeC, '初始 3 个节点都应存在');

  // 追加 2 条（不触发自动播放：当前已在播）
  await callFn(env, `isVideoLoaded = true; addFilesToPlaylist(['D:/media/d.mp4', 'D:/media/e.mp4']);`);
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

  const afterCount = callFn(env, `playlistItemsContainer.children.length`);
  const nodeA2 = callFn(env, `playlistItemsContainer.children[0]`);
  const nodeB2 = callFn(env, `playlistItemsContainer.children[1]`);
  const nodeC2 = callFn(env, `playlistItemsContainer.children[2]`);
  assert.strictEqual(afterCount, 5, `追加后应为 5 条（实际 ${afterCount}）`);
  assert.strictEqual(nodeA, nodeA2, '追加后第 1 条的 DOM 节点必须原样保留（不得重建）');
  assert.strictEqual(nodeB, nodeB2, '追加后第 2 条的 DOM 节点必须原样保留（不得重建）');
  assert.strictEqual(nodeC, nodeC2, '追加后第 3 条的 DOM 节点必须原样保留（不得重建）');
}

// 21) 同名字幕并行探测按优先级选用，且显隐同步 .hidden 类
async function subtitleParallelPriorityTest() {
  const VTT_TEXT = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n并行命中VTT\n';
  const env = loadRenderer({
    readTextFile: (p) => (p.endsWith('.vtt') ? VTT_TEXT : null)
  });
  await Promise.resolve();
  await Promise.resolve();
  callFn(env, `currentFilePath = 'D:\\\\v\\\\clip.mp4'; manualSubtitleFor = null;`);
  await callFn(env, "checkAndAutoLoadSubtitles('D:\\\\v\\\\clip')");
  const reads = env.ipcCalls.filter(c => c[0] === 'readTextFile').map(c => c[1]);
  assert.strictEqual(reads.length, 4, `应并发发起全部 4 个字幕后缀探测，实际 ${reads.length}`);
  callFn(env, 'renderSubtitlesAt(1.5)');
  assert.strictEqual(readVar(env, 'customSubtitle.textContent'), '并行命中VTT', '应按优先级命中 .vtt 字幕');
  assert.strictEqual(callFn(env, "customSubtitle.classList.contains('hidden')"), false, '显示字幕后必须移除 .hidden 类');
  callFn(env, 'renderSubtitlesAt(5.0)');
  assert.strictEqual(callFn(env, "customSubtitle.classList.contains('hidden')"), true, '字幕结束后必须恢复 .hidden 类');
}

// 22) 历史视图事件委托：条目仅带 historyPath、不带 index；点击删除原地移除且更新计数
function historyDelegationAndDeleteTest() {
  const env = loadRenderer();
  callFn(env, `
    localStorage.setItem('bb_player_history', JSON.stringify({
      'D:/v/one.mp4': { t: 10, ts: 200 },
      'D:/v/two.mp4': { t: 20, ts: 100 }
    }));
    playlistView = 'history';
    renderHistoryView();
  `);
  assert.strictEqual(callFn(env, 'playlistItemsContainer.children.length'), 2, '历史视图应渲染 2 个条目');
  assert.strictEqual(callFn(env, 'playlistItemsContainer.children[0].dataset.historyPath'), 'D:/v/one.mp4');
  assert.strictEqual(callFn(env, 'playlistItemsContainer.children[0].dataset.index'), undefined, '历史条目禁止设置 dataset.index');

  callFn(env, `{
    const first = playlistItemsContainer.children[0];
    const rmBtn = first.querySelector('.remove-btn');
    playlistItemsContainer.dispatch('click', { target: rmBtn });
  }`);
  assert.strictEqual(callFn(env, 'playlistItemsContainer.children.length'), 1, '删除首条后应就地移除仅剩 1 条');
  assert.strictEqual(callFn(env, 'playlistCountEl.textContent'), '1 条历史');

  callFn(env, `{
    const last = playlistItemsContainer.children[0];
    const rmBtn = last.querySelector('.remove-btn');
    playlistItemsContainer.dispatch('click', { target: rmBtn });
  }`);
  assert.strictEqual(callFn(env, 'playlistCountEl.textContent'), '0 条历史');
  assert.ok(callFn(env, 'playlistItemsContainer.innerHTML').includes('暂无观看历史'), '删空后应展示空占位');

  // 损坏存档：JSON 里的 1e309 会解析成 Infinity，不能污染续播/历史列表
  callFn(env, `localStorage.setItem('bb_player_history', '{"D:/v/inf.mp4":{"t":1e309,"ts":1}}');`);
  const h = callFn(env, 'loadHistory')();
  assert.strictEqual(h['D:/v/inf.mp4'], undefined, '非有限的播放进度必须被 loadHistory 过滤');
}

// 23) restoreSettings 非法数值校验 + resetPlayerToEmpty 完整复位
function settingsAndResetSanityTest() {
  const env = buildEnv();
  env.sandbox.localStorage.setItem('bb_player_settings', '{"subtitleOffset":1e309,"subtitleFontSize":1e309}');
  env.context = vm.createContext(env.sandbox);
  vm.runInContext(RENDERER_SRC, env.context, { filename: 'renderer.js' });
  assert.strictEqual(readVar(env, 'subtitleOffset'), 0, '非有限字幕偏移必须被丢弃');
  assert.strictEqual(readVar(env, 'currentSubtitleFontSize'), 22, '非有限字幕字号必须被丢弃');

    callFn(env, `
    videoTitleEl.textContent = '旧视频.mp4';
    currentTimeEl.textContent = '01:23';
    durationEl.textContent = '04:56';
    if (titleBar) titleBar.classList.add('hide');
    if (controlBar) controlBar.classList.add('hide');
    controlsIdleTimer = setTimeout(() => {}, 3000);
    clickTimer = setTimeout(() => {}, 250);
    pendingDropSubtitles.set('D:/v/x.mp4', '旧字幕');
    manualSubtitleFor = 'D:/v/x.mp4';
    resetPlayerToEmpty();
  `);
  assert.strictEqual(callFn(env, 'videoTitleEl.textContent'), 'BBPlayer', '清空播放器后标题应复原');
  assert.strictEqual(callFn(env, 'currentTimeEl.textContent'), '00:00', '清空播放器后当前时间应归零');
  assert.strictEqual(callFn(env, 'durationEl.textContent'), '00:00', '清空播放器后总时长应归零');
  assert.strictEqual(callFn(env, "titleBar.classList.contains('hide')"), false, '清空播放器后标题栏不得保持隐藏');
  assert.strictEqual(callFn(env, "controlBar.classList.contains('hide')"), false, '清空播放器后底部功能栏不得保持隐藏');
  assert.strictEqual(callFn(env, 'controlsIdleTimer'), null, '清空播放器后控制栏闲置计时器必须清掉');
  assert.strictEqual(callFn(env, 'clickTimer'), null, '清空播放器后画面单击延时计时器必须清掉（否则 250ms 后会误触发播放切换）');
  assert.strictEqual(callFn(env, 'pendingDropSubtitles.size'), 0, '清空播放器后旧的混拖字幕登记必须清空');
  assert.strictEqual(callFn(env, 'manualSubtitleFor'), null, '清空播放器后手动字幕优先标记必须清空');
  assert.strictEqual(callFn(env, "customSubtitle.classList.contains('hidden')"), true, '清空播放器后字幕必须带 .hidden');

  // 播放失败后 isVideoLoaded 必须复位，否则后续拖入新文件会被当成“已有片在播”不自动开播
  callFn(env, `
    currentFilePath = 'D:/v/bad.mp4';
    isVideoLoaded = true;
    video.dispatch('error', {});
  `);
  assert.strictEqual(readVar(env, 'isVideoLoaded'), false, '播放失败后 isVideoLoaded 必须复位');
}

// ============ 主流程 ============

(async () => {
  ok('界面结构契约：renderer.js 引用的元素 id 在 index.html 里都存在', checkDomContract);
  await okAsync('播放列表增量渲染：追加条目不重建已有 DOM 节点', playlistIncrementalRenderTest);
  await audioExtTest();
  await okAsync('字幕解析：真实世界的写法（VTT 位置参数 / 点分隔 / CRLF / BOM / ASS 大小写与逗号）', subtitleParseTest);
  await okAsync('菜单手动加载字幕不被"手动优先"标记误拦', subtitleTest);
  await okAsync('同名字幕并行探测与 .hidden 显隐同步', subtitleParallelPriorityTest);
  ok('历史视图事件委托与原地删除（含删空占位）', historyDelegationAndDeleteTest);
  ok('字幕设置非有限数防御与清空播放器全状态复位', settingsAndResetSanityTest);
  await playlistTest();
  await okAsync('播放失败熔断：全部失败即停止自动跳集，单循环不跳集，换片解除单条拉黑', failureFallbackTest);
  await okAsync('纯音频音乐模式判定与误判自愈', musicAndDurationTest);
  controlsAutoHideTest();
  await playlistViewSwitchTest();
  ok('多窗口存储：设置互不覆盖、清空历史后其他窗口打卡被压制', multiWindowStorageTest);
  await okAsync('空列表从历史视图点条目：必须渲染真实列表项而不是高亮空占位', historyClickEmptyPlaylistTest);
  await okAsync('切换失败时旧片的 currentFilePath / hasRealPath 不得被半截清掉', failedSwitchKeepsStateTest);
  ok('空播放器拖入字幕给出明确提示，不渲染到空状态', dragSubtitleNoVideoTest);
  await okAsync('混拖字幕解码失败也给出 Toast 反馈', mixedDragSubtitleFailureToastTest);
  await okAsync('字幕对话框期间切片：旧字幕不得挂到新片上', subtitleDialogTokenTest);
  await fallbackTest();
  await okAsync('兜底换源后保持原来的播放/暂停状态（播放中换源不得停住）', fallbackResumePlaybackTest);
  ok('清空播放器后不视为已加载媒体（空状态标题栏常驻）', emptyStateHasNoMediaTest);
  await okAsync('双击打开文件：立即切播且只加载一次（不重复转码）', openFileSingleLoadTest);
  await okAsync('切播时旧画面挂起的单击延时必须作废（不会 250ms 后误暂停新片）', pendingClickCancelOnLoadTest);
  await okAsync('拖入字幕解码期间换片：旧字幕不得挂上新视频、不得污染手动优先标记', dragSubtitleRaceTest);
  await okAsync('scheduleAudioCheck：同路径重新加载（loadSequence 已变）后不得再触发探测', audioCheckSequenceTest);
  await okAsync('快速连切视频：被打断的加载不得残留 loadedmetadata/error 监听器', loadListenerLeakTest);
  await okAsync('监听器单例化后续播功能不坏：有历史的视频 loadedmetadata 仍触发续播提示', resumeStillWorksTest);
  ok('续播提示：10 秒无操作自动隐藏，悬停暂停倒计时', resumeToastAutoHideTest);

  // 本次全面审查新增的回归断言：路径去重 / 字幕空白行与 ASS 转义 / 音量浮点与图标缓存 / 更新弹窗 / Esc 逐层关闭 / 音乐切歌复位
  ok('Windows 路径大小写/斜杠规范化：同一文件去重且可匹配切播', () => {
    const env = loadRenderer();
    callFn(env, `isVideoLoaded = true;`);
    const added1 = callFn(env, `addFilesToPlaylist(['D:\\\\Movie\\\\a.mp4'])`);
    const added2 = callFn(env, `addFilesToPlaylist(['d:/movie/A.mp4'])`);
    assert.strictEqual(added1, 1);
    assert.strictEqual(added2, 0, '大小写和斜杠不同的同一 Windows 路径必须被去重');
    assert.strictEqual(callFn(env, `playlist[0].target`), 'D:\\Movie\\a.mp4', '原路径应保留用于播放与显示');
    assert.strictEqual(callFn(env, `normalizePathKey('d:/Movie/A.mp4')`), callFn(env, `playlist[0].key`));
  });

  ok('字幕容错：含空格空行不吞后续字幕，ASS 软换行和硬空格正确转换', () => {
    const env = loadRenderer();
    callFn(env, `parseAndApplySubtitle('1\\n00:00:01,000 --> 00:00:02,000\\n第一句\\n \\t \\n2\\n00:00:03,000 --> 00:00:04,000\\n第二句')`);
    const srt = readVar(env, 'currentSubtitleData');
    assert.strictEqual(srt.length, 2, '带空格/制表符的空行仍应正确切分为 2 条字幕');
    assert.strictEqual(callFn(env, `stripAssTags('{\\\\b1}你好\\\\h世界\\\\n第二行\\\\N第三行')`), '你好 世界\n第二行\n第三行');
  });

  ok('音量浮点精度与图标档位缓存：不产生小数尾巴且同档不重写 SVG', () => {
    const env = loadRenderer();
    const fakeIcon = callFn(env, `document.createElement('svg')`);
    fakeIcon.id = 'icon-volume-state';
    callFn(env, `volumeBtn`).appendChild(fakeIcon);
    let writes = 0;
    let curHtml = '';
    Object.defineProperty(fakeIcon, 'innerHTML', { get: () => curHtml, set: (v) => { writes++; curHtml = v; }, configurable: true });
    callFn(env, `lastVolumeIconLevel = -1; updateVolume(1.1 + 0.05);`);
    assert.strictEqual(readVar(env, 'masterVolume'), 1.15, '滚轮累加音量不应残留浮点尾巴');
    assert.strictEqual(writes, 1, '首次跨档应写一次图标');
    callFn(env, `updateVolume(1.2); updateVolume(1.5); updateVolume(0.8);`);
    assert.strictEqual(writes, 1, '同一高音量档位调节时不应重复重写图标 innerHTML');
    callFn(env, `updateVolume(0.2);`);
    assert.strictEqual(writes, 2, '跨入低音量档时应更新一次图标');
  });

  ok('软件内更新弹窗与 Esc 逐层关闭：点击前往更新跳转固定页面，Esc 按弹窗→菜单/列表→全屏顺序响应', () => {
    const env = loadRenderer();
    const fireEsc = () => {
      for (const fn of (env.windowListeners.keydown || []).slice()) {
        fn({ code: 'Escape', target: env.document.body, preventDefault() {} });
      }
    };
    env.subscribers.updateAvailable({ current: '1.10.3', latest: '1.10.4' });
    assert.strictEqual(env.byId('update-dialog').classList.contains('show'), true, '收到新版本通知应弹出浮层');
    assert.strictEqual(env.byId('update-dialog-versions').textContent, '当前 1.10.3 → 最新 1.10.4');
    env.byId('btn-update-go').click();
    assert.strictEqual(env.byId('update-dialog').classList.contains('show'), false, '点击前往更新后应关闭弹窗');
    assert.strictEqual(env.ipcCalls.filter(c => c[0] === 'openReleasesPage').length, 1, '必须请求主进程打开 Releases 页面');

    // Esc 第 1 层：只关更新弹窗，不动下面打开的播放列表
    env.byId('playlist-panel').classList.add('open');
    env.subscribers.updateAvailable({ current: '1.10.3', latest: '1.10.5' });
    fireEsc();
    assert.strictEqual(env.byId('update-dialog').classList.contains('show'), false, 'Esc 应优先关闭更新弹窗');
    assert.strictEqual(env.byId('playlist-panel').classList.contains('open'), true, '关弹窗时不应同时关掉播放列表');
    // Esc 第 2 层：关打开的播放列表和菜单
    env.byId('speed-menu').classList.add('show');
    fireEsc();
    assert.strictEqual(env.byId('playlist-panel').classList.contains('open'), false, 'Esc 应关闭打开的播放列表');
    assert.strictEqual(env.byId('speed-menu').classList.contains('show'), false, 'Esc 应同时关闭打开的弹出菜单');
  });

  ok('历史视图点击播放：先加条目再切回列表，只渲染一次 DOM', () => {
    const env = loadRenderer();
    callFn(env, `
      window.__renderCount = 0;
      const _origRender = renderPlaylist;
      renderPlaylist = () => { window.__renderCount++; _origRender(); };
      playlist = [];
      playlistView = 'history';
      localStorage.setItem('bb_player_history', JSON.stringify({ 'D:/v/once.mp4': { t: 10, ts: 200 } }));
      renderHistoryView();
      playlistItemsContainer.dispatch('click', { target: playlistItemsContainer.children[0] });
    `);
    assert.strictEqual(env.sandbox.__renderCount, 1, `点历史条目后应只重建 1 次播放列表（实际 ${env.sandbox.__renderCount} 次）`);
    assert.strictEqual(callFn(env, 'playlist.length'), 1);
  });

  await okAsync('音乐模式切换：loadAndPlayVideo 退出旧音乐界面且 enterMusicMode 先清旧封面', async () => {
    let resolveCover;
    const coverGate = new Promise((r) => { resolveCover = r; });
    const env = loadRenderer({ prepareMedia: () => 'file:///D:/v/next.mp4' });
    env.sandbox.electronAPI.findCover = () => coverGate;
    await waitForExtensions(env);
    callFn(env, `
      isMusicMode = true;
      musicCoverImg.style.display = 'block';
      musicCoverImg.src = 'data:image/png;base64,OLD';
      musicCoverFallback.style.display = 'none';
    `);
    const pEnter = callFn(env, `enterMusicMode('D:/m/b.mp3', 'b')`);
    assert.strictEqual(callFn(env, `musicCoverImg.style.display`), 'none', '查新封面期间必须先隐藏旧封面');
    assert.strictEqual(callFn(env, `musicCoverImg.src`), '', '查新封面期间必须清空旧封面地址');
    assert.strictEqual(callFn(env, `musicCoverFallback.style.display`), 'flex', '查新封面期间应先显示占位图标');
    resolveCover(null);
    await pEnter;
    await callFn(env, `loadAndPlayVideo('D:/v/next.mp4')`);
    assert.strictEqual(readVar(env, 'isMusicMode'), false, '切换新源后应立即退出音乐模式避免旧封面残留');
  });

  ok('截图异常兜底：drawImage 抛错时清零画布并弹失败提示', () => {
    const env = loadRenderer();
    callFn(env, `
      video._state.videoWidth = 640; video._state.videoHeight = 360;
      const origCreate = document.createElement;
      window.__shotCanvas = null;
      document.createElement = (tag) => {
        if (tag === 'canvas') {
          const c = { width: 0, height: 0, getContext: () => ({ save() {}, translate() {}, rotate() {}, restore() {}, drawImage() { throw new Error('tainted'); } }) };
          window.__shotCanvas = c;
          return c;
        }
        return origCreate(tag);
      };
      try { captureScreenshot(); } finally { document.createElement = origCreate; }
    `);
    assert.strictEqual(env.sandbox.__shotCanvas.width, 0, '失败后应清零画布宽度释放内存');
    assert.strictEqual(env.sandbox.__shotCanvas.height, 0, '失败后应清零画布高度释放内存');
    assert.strictEqual(env.byId('global-toast').textContent, '截图失败', '失败后应明确提示而不是停在正在截图');
  });

  console.log('');
  if (failures.length > 0) {
    console.error(`[失败] renderer 自检未通过：${failures.length} 项失败 / 共 ${passed + failures.length} 项`);
    for (const f of failures) console.error('  · ' + f.name + '\n    ' + (f.err && f.err.stack || f.err));
    process.exit(1);
  }
  console.log(`[OK] renderer 自检全部通过（${passed} 项）`);
})().catch((e) => {
  console.error('[失败] renderer 自检顶层异常:', (e && e.stack) || e);
  process.exit(1);
});
