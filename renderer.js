// 本软件仅运行于 Electron，preload 未注入即属致命错误
if (!window.electronAPI) throw new Error('BBPlayer 必须在 Electron 环境中运行');

// 媒体扩展名（单一事实来源 shared-video-exts.js / shared-subtitle-exts.js，经主进程 IPC 一次性获取）。
// 异步获取足够安全，理由（实测过调用链，不是想当然）：所有消费点都晚于"扩展名就绪"——
//   · 拖拽过滤（mediaExtensions.all / .subtitle）与对话框加列表：都要用户交互，远晚于本次 IPC；
//   · loadAndPlayVideo 里的音频判断与同名自动字幕：它们之前必先 `await prepareMedia(...)`
//     （同样一次 IPC 往返），而本 IPC 在脚本顶层就已发出、早于那次 prepareMedia，故到达消费点时必已就绪；
//   · 音乐模式判定（loadedmetadata）与运行时兜底转换：更晚。
// ⚠️ 维护警告：不要在上面这些点之前新增"同步消费 mediaExtensions"的代码，否则会读到空清单（默认值）。
let mediaExtensions = { video: [], convertibleVideo: [], audio: [], all: [], subtitle: [] };
window.electronAPI.getVideoExtensions().then(list => {
  if (list && Array.isArray(list.all)) mediaExtensions = list;
}).catch(() => {});

// === 监听外部/命令行双击打开的文件（冷启动与运行中打开均经此事件下发） ===
window.electronAPI.onOpenFile((filePath) => {
  if (!filePath) return;
  // 双击文件是明确的"打开这个"意图：无论它是新文件还是已在列表里，都要切过去播放。
  // （旧写法只在"去重命中"时才播；已有别的片在播时双击新文件只会静默入列，用户会以为卡死）
  // 注意空列表时 addFilesToPlaylist 已经会自动播放第一条，这里不能再重复切一次（否则会白跑两遍转码）
  const wasLoaded = isVideoLoaded;
  const added = addFilesToPlaylist([filePath]);
  if (wasLoaded || added === 0) playExistingFile(filePath);
});

// === 格式转换进度与失败提示（内置 ffmpeg 三档处理的对外反馈）===
// 复用现有 Toast：转换期间 ffmpeg 会持续汇报进度（每秒多次），每次刷新都会把 Toast 的
// 2.5 秒自动隐藏计时器推后，所以长转码期间提示会一直可见；转完由"已加载"提示接管。
// 档位 → 提示文案（单一来源）。档位由主进程 converter 判定并回传，
// 这里只负责翻译成人话：remux/audiofix 是秒级，transcode 要等，必须让用户一眼分清。
const CONVERT_TIER_LABEL = {
  remux: '正在换容器',
  audiofix: '正在转换音频',
  transcode: '正在重新编码'
};

window.electronAPI.onConvertProgress((p) => {
  if (!p) return;
  if (p.stage === 'prepare') { showToast('正在准备转换…'); return; }
  // 探测阶段（stage==='decided'）就已经知道档位，此时还没开始转，
  // 明确告诉用户这一档要不要等，避免以为卡住
  const what = CONVERT_TIER_LABEL[p.tier] || '正在转换格式';
  showToast(p.percent > 0 ? `${what}… ${p.percent}%` : `${what}…`);
});
window.electronAPI.onConvertFailed((info) => {
  // 记下具体原因与文件路径：稍后 loadAndPlayVideo 会因为拿到空地址而走"无法解析媒体源"分支，
  // 那条通用提示会把这里的具体原因盖掉，所以由下面那个分支优先使用（且只在路径对得上时用，
  // 免得把"上一个文件的失败原因"错报给当前文件）。
  lastConvertError = { path: (info && info.path) || null, message: (info && info.message) || '转换失败' };
  showToast(`转换失败：${lastConvertError.message}`);
});

// 窗口最小化自动暂停（仅视频）与恢复（不弹提示：最小化时用户看不到 Toast，恢复时安静续播即可）
// 纯音频音乐模式例外：最小化不暂停，让音乐在后台继续播放（背景节流已由 backgroundThrottling:false 关闭）
let wasPlayingBeforeMinimize = false;
window.electronAPI.onWindowMinimized(() => {
  if (video && !video.paused && isVideoLoaded && !isMusicMode) {
    wasPlayingBeforeMinimize = true;
    video.pause();
    updatePlayPauseUI(false);
  }
});
window.electronAPI.onWindowRestored(() => {
  if (wasPlayingBeforeMinimize) {
    // 最小化时已主动暂停，此处 video.paused 必为 true，据此续播；
    // ended 兜底：极端情况下最小化期间已播完则不强行重播
    if (video && isVideoLoaded && video.paused && !video.ended) {
      video.play().then(() => {
        updatePlayPauseUI(true);
      }).catch(console.error);
    }
    wasPlayingBeforeMinimize = false;
  }
});
const titleBar = document.getElementById('titlebar');
const video = document.getElementById('main-video');
const videoContainer = document.getElementById('player-container');
const emptyState = document.getElementById('empty-state');
const openFileBtn = document.getElementById('btn-open-file');
const openFolderBtn = document.getElementById('btn-open-folder');
const controlBar = document.getElementById('controls-overlay');
const resumeToast = document.getElementById('resume-toast');
const resumeTimeText = document.getElementById('resume-time-str');
const resumeBtn = document.getElementById('btn-do-resume');
const closeToastBtn = document.getElementById('btn-dismiss-resume');
const toastNotice = document.getElementById('global-toast');
const updateDialog = document.getElementById('update-dialog');
const updateDialogVersions = document.getElementById('update-dialog-versions');
const btnUpdateLater = document.getElementById('btn-update-later');
const btnUpdateGo = document.getElementById('btn-update-go');

function hideUpdateDialog() {
  if (!updateDialog) return;
  if (document.activeElement && updateDialog.contains(document.activeElement) && typeof document.activeElement.blur === 'function') {
    document.activeElement.blur();
  }
  updateDialog.classList.remove('show');
  updateDialog.setAttribute('aria-hidden', 'true');
}

function showUpdateDialog(info) {
  if (!updateDialog || !info || !info.latest) return;
  if (updateDialogVersions) {
    const cur = info.current ? `当前 ${info.current}` : '当前版本';
    updateDialogVersions.textContent = `${cur} → 最新 ${info.latest}`;
  }
  updateDialog.classList.add('show');
  updateDialog.setAttribute('aria-hidden', 'false');
}

window.electronAPI.onUpdateAvailable((info) => {
  showUpdateDialog(info);
});

if (btnUpdateLater) {
  btnUpdateLater.addEventListener('click', (e) => {
    e.stopPropagation();
    hideUpdateDialog();
  });
}

if (btnUpdateGo) {
  btnUpdateGo.addEventListener('click', (e) => {
    e.stopPropagation();
    hideUpdateDialog();
    window.electronAPI.openReleasesPage();
  });
}

// 控件按钮
const playPauseBtn = document.getElementById('btn-play');
const prevBtn = document.getElementById('btn-prev');
const nextBtn = document.getElementById('btn-next');
const volumeBtn = document.getElementById('btn-volume');
const volumeSlider = document.getElementById('volume-range');
const speedBtn = document.getElementById('btn-speed');
const speedMenu = document.getElementById('speed-menu');
const aspectRatioBtn = document.getElementById('btn-aspect');
const aspectMenu = document.getElementById('aspect-menu');
const subtitleBtn = document.getElementById('btn-subtitle');
const subtitleMenu = document.getElementById('subtitle-menu');
const loadSubBtn = document.getElementById('btn-load-sub');
const toggleSubBtn = document.getElementById('btn-toggle-sub');
const subSizeUpBtn = document.getElementById('btn-sub-size-up');
const subSizeDownBtn = document.getElementById('btn-sub-size-down');
const subOffsetUpBtn = document.getElementById('btn-sub-offset-up');
const subOffsetDownBtn = document.getElementById('btn-sub-offset-down');
const screenshotBtn = document.getElementById('btn-screenshot');
const playModeBtn = document.getElementById('btn-play-mode');
const playModeMenu = document.getElementById('play-mode-menu');
const rotateBtn = document.getElementById('btn-rotate');
const fullscreenBtn = document.getElementById('btn-fullscreen');
const btnAppearance = document.getElementById('btn-appearance');

// 进度条与时间（进度显示由 --progress CSS 变量驱动，见 updateProgressUI 相关调用点）
const progressContainer = document.getElementById('progress-container');
const hoverTimeBubble = document.getElementById('progress-tooltip');
const currentTimeEl = document.getElementById('current-time');
const durationEl = document.getElementById('duration-time');

// 外挂字幕容器
const customSubtitle = document.getElementById('custom-subtitle-text');

// === 纯音频音乐播放效果层 DOM ===
const musicVisualizer = document.getElementById('music-visualizer');
const musicCoverImg = document.getElementById('music-cover-img');
const musicCoverFallback = document.getElementById('music-cover-fallback');
const musicTitleEl = document.getElementById('music-title');
const musicMetaEl = document.getElementById('music-meta');
const musicSpectrumCanvas = document.getElementById('music-spectrum');

// === 软件标题栏及控件名称显示 ===
const videoTitleEl = document.getElementById('video-title');
let currentSubtitleFontSize = 22;
let isSubtitleVisible = true;

// 播放列表 DOM
const playlistBtn = document.getElementById('btn-playlist');
const playlistPanel = document.getElementById('playlist-panel');
const playlistItemsContainer = document.getElementById('playlist-items');
const playlistCountEl = document.getElementById('playlist-count');
const playlistClearBtn = document.getElementById('btn-playlist-clear');
const historyViewBtn = document.getElementById('btn-history-view');
const addFolderBtn = document.getElementById('btn-add-folder');

// === 全局播放列表状态 ===
let playlist = []; // 存储 { target, name, key }
let currentPlaylistIndex = -1;
let lastLoadedPlaylistIndex = -1; // 最近一次“成功加载”的列表索引（源解析失败时回滚用它，而非乐观的切换前索引）
let playlistView = 'list'; // 'list' | 'history'

// === 全局状态 ===
let currentFilePath = '';
let hasRealPath = false; // 是否具有物理路径（决定是否记播放历史）
let isSeeking = false;
let titlebarIdleTimer = null; // 标题栏 3 秒闲置兜底计时器
let controlsIdleTimer = null; // 底部功能栏 3 秒闲置兜底计时器
const CONTROLS_HOTZONE_HEIGHT = 120; // 底部感应区高度（像素）：鼠标进入此范围功能栏才出现
const TITLEBAR_HOTZONE_HEIGHT = 56; // 顶部感应区高度（像素）：标题栏 42px + 14px 余量，鼠标接近顶部即唤出
let toastTimer = null;
let resumeToastTimer = null; // 续播提示 10 秒无操作自动消失计时器
const RESUME_TOAST_AUTO_HIDE_MS = 10000;
let clickTimer = null; // 单击/双击区分计时器
let lastVolume = 1.0;
// 鼠标最近一次在窗口内的纵向坐标（clientY）。播放开始自动收起控制栏时用它判断
// "指针是不是停在底部感应区里"，避免用 devicePixelRatio 等与指针无关、且会抖动的值。
let lastPointerClientY = -1;
let currentSubtitleData = [];
let subtitleOffset = 0; // 字幕时间偏移（秒），>0 表示字幕延后出现
let pendingResumeTime = 0;
let isVideoLoaded = false;
let currentSpeed = 1.0;
let currentRotation = 0; // 顺时针旋转角度：0 / 90 / 180 / 270
let playMode = 'list-loop'; // 'list-loop' (全部视频循环) | 'random' (全部视频随机) | 'single-loop' (单个视频循环)

// === 纯音频音乐模式状态 ===
// 音频扩展名自 mediaExtensions.audio 派生（注意 m4v 是视频，别混进来）
let isMusicMode = false;        // 当前是否处于"纯音频音乐播放效果"模式
let musicAnimFrame = null;      // 频谱动画 requestAnimationFrame 句柄
let musicCoverToken = 0;        // 封面异步加载令牌：换歌后旧封面结果作废
let spectrumCtx = null;         // 频谱画布 2D 上下文缓存（getContext 每帧重复调用纯属浪费）
let spectrumBins = null;        // 频谱采样缓冲复用（每帧 new 一个 Uint8Array 纯属给 GC 添堵）

// 提取文件路径小写扩展名（确保点号出现在最后一个路径分隔符之后）
function mediaExtOf(p) {
  if (!p || typeof p !== 'string') return '';
  const dot = p.lastIndexOf('.');
  const sep = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return dot > sep ? p.substring(dot + 1).toLowerCase() : '';
}

// 取路径最后一段文件名 / 去掉扩展名的文件名（Windows/POSIX 分隔符都兼容）
function baseNameOf(p) {
  return String(p || '').split(/[\\/]/).pop();
}
function stemOf(p) {
  return baseNameOf(p).replace(/\.[^.]+$/, '');
}

// 统一比对键：Windows 盘符/UNC 路径忽略大小写并统一为反斜杠，保留原路径供播放与显示
function normalizePathKey(p) {
  const s = String(p || '');
  return /^([a-zA-Z]:[\\/]|[\\/]{2})/.test(s) ? s.replace(/\//g, '\\').toLowerCase() : s;
}

// 判断是否为音频扩展名（用于跳字幕查找等同步分支）
function isAudioExt(p) {
  return mediaExtensions.audio.includes(mediaExtOf(p));
}

// === 音量增益管线（Web Audio：音量可放大到 0%~200%，带防破音保护） ===
// 原理：在 <video> 与扬声器之间加装“数字功放”。video.volume 被系统限制在 0~1（0%~100%），
// 但 GainNode 放大倍率无上限，可把音频信号物理放大到 200% 甚至更高。
let audioCtx = null;
let audioCtxIdleTimer = null;
let gainNode = null;
let audioPipelineReady = false; // 增益管线是否可用（初始化失败则回退原生音量 0~100%）
let masterVolume = 1.0;         // 用户音量 0.0 ~ 2.0：0~1 原生区，1~2 增益放大区
let analyserNode = null;        // 频谱分析器（从管线分路读取实时频率数据，供音乐模式可视化）

// 惰性初始化音频增益管线。铁律：同一个 <video> 一生只能绑定一次 MediaElementSource，
// 重复绑定会抛错，因此必须保证本函数只成功执行一次（换片/切歌时绝不重建）。
function initAudioPipeline() {
  if (audioPipelineReady) return true;
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return false;

    audioCtx = new AudioContextClass();

    // 1) 视频声源接入调音台（仅此一次，成功后永久绑定）
    const sourceNode = audioCtx.createMediaElementSource(video);

    // 2) 增益放大器：负责 100%~200% 的扩展音量
    gainNode = audioCtx.createGain();
    // 初值直接对齐当前音量：若先设 1.0 再靠 setTargetAtTime 过渡，静音/低音量用户
    // 首次播放会先以满音量响几十毫秒（爆音）。首次绑定不需要平滑过渡。
    gainNode.gain.value = Math.max(0, Math.min(2.0, masterVolume));

    // 3.5) 频谱分析器（只读分流，不改变音质）：接在增益后、压缩前，
    //     可视化数据反映用户实际听到的（含增益效果）信号
    analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 256;                 // 128 个频率桶，足够绘制细腻频谱
    analyserNode.smoothingTimeConstant = 0.82;  // 时间平滑：柱子过渡更柔和自然

    // 4) 防破音动态压缩器（安全气囊）：常规音量（峰值低于 -3dB）完全不受影响，
    //    一旦放大后接近 0dB 峰值，自动柔和削平毛刺，防止喇叭“滋啦”破音。
    const compressor = audioCtx.createDynamicsCompressor();
    compressor.threshold.setValueAtTime(-3, audioCtx.currentTime);
    compressor.knee.setValueAtTime(6, audioCtx.currentTime);
    compressor.ratio.setValueAtTime(20, audioCtx.currentTime);
    compressor.attack.setValueAtTime(0.002, audioCtx.currentTime);
    compressor.release.setValueAtTime(0.1, audioCtx.currentTime);

    // 5) 串联管线：视频源 -> 增益放大器 -> 频谱分析器 -> 防破音压缩器 -> 扬声器
    sourceNode.connect(gainNode);
    gainNode.connect(analyserNode);
    analyserNode.connect(compressor);
    compressor.connect(audioCtx.destination);

    audioPipelineReady = true;
    console.info('[BBPlayer] 音频增益管线已就绪：音量支持 0%~200%，防破音已启用');
    // 兜底激活调音台：部分自动播放策略下 AudioContext 会处于挂起状态
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return true;
  } catch (err) {
    console.warn('音频增益管线初始化失败，回退到原生音量控制(0%~100%):', err);
    audioPipelineReady = false;
    return false;
  }
}

// === 纯音频音乐播放效果：频谱动画 + 封面 + 歌名 ===
// 频谱数据来源：initAudioPipeline 创建的 analyserNode（只读分流，不影响音量/防破音链路）。

// 按当前窗口尺寸重新铺设频谱画布（含高分屏清晰度补偿，尺寸未变化时跳过重建）
function setupSpectrumCanvas() {
  if (!musicSpectrumCanvas || !musicVisualizer) return;
  const rect = musicVisualizer.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.min(rect.width * 0.64, 720);
  const h = 64;
  const nextW = Math.round(w * dpr);
  const nextH = Math.round(h * dpr);
  // 显示尺寸交给 CSS（width: min(64%, 720px); height: 64px），JS 只在绘制缓冲尺寸变化时重设
  if (musicSpectrumCanvas.width !== nextW) musicSpectrumCanvas.width = nextW;
  if (musicSpectrumCanvas.height !== nextH) musicSpectrumCanvas.height = nextH;
}

