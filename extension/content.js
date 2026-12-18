// ================================================================
// 超星课件下载助手 v7.2 — Content Script
// 全页面兼容（新版 dataBody_td 资料页 + 旧版资料页 + 课程学习页）
// 关键修复：
//   * 适配 2026 新版资料页 DOM：<ul class="dataBody_td" type id dataName objectId>
//   * 课程页扫描扩展为任意带 data="{…objectid…}" JSON 的元素
//   * 文件名/解码/视频过滤加固
// ================================================================
(function () {
  'use strict';
  if (window.top !== window.self) return;

  // ====== 状态 ======
  var files = [], params = {}, sel = {}, show = false, busy = false;
  var lastHref = location.href;
  var started = false;
  var courseName = '';

  // ====== 辅助 ======
  function esc(s) { var d = document.createElement('div'); d.textContent = s; return d.innerHTML; }
  function $(id) { return document.getElementById(id); }
  function safeDecode(s) {
    try { return decodeURIComponent(s || '').replace(/\+/g, ' '); } catch (e) { return s || ''; }
  }
  function isVideoType(t) {
    t = (t || '').toLowerCase();
    return ['mp3', 'm4a', 'flv', 'wmv', 'mov', 'avi', 'wav', 'mkv', 'webm', 'aac', 'ogg', 'm4v'].indexOf(t) > -1;
  }

  // ====== 提取参数 ======
  function extractParams(p) {
    document.querySelectorAll('input[type="hidden"]').forEach(function (inp) {
      var id = (inp.id || inp.name || '').toLowerCase();
      if (id === 'courseid' || id === 'course_id') p.cid = p.cid || inp.value;
      if (id === 'classid' || id === 'clazzid') p.cl = p.cl || inp.value;
      if (id === 'cpi') p.cpi = p.cpi || inp.value;
      if (id === 'coursename') courseName = courseName || inp.value;
      if (id === 'enc') p.enc = p.enc || inp.value;
      if (id === 'userid' || id === 'uid') p.uid = p.uid || inp.value;
    });
    var u = location.href;
    var m;
    if (!p.cid && (m = u.match(/courseid[=:](\d+)/i))) p.cid = m[1];
    if (!p.cl && (m = u.match(/clazzid[=:](\d+)/i))) p.cl = m[1];
    if (!p.cl && (m = u.match(/classid[=:](\d+)/i))) p.cl = m[1];
    if (!p.cpi && (m = u.match(/[?&]cpi[=:](\d+)/i))) p.cpi = m[1];
    if (!p.enc && (m = u.match(/[?&]enc=([^&#]+)/i))) p.enc = safeDecode(m[1]);
  }

  // ====== 扫描：资料页（新版 2026 DOM） ======
  function scanDataPage() {
    var p = {};
    extractParams(p);
    var list = [], seen = {};

    // (A) 新版：<ul/li class="dataBody_td" type="ext" id="dataId" dataName="name" objectId="32hex">
    var rows = document.querySelectorAll('.dataBody_td[objectId], .dataBody_td[objectid], [class*="dataBody_td"][objectid], [class*="dataBody_td"][objectId]');
    for (var i = 0; i < rows.length; i++) {
      var el = rows[i];
      var type = (el.getAttribute('type') || '').toLowerCase();
      var oid = el.getAttribute('objectId') || el.getAttribute('objectid') || '';
      var dataId = el.getAttribute('id') || '';
      var name = safeDecode(el.getAttribute('dataName') || el.getAttribute('data-name') || '');

      var titleEl = el.querySelector('.rename_title, [title]');
      if (titleEl) {
        var tt = titleEl.getAttribute('title');
        if (tt) name = safeDecode(tt);
        else if (titleEl.textContent && titleEl.textContent.trim()) name = titleEl.textContent.trim();
      }

      if (type === 'afolder' || type === 'folder' || type === 'tch-courseware') continue; // 文件夹/章节链接
      if (type === 'video' || isVideoType(type)) continue;
      if (!oid && !dataId) continue;

      if (!dataId) {
        var a = el.querySelector('.operate_down a[href*="dataId"], a[href*="downloadData"]');
        if (a) { var dm = (a.getAttribute('href') || '').match(/[?&]dataId=(\d+)/); if (dm) dataId = dm[1]; }
      }

      var key = (dataId || 'nodid') + '_' + oid;
      if (seen[key]) continue;
      seen[key] = true;

      var isdown = el.getAttribute('isdown');
      var hasDirect = !!el.querySelector('.operate_down a[href*="downloadData"]');
      var isDisabled = !!el.querySelector('.dataBody_disabled');
      var dis = (isdown === '0') ? true : (isdown === '1') ? false : (!hasDirect || isDisabled);
      list.push({ n: name || 'file', t: type || 'pdf', did: dataId || '0', oid: oid, dis: dis });
    }

    if (list.length === 0) {
      // (B) 旧版：li.dataBody_file[onclick*="toOpen"] / dt[onclick*="toOpen"]
      var oldRows = document.querySelectorAll('[onclick*="toOpen"]');
      for (var j = 0; j < oldRows.length; j++) {
        var oc = (oldRows[j].getAttribute('onclick') || '').replace(/\n\s*/g, '');
        var m = oc.match(/toOpen\s*\(\s*['"]([^'"]*)['"]\s*,\s*['"]([^'"]*)['"]\s*,\s*(\d+)\s*,\s*['"][^'"]*?['"]\s*,\s*['"]([^'"]*)['"]/);
        if (!m) continue;
        var ft = (m[2] || '').toLowerCase();
        if (isVideoType(ft)) continue;
        var did2 = m[3], oid2 = m[4];
        var k2 = did2 + '_' + oid2;
        if (seen[k2]) continue;
        seen[k2] = true;
        var opt = oldRows[j].closest('[role="option"], li, .dataBody_td');
        var dis2 = !!(opt && opt.querySelector('.dataBody_disabled'));
        list.push({ n: safeDecode(m[1]), t: ft, did: did2, oid: oid2, dis: dis2 });
      }
    }

    return list.length > 0 ? { list: list, p: p } : null;
  }

  // ====== 扫描：资料页（旧版 iframe） ======
  function scanDataPageLegacy() {
    var ifr = document.querySelector('iframe[name="frame_content-zl"], iframe[src*="stu-datalist"]');
    if (!ifr) return null;
    var doc;
    try { doc = ifr.contentDocument || ifr.contentWindow.document; } catch (_) { return null; }
    if (!doc) return null;

    var nodes = doc.querySelectorAll('[onclick*="toOpen"], .dataBody_td[objectId], .dataBody_td[objectid]');
    if (!nodes.length) return null;

    var list = [], p = {}, seen = {};
    extractParams(p);
    doc.querySelectorAll('input[type="hidden"]').forEach(function (inp) {
      var id = (inp.id || inp.name || '').toLowerCase();
      if (id === 'courseid' || id === 'course_id') p.cid = p.cid || inp.value;
      if (id === 'classid' || id === 'clazzid') p.cl = p.cl || inp.value;
      if (id === 'cpi') p.cpi = p.cpi || inp.value;
    });

    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var type = (el.getAttribute('type') || '').toLowerCase();
      var oid = el.getAttribute('objectId') || el.getAttribute('objectid') || '';
      var dataId = el.getAttribute('id') || '';
      var name = safeDecode(el.getAttribute('dataName') || el.getAttribute('data-name') || '');

      if (!type || !oid) {
        var oc = (el.getAttribute('onclick') || '').replace(/\n\s*/g, '');
        var m = oc.match(/toOpen\s*\(\s*['"]([^'"]*)['"]\s*,\s*['"]([^'"]*)['"]\s*,\s*(\d+)\s*,\s*['"][^'"]*?['"]\s*,\s*['"]([^'"]*)['"]/);
        if (!m) continue;
        type = (m[2] || '').toLowerCase();
        dataId = m[3]; oid = m[4]; name = safeDecode(m[1]);
      }

      if (type === 'afolder' || type === 'folder' || type === 'tch-courseware') continue;
      if (type === 'video' || isVideoType(type)) continue;
      if (!oid) continue;

      var key = (dataId || 'nodid') + '_' + oid;
      if (seen[key]) continue;
      seen[key] = true;

      var td = el.closest('[id], li, .dataBody_td') || el.parentElement;
      var isdown = el.getAttribute('isdown');
      var dis = (isdown === '0') ? true : (isdown === '1') ? false : !!(td && td.querySelector('.dataBody_disabled'));
      list.push({ n: name || 'file', t: type, did: dataId || '0', oid: oid, dis: dis });
    }
    return list.length > 0 ? { list: list, p: p } : null;
  }

  // ====== 扫描：课程学习页面 ======
  function scanCoursePage() {
    var p = {};
    extractParams(p);
    if (!p.cid) return null;

    var list = [], seen = {};

    // 主框架
    var mainIframe = document.querySelector('iframe[src*="knowledge/cards"], iframe[id="iframe"][src*="mooc-ans"], iframe[src*="nodedetailcontroller"]');
    var doc = null;
    if (mainIframe) {
      try { doc = mainIframe.contentDocument || mainIframe.contentWindow.document; } catch (_) {}
    }

    if (doc) findCoursewareInDoc(doc, list, seen, p);

    if (list.length === 0) {
      // 扫描所有同源 iframe
      var allFrames = document.querySelectorAll('iframe');
      for (var f = 0; f < allFrames.length && list.length === 0; f++) {
        try {
          var fdoc = allFrames[f].contentDocument || allFrames[f].contentWindow.document;
          if (fdoc) findCoursewareInDoc(fdoc, list, seen, p);
        } catch (_) {}
      }
    }

    var chapterName = extractChapterName();
    for (var i = 0; i < list.length; i++) {
      if (chapterName) list[i].chapter = chapterName;
      if ((!list[i].n || list[i].n.indexOf('课件_') === 0) && chapterName) {
        list[i].n = chapterName + (list[i].t ? '.' + list[i].t : '');
      }
    }

    return list.length > 0 ? { list: list, p: p } : null;
  }

  // 在文档中查找课件（带 objectid 属性或 data JSON 的任意元素）
  function findCoursewareInDoc(doc, list, seen, p) {
    if (!doc) return;
    var frames = doc.querySelectorAll('[objectid], [objectId], [data*="objectid"], [data*="objectId"]');
    if (!frames.length) frames = doc.querySelectorAll('iframe, embed');

    for (var j = 0; j < frames.length; j++) {
      var f = frames[j];
      var oid = f.getAttribute('objectid') || f.getAttribute('objectId') || '';
      var dataStr = f.getAttribute('data') || '';

      var n = '', type = '', src = f.src || f.getAttribute('src') || '';

      if (dataStr) {
        var d = tryParseData(dataStr);
        if (d) {
          oid = oid || d.objectid || d.objectId || '';
          n = d.name || d.title || d.filename || '';
          type = (d.type || '').replace(/^\./, '').toLowerCase();
        }
      }

      if (!oid) {
        var om = dataStr.match(/objectid["']?\s*[:=]\s*["']([a-f0-9]{32})/i) || src.match(/objectid=([a-f0-9]{32})/i);
        if (om) oid = om[1];
      }
      if (!oid) continue;
      if (seen[oid]) continue;
      seen[oid] = true;

      // 跳过视频
      if (type === 'video' || isVideoType(type)) continue;
      if (!type && (src.indexOf('/video/') > -1 || src.indexOf('/modules/video/') > -1)) continue;

      if (!type && src.indexOf('/pdf/') > -1) type = 'pdf';
      if (!n) n = '课件_' + (list.length + 1);
      if (type && n.toLowerCase().indexOf('.' + type) === -1) n = n + '.' + type;

      // ext 参数（来自 screen/file 或 screen/v2/file iframe）
      var extParam = '';
      var se = doc.querySelectorAll('iframe[src*="screen"]');
      for (var s = 0; s < se.length; s++) {
        var ss = se[s].getAttribute('src') || '';
        if (ss.indexOf(oid) > -1) { var em = ss.match(/ext=([^&]+)/); if (em) { extParam = safeDecode(em[1]); break; } }
      }

      list.push({ n: n, t: type, did: '0', oid: oid, dis: true, ext: extParam });
    }
  }

  function tryParseData(s) {
    try { return JSON.parse(s); } catch (e) { return null; }
  }

  // 提取章节名称
  function extractChapterName() {
    var sel = document.querySelector('.catalog_section .current, [class*="chapter_item"].current, [class*="chapter"][class*="active"], .chapterName_current');
    if (sel) return cleanChapterName(sel.textContent);
    var h2 = document.querySelector('h2');
    if (h2) return cleanChapterName(h2.textContent);
    var cm = location.href.match(/chapterId=(\d+)/);
    if (cm) return '章节_' + cm[1];
    return '';
  }

  function cleanChapterName(txt) {
    var generic = ['章节详情', '学生学习页面', '正文', '课程'];
    var cleaned = (txt || '').replace(/^[\d.\s]+/, '').replace(/\s+/g, ' ').trim();
    if (generic.indexOf(cleaned) > -1 || cleaned.length < 2) return '';
    return cleaned.slice(0, 60);
  }

  // ====== 统一扫描入口 ======
  function scan() {
    var d;
    d = scanDataPage();    if (d) return d;
    d = scanDataPageLegacy(); if (d) return d;
    d = scanCoursePage();  if (d) return d;
    return null;
  }

  function hasAnyFileNodes() {
    return !!(document.querySelector('.dataBody_td[objectId], .dataBody_td[objectid], [onclick*="toOpen"], [data*="objectid"], [objectid], iframe[name="frame_content-zl"]'));
  }

  // ====== UI 构建 ======
  function buildUI() {
    if ($('__cx0')) return;
    var r = document.createElement('div'); r.id = '__cx0';
    r.innerHTML =
      '<div id="__cxP" class="cx-pnl" style="display:none">' +
        '<div id="__cxH" class="cx-hd"><span class="cx-tt">📚 课件助手</span><span id="__cxN"></span><button class="cx-x" id="__cxX">×</button></div>' +
        '<div class="cx-body">' +
          '<div class="cx-bar">' +
            '<button class="cx-b" id="__cxSA">☐ 全选</button>' +
            '<button class="cx-b cx-br" id="__cxSR">🔒 仅限</button>' +
            '<button class="cx-b cx-bl" id="__cxDL" disabled>⬇ 下载 (0)</button>' +
          '</div>' +
          '<div class="cx-lst" id="__cxL"></div>' +
          '<div class="cx-st" id="__cxSt"></div>' +
        '</div>' +
      '</div>' +
      '<button class="cx-flt" id="__cxF">📥</button>';
    document.body.appendChild(r);

    var flt = $('__cxF'), pnl = $('__cxP');

    // 浮动按钮：点击=切换，拖动=移动
    var drag = null;
    flt.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return; e.preventDefault(); e.stopPropagation();
      var rect = flt.getBoundingClientRect();
      drag = { sx: e.clientX, sy: e.clientY, ox: rect.left, oy: rect.top, m: false };
    });
    document.addEventListener('mousemove', function (e) {
      if (!drag) return;
      if (!drag.m && (Math.abs(e.clientX - drag.sx) > 3 || Math.abs(e.clientY - drag.sy) > 3)) drag.m = true;
      if (!drag.m) return;
      flt.style.left = Math.max(0, Math.min(drag.ox + e.clientX - drag.sx, innerWidth - 48)) + 'px';
      flt.style.top = Math.max(0, Math.min(drag.oy + e.clientY - drag.sy, innerHeight - 48)) + 'px';
      flt.style.right = 'auto'; flt.style.bottom = 'auto';
    });
    document.addEventListener('mouseup', function () {
      if (!drag) return;
      if (!drag.m) toggle();
      drag = null;
    });

    $('__cxX').addEventListener('click', function (e) { e.stopPropagation(); hide(); });

    // 面板拖动
    var pd = null;
    $('__cxH').addEventListener('mousedown', function (e) {
      if (e.target.tagName === 'BUTTON') return;
      e.preventDefault(); e.stopPropagation();
      pd = { sx: e.clientX, sy: e.clientY, ox: pnl.getBoundingClientRect().left, oy: pnl.getBoundingClientRect().top };
    });
    document.addEventListener('mousemove', function (e) {
      if (!pd) return;
      pnl.style.left = Math.max(0, Math.min(pd.ox + e.clientX - pd.sx, innerWidth - 410)) + 'px';
      pnl.style.top = Math.max(0, Math.min(pd.oy + e.clientY - pd.sy, innerHeight - 510)) + 'px';
      pnl.style.right = 'auto'; pnl.style.bottom = 'auto';
    });
    document.addEventListener('mouseup', function () { pd = null; });

    // 按钮事件
    $('__cxSA').addEventListener('click', function (e) { e.stopPropagation(); toggleAll(); });
    $('__cxSR').addEventListener('click', function (e) { e.stopPropagation(); selRestricted(); });
    $('__cxDL').addEventListener('click', function (e) { e.stopPropagation(); startDownload(); });

    // 文件列表事件委托
    $('__cxL').addEventListener('click', function (e) {
      if (e.target.tagName === 'INPUT' && e.target.type === 'checkbox') return;
      var row = e.target.closest('[data-i]');
      if (!row) return;
      var i = parseInt(row.dataset.i);
      if (isNaN(i)) return;
      sel[i] = !sel[i];
      var cb = row.querySelector('input[type="checkbox"]');
      if (cb) cb.checked = sel[i];
      updateBtn();
    });
    $('__cxL').addEventListener('change', function (e) {
      if (e.target.type !== 'checkbox') return;
      var row = e.target.closest('[data-i]');
      if (!row) return;
      var i = parseInt(row.dataset.i);
      if (isNaN(i)) return;
      sel[i] = e.target.checked;
      updateBtn();
    });
  }

  function toggle() {
    show = !show;
    var pnl = $('__cxP'), flt = $('__cxF');
    if (!pnl || !flt) return;
    var r = flt.getBoundingClientRect();
    pnl.style.display = show ? 'flex' : 'none';
    flt.style.display = show ? 'none' : 'flex';
    if (show) {
      var l = r.right + 8, t = r.top;
      if (l + 410 > innerWidth - 8) l = r.left - 418;
      if (l < 8) l = 8;
      if (t + 510 > innerHeight - 8) t = innerHeight - 518;
      if (t < 8) t = 8;
      pnl.style.left = l + 'px'; pnl.style.top = t + 'px';
      pnl.style.right = 'auto'; pnl.style.bottom = 'auto';
    }
  }
  function hide() {
    show = false;
    if ($('__cxP')) $('__cxP').style.display = 'none';
    if ($('__cxF')) $('__cxF').style.display = 'flex';
  }

  // ====== 渲染 ======
  function render() {
    var lst = $('__cxL');
    if (!lst) return;
    var icons = { pdf: '📄', pptx: '📊', ppt: '📊', doc: '📝', docx: '📝', xls: '📊', xlsx: '📊', mp4: '🎬', mp3: '🎵', m4a: '🎵', flv: '🎬', png: '🖼', jpg: '🖼', jpeg: '🖼' };
    var h = '';
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      h += '<div class="cx-row ' + (f.dis ? 'cx-lk' : 'cx-ok') + '" data-i="' + i + '">' +
        '<input type="checkbox" class="cx-cb" ' + (sel[i] ? 'checked' : '') + '>' +
        '<span class="cx-ico">' + (icons[f.t] || '📎') + '</span>' +
        '<span class="cx-nm" title="' + esc(f.n) + '">' + esc(f.n) + '</span>' +
        '<span class="cx-tg ' + (f.dis ? 'cx-tl' : 'cx-to') + '">' + (f.dis ? '🔒' : '✅') + '</span>' +
        '</div>';
    }
    lst.innerHTML = h || '<div class="cx-emp">等待文件列表...</div>';
    $('__cxN').textContent = files.length + ' 文件';
    updateBtn();
  }

  function updateBtn() {
    var sc = 0;
    for (var k in sel) if (sel[k]) sc++;
    $('__cxSA').textContent = (sc === files.length && files.length > 0) ? '☑ 全不选' : '☐ 全选';
    $('__cxDL').disabled = sc === 0 || busy;
    $('__cxDL').textContent = '⬇ 下载 (' + sc + ')';
  }

  function toggleAll() {
    var allSel = true;
    for (var i = 0; i < files.length; i++) if (!sel[i]) { allSel = false; break; }
    if (allSel && files.length > 0) sel = {};
    else for (var i = 0; i < files.length; i++) sel[i] = true;
    render();
  }
  function selRestricted() {
    sel = {};
    for (var i = 0; i < files.length; i++) if (files[i].dis) sel[i] = true;
    render();
  }

  // ====== 下载 ======
  function startDownload() {
    if (busy) return;
    var list = [];
    for (var i = 0; i < files.length; i++) if (sel[i]) list.push(files[i]);
    if (!list.length) return;
    list.sort(function (a, b) {
      var av = (a.t || '').toLowerCase() === 'mp4' ? 1 : 0;
      var bv = (b.t || '').toLowerCase() === 'mp4' ? 1 : 0;
      return av - bv;
    });
    busy = true; render();
    $('__cxSt').textContent = '⏳ 共 ' + list.length + ' 文件...'; $('__cxSt').className = 'cx-st';

    chrome.runtime.sendMessage(null, {
      action: 'dl',
      files: list.map(function (f) {
        return { n: f.n, t: f.t, did: f.did, oid: f.oid, dis: f.dis, ext: f.ext || '' };
      }),
      params: { cpi: params.cpi, cid: params.cid, cl: params.cl, enc: params.enc, ref: location.href }
    });
  }

  // ====== 消息处理 ======
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (msg.action === 'getStats') {
      var restricted = 0;
      for (var i = 0; i < files.length; i++) if (files[i].dis) restricted++;
      sendResponse({ filesCount: files.length, restrictedCount: restricted, courseName: courseName || document.title || '当前课程' });
      return;
    }
    if (msg.action === 'cxProg') {
      var d = msg.data;
      if (d.ev === 'prog') {
        $('__cxSt').textContent = '⬇ ' + (d.j + 1) + '/' + d.total + ': ' + (d.f.length > 30 ? d.f.slice(0, 28) + '..' : d.f);
        $('__cxSt').className = 'cx-st';
        $('__cxDL').textContent = '⏳ ' + (d.j + 1) + '/' + d.total;
      } else if (d.ev === 'ok') {
        $('__cxSt').textContent = '✅ ' + d.ok + '/' + d.total + ': ' + (d.f.length > 25 ? d.f.slice(0, 23) + '..' : d.f);
        $('__cxSt').className = 'cx-st cx-ss';
      } else if (d.ev === 'fail') {
        $('__cxSt').textContent = '❌ ' + (d.f.length > 25 ? d.f.slice(0, 23) + '..' : d.f) + ': ' + (d.err || '');
        $('__cxSt').className = 'cx-st cx-se';
      } else if (d.ev === 'done') {
        $('__cxSt').textContent = d.fail ? '⚠️ 完成: ' + d.ok + '成功, ' + d.fail + '失败' : '✅ 全部完成! ' + d.ok + ' 文件';
        $('__cxSt').className = 'cx-st ' + (d.fail ? 'cx-sw' : 'cx-ss');
        busy = false; render();
      }
    }
  });

  // ====== 轮询 ======
  function poll() {
    if (location.href !== lastHref) { lastHref = location.href; files = []; sel = {}; courseName = ''; }
    var d = scan();
    if (d && d.list.length > 0) {
      params = d.p;
      var old = {};
      for (var i = 0; i < files.length; i++) old[files[i].oid] = !!sel[i];
      files = d.list;
      sel = {};
      for (var i = 0; i < files.length; i++) sel[i] = old[files[i].oid] || false;
      render();
    } else if (files.length > 0 && !hasAnyFileNodes()) {
      // SPA 无刷新切换且新内容里确实没有任何文件节点 → 清空旧列表
      files = []; sel = {}; render();
    }
  }

  // ====== 启动 ======
  function boot() {
    if (started) return;
    started = true;
    buildUI();
    poll();
    setInterval(poll, 2000);
    console.log('[CX] v7.2 ready — url:', location.href);
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') boot();
  else document.addEventListener('DOMContentLoaded', boot);
  setTimeout(function () { if (!started) boot(); }, 3000);
})();
