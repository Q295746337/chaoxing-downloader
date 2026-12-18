// ============================================================
// 超星课件下载助手 v7.2 — Background Service Worker
// 多级 fallback：直链 → 预览解析 → 视频重定向地址
// 大文件由 offscreen 文档流式写入 OPFS，再由浏览器落盘。
// ============================================================

var C = console.log.bind(console, '[CX BG]');
var offscreenCreating = null;

// ====== 网络工具 ======
// 与普通 fetch 的区别：带上登录 Cookie，且可设置 Referer（扩展有 host 权限时可设）
function httpGet(url, referer, extraHeaders) {
  var headers = { 'X-Requested-With': 'XMLHttpRequest' };
  if (referer) headers['Referer'] = referer;
  if (extraHeaders) {
    Object.keys(extraHeaders).forEach(function (key) { headers[key] = extraHeaders[key]; });
  }
  // 平台返回的文件直链常是 http://（如 ananas/status 的 download 字段、d0.cldisk 签名链接）。
  // 扩展 SW 是安全上下文，直接 fetch http:// 会被浏览器按混合内容拦截 → 一律升级为 https://。
  url = (url || '').replace(/^http:\/\//i, 'https://');
  return fetch(url, { headers: headers, credentials: 'include', redirect: 'follow' });
}

// 判断响应是否为真实二进制文件（而非 HTML/JSON 错误页）
function isFileResponse(r) {
  if (!r || !r.ok) return false;
  var ct = (r.headers.get('content-type') || '').toLowerCase();
  if (ct.indexOf('text/html') > -1) return false;
  if (ct.indexOf('application/json') > -1) return false;
  if (ct.indexOf('javascript') > -1) return false;
  return true;
}

// 解码 HTML 实体（&amp; 等）
function htmlDecode(s) {
  return (s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

// ====== 从预览页 HTML 提取签名下载直链 ======
// 当前(2026)超星预览页内嵌形如：
//   'download': 'https://d0.cldisk.com/download/{oid}?at_=...&ak_=...&ad_=...&fn=...'
function extractSignedDownloadUrl(html) {
  var m = html.match(/['"](?:download|downUrl)['"]\s*[:=]\s*['"](https:\/\/d\d+\.cldisk\.com\/download\/[a-f0-9]{32}[^'"]*)['"]/i);
  if (m) return htmlDecode(m[1]);
  // 兜底：HTML 内任意 d*.cldisk.com/download/{oid}?... 串
  m = html.match(/https:\/\/d\d+\.cldisk\.com\/download\/[a-f0-9]{32}\?[A-Za-z0-9_=&%.%\-]*/i);
  if (m) return htmlDecode(m[0]);
  return null;
}

function extractVideoRedirectUrl(html) {
  var text = (html || '').replace(/\\\//g, '/');
  var m = text.match(/https:\/\/pan-yz\.chaoxing\.com\/api\/v2\/media\/redirectVideoUrl\.mp4\?[^"'\\\s<>]+/i);
  return m ? htmlDecode(m[0]) : null;
}

// ====== 提取 CDN 前缀（缩略图 URL 等） ======
function extractCdnPrefix(html, oid) {
  var m1 = html.match(/https:\/\/s([23])\.cldisk\.com\/sv-w(\d+)\/(doc|video)\/([a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{2,})\//);
  if (m1) return { host: 'https://s' + m1[1] + '.cldisk.com', sv: m1[2], type: m1[3], pf: m1[4] };

  var m2 = html.match(/https:\/\/s([23])\.cldisk\.com\/sv-w(\d+)\/(doc|video)\/([a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{2,})\/thumb\//);
  if (m2) return { host: 'https://s' + m2[1] + '.cldisk.com', sv: m2[2], type: m2[3], pf: m2[4] };

  var m3 = html.match(/https:\/\/s([23])\.cldisk\.com\/sv-w(\d+)\/(doc|video)\/([a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{2,})\/pdf\//);
  if (m3) return { host: 'https://s' + m3[1] + '.cldisk.com', sv: m3[2], type: m3[3], pf: m3[4] };

  // p.cldisk.com（ananas 文档域名）
  var m4 = html.match(/https:\/\/p\.cldisk\.com\/([^"'\s]*)/);
  if (m4) return null; // p 域名不再直接托管可下载文件，忽略

  return null;
}

// 由 CDN 前缀构建候选直链（无需 Referer 的静态路径）
function buildCdnCandidates(cdn, oid, ext) {
  var out = [], svs = [cdn.sv, '7', '8', '9'].filter(function (v, i, a) { return a.indexOf(v) === i; });
  var hosts = [cdn.host];
  // 文件实际可能落在 s2 / s3 任意一个节点，两个都试
  if (cdn.host.indexOf('.cldisk.com') > -1) {
    hosts = ['https://s2.cldisk.com', 'https://s3.cldisk.com'];
  }
  var tpls = [];
  if (ext === 'pdf') {
    // PDF 只提供 /pdf/ 渲染版（原始 {oid}.pdf 现在 404）
    tpls.push('/sv-w{sv}/doc/{pf}/{oid}/pdf/{oid}.pdf');
  } else {
    // 非 PDF：优先原格式，回退 PDF 渲染版
    tpls.push('/sv-w{sv}/doc/{pf}/{oid}/{oid}.' + ext);
    tpls.push('/sv-w{sv}/doc/{pf}/{oid}/pdf/{oid}.pdf');
  }
  hosts.forEach(function (h) {
    svs.forEach(function (sv) {
      tpls.forEach(function (t) {
        var u = h + t
          .replace('{sv}', sv)
          .replace('{pf}', cdn.pf)
          .replace(/{oid}/g, oid);
        out.push(u);
      });
    });
  });
  return out;
}

function parseTotalSize(response) {
  var range = response.headers.get('content-range') || '';
  var m = range.match(/\/(\d+)$/);
  if (m) return parseInt(m[1], 10);
  var len = response.headers.get('content-length');
  return len ? parseInt(len, 10) : 0;
}

async function verifyCandidate(url, ref) {
  var r = await httpGet(url, ref, { 'Range': 'bytes=0-0' });
  var ok = isFileResponse(r);
  var result = {
    url: r.url || (url || '').replace(/^http:\/\//i, 'https://'),
    mime: r.headers.get('content-type') || 'application/octet-stream',
    size: parseTotalSize(r),
    status: r.status
  };
  try {
    if (r.body && !r.bodyUsed) await r.body.cancel();
  } catch (e) {}
  if (!ok) throw Error('HTTP ' + r.status + ' ' + result.mime);
  return result;
}

// 响应字节 → base64 data URL
async function toDataUrl(r) {
  var ct = r.headers.get('content-type') || 'application/octet-stream';
  var buf = await r.arrayBuffer();
  var bytes = new Uint8Array(buf);
  var bin = '';
  var chunk = 0x8000;
  for (var i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return 'data:' + ct + ';base64,' + btoa(bin);
}

// ====== 从“预览页 HTML”中解析并校验出可下载结果（资料页 & 课程页共用） ======
async function resolveFromPreviewHtml(html, oid, ext, ref) {
  var signed = extractSignedDownloadUrl(html);
  var video = extractVideoRedirectUrl(html);
  var cdn = extractCdnPrefix(html, oid);

  var ordered = [];
  if (signed) ordered.push(signed);
  if (video) ordered.push(video);
  if (cdn) ordered = ordered.concat(buildCdnCandidates(cdn, oid, ext));

  if (!ordered.length) throw Error('preview page has no download URL');

  var errors = [];
  for (var i = 0; i < ordered.length; i++) {
    try {
      var hit = await verifyCandidate(ordered[i], ref);
      if (hit) {
        return hit;
      }
    } catch (e) {
      errors.push(ordered[i].slice(0, 60) + ': ' + e.message);
    }
  }
  throw Error('all download URLs failed: ' + errors.join(' ; '));
}

// ====== 资料页：预览解析 ======
async function resolveUrlFromPreview(file, params) {
  var ext = (file.t || '').toLowerCase();
  var ref = params.ref || 'https://mooc2-ans.chaoxing.com/';

  var pu = 'https://mooc2-ans.chaoxing.com/mooc2-ans/coursedata/get-preview-url'
    + '?dataId=' + file.did + '&cpi=' + params.cpi + '&clazzid=' + params.cl + '&ut=s&courseid=' + params.cid;
  var r1 = await httpGet(pu, ref);
  if (!r1.ok) throw Error('get-preview-url HTTP ' + r1.status);
  var data = await r1.json();
  if (!data.url) throw Error('no preview url in response');

  var r2 = await httpGet(data.url, ref);
  if (!r2.ok) throw Error('preview page HTTP ' + r2.status);
  var html = await r2.text();

  try {
    return await resolveFromPreviewHtml(html, file.oid, ext, ref);
  } catch (e) {
    // 压缩包（rar/zip/7z 等）无法预览，预览页里没有下载直链；
    // 回退到 ananas/status（它对任意 objectid 都返回签名 download 直链），再退 screen/file。
    return await resolveUrlFromScreen(file, params);
  }
}

// ====== 课程页：ananas/status 解析（现代路径），失败回退 screen/file ======
async function resolveUrlFromScreen(file, params) {
  var oid = file.oid;
  var ref = params.ref || 'https://mooc1.chaoxing.com/';

  // 现代路径：ananas/status/{oid}?flag=normal 直接返回 filename/download/pdf
  var ananasRef = 'https://mooc1.chaoxing.com/ananas/modules/pub/preview.html?objectid=' + oid;
  var hosts = ['https://mooc1.chaoxing.com', 'https://mooc1-api.chaoxing.com', 'https://ananas.chaoxing.com', 'https://mooc2-ans.chaoxing.com'];
  for (var h = 0; h < hosts.length; h++) {
    try {
      var su = hosts[h] + '/ananas/status/' + oid + '?flag=normal';
      var sr = await httpGet(su, ananasRef);
      if (!sr.ok) continue;
      var sj = await sr.json();

      if (sj && (sj.status === 'success' || sj.download || sj.pdf)) {
        // 优先原始文件 download（签名 d0 直链），其次 PDF 渲染版
        var candidates = [];
        if (typeof sj.download === 'string' && sj.download) candidates.push(sj.download);
        if (typeof sj.pdf === 'string' && sj.pdf) candidates.push(sj.pdf);
        for (var i = 0; i < candidates.length; i++) {
          var hit = await verifyCandidate(candidates[i], 'https://mooc1.chaoxing.com/');
          if (hit) {
            if (sj.filename && !file.n) file.n = decodeURIComponent(sj.filename);
            return hit;
          }
        }
        if (candidates.length) throw Error('ananas/status candidates all failed');
      }
    } catch (e) { /* 尝试下一个 host */ }
  }

  // 旧路径 fallback：screen/file → 预览页 HTML
  var screenUrl = 'https://mooc1.chaoxing.com/mooc-ans/screen/file?objectid=' + oid;
  if (file.ext) screenUrl += '&ext=' + encodeURIComponent(file.ext);
  var r = await httpGet(screenUrl, ref);
  if (!r.ok) throw Error('screen/file HTTP ' + r.status);
  var html = await r.text();

  return await resolveFromPreviewHtml(html, oid, 'pdf', ref);
}

// ====== 下载单个文件（解析阶段） ======
async function resolveOne(file, params) {
  // 课程页文件：screen/file 端点
  if (file.did === '0' || file.did === 0 || !file.did) {
    return await resolveUrlFromScreen(file, params);
  }

  // 非受限文件：先试直接下载 API
  if (!file.dis) {
    try {
      var du = 'https://mooc1.chaoxing.com/coursedata/downloadData'
        + '?dataId=' + file.did + '&classId=' + params.cl + '&cpi=' + params.cpi + '&courseId=' + params.cid + '&ut=s';
      return await verifyCandidate(du, params.ref || 'https://mooc2-ans.chaoxing.com/');
    } catch (e) { /* 落入预览解析 */ }
  }

  // 受限文件 / 直接下载失败 → 预览页解析
  return await resolveUrlFromPreview(file, params);
}

// ====== 执行下载 ======
function safeFileName(file) {
  var safe = (file.n || 'file').replace(/[\\/:*?"<>|]/g, '_');
  var ext = (file.t || '').toLowerCase();
  if (ext && safe.toLowerCase().indexOf('.' + ext) === -1) {
    safe = safe + '.' + ext;
  }
  return safe;
}

async function ensureOffscreenDocument() {
  var url = chrome.runtime.getURL('offscreen.html');
  if (chrome.runtime.getContexts) {
    var contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [url]
    });
    if (contexts.length) return;
  } else if (chrome.offscreen.hasDocument && await chrome.offscreen.hasDocument()) {
    return;
  }
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: '将大文件流式写入临时文件并交给浏览器下载'
    }).finally(function () { offscreenCreating = null; });
  }
  await offscreenCreating;
}

function sendOffscreenMessage(message) {
  return new Promise(function (resolve, reject) {
    chrome.runtime.sendMessage(message, function (response) {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message || 'Offscreen document unavailable'));
        return;
      }
      if (!response || !response.ok) {
        reject(new Error((response && response.error) || 'Streaming download failed'));
        return;
      }
      resolve(response);
    });
  });
}

function waitForBrowserDownload(id) {
  return new Promise(function (resolve, reject) {
    var timer = setInterval(function () {
      chrome.downloads.search({ id: id }, function (items) {
        if (chrome.runtime.lastError) {
          clearInterval(timer);
          reject(new Error(chrome.runtime.lastError.message || 'Download state unavailable'));
          return;
        }
        var item = items && items[0];
        if (!item) {
          clearInterval(timer);
          reject(new Error('Download task not found'));
          return;
        }
        if (item.state === 'complete') {
          clearInterval(timer);
          resolve(item);
        } else if (item.state === 'interrupted') {
          clearInterval(timer);
          reject(new Error(item.error || '浏览器保存文件失败'));
        }
      });
    }, 300);
  });
}

async function relayThroughOffscreen(resolved, file) {
  var safe = safeFileName(file);
  var prepared = await sendOffscreenMessage({
    target: 'cx-offscreen',
    action: 'prepare',
    url: resolved.url,
    filename: safe,
    mime: resolved.mime || ''
  });
  var downloadId = null;
  try {
    downloadId = await new Promise(function (resolve, reject) {
      chrome.downloads.download({
        url: prepared.blobUrl,
        filename: safe,
        saveAs: false,
        conflictAction: 'uniquify'
      }, function (id) {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message || '浏览器拒绝保存文件'));
          return;
        }
        resolve(id);
      });
    });
    var item = await waitForBrowserDownload(downloadId);
    return { ok: true, id: item.id, size: prepared.size };
  } finally {
    sendOffscreenMessage({
      target: 'cx-offscreen',
      action: 'cleanup',
      token: prepared.token
    }).catch(function () {});
  }
}

async function executeDownload(resolved, file) {
  var safe = safeFileName(file);
  if (!resolved.dataUrl) {
    await ensureOffscreenDocument();
    var relayed = await relayThroughOffscreen(resolved, file);
    return { ok: true, name: safe, id: relayed.id };
  }
  var opts = {
    filename: safe,
    saveAs: false,
    conflictAction: 'uniquify'
  };
  if (resolved.dataUrl) {
    opts.url = resolved.dataUrl;
  } else {
    opts.url = resolved.url;
  }

  return new Promise(function (rs, rj) {
    chrome.downloads.download(opts, function (id) {
      if (chrome.runtime.lastError) {
        rj(new Error(chrome.runtime.lastError.message || 'Download blocked'));
      } else {
        rs({ ok: true, name: safe, id: id });
      }
    });
  });
}

// ====== 消息处理 ======
chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (msg.action !== 'dl') return;

  var files = msg.files, params = msg.params || {};
  if (!params.ref && sender.tab) params.ref = sender.tab.url;
  if (!params.ref) params.ref = 'https://mooc2-ans.chaoxing.com/';
  if (!params.cid) params.cid = msg.cid || '';
  if (!params.cl) params.cl = msg.cl || '';
  if (!params.cpi) params.cpi = msg.cpi || '';

  processFiles(files, params, sender.tab ? sender.tab.id : null);
  sendResponse({ accepted: true });
});

async function processFiles(files, params, tabId) {
  var total = files.length, ok = 0, fail = 0;
  files.sort(function (a, b) {
    var av = (a.t || '').toLowerCase() === 'mp4' ? 1 : 0;
    var bv = (b.t || '').toLowerCase() === 'mp4' ? 1 : 0;
    return av - bv;
  });

  for (var j = 0; j < files.length; j++) {
    var f = files[j];
    notify(tabId, { ev: 'prog', f: f.n || f.name || 'file', j: j, total: total, ok: ok, fail: fail });

    try {
      var resolved = await resolveOne(f, params);
      C('resolved:', (f.n || 'file'), '→', resolved.dataUrl ? '(relayed bytes)' : resolved.url ? resolved.url.slice(0, 90) : '');
      var result = await executeDownload(resolved, f);

      ok++;
      notify(tabId, { ev: 'ok', f: f.n || f.name, ok: ok, fail: fail, total: total });
    } catch (e) {
      fail++;
      C('FAIL:', f.n || f.name, e.message);
      notify(tabId, { ev: 'fail', f: f.n || f.name, ok: ok, fail: fail, total: total, err: e.message });
    }
  }

  notify(tabId, { ev: 'done', ok: ok, fail: fail, total: total });
}

function notify(tabId, data) {
  if (tabId) {
    try { chrome.tabs.sendMessage(tabId, { action: 'cxProg', data: data }).catch(function () {}); } catch (e) {}
  }
}