// 绘制一帧频谱柱状图（32 根细渐变圆角柱，青→紫，顶部亮、底部融入背景）
function drawSpectrumFrame() {
  if (!isMusicMode) { musicAnimFrame = null; return; }
  if (video.paused) {
    // 暂停即停：清空画布（干净利落），不再空转耗电
    musicAnimFrame = null;
    if (musicSpectrumCanvas && musicSpectrumCanvas.width > 0 && spectrumCtx) {
      spectrumCtx.clearRect(0, 0, musicSpectrumCanvas.width, musicSpectrumCanvas.height);
    }
    return;
  }
  if (!spectrumCtx && musicSpectrumCanvas) spectrumCtx = musicSpectrumCanvas.getContext('2d');
  const ctx = spectrumCtx;
  if (!ctx || !analyserNode) { musicAnimFrame = null; return; }
  const W = musicSpectrumCanvas.width;
  const H = musicSpectrumCanvas.height;
  if (!W || !H) { musicAnimFrame = null; return; }

  // 采样缓冲复用：仅在桶数变化（管线重建）时重新分配，避免每帧都产生一个新数组交给 GC
  const binCount = analyserNode.frequencyBinCount;
  if (!spectrumBins || spectrumBins.length !== binCount) spectrumBins = new Uint8Array(binCount);
  const bins = spectrumBins;
  analyserNode.getByteFrequencyData(bins);

  const barCount = 32;
  // 只取低频到中频段（前 96 桶），人耳最敏感、视觉最"音乐"
  const usable = Math.min(bins.length, 96);
  const step = Math.max(1, Math.floor(usable / barCount));

  ctx.clearRect(0, 0, W, H);
  const gap = Math.max(2, W * 0.008);
  const bw = (W - gap * (barCount - 1)) / barCount;

  for (let i = 0; i < barCount; i++) {
    let sum = 0;
    for (let j = 0; j < step; j++) sum += bins[Math.min(i * step + j, bins.length - 1)];
    const v = (sum / step) / 255;
    // 底部留出低亮"基座"，柱子最高 88% 高度
    const bh = Math.max(3, v * H * 0.88);
    const x = i * (bw + gap);
    const hue = 190 + (i / barCount) * 80; // 190(青) → 270(紫)
    // 渐变必须从柱顶 (H-bh) 起：矮柱才能"自己从头亮到尾"。试过缓存为固定 (0,0)-(0,H) 渐变，
    // 结果安静段的 3px 基座柱落在渐变最暗端几乎不可见（视觉回归），故保留逐帧创建（GC 代价审计定级：可忽略）。
    const grad = ctx.createLinearGradient(0, H - bh, 0, H);
    grad.addColorStop(0, `hsla(${hue}, 95%, 66%, 0.95)`);  // 柱顶亮
    grad.addColorStop(1, `hsla(${hue}, 95%, 62%, 0.10)`);  // 柱底融入背景
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(x, H - bh, bw, bh, Math.min(bw / 2, 2.5));
    ctx.fill();
  }

  musicAnimFrame = requestAnimationFrame(drawSpectrumFrame);
}

let coverGlowCanvas = null;
let coverGlowCtx = null;

// 从封面图采样主色，把背景渐变与环境光晕染成歌的主色调（Ambient 风格）。
// file:// 页面下 canvas 读本地图一般允许；万一被污染/受限，catch 后保留默认深色背景，绝不崩。
function applyCoverGlow(imgEl) {
  if (!musicVisualizer || !imgEl) return;
  try {
    if (!coverGlowCanvas) {
      coverGlowCanvas = document.createElement('canvas');
      coverGlowCanvas.width = coverGlowCanvas.height = 24;
      coverGlowCtx = coverGlowCanvas.getContext('2d', { willReadFrequently: true });
    }
    const ctx = coverGlowCtx;
    if (!ctx) return;
    ctx.clearRect(0, 0, 24, 24);
    ctx.drawImage(imgEl, 0, 0, 24, 24);
    const d = ctx.getImageData(0, 0, 24, 24).data;
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
    if (!n) return;
    r = Math.round(r / n); g = Math.round(g / n); b = Math.round(b / n);
    // 背景用主色做光源：深色主题压暗 55% 配深蓝衬底；浅色主题提亮配浅蓝白衬底。
    // 光晕直接用主色半透明（两主题共用）
    const light = isLightTheme();
    musicVisualizer.style.background = light
      ? `radial-gradient(ellipse 130% 95% at 50% 22%, rgb(${Math.min(255, Math.round(r * 0.9)) | 0},${Math.min(255, Math.round(g * 0.9)) | 0},${Math.min(255, Math.round(b * 0.9)) | 0}) 0%, #dfe9f6 58%, #f2f4f9 100%)`
      : `radial-gradient(ellipse 130% 95% at 50% 22%, rgb(${(r * 0.55) | 0},${(g * 0.55) | 0},${(b * 0.55) | 0}) 0%, #101a30 58%, #070b16 100%)`;
    musicVisualizer.style.setProperty('--cover-glow', `rgba(${r},${g},${b},0.35)`);
  } catch (err) {
    // 忽略：保留默认背景
  }
}

// 切换进入音乐模式：显示效果层、铺设画布、隐藏音频无意义的按钮、异步加载封面
async function enterMusicMode(filePath, displayName) {
  isMusicMode = true;
  // 音乐模式不显示外挂字幕：进入时立刻收起可能已经渲染出来的字幕（如无画面音轨的 mp4 + 同名 srt）
  renderSubtitlesAt(video.currentTime);
  // 保底：频谱依赖 analyserNode（由音频增益管线创建）。正常路径下播放时已惰性建好，
  // 这里再确认一次，避免"管线尚未建立 → 频谱画不出来且不会自动重试"的死角。
  ensureAudioPipeline();
  if (musicVisualizer) {
    // 先清掉上一首封面染上的行内主色背景/光晕，新封面加载成功后再由 applyCoverGlow 写入
    musicVisualizer.style.background = '';
    musicVisualizer.style.removeProperty('--cover-glow');
    musicVisualizer.style.display = 'flex';
    setupSpectrumCanvas();
  }
  if (musicTitleEl) musicTitleEl.textContent = displayName || '未命名曲目';

  // 元信息行：格式 · 时长（loadedmetadata 后 duration 已可用）
  if (musicMetaEl) {
    const ext = mediaExtOf(filePath).toUpperCase();
    const dur = (Number.isFinite(video.duration) && video.duration > 0) ? formatTime(video.duration) : '';
    musicMetaEl.textContent = [ext, dur].filter(Boolean).join(' · ');
  }

  // 音频没有画面可截、没有字幕可挂：隐藏相关按钮并收起字幕菜单
  if (subtitleBtn) subtitleBtn.style.display = 'none';
  if (screenshotBtn) screenshotBtn.style.display = 'none';
  if (subtitleMenu) subtitleMenu.classList.remove('show');

  // 封面：异步查找前先重置为默认图标，防止切歌期间闪烁上一首旧封面；令牌防串台
  if (musicCoverImg) {
    musicCoverImg.style.display = 'none';
    musicCoverImg.src = '';
  }
  if (musicCoverFallback) musicCoverFallback.style.display = 'flex';
  const token = ++musicCoverToken;
  let coverUrl = null;
  if (filePath) {
    try { coverUrl = await window.electronAPI.findCover(filePath); } catch (err) { coverUrl = null; }
  }
  if (token !== musicCoverToken) return; // 已切换到别的媒体，丢弃本次结果
  if (coverUrl && musicCoverImg) {
    const myToken = token;
    musicCoverImg.onload = () => {
      if (myToken !== musicCoverToken) return; // 旧歌封面晚到：丢弃，不覆盖新歌
      musicCoverImg.style.display = 'block';
      if (musicCoverFallback) musicCoverFallback.style.display = 'none';
      applyCoverGlow(musicCoverImg);
    };
    musicCoverImg.onerror = () => {
      if (myToken !== musicCoverToken) return;
      musicCoverImg.style.display = 'none';
      if (musicCoverFallback) musicCoverFallback.style.display = 'flex';
    };
    musicCoverImg.src = coverUrl;
  } else {
    if (musicCoverImg) musicCoverImg.style.display = 'none';
    if (musicCoverFallback) musicCoverFallback.style.display = 'flex';
  }

  // 若正在播放，立即启动频谱动画（暂停状态等 play 事件再启动）
  if (!video.paused && !musicAnimFrame) drawSpectrumFrame();
}

// 退出音乐模式（切回视频或清空播放器）：隐藏效果层、停动画、恢复按钮
function exitMusicMode() {
  isMusicMode = false;
  musicCoverToken++; // 作废未落地的封面加载
  if (musicAnimFrame) { cancelAnimationFrame(musicAnimFrame); musicAnimFrame = null; }
  if (musicVisualizer) musicVisualizer.style.display = 'none';
  if (subtitleBtn) subtitleBtn.style.display = '';
  if (screenshotBtn) screenshotBtn.style.display = '';
}

// 统一应用音量：masterVolume 范围 0~2。
// 增益可用时：video.volume 固定满格，总音量完全交给 gainNode 放大；
// 增益不可用（初始化失败回退）：直接限制在原生 0~1。
function applyMasterVolume() {
  const clamped = Math.max(0, Math.min(2.0, masterVolume));
  masterVolume = clamped;

  if (audioPipelineReady && audioCtx && gainNode) {
    // 暂停态下不唤醒已休眠的 AudioContext：暂停满 8 秒会 suspend 释放音频线程，
    // 此时调音量只改增益参数即可；播放（play 事件）时才无条件 resume
    if (audioCtx.state === 'suspended' && !video.paused) audioCtx.resume().catch(() => {});
    const now = audioCtx.currentTime;
    gainNode.gain.cancelScheduledValues(now);
    // 指数平滑过渡（约 10ms 趋近目标），防止瞬间拉高音量产生“啪”的爆音
    gainNode.gain.setTargetAtTime(clamped, now, 0.01);
    video.volume = 1; // 增益模式下视频元素保持满格
  } else {
    video.volume = Math.min(1.0, clamped);
  }

  // UI 同步：滑块值、音量图标、超量警示样式与按钮提示
  if (volumeSlider) volumeSlider.value = String(clamped);
  setVolumeIcon(clamped);
  if (volumeSlider) volumeSlider.classList.toggle('boost', clamped > 1);
  if (volumeBtn) {
    volumeBtn.title = clamped > 1
      ? `音量 ${Math.round(clamped * 100)}%（增益放大，已开启防破音）`
      : `音量 ${Math.round(clamped * 100)}% / 静音`;
  }
}

// 首次播放/调音量时再建立音频增益管线。启动阶段不创建 AudioContext（实测会卡 80~90ms），
// 建好后立刻重跑 applyMasterVolume，让存档里 >100% 的增益档位生效。
function ensureAudioPipeline() {
  if (audioPipelineReady) return true;
  if (!initAudioPipeline()) return false;
  applyMasterVolume();
  if (video.paused) scheduleAudioSuspend(); // 暂停态首次调音量建管线后，同样 8 秒后自动挂起
  return true;
}

// 暂停满 8 秒后自动挂起音频上下文释放硬件线程（重复调用会重置计时）
function scheduleAudioSuspend() {
  if (audioCtxIdleTimer) { clearTimeout(audioCtxIdleTimer); audioCtxIdleTimer = null; }
  if (!audioCtx || !video.paused || audioCtx.state !== 'running' || typeof audioCtx.suspend !== 'function') return;
  audioCtxIdleTimer = setTimeout(() => {
    audioCtxIdleTimer = null;
    if (video.paused && audioCtx && audioCtx.state === 'running') audioCtx.suspend().catch(() => {});
  }, 8000);
}

const HISTORY_KEY = 'bb_player_history';
const SETTINGS_KEY = 'bb_player_settings';
const HISTORY_MAX = 200;
// 跨窗口历史变更回执：另一窗口清空/删除历史时写入，本窗口在下一次打卡前检测到就压制当前片，
// 避免"另一个窗口清空历史后，本窗口 5 秒打卡又把正在播的那条写回去"。
const HISTORY_TOMBSTONE_KEY = 'bb_player_history_tombstone';
let historyTombstoneSeen = '';
try { historyTombstoneSeen = localStorage.getItem(HISTORY_TOMBSTONE_KEY) || ''; } catch (e) { /* 忽略读取失败 */ }

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00'; // Infinity（无时长媒体）与 NaN 一并兜底，避免 "Infinity:NaN:NaN"
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);

  const pad = (num) => String(num).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

// 倍速显示统一格式：整数保留一位小数（1.0x），非整数原样（1.25x），避免 toFixed(1) 把 1.25 显示成 1.3x
function formatSpeed(speed) {
  return `${Number.isInteger(speed * 10) ? speed.toFixed(1) : String(speed)}x`;
}

// 轻提示 Toast 弹窗（连续调用时重置计时器，避免提前消失）
function showToast(message) {
  if (!toastNotice) return;
  toastNotice.textContent = message;
  toastNotice.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastNotice.classList.remove('show');
    toastTimer = null;
  }, 2500);
}

// === 播放历史存取（限制条数） ===
function loadHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '{}');
    const out = {};
    for (const [key, val] of Object.entries(raw)) {
      if (val && typeof val === 'object' && typeof val.t === 'number' && Number.isFinite(val.t) && val.t >= 0) {
        out[key] = val;
      }
    }
    return out;
  } catch (e) {
    console.error('读取播放历史失败:', e);
    return {};
  }
}

function saveHistoryEntry(pathKey, time) {
  try {
    const history = loadHistory();
    history[pathKey] = { t: Math.floor(time), ts: Date.now() };
    const keys = Object.keys(history);
    const trimmed = keys.length > HISTORY_MAX
      ? Object.fromEntries(Object.entries(history).sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0)).slice(0, HISTORY_MAX))
      : history;
    localStorage.setItem(HISTORY_KEY, JSON.stringify(trimmed));
  } catch (e) {
    console.error('保存播放历史失败:', e);
  }
}

// 写入历史变更回执（path 为空串代表清空全部；否则为被删除的单条路径）
function writeHistoryTombstone(pathKey) {
  try { localStorage.setItem(HISTORY_TOMBSTONE_KEY, JSON.stringify({ path: pathKey || '', ts: Date.now() })); } catch (e) { /* 忽略 */ }
}

// 读取其他窗口写入的历史变更回执：若正在播的那条被清空/删除，压制本窗口打卡
function syncHistoryTombstone() {
  let raw = '';
  try { raw = localStorage.getItem(HISTORY_TOMBSTONE_KEY) || ''; } catch (e) { return; }
  if (!raw || raw === historyTombstoneSeen) return;
  historyTombstoneSeen = raw;
  try {
    const t = JSON.parse(raw);
    if (currentFilePath && (!t.path || t.path === currentFilePath)) {
      historySuppressedKey = currentFilePath;
    }
  } catch (e) { /* 坏数据忽略 */ }
}

// === 用户设置持久化（音量/倍速/字幕样式/播放模式） ===
let persistSettingsTimer = null;
let persistedSettingsSnapshot = null;

function currentSettingsSnapshot() {
  return {
    volume: masterVolume,
    speed: currentSpeed,
    subtitleOffset,
    subtitleFontSize: currentSubtitleFontSize,
    subtitleVisible: isSubtitleVisible,
    playMode,
    appearance: isLightTheme() ? 'light' : 'dark'
  };
}

// 只合并本窗口真正改动过的字段：多窗口同时改设置时，不再用本窗口的旧快照整对象覆盖别窗口的改动
function persistSettings() {
  if (persistSettingsTimer) {
    clearTimeout(persistSettingsTimer);
    persistSettingsTimer = null;
  }
  try {
    const current = currentSettingsSnapshot();
    const base = persistedSettingsSnapshot || current;
    const changed = {};
    for (const key of Object.keys(current)) {
      if (current[key] !== base[key]) changed[key] = current[key];
    }
    let stored = {};
    try { stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'); } catch (e) { stored = {}; }
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) stored = {};
    Object.assign(stored, changed);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(stored));
    persistedSettingsSnapshot = current;
  } catch (e) {
    // 忽略写入失败
  }
}

// 高频滑块/滚轮调音用防抖写盘，关窗前兜底立刻落盘
function schedulePersistSettings() {
  if (persistSettingsTimer) clearTimeout(persistSettingsTimer);
  persistSettingsTimer = setTimeout(persistSettings, 250);
}
window.addEventListener('beforeunload', () => {
  if (persistSettingsTimer) persistSettings();
});

// === 外观切换图标（必须声明在 restoreSettings 之前）===
// restoreSettings 在脚本求值阶段就同步执行并调用 applyAppearance()，而 applyAppearance 要读这两个常量。
// const 存在"暂时性死区"（TDZ）：若把它们留在文件后面的外观章节里声明，这里会抛 ReferenceError，
// 而异常会被 restoreSettings 的 try/catch 吞掉，导致其后**所有**设置恢复
// （音量、字幕字号、倍速按钮文案、菜单选中态）静默失效——用户设的音量每次重启都退回 100%。
const SUN_ICON = '<circle cx="12" cy="12" r="4.5"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.77 1.77M17.33 17.33l1.77 1.77M4.9 19.1l1.77-1.77M17.33 6.67l1.77-1.77"/>';
const MOON_ICON = '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
// 音量图标档位缓存也必须在 restoreSettings 之前声明（避免 TDZ 触发 ReferenceError 中断设置恢复）
let lastVolumeIconLevel = -1;

