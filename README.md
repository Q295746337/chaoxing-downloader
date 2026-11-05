# 超星课件下载助手

一款 Chrome/Edge 浏览器扩展，支持在超星（学习通）平台资料区和课程学习页批量下载课件文件，绕过"不允许下载"限制。

## 功能

- 📥 **浮动按钮**：页面右下角蓝色按钮，点击展开课件面板
- ✅ **多选下载**：每个课件前有勾选框，支持全选/反选/仅选受限文件
- 🔓 **绕过限制**：受限文件 / 压缩包通过预览页 + `ananas/status` 解析真实直链
- 📄 **多格式支持**：PDF、DOCX、PPTX 等文档文件
- 🗜 **压缩包支持**：rar / zip 等无法在线预览的文件也能下载
- 📚 **课程页支持**：课程学习页自动识别内嵌课件，提取章节名
- 🖥 **双浏览器兼容**：Chrome 与 Edge 均可使用

> ⚠️ 视频（MP4）下载功能已移除，仅支持文档类文件下载。

## 安装

### Chrome

1. 打开 `chrome://extensions/`
2. 开启右上角「开发者模式」
3. 点击「加载未打包的扩展程序」
4. 选择 `extension/` 文件夹

### Edge

1. 打开 `edge://extensions/`
2. 开启左下角「开发人员模式」
3. 点击「加载解压缩的扩展」
4. 选择 `extension/` 文件夹

## 使用方式

### 资料区下载

1. 进入超星课程 → 点击「资料」
2. 页面右下角会出现 📥 浮动按钮
3. 点击按钮打开课件面板
4. 勾选需要下载的文件
5. 点击「⬇ 下载」按钮

### 课程页下载

1. 进入超星课程具体章节
2. 右下角 📥 按钮点击后会显示该章节内嵌的课件
3. 勾选后下载，文件名自动使用章节名称

### 按钮说明

| 按钮 | 功能 |
|---|---|
| ☐ 全选 | 切换全选/取消全选 |
| 🔒 仅限 | 仅勾选受限（带锁标记）的文件 |
| ⬇ 下载 (N) | 下载已勾选的 N 个文件 |

## 文件结构

```
extension/
├── manifest.json      # 扩展配置
├── background.js      # Service Worker：跨域请求、CDN 解析、下载调度
├── content.js         # Content Script：页面扫描、UI 面板、用户交互
├── styles.css         # 面板样式
├── popup.html         # 工具栏弹窗（概览信息）
├── popup.js           # 弹窗逻辑
└── icons/             # 扩展图标
    ├── icon16.png
    ├── icon48.png
    └── icon128.png
```

## 技术原理

### 文件下载流程

```
用户选择文件 → Content Script 发送到 Background Service Worker
  → 非受限文件：downloadData 直连接口（302 → d0 签名直链）
  → 受限文件 / 课程页文件 / 压缩包：
      1. get-preview-url 获取预览页 → 提取签名 d0 直链（文档类）
      2. 预览页无直链（rar/zip 等无法预览）→ 回退 ananas/status 端点
      3. Service Worker fetch 字节（携带 Referer + 会话 Cookie）
      4. 以 data: URL 交给 chrome.downloads 落盘
```

### CDN 路径格式

文档文件存储在 `s3.cldisk.com` CDN 上：

```
https://s3.cldisk.com/sv-w{N}/doc/{XX}/{XX}/{XX}/{objectId}/
├── thumb/1.png              # 缩略图
├── pdf/{objectId}.pdf       # PDF 渲染版
└── {objectId}.{ext}         # 原始文件
```

> CDN / 签名直链要求携带 `Referer` 头（否则 403），由 `rules.json` 里的 declarativeNetRequest 规则自动注入。

### 页面扫描策略

1. **新版资料页（2026）**：从 `<ul class="dataBody_td">` 的行属性（`dataName` / `objectId` / `type` / `id` / `isdown`）提取
2. **旧版资料页**：`li.dataBody_file[onclick*=toOpen]` / `dt[onclick*=toOpen]` / iframe 兜底
3. **课程学习页**：从内嵌课件 iframe 的 `data` JSON / `objectid` 提取，走 `ananas/status` 解析

## 支持的文件类型

| 格式 | 图标 | 说明 |
|---|---|---|
| PDF | 📄 | 优先取原始文件，回退 PDF 渲染版 |
| DOCX | 📝 | 优先取原始文件，回退 PDF 渲染版 |
| PPTX | 📊 | 优先取原始文件，回退 PDF 渲染版 |
| RAR / ZIP | 🗜 | 压缩包：通过 ananas/status 取原始文件 |

## 兼容性

| 浏览器 | 状态 |
|---|---|
| Chrome | ✅ 完全支持 |
| Edge | ✅ 完全支持 |

## 注意事项

1. 需要在超星课程页面使用，其他页面扩展不会加载文件列表
2. 下载文件默认保存到浏览器下载目录
3. 受限文件（带 🔒 标记）通过 CDN 预览页解析下载，非直接 API 下载
4. 文档类文件优先取原始格式；仅当原始格式不可用时回退到 CDN 转码的 PDF 版本
5. 文件直链需要携带 Referer（否则 403），已由 declarativeNetRequest 规则自动注入
6. rar / zip 等无法在线预览的压缩包，通过 ananas/status 端点获取原始文件

## 版本历史

### v7.1.0（当前）

- 适配超星 2026 新版资料页 DOM（`<ul class="dataBody_td">` 属性式列表，取代旧 `li.dataBody_file[onclick=toOpen]`）
- 提取预览页内嵌的签名直链 `d0.cldisk.com/download/{oid}?at_/ak_/ad_`，优先获取原始文件
- 新增 `ananas/status/{oid}` 现代端点（课程页内嵌课件的原文件/PDF 解析）
- 所有网络请求显式 `credentials:'include'`
- 新增 `declarativeNetRequest` 规则，为 cldisk 直链注入必须的 `Referer`（因 `chrome.downloads.download` 无法自带 Referer）
- 下载统一改为 Service Worker fetch 字节后以 `data:` URL 落盘，规避 CDN 反盗链
- 文件直链统一 `http://` → `https://`（避免浏览器混合内容拦截）
- 压缩包（rar/zip 等无法预览的文件）：预览页无直链时回退 `ananas/status` 端点
- `rules.json` 增加 `chaoxing.com/ananas/status` 的 Referer 注入规则
- 加固文件名解码 / 视频类型过滤 / 章节名覆盖逻辑

### v7.0.0

- 重写页面扫描器，兼容新旧页面结构
- 新增课程学习页内嵌课件识别
- 修复复选框在 Edge 中的显示问题
- 修复面板定位（按钮隐藏后坐标丢失）
- 移除视频下载功能
- 文件列表按 dataId+objectId 去重
- 扩展 URL 匹配覆盖所有超星子域名

## License

MIT
