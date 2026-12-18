var stagedFiles = new Map();

function inferMime(filename, responseType) {
  var name = (filename || '').toLowerCase();
  var mimeByExt = {
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    zip: 'application/zip',
    rar: 'application/vnd.rar',
    '7z': 'application/x-7z-compressed',
    mp4: 'video/mp4'
  };
  for (var ext in mimeByExt) {
    if (name.slice(-(('.' + ext).length)) === '.' + ext) return mimeByExt[ext];
  }
  if (responseType && responseType !== 'text/plain') return responseType;
  return 'application/octet-stream';
}

async function prepareDownload(message) {
  await cleanupReady;
  var root = await navigator.storage.getDirectory();
  var tempName = 'cx-' + crypto.randomUUID() + '.part';
  var handle = null;
  var token = crypto.randomUUID();

  try {
    var response = await fetch(message.url, {
      credentials: 'include',
      cache: 'no-store',
      redirect: 'follow'
    });
    if (!response.ok) throw Error('下载响应 HTTP ' + response.status);
    var type = (response.headers.get('content-type') || '').toLowerCase();
    if (type.indexOf('text/html') > -1 || type.indexOf('application/json') > -1) {
      throw Error('直链返回了错误页面');
    }

    handle = await root.getFileHandle(tempName, { create: true });
    var writable = await handle.createWritable();
    if (response.body) {
      var reader = response.body.getReader();
      var lastBeat = Date.now();
      while (true) {
        var part = await reader.read();
        if (part.done) break;
        await writable.write(part.value);
        if (Date.now() - lastBeat > 5000) {
          lastBeat = Date.now();
          chrome.runtime.sendMessage({ target: 'cx-bg', action: 'heartbeat' }).catch(function () {});
        }
      }
      await writable.close();
    } else {
      await writable.write(await response.arrayBuffer());
      await writable.close();
    }

    var file = await handle.getFile();
    if (!file.size) throw Error('下载内容为空');
    var mime = inferMime(message.filename, type);
    var typedBlob = file.slice(0, file.size, mime);
    var blobUrl = URL.createObjectURL(typedBlob);
    stagedFiles.set(token, { root: root, tempName: tempName, blobUrl: blobUrl });
    return { ok: true, token: token, blobUrl: blobUrl, size: file.size };
  } catch (e) {
    try { await root.removeEntry(tempName); } catch (_) {}
    throw e;
  }
}

async function cleanupDownload(token) {
  var item = stagedFiles.get(token);
  if (!item) return { ok: true };
  stagedFiles.delete(token);
  URL.revokeObjectURL(item.blobUrl);
  try { await item.root.removeEntry(item.tempName); } catch (_) {}
  return { ok: true };
}

async function cleanupStaleFiles() {
  var root = await navigator.storage.getDirectory();
  for await (var entry of root.values()) {
    if (entry.kind === 'file' && entry.name.indexOf('cx-') === 0 && entry.name.slice(-5) === '.part') {
      try { await root.removeEntry(entry.name); } catch (_) {}
    }
  }
}

var cleanupReady = cleanupStaleFiles().catch(function () {});

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.target !== 'cx-offscreen') return;
  if (message.action === 'cleanup') {
    cleanupDownload(message.token).then(sendResponse).catch(function () {
      sendResponse({ ok: false });
    });
    return true;
  }
  if (message.action !== 'prepare') return;
  prepareDownload(message).then(function (result) {
    sendResponse(result);
  }).catch(function (error) {
    sendResponse({ ok: false, error: error && error.message ? error.message : String(error) });
  });
  return true;
});