(function restoreSettings() {
  try {
    // 音频增益管线刻意不在这里同步建立：new AudioContext() 需要初始化音频输出设备与音频线程，
    // 而本文件是 body 末尾的同步脚本，任何同步耗时都会把首帧（进而窗口内容）一起往后推。
    // 改为首次播放/调音量时再由 ensureAudioPipeline 惰性建立（启动期完全不创建 AudioContext）。
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    // 音量范围 0~200%：旧存档只有 0~1，直接兼容；非法值或损坏数据钳制回安全范围
    if (typeof s.volume === 'number' && isFinite(s.volume)) masterVolume = Math.max(0, Math.min(2, s.volume));
    // 倍速必须钳制在合法范围：localStorage 损坏存入 0/负数/超大值时，
    // playbackRate 赋值会抛异常并中断后续所有设置的恢复
    if (typeof s.speed === 'number' && isFinite(s.speed) && s.speed >= 0.25 && s.speed <= 4) currentSpeed = s.speed;
    if (typeof s.subtitleOffset === 'number' && isFinite(s.subtitleOffset)) subtitleOffset = Math.max(-60, Math.min(60, s.subtitleOffset));
    if (typeof s.subtitleFontSize === 'number' && isFinite(s.subtitleFontSize)) currentSubtitleFontSize = Math.max(12, Math.min(48, s.subtitleFontSize));
    if (typeof s.subtitleVisible === 'boolean') isSubtitleVisible = s.subtitleVisible;
    if (s.playMode && ['list-loop', 'random', 'single-loop'].includes(s.playMode)) {
      playMode = s.playMode;
    }
    updatePlayModeUI(playMode, false);
    // 外观主题恢复（默认深色；浅色需显式标记），并同步外观按钮图标（不写回存储）
    if (s.appearance === 'light') document.documentElement.dataset.theme = 'light';
    applyAppearance(isLightTheme());
    if (customSubtitle) {
      customSubtitle.style.fontSize = `${currentSubtitleFontSize}px`;
      // 只恢复字号，不动 display：显隐由 renderSubtitlesAt 统一裁决，
      // 启动就置 block 会在无字幕内容时露出一条空的字幕样式横条（空状态没有任何时机收起它）
    }
    // 字幕开关菜单文案与恢复的状态保持一致
    if (toggleSubBtn) toggleSubBtn.textContent = isSubtitleVisible ? '隐藏字幕' : '显示字幕';
    applyMasterVolume(); // 应用恢复的 0~200% 音量并统一同步滑块/图标/警示样式
    if (speedBtn) speedBtn.textContent = formatSpeed(currentSpeed);
    if (speedMenu) {
      speedMenu.querySelectorAll('.menu-item').forEach(i => {
        i.classList.toggle('active', parseFloat(i.getAttribute('data-speed')) === currentSpeed);
      });
    }
  } catch (e) {
    console.error('恢复设置失败:', e);
  }
})();

// 记录启动恢复后的设置基线：persistSettings 只写入之后真正改动过的字段（多窗口互不覆盖）
persistedSettingsSnapshot = currentSettingsSnapshot();

// 全局保存创出的 Blob URL，方便垃圾回收释放
let currentBlobUrl = null;

function revokeCurrentBlobUrl() {
  if (currentBlobUrl) {
    URL.revokeObjectURL(currentBlobUrl);
    currentBlobUrl = null;
  }
}

let autoNextTimer = null;

// 加载序号令牌：loadAndPlayVideo 已异步化（等待主进程转 URL），
// 快速连续切换视频时旧调用在 await 后作废，防止交错写入播放器状态
let loadSequence = 0;

// 连续播放失败集合（成功加载元数据时清空）；列表内所有条目都失败过才停止自动跳转
let failedPlaylistKeys = new Set();

// 最近一次"格式转换失败"的具体原因（缺 ffmpeg / 磁盘不足 / 文件损坏），带文件路径。
// 放在文件顶部而非兜底代码块里：loadAndPlayVideo 会读它，而函数定义在兜底块之前，
// 用 let 声明在后方会踩"暂时性死区"（TDZ）——本项目此前已因同类问题踩过一次坑。
let lastConvertError = null;   // { path, message }

function clearAutoNextTimer() {
  if (autoNextTimer) {
    clearTimeout(autoNextTimer);
    autoNextTimer = null;
  }
}

// === 核心：通用视频加载与播放函数 (双重保险机制) ===
// 历史续播检查的临时监听器单例：loadAndPlayVideo 每次加载注册一对
// loadedmetadata/error 监听器，被打断的旧对必须被新加载先卸下（见函数内注释）
let historyMetaListeners = null;

async function loadAndPlayVideo(filePathOrFile) {
  if (!filePathOrFile) return;

  const seq = ++loadSequence; // 本次加载的令牌

  // 一进来就作废上一条视频的兜底状态：下面的 await 可能要等几分钟（新片需要转换），
  // 期间旧片的定时器若照旧触发，就会对旧片白跑一次完整重编码，甚至把正在加载的新片劫持掉。
  if (noPictureTimer) { clearTimeout(noPictureTimer); noPictureTimer = null; }
  if (audioCheckTimer) { clearTimeout(audioCheckTimer); audioCheckTimer = null; }
  clearPendingVideoClick(); // 旧视频画面上挂起的 250ms 单击不能落到刚切的新片上
  pendingRestoreTime = 0;

  let targetSrc = '';
  let fileName = '';
  let fullPath = '';
  // 新片是否具有物理路径先记在局部变量里：若 prepareMedia 失败回滚，绝不能把正在播
  // 的旧片 hasRealPath 冲成 false（否则旧片的历史打卡与运行时兜底都会静默失效）
  let resolvedHasRealPath = false;

  if (typeof filePathOrFile === 'string') {
    fullPath = filePathOrFile;
    fileName = baseNameOf(filePathOrFile);
    resolvedHasRealPath = true;
    // 经兼容层取播放地址：原生格式原样返回；内核打不开的格式会先转换好再返回产物地址。
    // 注意 fullPath 始终是"原始文件"——标题/历史/续播/同名字幕都靠它，绝不能换成临时产物路径。
    try {
      targetSrc = await window.electronAPI.prepareMedia(fullPath);
    } catch (err) {
      console.warn('获取播放地址失败:', err);
      targetSrc = '';
    }
  } else if (filePathOrFile instanceof File) {
    fileName = filePathOrFile.name;
    // 从原生 API 提取物理路径（失败时返回空串，走 Blob 播放）
    const extractedPath = window.electronAPI.getFilePath(filePathOrFile);

    if (extractedPath) {
      fullPath = extractedPath;
      resolvedHasRealPath = true;
      try {
        targetSrc = await window.electronAPI.prepareMedia(extractedPath);
      } catch (err) {
        console.warn('获取播放地址失败:', err);
        targetSrc = '';
      }
    } else {
      // 降级双保险：URL.createObjectURL(file) 内存直接播放（无物理路径，不记历史）
      revokeCurrentBlobUrl();
      currentBlobUrl = URL.createObjectURL(filePathOrFile);
      targetSrc = currentBlobUrl;
      fullPath = filePathOrFile.name;
    }
  }

  // 异步等待期间用户已切换到其他视频：本次加载整体作废，避免旧状态覆盖新视频
  if (seq !== loadSequence) return;

  // 每个文件"每次播放"允许运行时兜底一次（上次兜底过≠这次也不行；
  // 而且已经转好的产物会被主进程直接复用，不会重复劳动）
  if (resolvedHasRealPath && fullPath) convertFallbackTried.delete(fullPath);

  if (!targetSrc) {
    // 源解析失败（文件已被删除 / 扩展名不受支持 / 转换失败等）：本次切换其实没有真正发生，
    // 把列表索引与高亮回滚到“最近一次成功加载”的条目（不能回滚到乐观切换前索引：
    // 快速连点 A→B→C 时 B 从未加载成功，回滚到 B 会让高亮指向没在播的条目），
    // 避免"高亮指着 B、实际还在播 A"的错位状态
    currentPlaylistIndex = lastLoadedPlaylistIndex;
    renderPlaylist();
    // 旧片仍在播：入口处已清掉它的静音兜底定时器，回滚时重新排上，避免旧片静音问题被吞掉
    if (isVideoLoaded && currentFilePath && !video.paused) scheduleAudioCheck();
    // 转换失败时用它报出的具体原因（缺 ffmpeg / 磁盘不足 / 文件损坏），别用笼统的"无法解析媒体源"。
    // 必须核对路径：失败原因可能来自上一条视频，错报会把人带偏。
    const sameFile = lastConvertError && lastConvertError.path &&
      lastConvertError.path.toLowerCase() === String(fullPath).toLowerCase();
    if (sameFile) {
      showToast(`转换失败：${lastConvertError.message}`);
    } else {
      showToast(`无法解析媒体源：${fileName}`);
    }
    lastConvertError = null;
    return;
  }
  lastConvertError = null;   // 成功加载，清掉上一次的转换失败原因

  // 记住最近一次成功加载的列表索引，供后续切换失败时回滚
  if (currentPlaylistIndex >= 0 && currentPlaylistIndex < playlist.length) {
    lastLoadedPlaylistIndex = currentPlaylistIndex;
  }

  // 若目标不是新创建的 Blob，释放旧的 Blob 资源
  if (targetSrc !== currentBlobUrl) {
    revokeCurrentBlobUrl();
  }

  hasRealPath = resolvedHasRealPath;
  currentFilePath = fullPath;
  historySuppressedKey = null; // 换了片子，历史记录恢复常态
  if (videoTitleEl) videoTitleEl.textContent = fileName;

  // 重置字幕状态（新视频不沿用上一部的字幕）
  currentSubtitleData = [];
  manualSubtitleFor = null; // 换片后清掉"手动字幕优先"标记，否则新片永远不会自动加载同名字幕
  if (customSubtitle) customSubtitle.classList.add('hidden');
  lastRenderedSubText = null; // 清空缓存文案，否则新片首句若与上一部末句同文会被判为"无需重绘"而漏显

  // 重置续播状态（新视频不沿用上一部的续播提示）
  pendingResumeTime = 0;
  hideResumeToast();

  // 重置进度打卡基准（防止新旧视频秒数撞车丢一次保存）
  lastSavedProgressSec = -1;

  // 字幕状态重置完成后，若本次加载的正是随拖字幕配套的视频，立即应用登记的字幕
  tryApplyPendingDropSubtitle();

  // 确定已切换到新源后立即退出上一首的音乐界面，避免加载元数据期间残留旧封面和歌名
  exitMusicMode();

  video.src = targetSrc;

  // 保留并应用当前的倍速设置
  video.playbackRate = currentSpeed;

  // 隐藏无视频空状态
  if (emptyState) emptyState.style.display = 'none';
  isVideoLoaded = true;

  // 尝试自动播放（带令牌校验：快速连播时旧视频的异步回调不覆盖新视频的播放状态 UI）
  // 首次播放前先建好音频增益管线：(1) 不在启动期建 AudioContext；(2) 避免开头几毫秒按原生音量出声
  ensureAudioPipeline();
  video.play().then(() => {
    if (seq !== loadSequence) return;
    // 播放成功但用户已手动暂停（如播放中立刻按了暂停）：以元素实际状态为准
    if (video.paused) { updatePlayPauseUI(false); return; }
    updatePlayPauseUI(true);
  }).catch((err) => {
    if (seq !== loadSequence) return;
    console.warn('自动播放被阻断，等待手动触发:', err);
    updatePlayPauseUI(false);
  });

  showToast(`已加载: ${fileName}`);

  // 检查并自动加载同目录下的同名字幕 (仅当有物理路径且确为视频时；音频文件无字幕，避免同名 .srt 被误挂)
  if (hasRealPath && !isAudioExt(fullPath)) {
    // 仅当最后一个 '.' 位于路径分隔符之后才视为扩展名（目录名含点不算），避免 C:\a.b\movie 被误截断
    const lastDot = fullPath.lastIndexOf('.');
    const lastSep = Math.max(fullPath.lastIndexOf('/'), fullPath.lastIndexOf('\\'));
    if (lastDot > lastSep) {
      const basePath = fullPath.substring(0, lastDot);
      checkAndAutoLoadSubtitles(basePath);
    }
  }

  // 检查播放历史记忆（仅真实路径）
  // 等元数据就绪后再判断，确保"接近完结"过滤使用真实 duration；
  // 带令牌校验，避免旧视频的续播检查误应用到新视频；加载失败时也要清理，防止监听器累积
  if (hasRealPath) {
    const resumeToken = fullPath;
    // 单例注册：换 src 打断旧加载时只触发 emptied/abort（不触发本对监听器），
    // 旧对若不主动卸下会永久累积（实测 20 次连切泄漏 40 个）。新加载先卸旧对，任何时刻至多 1 对在挂。
    if (historyMetaListeners) {
      video.removeEventListener('loadedmetadata', historyMetaListeners.onMeta);
      video.removeEventListener('error', historyMetaListeners.onError);
    }
    const cleanup = () => {
      if (historyMetaListeners && historyMetaListeners.onMeta === onMeta) historyMetaListeners = null;
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('error', onError);
    };
    const onMeta = () => {
      cleanup();
      if (currentFilePath === resumeToken) checkHistoryResume(resumeToken);
    };
    const onError = () => cleanup();
    historyMetaListeners = { onMeta, onError };
    video.addEventListener('loadedmetadata', onMeta);
    video.addEventListener('error', onError);
  }
}

// 通过主进程读取字幕文件（避免 fetch file:// 的路径编码与 CORS 问题）。
// 只负责"读 + 令牌校验 + 应用"；"手动优先"是**自动加载独有的策略**，放在
// checkAndAutoLoadSubtitles 里判断——此前它被写在本函数内，导致从菜单手动选字幕
// （同样走本函数、expectedVideoPath 正是当前视频）被当成"自动加载"静默拒绝，
// 用户看到的是"加载字幕文件失败"，且此后再也无法通过菜单换字幕。
async function loadSubtitleFromPath(filePath, expectedVideoPath) {
  if (!filePath) return false;
  try {
    const text = await window.electronAPI.readTextFile(filePath);
    if (text) {
      // 校验视频未切换，避免对话框/读取期间切了片，旧字幕覆盖到新视频上
      if (expectedVideoPath && currentFilePath !== expectedVideoPath) return false;
      parseAndApplySubtitle(text);
      return true;
    }
  } catch (err) {
    console.warn('读取字幕失败:', err);
  }
  return false;
}

// 检查同名本地字幕（并行探测 .srt / .vtt / .ass / .ssa，按顺序取第一个命中的）
async function checkAndAutoLoadSubtitles(basePath) {
  // 用户手动给这个视频配过字幕（拖入或菜单选择）→ 同名字幕自动加载一律让位，
  // 否则用户精心调好的字幕会被同目录下那个同名的破字幕顶掉
  if (manualSubtitleFor && manualSubtitleFor === currentFilePath) return;
  const videoKey = currentFilePath; // 发起时的视频路径（令牌）
  const exts = mediaExtensions.subtitle;
  if (!exts.length) return;
  const texts = await Promise.all(
    exts.map(ext => window.electronAPI.readTextFile(`${basePath}.${ext}`).catch(() => null))
  );
  if (currentFilePath !== videoKey) return;
  if (manualSubtitleFor && manualSubtitleFor === currentFilePath) return;
  if (isMusicMode) return; // 已判定为纯音频音乐模式：不挂字幕、不弹"已自动载入字幕"提示
  const text = texts.find(Boolean);
  if (text) {
    parseAndApplySubtitle(text);
    showToast('已自动载入同名外挂字幕');
  }
}

// 检查播放历史与续播弹窗
function hideResumeToast() {
  if (resumeToastTimer) {
    clearTimeout(resumeToastTimer);
    resumeToastTimer = null;
  }
  if (resumeToast) resumeToast.style.display = 'none';
}

function showResumeToast() {
  if (!resumeToast) return;
  resumeToast.style.display = 'flex';
  if (resumeToastTimer) clearTimeout(resumeToastTimer);
  resumeToastTimer = setTimeout(hideResumeToast, RESUME_TOAST_AUTO_HIDE_MS);
}

function checkHistoryResume(pathKey) {
  if (!pathKey) return;
  const history = loadHistory();
  const saved = history[pathKey];
  if (saved && Number.isFinite(saved.t) && saved.t >= 5) {
    // 过滤播放已接近完结 (剩余 < 8s 或进度 > 95%) 的记录，避免进入即结束
    if (video.duration && (video.duration - saved.t < 8 || saved.t / video.duration > 0.95)) {
      hideResumeToast();
      return;
    }
    pendingResumeTime = saved.t;
    if (resumeTimeText) resumeTimeText.textContent = formatTime(saved.t);
    showResumeToast();
  } else {
    hideResumeToast();
  }
}

// 用户刚清空观看历史后记录"当前正在播的路径"：否则 5 秒定时打卡会立刻把它写回去，"清空"变成假成功
let historySuppressedKey = null;

// 自动打卡记录播放进度（暂停或进度未变时跳过，避免无谓的解析/排序/写盘）
let lastSavedProgressSec = -1;
function saveCurrentProgress() {
  syncHistoryTombstone(); // 另一窗口若刚清空/删除历史，先同步回执再决定是否打卡
  if (!currentFilePath || !hasRealPath) return;
  if (historySuppressedKey === currentFilePath) return;
  if (video.paused || !video.duration || video.currentTime < 3) return;
  const sec = Math.floor(video.currentTime);
  if (sec === lastSavedProgressSec) return;
  lastSavedProgressSec = sec;
  saveHistoryEntry(currentFilePath, video.currentTime);
}

// 定时保存进度 (每 5 秒打卡)
setInterval(saveCurrentProgress, 5000);

// === 点击“打开本地视频文件”按键交互（支持多选） ===
if (openFileBtn) {
  openFileBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    window.electronAPI.openFileDialog().then(files => {
      if (files && files.length > 0) {
        // "选择文件打开"同样是明确打开意图：新文件也要立即切播，不能只入列。
        // 空列表时 addFilesToPlaylist 已自动播放第一条，避免重复切播（会白跑两遍转码）
        const wasLoaded = isVideoLoaded;
        const added = addFilesToPlaylist(files);
        if (wasLoaded || added === 0) playExistingFile(files[0]);
      }
    }).catch(err => {
      console.error('打开文件对话框失败:', err);
    });
  });
}

// === 打开整个文件夹，把其中视频全部加入播放列表 ===
async function openFolderAndAdd() {
  try {
    const result = await window.electronAPI.openFolderDialog();
    if (result === null) return; // 用户取消选择
    const { files, truncated } = result;
    if (!files || files.length === 0) {
      showToast('所选文件夹中没有视频文件');
      return;
    }
    const added = addFilesToPlaylist(files);
    if (added > 0) {
      showToast(`已添加文件夹中的 ${added} 个视频${truncated ? '（文件夹较大，超出上限的部分未载入）' : ''}`);
    } else {
      showToast('所选视频都已在播放列表中'); // 全被去重时不能静默无反应
    }
  } catch (err) {
    console.error('打开文件夹失败:', err);
  }
}

// 两个入口按钮（空状态"打开文件夹" + 播放列表"添加文件夹"）行为完全一致，共用同一个处理器
[openFolderBtn, addFolderBtn].forEach((btn) => {
  if (!btn) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    openFolderAndAdd();
  });
});

// 判断是否具有可被新窗口打开的本地绝对路径（Windows 盘符或 UNC 网络路径）。
// 拖拽且无物理路径的临时文件（blob 播放）无法在另一窗口打开，需提示用户
function canOpenInNewWindow(p) {
  return typeof p === 'string' && /^([a-zA-Z]:[\\/]|[\\/]{2})/.test(p);
}

// 在新窗口播放当前正在播放的视频（多视频同时播放）
const btnNewWindow = document.getElementById('btn-new-window');
if (btnNewWindow) {
  btnNewWindow.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!currentFilePath) {
      showToast('当前没有正在播放的视频');
      return;
    }
    if (!canOpenInNewWindow(currentFilePath)) {
      showToast('该视频无本地路径，无法在新窗口播放');
      return;
    }
    window.electronAPI.openInNewWindow(currentFilePath);
  });
}

// === 强力全域拖拽播放支持 (丢入软件任意区域均能识别播放) ===

// 随视频一起拖入的字幕登记处：videoKey → text（多条混拖互不覆盖）。
// 视频 URL 转换与字幕文件解码都是异步的，先后顺序不定，
// 因此双方完成后各自查登记表，谁后到谁触发应用（事件驱动，避免轮询与竞态）
const pendingDropSubtitles = new Map();
// 已被用户手动拖入的字幕所对应的视频路径：同名字幕自动加载不得把它覆盖掉（手动优先）
let manualSubtitleFor = null;

// 尝试应用登记中的字幕：仅当字幕文本已解码且当前播放的正是配套视频时生效
function tryApplyPendingDropSubtitle() {
  if (!currentFilePath) return;
  const key = normalizePathKey(currentFilePath);
  const text = pendingDropSubtitles.get(key);
  if (!text) return;
  pendingDropSubtitles.delete(key);
  manualSubtitleFor = currentFilePath; // 手动拖入优先：此后同名自动加载一律跳过
  parseAndApplySubtitle(text);
  showToast('已加载拖入的字幕');
}

// 拖入字幕文件：读 ArrayBuffer 后交主进程按编码嗅探解码（与 readText 路径共用同一实现），避免 GBK 字幕按 UTF-8 读出乱码
function loadDraggedSubtitle(file, forVideoKey) {
  // 纯拖字幕路径在解码后才应用到"当前"画面，而两次 await 之间用户可能已换片。
  // 入口记下发起时的视频，应用前核对；混拖路径由 tryApplyPendingDropSubtitle 按登记路径核对，无需重复。
  const startVideoPath = forVideoKey ? null : currentFilePath;
  if (!forVideoKey && !startVideoPath) {
    // 空播放器时拖入字幕：没有视频可挂，不能把字幕渲染到空状态上
    showToast('当前没有正在播放的视频，无法加载字幕');
    return;
  }
  file.arrayBuffer().then((buf) => {
    return window.electronAPI.decodeSubtitleBuffer(buf).then((text) => {
      if (forVideoKey) {
        // 与视频混拖：登记后由 tryApplyPendingDropSubtitle 择机应用。
        // 每条视频各登记一条：连续混拖多组「视频+字幕」时，先前的字幕不会被后来的覆盖
        if (text) pendingDropSubtitles.set(normalizePathKey(forVideoKey), text);
        else showToast('读取字幕文件失败');
        tryApplyPendingDropSubtitle();
      } else if (startVideoPath === currentFilePath) {
        if (text) {
          // 仅拖字幕：解码期间没换片才应用（换了就丢弃，绝不挂到新视频上）
          manualSubtitleFor = currentFilePath; // 手动拖入优先
          parseAndApplySubtitle(text);
          showToast('已加载拖入的字幕');
        } else {
          showToast('读取字幕文件失败'); // 文件为空/解码不出文字也要有反馈，不能静默无反应
        }
      }
    });
  }).catch((err) => {
    console.warn('读取拖入字幕失败:', err);
    // 混拖（视频+字幕）时 forVideoKey 有值、startVideoPath 为 null；纯拖字幕期间换片则静默丢弃
    if (forVideoKey || startVideoPath === currentFilePath) showToast('读取字幕文件失败');
  });
}

let dragDepth = 0; // 嵌套计数：dragenter/dragleave 成对触发，归零才算真正离开窗口
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  if (videoContainer) videoContainer.classList.add('drag-over');
});
window.addEventListener('dragover', (e) => {
  e.preventDefault(); // 必须阻止默认行为，否则浏览器会直接打开被拖入的文件
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0 && videoContainer) videoContainer.classList.remove('drag-over');
});

window.addEventListener('drop', (e) => {
  e.preventDefault(); // 阻止浏览器默认打开被拖入的文件
  dragDepth = 0;
  if (videoContainer) videoContainer.classList.remove('drag-over');

  const files = e.dataTransfer ? Array.from(e.dataTransfer.files) : [];
  if (files.length === 0) return;

  // 视频扩展名与主进程共享同一份列表（单一来源，经 IPC 下发）
  const isValidDropFile = (f) => f && f.name && f.size > 0 && !(f.type === '' && !f.name.includes('.'));
  const videoFiles = files.filter(f => isValidDropFile(f) && mediaExtensions.all.includes(mediaExtOf(f.name)));
  const subtitleFiles = files.filter(f => isValidDropFile(f) && mediaExtensions.subtitle.includes(mediaExtOf(f.name)));

  // 处理拖入的视频（同时拖了视频+字幕时也照常加入列表）
  if (videoFiles.length > 0) {
    // 记录第一个视频的唯一 key：若它随后被自动播放，配套字幕才能安全应用
    const firstVideoKey = window.electronAPI.getFilePath(videoFiles[0]) || videoFiles[0].name;
    // 去重命中（文件已在列表中）时也要有反应：直接切过去播放。否则拖一个"列表里已有"的
    // 视频进来会毫无动静，用户以为卡死（与对话框、双击关联文件两条路径保持一致）
    if (addFilesToPlaylist(videoFiles) === 0) playExistingFile(firstVideoKey);

    if (subtitleFiles.length > 0) {
      loadDraggedSubtitle(subtitleFiles[0], firstVideoKey);
    }
    return;
  }

  // 仅拖入字幕：直接应用到当前播放画面
  if (subtitleFiles.length > 0) {
    loadDraggedSubtitle(subtitleFiles[0], null);
    return;
  }

  // 视频与字幕都不匹配（例如拖入内核不支持的 avi/rmvb/flv 等）：必须给出反馈，
  // 否则"拖进去毫无反应"，用户会以为软件卡死（与上方文件夹为空时的提示保持一致）
  showToast(`不支持的文件格式：${files[0].name}`);
});

// === 播放列表管理功能 ===
function addFilesToPlaylist(fileList) {
  const existingKeys = new Set(playlist.map(item => item.key)); // O(1) 去重，替代 O(n²) 的逐项 some 扫描
  const newItems = [];
  fileList.forEach(fileOrPath => {
    let name = '';
    let key = '';
    let target = fileOrPath;
    if (typeof fileOrPath === 'string') {
      name = baseNameOf(fileOrPath);
      key = normalizePathKey(fileOrPath); // Windows 路径统一大小写与斜杠去重
    } else if (fileOrPath instanceof File) {
      name = fileOrPath.name;
      key = normalizePathKey(window.electronAPI.getFilePath(fileOrPath) || name);
    }
    if (!key) return;
    // 防止重复添加（按唯一 key；同一批次内的重复也拦截）
    if (!existingKeys.has(key)) {
      existingKeys.add(key);
      newItems.push({ target, name, key });
    }
  });

  if (newItems.length > 0) {
    const startIndex = playlist.length;
    playlist = playlist.concat(newItems);
    renderPlaylist();
    // 当前没有在播的片时才自动播放加入的第一条（拖拽/文件夹批量添加不打断正在看的片）。
    // 旧条件里的 `video.paused && !video.src` 是死分支：清空播放器后 src 会被解析成文档地址，永不为空。
    if (!isVideoLoaded) {
      playPlaylistItem(startIndex);
    } else {
      showToast(`已向列表添加 ${newItems.length} 个视频`);
    }
  }
  return newItems.length;
}

// 去重命中（文件已在列表中）时，把该条目切为当前播放项。
// 供"双击关联文件 / 通过对话框选择文件打开"这类明确的打开意图使用：用户点了必须有反应。
function playExistingFile(key) {
  const norm = normalizePathKey(key);
  const index = playlist.findIndex(item => item.key === norm);
  if (index >= 0) playPlaylistItem(index);
}

function renderPlaylist() {
  if (!playlistItemsContainer || !playlistCountEl) return;
  if (playlistView !== 'list') return; // 历史视图由 renderHistoryView 负责

  playlistCountEl.textContent = `${playlist.length} 个视频`;

  if (playlist.length === 0) {
    playlistItemsContainer.innerHTML = `<div class="playlist-empty">暂无播放视频<br>拖拽多个视频到此处添加</div>`;
    return;
  }

  // 增量追加路径：已有条目节点数与 playlist 前段一一对应时，只 append 新增条目。
  // 全量重建（innerHTML=''）会把已有节点全部拆掉重建：大列表追加时秒级卡顿
  // （每条目 10 个节点 + 3 段 SVG 字符串重复解析），且已挂的 active/is-paused 全靠重挂。
  const existingCount = playlistItemsContainer.children.length;
  if (existingCount > 0 && existingCount <= playlist.length) {
    const firstChild = playlistItemsContainer.children[0];
    // 必须同时确认是「列表条目」：列表条目才有 dataset.index，而历史视图的条目虽然共用
    // .playlist-item 这个类、却**不设** dataset.index。从历史视图切回列表视图时若不校验，
    // 会把残余的历史条目误当成"已有列表项"而只做增量追加，导致列表前几行仍是历史条目
    // （没有序号/均衡器，点击还会跳回历史视图）。
    if (firstChild && firstChild.classList && firstChild.classList.contains('playlist-item')
        && firstChild.dataset.index !== undefined) {
      appendPlaylistItems(existingCount);
      syncPlaylistActiveIndicator(); // 回滚高亮等场景下高亮必须跟着 currentPlaylistIndex 走
      syncPlaylistPauseIndicator(); // 追加后重挂起停状态（新条目无标记，老条目已带）
      return;
    }
  }

  // 全量重建（清空/删除/初始化/占位符残留）：DocumentFragment 批量构建后一次性挂载
  playlistItemsContainer.innerHTML = '';
  appendPlaylistItems(0);
  syncPlaylistActiveIndicator();
  syncPlaylistPauseIndicator(); // 重建后重挂均衡器起停状态（新条目上没有任何标记）
}

// 构建并挂载 playlist[fromIndex..] 的条目节点到列表容器
function appendPlaylistItems(fromIndex) {
  const frag = document.createDocumentFragment();
  for (let index = fromIndex; index < playlist.length; index++) {
    const item = playlist[index];
    const div = document.createElement('div');
    div.className = `playlist-item ${index === currentPlaylistIndex ? 'active' : ''}`;
    div.dataset.index = String(index);

    // 序号列：等宽两位序号 + 三根跳动小均衡器双份预置，由 active 状态经 CSS 切换显示
    //（playPlaylistItem 的轻量高亮路径只改 class 不重建 DOM，两份 DOM 都必须在场）
    const idx = document.createElement('span');
    idx.className = 'item-index';
    idx.textContent = String(index + 1).padStart(2, '0');
    div.appendChild(idx);

    const eq = document.createElement('span');
    eq.className = 'eq-indicator';
    eq.innerHTML = '<i></i><i></i><i></i>';
    div.appendChild(eq);

    const nameSpan = document.createElement('span');
    nameSpan.className = 'item-name';
    nameSpan.textContent = item.name;
    nameSpan.title = item.name;

    // 在新窗口播放该视频（多视频同时播放）
    const newWinBtn = document.createElement('span');
    newWinBtn.className = 'new-win-btn';
    newWinBtn.title = '在新窗口播放';
    newWinBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>';

    const removeBtn = document.createElement('span');
    removeBtn.className = 'remove-btn';
    removeBtn.title = '从列表移除';
    removeBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 5l14 14M19 5 5 19"/></svg>';

    div.appendChild(nameSpan);
    div.appendChild(newWinBtn);
    div.appendChild(removeBtn);
    frag.appendChild(div);
  }
  playlistItemsContainer.appendChild(frag);
}

// 播放列表 / 历史视图点击统一走事件委托（绑定一次，条目再多也只有单个监听器）
if (playlistItemsContainer) {
  playlistItemsContainer.addEventListener('click', (e) => {
    const itemDiv = e.target.closest('.playlist-item');
    if (!itemDiv) return;
    if (playlistView === 'history') {
      const filePath = itemDiv.dataset.historyPath;
      if (!filePath) return;
      const removeBtnHit = e.target.closest('.remove-btn');
      if (removeBtnHit && itemDiv.contains(removeBtnHit)) {
        e.stopPropagation();
        deleteHistoryEntry(filePath);
        if (itemDiv.parentNode) itemDiv.parentNode.removeChild(itemDiv);
        const remain = playlistItemsContainer.querySelectorAll('.playlist-item').length;
        if (playlistCountEl) playlistCountEl.textContent = `${remain} 条历史`;
        if (remain === 0) playlistItemsContainer.innerHTML = `<div class="playlist-empty">暂无观看历史</div>`;
      } else {
        // 先补条目再切回列表视图，避免 togglePlaylistView 与 playPlaylistItem 连续重建两次整表 DOM
        const histKey = normalizePathKey(filePath);
        let idx = playlist.findIndex(item => item.key === histKey);
        if (idx < 0) {
          playlist.push({ target: filePath, name: baseNameOf(filePath), key: histKey });
          idx = playlist.length - 1;
        }
        togglePlaylistView();
        playPlaylistItem(idx);
      }
      return;
    }
    if (playlistView !== 'list' || !itemDiv.dataset.index) return;
    const index = Number(itemDiv.dataset.index);
    if (!Number.isInteger(index) || index < 0 || index >= playlist.length) return;
    // 用 closest 命中按钮：点在按钮内部 SVG 图形上时 target 不带按钮 class，
    // 直接 classList.contains 会穿透成"播放该条目"（修复图标点击失效 BUG）
    const removeBtnHit = e.target.closest('.remove-btn');
    const newWinBtnHit = e.target.closest('.new-win-btn');
    if (removeBtnHit && itemDiv.contains(removeBtnHit)) {
      e.stopPropagation();
      removePlaylistItem(index);
    } else if (newWinBtnHit && itemDiv.contains(newWinBtnHit)) {
      e.stopPropagation();
      const item = playlist[index];
      if (item && item.key) {
        if (!canOpenInNewWindow(item.key)) {
          showToast('该视频无本地路径，无法在新窗口播放');
          return;
        }
        window.electronAPI.openInNewWindow(item.key);
      }
    } else {
      playPlaylistItem(index);
    }
  });
}

// 删除单条观看历史
function deleteHistoryEntry(pathKey) {
  try {
    const history = loadHistory();
    delete history[pathKey];
    // 正在播的这一条还要"抑制打卡"：否则 5 秒定时保存会立刻把它写回历史，删除变成假成功
    if (pathKey === currentFilePath) historySuppressedKey = pathKey;
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
    writeHistoryTombstone(pathKey); // 通知其他窗口：这一条已被删除，别再打卡写回
    showToast('已删除该条观看历史');
  } catch (e) {
    console.error('删除历史失败:', e);
  }
}

// 历史记录视图（最近看过的视频，点击即可继续播放）
function renderHistoryView() {
  if (!playlistItemsContainer || !playlistCountEl) return;
  const history = loadHistory();
  const entries = Object.entries(history).sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0)).slice(0, 100);
  playlistCountEl.textContent = `${entries.length} 条历史`;

  playlistItemsContainer.innerHTML = '';
  if (entries.length === 0) {
    playlistItemsContainer.innerHTML = `<div class="playlist-empty">暂无观看历史</div>`;
    return;
  }

  // 批量挂载：先拼进 DocumentFragment 再一次性插入，减少逐条插入引发的多次重排
  const frag = document.createDocumentFragment();
  entries.forEach(([filePath, data]) => {
    const div = document.createElement('div');
    div.className = 'playlist-item';
    div.dataset.historyPath = filePath;

    const nameSpan = document.createElement('span');
    nameSpan.className = 'item-name';
    nameSpan.textContent = baseNameOf(filePath);
    nameSpan.title = filePath;

    const timeSpan = document.createElement('span');
    timeSpan.className = 'item-time';
    timeSpan.textContent = formatTime(data.t);

    const removeBtn = document.createElement('span');
    removeBtn.className = 'remove-btn';
    removeBtn.title = '删除该条历史';
    removeBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 5l14 14M19 5 5 19"/></svg>';

    div.appendChild(nameSpan);
    div.appendChild(timeSpan);
    div.appendChild(removeBtn);

    frag.appendChild(div);
  });
  playlistItemsContainer.appendChild(frag);
}

// 播放列表 / 历史记录视图切换
function togglePlaylistView() {
  playlistView = playlistView === 'list' ? 'history' : 'list';
  if (historyViewBtn) historyViewBtn.classList.toggle('active', playlistView === 'history');
  if (playlistClearBtn) playlistClearBtn.title = playlistView === 'history' ? '清空观看历史' : '清空播放列表';
  if (playlistView === 'history') {
    renderHistoryView();
  } else {
    renderPlaylist();
  }
}

if (historyViewBtn) {
  historyViewBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePlaylistView();
  });
}

// 将播放器重置为空状态（播放列表由调用方清空）
function resetPlayerToEmpty() {
  clearAutoNextTimer(); // 挂起的"1秒后自动切集"必须作废，防止清空后误播新加入的视频
  clearPendingVideoClick();
  loadSequence++; // 作废所有挂起的异步加载：await prepareMedia（取播放地址，可能含转码）期间清空播放器，旧调用不得回填（防止"清空后旧视频复活"）
  currentPlaylistIndex = -1;
  lastLoadedPlaylistIndex = -1;
  hasRealPath = false;
  currentFilePath = '';
  currentSubtitleData = [];
  pendingDropSubtitles.clear(); // 清空后旧的混拖字幕登记失效，防止以后重开同名文件被很久以前的字幕顶上来
  manualSubtitleFor = null;
  pendingResumeTime = 0;
  lastSavedProgressSec = -1;
  failedPlaylistKeys.clear(); // 播放器清空即解除全部"播放失败"拉黑（列表已不存在，标记失去意义）
  // 兜底状态一并清掉：否则清空播放器后旧片的兜底结果回来，会把已清空的播放器重新绑上旧文件
  if (noPictureTimer) { clearTimeout(noPictureTimer); noPictureTimer = null; }
  if (audioCheckTimer) { clearTimeout(audioCheckTimer); audioCheckTimer = null; }
  pendingRestoreTime = 0;
  lastConvertError = null;
  revokeCurrentBlobUrl();
  if (customSubtitle) customSubtitle.classList.add('hidden');
  lastRenderedSubText = null; // 清空缓存文案：否则换片后首句若与上一部末句同文会被判为"无需重绘"而漏显
  hideResumeToast();
  video.src = '';
  video.load();
  exitMusicMode(); // 清空播放器时撤掉音乐效果层，避免残留
  if (audioCtxIdleTimer) { clearTimeout(audioCtxIdleTimer); audioCtxIdleTimer = null; }
  if (audioCtx && audioCtx.state === 'running' && typeof audioCtx.suspend === 'function') {
    audioCtx.suspend().catch(() => {});
  }
  if (emptyState) emptyState.style.display = 'flex';
  isVideoLoaded = false;
  if (videoTitleEl) videoTitleEl.textContent = 'BBPlayer';
  if (currentTimeEl) currentTimeEl.textContent = '00:00';
  if (durationEl) durationEl.textContent = '00:00';
  if (progressContainer) progressContainer.style.setProperty('--progress', '0%');
  clearTitlebarIdleTimer();
  if (controlsIdleTimer) { clearTimeout(controlsIdleTimer); controlsIdleTimer = null; }
  closeAllMenus();
  if (titleBar) titleBar.classList.remove('hide');
  if (controlBar) controlBar.classList.remove('hide');
  updatePlayPauseUI(false); // 复位播放/暂停图标（清空时可能正处于播放中）
}

// 清空播放列表（历史视图下则清空观看历史）
if (playlistClearBtn) {
  playlistClearBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (playlistView === 'history') {
      try {
        localStorage.removeItem(HISTORY_KEY);
        historySuppressedKey = currentFilePath || null; // 正在播的这条不再被定时打卡写回
        writeHistoryTombstone(''); // 通知其他窗口：历史已清空，别再打卡写回
        renderHistoryView();
        showToast('观看历史已清空');
      } catch (err) {
        console.error('清空历史失败:', err);
      }
      return;
    }
    playlist = [];
    resetPlayerToEmpty();
    if (playlistView !== 'list') togglePlaylistView(); // 切回列表视图让清空结果可见
    renderPlaylist();
    showToast('播放列表已清空');
  });
}

// 随机选一个不同于当前的播放索引（列表仅 1 项时只能重播自己）
function randomIndexExcluding(excludeIdx) {
  if (playlist.length === 1) return 0;
  const pool = [];
  for (let i = 0; i < playlist.length; i++) {
    if (i !== excludeIdx) pool.push(i);
  }
  return pool[Math.floor(Math.random() * pool.length)];
}

function playPlaylistItem(index) {
  clearAutoNextTimer();
  if (index < 0 || index >= playlist.length) return;
  currentPlaylistIndex = index;
  // 列表 DOM 与数据同步时仅移动高亮条目，避免整列表重建（不同步则退回全量渲染）
  const items = playlistItemsContainer ? playlistItemsContainer.children : [];
  const firstItem = items[0];
  // 必须确认现有首节点是真正的列表条目：空列表占位 div（.playlist-empty）也会占 1 个 children，
  // 若只比数量，历史列表点第一条时「空占位」+「新列表长度 1」会误判同步，给占位 div 挂上 active 而不重建。
  const domSynced = playlistView === 'list' && items.length === playlist.length
    && firstItem && firstItem.classList && firstItem.classList.contains('playlist-item')
    && firstItem.dataset.index !== undefined;
  if (domSynced) {
    syncPlaylistActiveIndicator();
    syncPlaylistPauseIndicator(); // 轻量高亮路径不重建 DOM，起停状态要跟着挪到新条目
  } else {
    renderPlaylist();
  }
  loadAndPlayVideo(playlist[index].target);
}

function removePlaylistItem(index) {
  clearAutoNextTimer();
  const removed = playlist[index];
  playlist.splice(index, 1);
  // 已加载索引随 splice 调整；删掉的正是当前已加载项时清空（失败回滚不应指向移位的别的条目）
  if (lastLoadedPlaylistIndex === index) lastLoadedPlaylistIndex = -1;
  else if (lastLoadedPlaylistIndex > index) lastLoadedPlaylistIndex--;
  // 同步解除该条目的"播放失败"拉黑标记：删掉失败项再重新添加同名文件时应可正常播放
  if (removed) failedPlaylistKeys.delete(removed.key);
  if (currentPlaylistIndex === index) {
    if (playlist.length > 0) {
      const nextIndex = index < playlist.length ? index : playlist.length - 1;
      // playPlaylistItem 发现 DOM 长度与 playlist 不一致会直接重建列表，避免重复 renderPlaylist()
      playPlaylistItem(nextIndex);
      return;
    } else {
      resetPlayerToEmpty();
    }
  } else if (currentPlaylistIndex > index) {
    currentPlaylistIndex--;
  }
  renderPlaylist();
}

// 视频播放结束处理（支持全部循环、全部随机、单个循环）
if (video) {
  video.addEventListener('ended', () => {
    // 播放自然结束：先复位图标（single-loop 分支随即恢复播放态；有列表分支 1s 后切歌恢复）
    updatePlayPauseUI(false);
    if (playMode === 'single-loop') {
      video.currentTime = 0;
      // UI 跟随 play() 结果：成功才显示播放中，失败保持暂停态，避免假状态
      video.play().then(() => updatePlayPauseUI(true)).catch(() => updatePlayPauseUI(false));
      return;
    }

    if (playlist.length > 0) {
      clearAutoNextTimer();
      let nextIndex = -1;

      if (playMode === 'random') {
        nextIndex = randomIndexExcluding(currentPlaylistIndex);
        showToast('即将随机播放下一个视频');
      } else {
        // 'list-loop' 全部循环
        nextIndex = currentPlaylistIndex >= playlist.length - 1 ? 0 : currentPlaylistIndex + 1;
        showToast('即将播放下一个视频');
      }

      autoNextTimer = setTimeout(() => {
        if (playMode === 'single-loop') return; // 这 1 秒内用户改成了单个循环：不该再切走
        if (nextIndex >= 0 && nextIndex < playlist.length) {
          playPlaylistItem(nextIndex);
        }
      }, 1000);
    }
  });
}

// 上一首 / 下一首（随机模式下随机跳转，否则顺序循环）
function skipPlaylist(step) {
  if (playlist.length === 0) return;
  if (playMode === 'random' && playlist.length > 1) {
    playPlaylistItem(randomIndexExcluding(currentPlaylistIndex));
  } else {
    const delta = currentPlaylistIndex + step;
    const next = delta < 0 ? playlist.length - 1 : delta % playlist.length;
    playPlaylistItem(next);
  }
}

if (prevBtn) {
  prevBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    skipPlaylist(-1);
  });
}

if (nextBtn) {
  nextBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    skipPlaylist(1);
  });
}

// 播放列表按钮面板显隐控制
if (playlistBtn && playlistPanel) {
  playlistBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    playlistPanel.classList.toggle('open');
  });

  document.addEventListener('click', (e) => {
    if (!playlistPanel.contains(e.target) && e.target !== playlistBtn) {
      playlistPanel.classList.remove('open');
    }
  });
}

// 按 currentPlaylistIndex 同步列表条目的 active 高亮（回滚/索引变动后保证高亮与真实播放项一致）。
// 只认证 .playlist-item 且带 dataset.index 的列表条目，历史视图条目不会被误标。
function syncPlaylistActiveIndicator() {
  if (!playlistItemsContainer) return;
  const items = playlistItemsContainer.children;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || !item.classList || item.dataset.index === undefined) continue;
    item.classList.toggle('active', Number(item.dataset.index) === currentPlaylistIndex);
  }
}

// 均衡器"播放中跳动 / 暂停静止"指示：只作用于当前正在播放的那一条。
// 列表重建（renderPlaylist）与切换条目（playPlaylistItem 轻量高亮路径）后都要重挂，
// 否则重建出来的新条目上没有任何 is-paused 标记，暂停时均衡器依旧在空转。
function syncPlaylistPauseIndicator() {
  if (!playlistItemsContainer) return;
  const paused = !(video && !video.paused);
  const items = playlistItemsContainer.children;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || !item.classList) continue;
    const isActive = item.classList.contains('active');
    if (isActive) item.classList.toggle('is-paused', paused);
    else item.classList.remove('is-paused');
  }
}

function updatePlayPauseUI(isPlaying) {
  // 播放列表"正在播放"均衡器指示随播放状态起停。
  // 只标在**当前条目**上而非整个列表容器：挂容器上会让列表里每条（500 条 = 1500 个
  // 子元素）的动画样式全部重算，而其中只有 active 那条真正在动。
  syncPlaylistPauseIndicator();
  if (playPauseBtn) {
    const playIcon = playPauseBtn.querySelector('#icon-play-state');
    if (playIcon) {
      // 图标本身呈彩虹渐变（fill 引用按钮内 defs svg 的 #rainbowPlay，userSpaceOnUse
      // 让暂停双竖条的颜色在 24x24 视口上连续过渡）
      if (isPlaying) {
        // 转换为暂停图标 (双连杆)
        playIcon.innerHTML = `<rect x="6" y="4" width="4" height="16" rx="1" fill="url(#rainbowPlay)"/><rect x="14" y="4" width="4" height="16" rx="1" fill="url(#rainbowPlay)"/>`;
      } else {
        // 转换为播放图标 (圆角三角)
        playIcon.innerHTML = `<polygon points="5 3 19 12 5 21 5 3" fill="url(#rainbowPlay)"/>`;
      }
    }
  }
}

// 清除画面单击挂起的 250ms 播放/暂停切换计时器
function clearPendingVideoClick() {
  if (clickTimer) {
    clearTimeout(clickTimer);
    clickTimer = null;
  }
}

function togglePlayPause() {
  if (!isVideoLoaded) return;
  if (video.paused) {
    ensureAudioPipeline();
    video.play().then(() => {
      updatePlayPauseUI(true);
    }).catch((err) => {
      console.warn('播放失败:', err);
      updatePlayPauseUI(false);
    });
  } else {
    video.pause();
    updatePlayPauseUI(false);
  }
}

if (playPauseBtn) playPauseBtn.addEventListener('click', togglePlayPause);

// === 统一窗口拖拽绑定（视频画面与标题栏共用同一套实现） ===
// 契约：左键按下 → 位移超过 4px 确认为拖拽（区分单击）→ rAF 合帧调用 moveWindow；
// pointerup/pointercancel/窗口失焦（Alt-Tab）均兜底清理监听器，防止累积。
// 回调：onPointerDown(e) 返回 false 可否决本次按下（如点击在标题栏按键区）；
// onPointerUp(dragged) 左键释放回调（dragged=是否发生了拖拽）。
function bindWindowDrag(el, { onPointerDown, onPointerUp } = {}) {
  if (!el) return;
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return; // 仅左键响应
    if (onPointerDown && onPointerDown(e) === false) return;

    const startX = e.screenX;
    const startY = e.screenY;
    const initialWinX = window.screenX;
    const initialWinY = window.screenY;
    let dragging = false;
    let rafPending = false;
    let rafId = null;
    let dragTarget = { x: 0, y: 0 };

    const onMove = (moveEv) => {
      const dx = moveEv.screenX - startX;
      const dy = moveEv.screenY - startY;
      if (!dragging && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
        dragging = true;
      }
      if (dragging) {
        dragTarget = { x: initialWinX + dx, y: initialWinY + dy };
        if (!rafPending) {
          rafPending = true;
          rafId = requestAnimationFrame(() => {
            rafPending = false;
            rafId = null;
            window.electronAPI.moveWindow(dragTarget);
          });
        }
      }
    };

    const cancelPendingMove = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      rafPending = false;
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
    };

    const onUp = () => {
      cleanup();
      if (rafPending) {
        // 正常松手前若仍有待发送的最后一帧，取消 rAF 后同步补发，既不丢末尾位移也不在松手后异步乱跳
        cancelPendingMove();
        if (dragging) window.electronAPI.moveWindow(dragTarget);
      }
      if (dragging) {
        // 拖拽结束后浏览器仍会补发 click / dblclick：捕获阶段一次性吞掉，
        // 防止连续拖两次标题栏/画面被误判成双击最大化或全屏
        const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
        window.addEventListener('click', swallow, true);
        window.addEventListener('dblclick', swallow, true);
        setTimeout(() => {
          window.removeEventListener('click', swallow, true);
          window.removeEventListener('dblclick', swallow, true);
        }, 120);
      }
      if (onPointerUp) onPointerUp(dragging);
    };

    const onCancel = () => {
      cancelPendingMove();
      dragging = false;
      cleanup();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
  });
}

// 完美兼顾画面按住拖拽窗口与单击播放/暂停
if (video) {
  bindWindowDrag(video, {
    onPointerDown: () => {
      // 清掉上一次单击挂起的 250ms 延时（双击全屏前会先到一次 pointerdown）
      clearPendingVideoClick();
    },
    onPointerUp: (dragged) => {
      // 纯粹的左键单击（未拖拽）：延时 250ms 触发播放/暂停，给双击全屏留出取消窗口
      if (!dragged) {
        clickTimer = setTimeout(() => {
          clickTimer = null;
          togglePlayPause();
        }, 250);
      }
    }
  });
}

// === 菜单互斥与统一关闭 ===
function closeAllMenus(except) {
  [speedMenu, subtitleMenu, aspectMenu, playModeMenu].forEach(menu => {
    if (menu && menu !== except) menu.classList.remove('show');
  });
}

// 点击任意非菜单区域关闭菜单
document.addEventListener('click', () => closeAllMenus());

// 弹出菜单统一开关：点击所属按钮切换显隐，并互斥关闭其余菜单
function bindMenuToggle(btn, menu) {
  if (!btn || !menu) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeAllMenus(menu);
    menu.classList.toggle('show');
  });
}

// === 字幕菜单与字幕控制绑定 ===
bindMenuToggle(subtitleBtn, subtitleMenu);

// 进度可计算的统一口径：时长必须是有限正数。0/Infinity/NaN 一律不可 seek，
// 三处（timeupdate/hover 预览/点击拖拽 seek）共用，防止算出 NaN%/Infinity% 或把 Infinity 写进 currentTime
function hasSeekableDuration() {
  return isFinite(video.duration) && video.duration > 0;
}

video.addEventListener('timeupdate', () => {
  // 时长 0 / Infinity / NaN 时进度不可算，跳过（避免写入 NaN%/Infinity% 无效样式值）
  if (isSeeking || !hasSeekableDuration()) return;
  const current = video.currentTime;
  const total = video.duration;
  const percent = (current / total) * 100;

  if (progressContainer) progressContainer.style.setProperty('--progress', `${percent}%`);
  if (currentTimeEl) currentTimeEl.textContent = formatTime(current);
  if (durationEl) durationEl.textContent = formatTime(total);

  // 驱动字幕实时渲染
  renderSubtitlesAt(current);
});

// === 运行时兜底：探测说"能播"、内核实际却播不出画面/声音时，自动改走转换 ===
// 为什么必须有它（而不是只靠扩展名/编码判定）：这几种情况真实存在——
//   · mp4 里装 Xvid（外壳合法、画面编码内核不认）→ 有声音没画面
//   · MKV 装 DTS/AC3 音轨 → 有画面没声音（实测音频解码字节恒为 0）
//   · HEVC 但本机没有可用硬件解码、10bit / hvc1 标签异常 → 黑屏或只有声音
// 每个文件只兜底一次，避免"转完还是不行 → 再转"的来回折腾。
const convertFallbackTried = new Set();
let noPictureTimer = null;
let audioCheckTimer = null;
let pendingRestoreTime = 0;   // 兜底换源后要恢复的观看位置

async function tryConvertFallback(tier) {
  if (!currentFilePath || !hasRealPath || !isVideoLoaded) return;
  if (convertFallbackTried.has(currentFilePath)) return;
  // 只对本软件支持的媒体扩展名兜底（避免对奇怪输入弹"正在重新编码"却什么也不做）
  if (!mediaExtensions.all.includes(mediaExtOf(currentFilePath))) return;

  // 记下"这次是为哪个文件、哪次加载"，await 回来必须核对：
  // 转换可能等几分钟，期间用户完全可能已经切到别的片子或清空了播放器。
  const myFile = currentFilePath;
  const mySeq = loadSequence;
  convertFallbackTried.add(myFile);
  pendingRestoreTime = video.currentTime > 2 ? video.currentTime : 0;
  showToast(tier === 'audiofix' ? '该文件音轨内核不支持，正在转换音频…' : '该文件画面内核不支持，正在重新编码…');
  try {
    const url = await window.electronAPI.prepareMedia(myFile, tier);
    // 已经不是同一部片/同一次加载了 → 这次结果直接丢弃，绝不能去改播放器
    if (myFile !== currentFilePath || mySeq !== loadSequence || !isVideoLoaded) return;
    if (!url) {
      lastConvertError = { path: myFile, message: '转换未产出可用文件' };
      pendingRestoreTime = 0;
      return;
    }
    // 换源会让元素回到暂停态（实测：改 src + load() 不会触发 pause 事件），
    // 所以必须自己记住原状态并在换源后恢复播放，否则转换完成画面却停住、图标还停在"播放中"
    const wasPlaying = !video.paused;
    video.src = url;               // 只换播放源：标题/历史/续播/字幕仍认原始文件路径
    video.load();
    if (wasPlaying) video.play().catch(() => updatePlayPauseUI(false));
  } catch (err) {
    if (myFile === currentFilePath) {
      lastConvertError = { path: myFile, message: (err && err.message) || '转换失败' };
      pendingRestoreTime = 0;
    }
    console.warn('兜底转换失败:', err);
  }
}

// 画面兜底：号称是视频却拿不到画面尺寸。先问一句"这文件里到底有没有视频轨"——
// 只有音轨的 mp4/mkv（音乐抓轨、抽音轨产物）扩展名不在音频名单里，
// 光看扩展名会把它们误当成"画面解不出"而白跑一次重编码，还永远进不了音乐模式。
function scheduleNoPictureCheck() {
  if (noPictureTimer) clearTimeout(noPictureTimer);
  noPictureTimer = setTimeout(async () => {
    noPictureTimer = null;
    if (!isVideoLoaded || !currentFilePath) return;
    if (video.videoWidth || video.videoHeight) { exitMusicMode(); return; }

    const myFile = currentFilePath;
    const mySeq = loadSequence;
    const asMusic = () => {
      enterMusicMode(myFile, stemOf(myFile) || '');
    };
    if (isAudioExt(myFile)) { asMusic(); return; }

    const info = await window.electronAPI.probeMedia(myFile).catch(() => null);
    if (myFile !== currentFilePath || mySeq !== loadSequence) return;   // 期间换片了
    if (!info) return;                                                  // 探测失败无结论：交给 loadeddata 自愈，别误判去重编码
    if (info.video === null) { asMusic(); return; }                     // 根本没有视频轨 → 当音乐放
    tryConvertFallback('transcode');
  }, 1200);
}

// 声音兜底：画面正常、却一个音频字节都没解出来，而文件里确实有音轨 → 只换音频
function scheduleAudioCheck() {
  if (audioCheckTimer) clearTimeout(audioCheckTimer);
  const scheduledSeq = loadSequence;   // 安排时刻的加载序号：同路径重新加载（失败跳回/清空重开）后，旧检查整体作废
  audioCheckTimer = setTimeout(async () => {
    audioCheckTimer = null;
    if (scheduledSeq !== loadSequence) return;   // 已是新的一次加载 → 不再探测旧安排
    if (!isVideoLoaded || !currentFilePath || isMusicMode) return;
    if (video.paused || video.currentTime < 1) return;
    if (!video.videoWidth) return;                                   // 画面问题交给上面那条
    if (typeof video.webkitAudioDecodedByteCount !== 'number') return;
    if (video.webkitAudioDecodedByteCount > 0) return;
    if (convertFallbackTried.has(currentFilePath)) return;
    const myFile = currentFilePath;
    const mySeq = loadSequence;   // 同路径重新加载（失败跳回/清空重开）也算新的一次加载
    const info = await window.electronAPI.probeMedia(myFile).catch(() => null);
    if (myFile !== currentFilePath || mySeq !== loadSequence || !isVideoLoaded) return;   // 探测期间换片/重载了 → 别动新片
    if (!info || !info.hasAudio) return;                             // 本来就没有音轨 → 不折腾
    tryConvertFallback('audiofix');
  }, 3000);
}

// 新视频加载完成时重置进度显示（避免残留上一视频的进度）并触发窗口适应视频比例
video.addEventListener('loadedmetadata', () => {
  // 只解除"当前文件"的失败标记。若像以前那样 clear() 整个集合，两个"能读出时长、中途解码报错"的
  // 坏文件会互相把对方的标记清掉，"全部失败过才停止"的熔断永远达不到 → 每 1.5 秒来回切换停不下来。
  failedPlaylistKeys.delete(normalizePathKey(currentFilePath));
  // 换源后 Chromium 会将倍速重置为 1.0，元数据就绪时重新应用用户设置
  video.playbackRate = currentSpeed;
  if (progressContainer) progressContainer.style.setProperty('--progress', '0%');
  if (currentTimeEl) currentTimeEl.textContent = formatTime(0);
  if (durationEl) durationEl.textContent = formatTime(video.duration);

  // 通知主进程调整窗口尺寸及固定宽高比，彻底消除上下左右黑边
  if (video.videoWidth && video.videoHeight) {
    window.electronAPI.resizeToVideo({
      width: video.videoWidth,
      height: video.videoHeight
    }).catch(err => console.warn('窗口自适应失败:', err));
  }

  // 兜底换源后回到原来的观看位置（避免自动重编码后从头开始看）
  if (pendingRestoreTime > 1 && (!video.duration || pendingRestoreTime < video.duration - 3)) {
    video.currentTime = pendingRestoreTime;
  }
  pendingRestoreTime = 0;

  // 纯音频判定：无视频轨时 videoWidth/videoHeight 为 0（实测确认），切换音乐播放效果模式。
  // 非音频文件却没有画面尺寸时不能直接进音乐模式：可能是内核解不了画面（此时交给兜底去重编码），
  // 也可能是极少数容器此刻还没给出尺寸（所以延后 1.2 秒再确认一次）。
  if (!video.videoWidth && !video.videoHeight) {
    if (isAudioExt(currentFilePath)) {
      const displayName = currentFilePath ? (stemOf(currentFilePath) || '') : '';
      enterMusicMode(currentFilePath, displayName);
    } else {
      scheduleNoPictureCheck();
    }
  } else {
    exitMusicMode();
  }
});

// 兜底自愈：极少数容器在 loadedmetadata 时还拿不到画面尺寸，会把"有画面的视频"误判成纯音频，
// 于是长期停在音乐界面（字幕/截图按钮被隐藏、画面被效果层盖住）且没有纠正机会。
// 首个可解码帧就绪（loadeddata）时复检一次，一旦发现其实有画面就立刻退出音乐模式。
video.addEventListener('loadeddata', () => {
  if (video.videoWidth > 0 || video.videoHeight > 0) {
    if (noPictureTimer) { clearTimeout(noPictureTimer); noPictureTimer = null; }
    if (isMusicMode) exitMusicMode();
  }
});

// 真正开始出声出画后才检查音轨（避免刚加载就误判）
video.addEventListener('playing', () => scheduleAudioCheck());

// 频谱动画跟随播放状态：播放即动、暂停即停（省电，不空转）
video.addEventListener('play', () => {
  // 图标跟随元素真实状态：避免换源/系统媒体键等路径下图标与画面不同步
  updatePlayPauseUI(true);
  // 手动重播（播完 1 秒窗口内点播放/按空格/单击画面）时作废挂起的自动切集，
  // 防止用户刚手动重播就被定时器强切下一集；自动切集自身的 play 也走这里，属幂等清理
  clearAutoNextTimer();
  // 首次播放时才建立音频增益管线（不在启动期创建 AudioContext）；之后每次播放都无条件唤醒
  // 音频上下文（对 running 上下文是安全 no-op，可兜住"8 秒 suspend 还没落地时用户点了播放"的竞态）
  if (audioCtxIdleTimer) { clearTimeout(audioCtxIdleTimer); audioCtxIdleTimer = null; }
  ensureAudioPipeline();
  if (audioCtx && audioCtx.state !== 'closed') audioCtx.resume().catch(() => {});
  if (isMusicMode && !musicAnimFrame) drawSpectrumFrame();
  // 播放刚开始就把"没在用的"控制栏收起来：其毛玻璃在视频播放期每帧都要重算，是 GPU 主要开销。
  // 鼠标若正停在底部感应区则不动它（hideControlsIfUnused 内部判断）。
  hideControlsIfUnused();
});
video.addEventListener('pause', () => {
  updatePlayPauseUI(false);
  if (musicAnimFrame) { cancelAnimationFrame(musicAnimFrame); musicAnimFrame = null; }
  scheduleAudioSuspend();
});

// 视频加载失败提示（损坏文件 / 不支持的格式）
video.addEventListener('error', () => {
  updatePlayPauseUI(false);
  // 主动清空播放器(src='' + load())也会触发 error，此时不提示
  if (!isVideoLoaded) return;
  isVideoLoaded = false; // 当前片已加载失败：后续拖入新文件应按“空播放器”立即开播，而不是只入列不响应
  exitMusicMode(); // 文件加载失败：撤掉残留的音乐界面（若上一首是纯音频），等下一个文件 loadedmetadata 再重建
  const ext = mediaExtOf(currentFilePath);
  showToast(`播放失败：系统无法解码该文件 (${ext || '未知的编码类型'})`);

  // 若在播放列表中播放失败，延迟 1.5 秒自动跳到下一个"没失败过"的媒体；
  // 全部条目都失败过才停止（用集合记录而非计数，列表中途增删也不会误判）
  if (playlist.length > 0 && currentPlaylistIndex >= 0 && currentPlaylistIndex < playlist.length && playMode !== 'single-loop') {
    failedPlaylistKeys.add(normalizePathKey(currentFilePath));
    if (playlist.every(item => failedPlaylistKeys.has(item.key))) {
      showToast('播放列表中的媒体均无法播放，已停止');
      return;
    }
    if (autoNextTimer) clearTimeout(autoNextTimer);
    autoNextTimer = setTimeout(() => {
      // 这 1.5 秒内用户改成单个循环：与 ended 分支一致，不该再自动切走
      if (playMode === 'single-loop') return;
      const startIdx = (currentPlaylistIndex + 1) % playlist.length;
      let idx = startIdx;
      do {
        if (!failedPlaylistKeys.has(playlist[idx].key)) break;
        idx = (idx + 1) % playlist.length;
      } while (idx !== startIdx); // 全失败场景已在上方拦截，此处必有未失败项
      playPlaylistItem(idx);
    }, 1500);
  }
});

// 进度条 Hover 时间小预览
if (progressContainer) {
  progressContainer.addEventListener('mousemove', (e) => {
    if (!hasSeekableDuration()) return;
    const rect = progressContainer.getBoundingClientRect();
    const pos = (e.clientX - rect.left) / rect.width;
    const hoverPercent = Math.max(0, Math.min(1, pos));
    const hoverTime = hoverPercent * video.duration;

    if (hoverTimeBubble) {
      hoverTimeBubble.textContent = formatTime(hoverTime);
      // 限制气泡不超出进度条两端
      const clamped = Math.max(4, Math.min(96, hoverPercent * 100));
      hoverTimeBubble.style.left = `${clamped}%`;
      hoverTimeBubble.style.display = 'block';
    }
  });

  progressContainer.addEventListener('mouseleave', () => {
    if (hoverTimeBubble) hoverTimeBubble.style.display = 'none';
  });

  // 点击与拖拽跳转
  const handleSeek = (e) => {
    if (!hasSeekableDuration()) return;
    const rect = progressContainer.getBoundingClientRect();
    const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const targetTime = pos * video.duration;
    if (progressContainer) progressContainer.style.setProperty('--progress', `${pos * 100}%`);
    if (currentTimeEl) currentTimeEl.textContent = formatTime(targetTime);
    video.currentTime = targetTime;
  };

  progressContainer.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return; // 只响应左键：右键点进度条不该跳转
    isSeeking = true;
    handleSeek(e);

    const onMouseMove = (moveEvt) => {
      if (isSeeking) handleSeek(moveEvt);
    };

    const cleanup = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('blur', onBlur);
    };

    const onMouseUp = (upEvt) => {
      if (isSeeking) {
        handleSeek(upEvt);
        isSeeking = false;
      }
      cleanup();
    };

    // 兜底：鼠标在窗口外松开时 mouseup 不会触发，失焦时复位，避免进度条/时间卡死不刷新
    const onBlur = () => {
      isSeeking = false;
      cleanup();
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('blur', onBlur);
  });
}

// === 音量调节与全局滚轮调音 ===
function setVolumeIcon(vol) {
  if (!volumeBtn) return;
  const level = vol === 0 ? 0 : (vol < 0.5 ? 1 : 2);
  if (level === lastVolumeIconLevel) return; // 档位未变跳过 SVG innerHTML 重写
  lastVolumeIconLevel = level;
  const iconSvg = volumeBtn.querySelector('#icon-volume-state');
  if (iconSvg) {
    if (level === 0) {
      // 静音
      iconSvg.innerHTML = `<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>`;
    } else if (level === 1) {
      // 低音量
      iconSvg.innerHTML = `<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>`;
    } else {
      // 高音量
      iconSvg.innerHTML = `<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>`;
    }
  }
}

function updateVolume(val, deferSave = false) {
  // 支持 0~2（0%~200%）：0~1 原生音量区，1~2 由增益放大器扩展；
  // 保留两位小数消除滚轮 ±0.05 累加产生的浮点尾巴；钳制统一由 applyMasterVolume 负责
  masterVolume = Math.round((parseFloat(val) || 0) * 100) / 100;
  ensureAudioPipeline(); // 首次调音量时惰性建立（启动阶段不创建 AudioContext）
  applyMasterVolume();
  if (video.paused) scheduleAudioSuspend(); // 暂停态调音量不唤醒音频线程；若刚建管线则 8 秒后休眠
  if (deferSave) schedulePersistSettings();
  else persistSettings();
}

if (volumeSlider) {
  volumeSlider.addEventListener('input', (e) => updateVolume(e.target.value, true));
}

if (volumeBtn) {
  volumeBtn.addEventListener('click', () => {
    if (masterVolume > 0) {
      lastVolume = masterVolume;
      updateVolume(0);
    } else {
      updateVolume(lastVolume || 1.0);
    }
  });
}

// 全局鼠标滚轮调音（仅视频区域生效；播放列表面板滚动、音量滑块自身、各菜单内不干预）
window.addEventListener('wheel', (e) => {
  if ([speedMenu, subtitleMenu, aspectMenu, playModeMenu].some(m => m && m.contains(e.target))) return;
  if (e.target.closest('#playlist-panel')) return;
  if (e.target.closest('#volume-range')) return; // 滑块已有 input 事件，避免双重调节
  if (!videoContainer || !videoContainer.contains(e.target)) return;
  e.preventDefault();
  if (e.deltaY < 0) {
    updateVolume(masterVolume + 0.05, true);
  } else {
    updateVolume(masterVolume - 0.05, true);
  }
}, { passive: false });

// === 多倍速切换菜单 ===
bindMenuToggle(speedBtn, speedMenu);
if (speedMenu) {
  speedMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    const item = e.target.closest('.menu-item');
    if (!item) return;

    const speed = parseFloat(item.getAttribute('data-speed'));
    if (!isNaN(speed)) {
      currentSpeed = speed;
      video.playbackRate = speed;
      if (speedBtn) speedBtn.textContent = formatSpeed(speed);
      speedMenu.querySelectorAll('.menu-item').forEach(i => i.classList.remove('active'));
      item.classList.add('active');
      speedMenu.classList.remove('show');
      showToast(`已切换至 ${formatSpeed(speed)} 倍速`);
      persistSettings();
    }
  });
}

// === 画面比例切换（自动 / 16:9 / 4:3 / 铺满） ===
const aspectModes = [
  { id: 'auto', label: '自动', objectFit: 'contain' },
  { id: '16-9', label: '16:9', objectFit: 'contain' },
  { id: '4-3', label: '4:3', objectFit: 'contain' },
  { id: 'cover', label: '铺满', objectFit: 'cover' }
];
let currentAspectIndex = 0;

function applyVideoLayout() {
  // 统一计算视频元素布局：先按比例模式算基准宽高，再按旋转角度互换宽高并加 transform
  const mode = aspectModes[currentAspectIndex];
  const cw = videoContainer ? videoContainer.clientWidth : window.innerWidth;
  const ch = videoContainer ? videoContainer.clientHeight : window.innerHeight;
  let baseW, baseH;
  if (mode.id === '16-9' || mode.id === '4-3') {
    // 强制比例：先按宽度计算，容器高度不足时以高度为准，避免上下被裁
    const aspect = mode.id === '16-9' ? 16 / 9 : 4 / 3;
    baseW = cw;
    baseH = cw / aspect;
    if (baseH > ch) {
      baseH = ch;
      baseW = ch * aspect;
    }
  } else {
    baseW = cw;
    baseH = ch;
  }
  const isQuarter = (currentRotation === 90 || currentRotation === 270);
  video.style.width = isQuarter ? `${Math.round(baseH)}px` : `${Math.round(baseW)}px`;
  video.style.height = isQuarter ? `${Math.round(baseW)}px` : `${Math.round(baseH)}px`;
  video.style.transform = currentRotation > 0 ? `rotate(${currentRotation}deg)` : '';
  video.style.objectFit = mode.objectFit;
}

function applyAspectMode(mode) {
  currentAspectIndex = aspectModes.indexOf(mode);
  applyVideoLayout();
  if (aspectRatioBtn) aspectRatioBtn.textContent = mode.label;
  if (aspectMenu) {
    aspectMenu.querySelectorAll('.menu-item').forEach(i => {
      i.classList.toggle('active', i.dataset.aspect === mode.id);
    });
  }
}

// 窗口尺寸变化时重新计算布局（含比例锁定与旋转）
window.addEventListener('resize', () => {
  applyVideoLayout();
  if (isMusicMode) setupSpectrumCanvas(); // 音乐模式下同步重铺频谱画布
});

bindMenuToggle(aspectRatioBtn, aspectMenu);
if (aspectMenu) {
  aspectMenu.querySelectorAll('.menu-item').forEach(item => {
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      const mode = aspectModes.find(m => m.id === item.dataset.aspect);
      if (mode) {
        applyAspectMode(mode);
        aspectMenu.classList.remove('show');
        showToast(`画面比例: ${mode.label}`);
      }
    });
  });
}

// 画面比例初始化：applyVideoLayout 内部要读 clientWidth/clientHeight（强制同步布局），
// 放在脚本里会挡在首帧之前。延后到首帧再算——index.html 中比例按钮文案与菜单选中态
// 本来就是"自动"这一默认状态，所以延后完全看不出差别。
requestAnimationFrame(() => {
  applyAspectMode(aspectModes[0]);
});

// === 外挂字幕解析渲染引擎 (.srt / .vtt / .ass 基础支持) ===
function stripAssTags(text) {
  return text.replace(/\{[^}]*\}/g, '').replace(/\\N/g, '\n').replace(/\\n/g, '\n').replace(/\\h/g, ' ').trim();
}

// 剥离 SRT/VTT 内联标签（<i> <b> <font ...> <c.xxx> <v 名字> 等），
// 本播放器以纯文本渲染，不剥离会原样显示成文字。只匹配字母开头的标签，避免误删正文中的比较符号
function stripInlineTags(text) {
  return text.replace(/<\/?[A-Za-z][^>]{0,63}>/g, '');
}

function parseAndApplySubtitle(text) {
  currentSubtitleData = [];
  if (!text) return;

  // 标准化换行符
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // 大小写不敏感：下面的逐行解析用 toLowerCase 判断 "dialogue:"，
  // 若这里区分大小写，小写 dialogue: 的文件会被当成 SRT 解析、最终一条字幕都读不出来
  const isAss = /^\s*Dialogue:/im.test(normalized);

  if (isAss) {
    // ASS / SSA 格式：标准 Dialogue 为逗号分隔字段
    // Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text（文本自索引 9 起，可含逗号）
    normalized.split('\n').forEach(line => {
      const trimmedLine = line.trim();
      if (!trimmedLine.toLowerCase().startsWith('dialogue:')) return;

      const fields = trimmedLine.slice(trimmedLine.indexOf(':') + 1).split(',');
      if (fields.length < 10) return;
      const startTime = parseSubtitleTime(fields[1].trim());
      const endTime = parseSubtitleTime(fields[2].trim());
      const subText = stripAssTags(fields.slice(9).join(',').trim());
      if (!isNaN(startTime) && !isNaN(endTime) && subText) {
        currentSubtitleData.push({ start: startTime, end: endTime, text: subText });
      }
    });
  } else {
    // SRT / VTT（时间轴均含 -->）
    const blocks = normalized.split(/\n[ \t]*\n+/);
    blocks.forEach(block => {
      const lines = block.trim().split('\n');
      let timeLine = '';
      let textLines = [];

      lines.forEach(line => {
        if (line.includes('-->')) {
          timeLine = line;
        } else if (timeLine && line.trim()) {
          textLines.push(line.trim());
        }
      });

      if (timeLine) {
        const [startStr, endStr] = timeLine.split('-->').map(s => s.trim());
        const startTime = parseSubtitleTime(startStr);
        const endTime = parseSubtitleTime(endStr);
        const subText = stripInlineTags(textLines.join('\n'));
        if (!isNaN(startTime) && !isNaN(endTime) && subText) {
          currentSubtitleData.push({ start: startTime, end: endTime, text: subText });
        }
      }
    });
  }

  // 按开始时间排序，供二分查找
  currentSubtitleData.sort((a, b) => a.start - b.start);
  renderSubtitlesAt(video.currentTime);
}

function parseSubtitleTime(str) {
  if (!str) return NaN;
  const parts = String(str).trim().split(/\s+/)[0].split(':');
  if (parts.length === 2) parts.unshift('0'); // mm:ss 补齐为 hh:mm:ss
  if (parts.length !== 3) return NaN;
  const h = parseInt(parts[0], 10);
  const min = parseInt(parts[1], 10);
  const secParts = parts[2].split(/[.,]/);
  const sec = parseInt(secParts[0], 10);
  const ms = secParts[1] ? parseInt(secParts[1].padEnd(3, '0').slice(0, 3), 10) : 0;
  // 任一段解析失败（非数字）整体返回 NaN，由调用方丢弃该条目，避免坏时间轴被静默当 0s 显示
  if (isNaN(h) || isNaN(min) || isNaN(sec) || isNaN(ms)) return NaN;
  return h * 3600 + min * 60 + sec + ms / 1000;
}

// 二分查找当前时间命中的字幕（兼容重叠/长字幕，向前回扫最多 200 条）
function findActiveSubtitle(time) {
  if (currentSubtitleData.length === 0) return null;
  // 二分定位最后一个 start <= time 的字幕
  let low = 0;
  let high = currentSubtitleData.length - 1;
  let idx = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (currentSubtitleData[mid].start <= time) {
      idx = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  // 从该位置向前扫描，兼容字幕区间重叠（如一条长时间轴字幕跨过多条短字幕）
  for (let i = idx; i >= 0 && i > idx - 200; i--) {
    const item = currentSubtitleData[i];
    if (time >= item.start && time <= item.end) return item;
  }
  return null;
}

let lastRenderedSubText = null;

function renderSubtitlesAt(currentTime) {
  if (!customSubtitle) return;
  if (isMusicMode || !currentSubtitleData || currentSubtitleData.length === 0 || !isSubtitleVisible) {
    if (!customSubtitle.classList.contains('hidden')) {
      customSubtitle.classList.add('hidden');
      lastRenderedSubText = null;
    }
    return;
  }

  const activeSub = findActiveSubtitle(currentTime - subtitleOffset);
  if (activeSub) {
    if (lastRenderedSubText !== activeSub.text) {
      customSubtitle.textContent = activeSub.text;
      customSubtitle.classList.remove('hidden');
      lastRenderedSubText = activeSub.text;
    }
  } else {
    if (!customSubtitle.classList.contains('hidden')) {
      customSubtitle.classList.add('hidden');
      lastRenderedSubText = null;
    }
  }
}

// === 字幕加载 / 显示 / 样式控制 ===
if (loadSubBtn) {
  loadSubBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (subtitleMenu) subtitleMenu.classList.remove('show');
    if (!currentFilePath) {
      showToast('当前没有正在播放的视频，无法加载字幕');
      return;
    }
    // 在对话框弹出前就锁定目标视频：对话框打开期间若播完自动切集，旧字幕不能挂到新片上
    const targetVideo = currentFilePath;
    try {
      const filePath = await window.electronAPI.openSubtitleDialog();
      if (filePath) {
        // 带令牌：对话框/读取期间切了视频则丢弃旧字幕，避免覆盖到新视频上
        const ok = await loadSubtitleFromPath(filePath, targetVideo);
        // 选中成功即登记"手动优先"：此后同名字幕的自动加载不得把它顶掉
        if (ok) manualSubtitleFor = targetVideo;
        showToast(ok ? '字幕导入成功' : '加载字幕文件失败');
      }
    } catch (err) {
      console.error('加载字幕失败:', err);
    }
  });
}

if (toggleSubBtn) {
  toggleSubBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    isSubtitleVisible = !isSubtitleVisible;
    // 同步菜单文案，让用户随时能看出当前字幕是显示还是隐藏状态
    toggleSubBtn.textContent = isSubtitleVisible ? '隐藏字幕' : '显示字幕';
    renderSubtitlesAt(video.currentTime);
    showToast(isSubtitleVisible ? '显示字幕' : '隐藏字幕');
    persistSettings();
  });
}

if (subSizeUpBtn) {
  subSizeUpBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    currentSubtitleFontSize = Math.min(48, currentSubtitleFontSize + 2);
    if (customSubtitle) customSubtitle.style.fontSize = `${currentSubtitleFontSize}px`;
    showToast(`字幕字号: ${currentSubtitleFontSize}px`);
    persistSettings();
  });
}

if (subSizeDownBtn) {
  subSizeDownBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    currentSubtitleFontSize = Math.max(12, currentSubtitleFontSize - 2);
    if (customSubtitle) customSubtitle.style.fontSize = `${currentSubtitleFontSize}px`;
    showToast(`字幕字号: ${currentSubtitleFontSize}px`);
    persistSettings();
  });
}

// 字幕偏移提示：按最终偏移方向描述实际状态（正=延后，负=提前，0=对齐），避免"延后 -1.5s"式矛盾文案
function showSubtitleOffsetToast() {
  if (subtitleOffset > 0) showToast(`字幕延后 ${subtitleOffset.toFixed(1)}s`);
  else if (subtitleOffset < 0) showToast(`字幕提前 ${Math.abs(subtitleOffset).toFixed(1)}s`);
  else showToast('字幕时间已对齐');
}

// 字幕时间整体微调（提前/延后）
if (subOffsetUpBtn) {
  subOffsetUpBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    subtitleOffset = Math.max(-60, Math.min(60, subtitleOffset + 0.5));
    showSubtitleOffsetToast();
    renderSubtitlesAt(video.currentTime);
    persistSettings();
  });
}

if (subOffsetDownBtn) {
  subOffsetDownBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    subtitleOffset = Math.max(-60, Math.min(60, subtitleOffset - 0.5));
    showSubtitleOffsetToast();
    renderSubtitlesAt(video.currentTime);
    persistSettings();
  });
}

// === 续播按钮提示交互 ===
if (resumeBtn) {
  resumeBtn.addEventListener('click', () => {
    // 续播提示仅在元数据就绪后弹出，此处 duration 必然可用
    if (pendingResumeTime > 0) {
      video.currentTime = pendingResumeTime;
      showToast(`已为您自动续播至 ${formatTime(pendingResumeTime)}`);
    }
    hideResumeToast();
  });
}

if (closeToastBtn) {
  closeToastBtn.addEventListener('click', () => {
    hideResumeToast();
  });
}

// 鼠标停留在续播提示上时暂停 10 秒倒计时，移开后重新计时，避免还没看完就消失
if (resumeToast) {
  resumeToast.addEventListener('mouseenter', () => {
    if (resumeToastTimer) {
      clearTimeout(resumeToastTimer);
      resumeToastTimer = null;
    }
  });
  resumeToast.addEventListener('mouseleave', () => {
    if (resumeToast.style.display !== 'none' && !resumeToastTimer) {
      resumeToastTimer = setTimeout(hideResumeToast, RESUME_TOAST_AUTO_HIDE_MS);
    }
  });
}

// === 播放模式控制（全部视频循环 / 全部视频随机 / 单个视频循环） ===
// 仅负责 UI 更新；持久化由调用方按需触发（恢复设置时不写回）
function updatePlayModeUI(mode, showNotification = true) {
  playMode = mode;
  if (playModeBtn) {
    const iconState = playModeBtn.querySelector('#icon-playmode-state');
    if (iconState) {
      if (mode === 'list-loop') {
        iconState.innerHTML = `<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>`;
        playModeBtn.title = '当前模式：循环播放';
      } else if (mode === 'random') {
        iconState.innerHTML = `<polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/>`;
        playModeBtn.title = '当前模式：随机播放';
      } else if (mode === 'single-loop') {
        iconState.innerHTML = `<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/><text x="12" y="15" font-size="8" font-weight="bold" fill="currentColor" text-anchor="middle">1</text>`;
        playModeBtn.title = '当前模式：单个循环';
      }
    }
  }

  if (playModeMenu) {
    playModeMenu.querySelectorAll('.menu-item').forEach(item => {
      item.classList.toggle('active', item.getAttribute('data-mode') === mode);
    });
  }

  if (showNotification) {
    const nameMap = {
      'list-loop': '循环播放',
      'random': '随机播放',
      'single-loop': '单个循环'
    };
    showToast(`播放模式已切换：${nameMap[mode] || mode}`);
  }
}

bindMenuToggle(playModeBtn, playModeMenu);
if (playModeMenu) {
  playModeMenu.addEventListener('click', (e) => {
    const item = e.target.closest('.menu-item');
    if (!item) return;
    e.stopPropagation();
    const mode = item.getAttribute('data-mode');
    if (mode) {
      updatePlayModeUI(mode, true);
      persistSettings();
    }
    playModeMenu.classList.remove('show');
  });
}

// === 顺时针旋转视频 90°（循环：0°→90°→180°→270°→0°） ===
if (rotateBtn) {
  rotateBtn.addEventListener('click', (e) => {
    currentRotation = (currentRotation + 90) % 360;
    applyVideoLayout();
    // 旋转态 UI 指示：高亮按钮 + 动态 title
    if (currentRotation > 0) {
      rotateBtn.classList.add('active');
      rotateBtn.title = `当前顺时针旋转 ${currentRotation}°（点击继续旋转）`;
    } else {
      rotateBtn.classList.remove('active');
      rotateBtn.title = '顺时针旋转 90°';
    }
    showToast(currentRotation > 0 ? `画面已顺时针旋转 ${currentRotation}°` : '画面已恢复原始方向');
  });
}

// === 高清无损截图 (异步编码，避免大画面卡顿) ===
if (screenshotBtn) {
  screenshotBtn.addEventListener('click', captureScreenshot);
}

function captureScreenshot() {
  if (!video.videoWidth || !video.videoHeight) {
    showToast('视频未加载，无法截图');
    return;
  }
  showToast('正在截图...');
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const isQuarter = (currentRotation === 90 || currentRotation === 270);
  const canvas = document.createElement('canvas');
  // 截图跟随旋转：画布宽高与旋转后的画面一致
  canvas.width = isQuarter ? vh : vw;
  canvas.height = isQuarter ? vw : vh;
  const ctx = canvas.getContext('2d');
  ctx.save();
  if (currentRotation === 90) {
    ctx.translate(canvas.width, 0);
    ctx.rotate(Math.PI / 2);
  } else if (currentRotation === 180) {
    ctx.translate(canvas.width, canvas.height);
    ctx.rotate(Math.PI);
  } else if (currentRotation === 270) {
    ctx.translate(0, canvas.height);
    ctx.rotate(-Math.PI / 2);
  }
  try {
    ctx.drawImage(video, 0, 0, vw, vh);
  } catch (err) {
    ctx.restore();
    canvas.width = canvas.height = 0;
    console.warn('截图绘制失败:', err);
    showToast('截图失败');
    return;
  }
  ctx.restore();

  const defaultName = `Screenshot_${Date.now()}.png`;

  canvas.toBlob((blob) => {
    // 位图立即释放：4K 一张约 33MB，等 GC 的话连续截图会把峰值叠成 N×33MB
    canvas.width = canvas.height = 0;
    if (!blob) {
      showToast('截图失败');
      return;
    }
    // 以 ArrayBuffer 传输，避免大图 base64 字符串经 IPC 结构化克隆造成卡顿
    blob.arrayBuffer().then((buf) => {
      window.electronAPI.saveScreenshot(buf, defaultName).then(success => {
        if (success === null) return; // 用户在保存对话框点了"取消"：静默处理，不误报失败
        showToast(success ? '截图已成功保存到本地！' : '截图保存失败');
      }).catch(() => {
        showToast('截图保存失败');
      });
    }).catch(() => {
      showToast('截图失败');
    });
  }, 'image/png');
}

// === 外观主题切换（浅色 / 深色，默认深色；状态记忆于 persistSettings） ===
// SUN_ICON / MOON_ICON 已上移到 restoreSettings 之前声明（避免 TDZ 导致启动恢复中断），此处不再重复声明。
function isLightTheme() { return document.documentElement.dataset.theme === 'light'; }
function applyAppearance(isLight) {
  const root = document.documentElement;
  if (isLight) root.dataset.theme = 'light';
  else delete root.dataset.theme;
  // 同步按钮图标与提示：深色→太阳（点击变浅色）；浅色→月亮（点击变深色）
  const icon = btnAppearance && btnAppearance.querySelector('#icon-appearance-state');
  if (icon) icon.innerHTML = isLight ? MOON_ICON : SUN_ICON;
  if (btnAppearance) btnAppearance.title = isLight ? '切换到深色外观' : '切换到浅色外观';
  // 音乐模式封面光晕的行内背景是主题相关的（深浅各一套衬底），切主题时重算
  if (isMusicMode && musicCoverImg && musicCoverImg.src && musicCoverImg.style.display !== 'none') {
    applyCoverGlow(musicCoverImg);
  }
}
if (btnAppearance) {
  btnAppearance.addEventListener('click', () => {
    applyAppearance(!isLightTheme());
    persistSettings();
  });
}

// === 全屏与窗口退出/展开 ===
function toggleFullscreen() {
  // 真正的全屏（主进程 setFullScreen），区别于窗口最大化
  window.electronAPI.fullscreenWindow();
}

if (fullscreenBtn) fullscreenBtn.addEventListener('click', toggleFullscreen);

// 双击视频区域切换全屏
if (videoContainer) {
  videoContainer.addEventListener('dblclick', (e) => {
    // 只在真正的视频画面区双击才切换全屏：
    // 控制条/标题栏/播放列表面板/续播提示/空状态都是交互区，双点击中它们不应触发全屏
    if (e.target.closest('#controls-overlay') || e.target.closest('#titlebar') ||
        e.target.closest('#playlist-panel') || e.target.closest('#resume-toast') ||
        e.target.closest('#empty-state') || e.target.closest('#global-toast') ||
        e.target.closest('#update-dialog')) return;
    // 取消待触发的单击播放，避免双击时播放状态被翻转
    clearPendingVideoClick();
    toggleFullscreen();
  });
}

// 若在画面单击挂起的 250ms 内按住了画面以外的区域（播放键/列表/进度条/标题栏等），作废这次画面单击，
// 否则延迟回调会在新操作之后额外翻转一次播放状态（表现为刚点播放又被暂停）。
window.addEventListener('pointerdown', (e) => {
  if (video && e.target !== video) clearPendingVideoClick();
}, true);

// 快捷键
window.addEventListener('keydown', (e) => {
  // 焦点归属：文本输入类控件（输入框/多行文本/下拉）要把按键完全交还，否则打字会被快捷键抢走。
  // ⚠️ button **不能**一刀切放行：按钮被点击后会保持焦点，若连同按钮一起 return，
  //    用户"点一下播放按钮 → 按下方向键快进"就完全失效（方向键/F11/S/M 全被吞掉）。
  //    按钮只在其激活键（Space/Enter）上让行，避免与按钮自身 click 双重触发。
  const target = e.target;
  if (target && target.closest && target.closest('input, textarea, select')) return;
  if (target && target.closest && target.closest('button') && (e.code === 'Space' || e.code === 'Enter')) return;
  // 如果按下了 Ctrl / Alt / Command 等系统组合功能键，不触发内置快捷键
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  switch (e.code) {
    case 'Space':
      e.preventDefault();
      togglePlayPause();
      break;
    case 'ArrowLeft':
      e.preventDefault();
      if (hasSeekableDuration()) video.currentTime = Math.max(0, video.currentTime - 5);
      break;
    case 'ArrowRight':
      e.preventDefault();
      if (video.src && hasSeekableDuration()) { // Infinity/NaN/0 时长一律不可 seek（与全局口径一致）
        video.currentTime = Math.min(Math.max(0, video.duration - 0.2), video.currentTime + 5);
      }
      break;
    case 'ArrowUp':
      e.preventDefault();
      updateVolume(masterVolume + 0.05);
      break;
    case 'ArrowDown':
      e.preventDefault();
      updateVolume(masterVolume - 0.05);
      break;
    case 'KeyS':
      e.preventDefault();
      if (!isMusicMode) captureScreenshot(); // 音乐模式无画面可截（按钮已隐藏），避免无意义错误提示
      break;
    case 'F11':
      e.preventDefault();
      toggleFullscreen();
      break;
    case 'Escape': {
      // 逐层关闭：先关更新弹窗，再关打开的菜单/播放列表抽屉，最后退出全屏
      if (updateDialog && updateDialog.classList.contains('show')) {
        hideUpdateDialog();
        break;
      }
      const anyMenuOpen = [speedMenu, subtitleMenu, aspectMenu, playModeMenu].some(m => m && m.classList.contains('show'));
      const panelOpen = playlistPanel && playlistPanel.classList.contains('open');
      if (anyMenuOpen || panelOpen) {
        closeAllMenus();
        if (playlistPanel) playlistPanel.classList.remove('open');
        break;
      }
      // 全屏状态下按 Esc 退出全屏
      window.electronAPI.isFullScreen().then(isFs => {
        if (isFs) window.electronAPI.fullscreenWindow();
      }).catch(() => {});
      break;
    }
    case 'KeyM':
      e.preventDefault();
      if (volumeBtn) volumeBtn.click();
      break;
  }
});

// === 自动隐藏控制：底部功能栏 / 顶部标题栏 ===
// 统一契约：热区唤出 → 移开立即收起 → 播放中 3 秒闲置兜底；悬停本体或按住鼠标拖拽窗口时保持显示。
// 范围差异：已加载媒体（播放或暂停）移开即隐，与底部功能栏一致；空状态（无媒体）标题栏常驻，
// 否则空窗口会藏掉唯一的最小化/关闭按键；唤出不要求播放状态（修复暂停中唤不出的旧问题）。

// --- 底部功能栏 ---
// 判断本次鼠标事件的目标是否落在功能栏本体上（含其向上弹出的子菜单，
// 因为倍速/比例/字幕/播放模式菜单在 DOM 上都是 #controls-overlay 的后代）
function isPointerOverControlBar(e) {
  return !!(e && e.target && e.target.closest && e.target.closest('#controls-overlay'));
}

// 鼠标移开感应区且不在功能栏上时立即隐藏
function hideControlsNow() {
  if (controlsIdleTimer) {
    clearTimeout(controlsIdleTimer);
    controlsIdleTimer = null;
  }
  if (controlBar) controlBar.classList.add('hide');
  closeAllMenus();
}

// 播放开始后，若鼠标既不在底部感应区、也不在功能栏本身上，就自动收起控制栏。
// 目的：多数人点开视频后鼠标并不停在下缘，若控制栏一直亮着（opacity:1），它的毛玻璃
// 每帧都要重算一次（背后视频画面在动，模糊无法缓存），是播放期 GPU 的主要开销来源。
// 收起后 .hide 会同时关掉毛玻璃（见 index.html 的 #controls-overlay.hide）。鼠标一移到位
// 置，updateControlsOnMouseMove 会照常把它唤出。用户点过"暂停"后是暂停态，不自动收。
function hideControlsIfUnused() {
  const rect = videoContainer ? videoContainer.getBoundingClientRect() : null;
  // 无布局信息时保守起见不收起（宁可多显示，也不误收让用户找不到按钮）
  if (!rect) return;
  // 指针是否落在底部感应区内：用当前指针位置判断，不依赖 devicePixelRatio 等易变值
  const inHotzone = (rect.bottom - lastPointerClientY) <= CONTROLS_HOTZONE_HEIGHT;
  if (inHotzone) return;
  // 鼠标正停在功能栏上则不收（与 showControls 的"悬停保持显示"契约一致）
  if (controlBar && controlBar.matches(':hover')) return;
  hideControlsNow();
}

// --- 顶部标题栏 ---
// 判断本次鼠标事件的目标是否落在标题栏本体上（窗口控制按钮区）
function isPointerOverTitleBar(e) {
  return !!(e && e.target && e.target.closest && e.target.closest('#titlebar'));
}

// 已加载媒体（播放或暂停）才启用"移开即隐"；空状态（无媒体）标题栏常驻
function hasMediaLoaded() {
  // 不能用 video.src 判定：清空播放器时 src='' 会被 URL 解析成文档地址（实测为 index.html），
  // 结果"空状态"被误判成"已加载媒体"，标题栏在空窗口里也会自动隐藏。
  return isVideoLoaded;
}

// 沉浸模式：媒体播放中才启用 3 秒闲置兜底（空状态/暂停时不兜底，移开即隐已覆盖）
function isImmersiveMode() {
  return hasMediaLoaded() && !video.paused;
}

// 清掉标题栏闲置兜底计时器（hideTitleBarNow/showTitleBar/悬停分支共用）
function clearTitlebarIdleTimer() {
  if (titlebarIdleTimer) {
    clearTimeout(titlebarIdleTimer);
    titlebarIdleTimer = null;
  }
}

// 立即收起标题栏
function hideTitleBarNow() {
  clearTitlebarIdleTimer();
  // 悬停守卫：拖拽/移动窗口期间鼠标事件可能丢失，标题栏上的 3 秒兜底计时会误触发隐藏；
  // :hover 是样式级命中检测，不受拖拽期间事件丢失影响，用它确认真实悬停才允许收起
  if (titleBar && titleBar.matches(':hover')) return;
  if (titleBar) titleBar.classList.add('hide');
}

// 唤出标题栏；播放中启动 3 秒闲置兜底
function showTitleBar() {
  if (titleBar) titleBar.classList.remove('hide');
  clearTitlebarIdleTimer();
  if (isImmersiveMode()) {
    titlebarIdleTimer = setTimeout(() => {
      titlebarIdleTimer = null;
      hideTitleBarNow();
    }, 3000);
  }
}

// 功能栏显示 + 播放中启动 3 秒闲置兜底计时（悬停在功能栏上时不走这条路径）
function showControls() {
  if (controlBar) controlBar.classList.remove('hide');

  if (controlsIdleTimer) clearTimeout(controlsIdleTimer);

  // 兜底收起复用 hideControlsNow（清计时器+隐藏+关菜单本就是同一件事）
  if (video && !video.paused) {
    controlsIdleTimer = setTimeout(hideControlsNow, 3000);
  }
}

// 每次鼠标移动时统一裁决标题栏与功能栏的去留
function updateControlsOnMouseMove(e) {
  // 一次取容器布局矩形，顶部/底部热区共用。
  // getBoundingClientRect() 会强制同步重排，而 mousemove 高频触发，
  // 合并为一次可避免鼠标快速扫过时每帧触发两次布局计算。
  const rect = videoContainer ? videoContainer.getBoundingClientRect() : null;

  // --- 顶部标题栏 ---
  // 鼠标悬停在标题栏本体上：一直保持显示，暂停闲置兜底计时（含按住鼠标拖拽窗口的场景）
  if (isPointerOverTitleBar(e)) {
    if (titleBar) titleBar.classList.remove('hide');
    clearTitlebarIdleTimer();
  } else if (rect) {
    const inTopHotzone = (e.clientY - rect.top) <= TITLEBAR_HOTZONE_HEIGHT;

    if (inTopHotzone) {
      showTitleBar(); // 踩进顶部感应区：立即唤出（播放中另起 3 秒兜底，暂停中唤出后直到移开才收）
    } else if (hasMediaLoaded() && !(e.buttons > 0) && titleBar && !titleBar.classList.contains('hide')) {
      hideTitleBarNow(); // 已加载媒体：移出感应区且没按住鼠标 → 立即收起（播放/暂停一致，与底部功能栏相同）
      // 正在按住鼠标拖拽窗口时不隐藏，避免 -webkit-app-region: drag 区域中途消失导致拖拽脱手
    }
  }

  // --- 底部功能栏 ---
  // 鼠标悬停在功能栏本体上：一直保持显示，不启动任何隐藏计时
  if (isPointerOverControlBar(e)) {
    if (controlBar) controlBar.classList.remove('hide');
    if (controlsIdleTimer) {
      clearTimeout(controlsIdleTimer);
      controlsIdleTimer = null;
    }
    return;
  }

  const inHotzone = rect ? (rect.bottom - e.clientY) <= CONTROLS_HOTZONE_HEIGHT : false;

  if (inHotzone) {
    showControls(); // 踩进底部感应区：唤出功能栏（含 3 秒兜底）
  } else if (controlBar && !controlBar.classList.contains('hide')) {
    hideControlsNow(); // 已离开感应区：立刻收起
  }
}

if (videoContainer) {
  // mousemove 高频触发（高回报率鼠标可达 1000Hz），而 updateControlsOnMouseMove 内部
  // 有 getBoundingClientRect 强制同步布局。rAF 合帧：一帧只处理最后一次事件（与 bindWindowDrag 同一思路）。
  let pendingMouseMove = null;
  let mouseMoveFrame = 0;
  videoContainer.addEventListener('mousemove', (e) => {
    lastPointerClientY = e.clientY; // 记录指针位置，供播放开始自动收起控制栏时判断是否停在感应区
    pendingMouseMove = e;
    if (!mouseMoveFrame) {
      mouseMoveFrame = requestAnimationFrame(() => {
        mouseMoveFrame = 0;
        const ev = pendingMouseMove;
        pendingMouseMove = null;
        if (ev) updateControlsOnMouseMove(ev);
      });
    }
  });
  // 鼠标直接移出窗口：mousemove 收不到，按"已加载媒体移开即隐"契约在此兜底收起；
  // 全部 UI 都是 player-container 的子元素，mouseleave 仅在真正离窗时触发（子元素间移动不触发）；
  // 按住鼠标（拖拽窗口）时豁免，与 mousemove 的契约一致；空状态（无媒体）不收
  videoContainer.addEventListener('mouseleave', (e) => {
    if (hasMediaLoaded() && !(e.buttons > 0)) {
      hideTitleBarNow();
      hideControlsNow();
    }
  });
  // 点击画面唤出标题栏；控制条/标题栏/播放列表/空状态等交互区的点击不参与，避免 UI 闪动
  videoContainer.addEventListener('click', (e) => {
    if (e.target.closest('#controls-overlay') || e.target.closest('#titlebar') ||
        e.target.closest('#playlist-panel') || e.target.closest('#resume-toast') ||
        e.target.closest('#empty-state') || e.target.closest('#global-toast') ||
        e.target.closest('#update-dialog')) return;
    showTitleBar();
  });
}

// === 标题栏鼠标拖拽移动窗口 ===
// 与视频画面共用 bindWindowDrag 同一套拖拽实现（4px 阈值 + rAF 合帧 + 失焦兜底清理）。
// 背景：OS 级拖拽区（app-region:drag）会吞掉鼠标事件（Windows 下视为 HTCAPTION），
// 导致顶部热区唤出、悬停保持显示、停放不收起全部失效；改用 JS 拖拽后行为确定化。
// 空状态背景也能拖动窗口：与标题栏/视频画面共用同一套 JS 拖拽实现。
// 不能用 OS 级 -webkit-app-region: drag（空状态铺满整窗，会把右上角窗口按钮的点击当成拖标题栏吞掉）。
if (emptyState) {
  bindWindowDrag(emptyState, {
    onPointerDown: (e) => !e.target.closest('.empty-actions')
  });
}

if (titleBar) {
  bindWindowDrag(titleBar, {
    // 窗口按键区（最小化/最大化/关闭）不拖拽：按键自带 click 行为
    onPointerDown: (e) => !e.target.closest('.window-controls')
  });

  // 双击标题栏空白区 = 最大化/还原（对齐原生标题栏使用习惯）
  titleBar.addEventListener('dblclick', (e) => {
    if (e.target.closest('.window-controls')) return;
    window.electronAPI.maximizeWindow();
  });
}

// === 软件无边框顶部原生控件事件绑定 ===
const btnMinimize = document.getElementById('btn-minimize');
const btnMaximize = document.getElementById('btn-maximize');
const btnClose = document.getElementById('btn-close');

if (btnMinimize) {
  btnMinimize.addEventListener('click', () => {
    window.electronAPI.minimizeWindow();
  });
}

if (btnMaximize) {
  btnMaximize.addEventListener('click', () => {
    window.electronAPI.maximizeWindow();
  });
}

if (btnClose) {
  btnClose.addEventListener('click', () => {
    window.electronAPI.closeWindow();
  });
}
