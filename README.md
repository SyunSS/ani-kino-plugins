# ani-kino-plugins

AniKino 官方插件源码与打包发布仓库。所有插件均打包为标准 ZIP 容器的 **`.akpkg`** 扩展包，运行在 AniKino 内置纯 Go JavaScript 沙箱（`goja`）中。

## 已收录插件

| 插件 ID | 名称 | 类型 | 说明 |
| :--- | :--- | :--- | :--- |
| `ani-kino-plugin-fnos` | 飞牛影视 (fnOS) | `source` | 接入飞牛私有云影视库，支持书架、搜索、详情、原画直链播放、离线下载与进度同步 |
| `ani-kino-plugin-zspace` | 极空间 (极影视) | `source` | 接入极空间「极影视」媒体库服务（Emby 兼容协议），免重复刮削，支持原画直连、收藏与进度同步 |
| `ani-kino-plugin-iptv` | IPTV 直播源 | `source` | 订阅 M3U / M3U8 与 TXT 电视直播源，自动分组书架、合并多线路并硬解播放 |
| `ani-kino-plugin-quark` | 夸克网盘直连 | `source` | 免部署挂载夸克网盘影视目录，支持原画直链、剧集分集、外挂字幕与离线下载 |
| `ani-kino-plugin-theme-cinema-gold` | 黑金影院主题 | `theme` | 黑曜石与香槟金私人影院主题（纯 CSS 变量，深浅色自适应） |
| `ani-kino-plugin-theme-sakura` | 樱吹雪主题 | `theme` | 二次元柔和樱粉主题（纯 CSS 变量，深浅色自适应） |

## 本地打包

```bash
node scripts/pack.mjs
```

生成的 `.akpkg` 文件位于 `dist/` 目录，可直接在 AniKino「设置 → 插件与商店 → 导入 .akpkg」中导入测试。

## 插件开发规范

1. 每个插件根目录必须包含 `plugin.json` 和入口脚本（默认 `index.js`），可选附带 `icon.svg` / `icon.png`。
2. `type: "source"` 插件需通过 `module.exports` 导出 `testConnection`、`getPlayDetail` 等钩子。媒体库使用 `listHomeShelves` 和 `listShelfItemsPage` 提供预览和分页，并按需在 `capabilities` 中声明 `shelf` / `shelfPaging` / `search` / `history` / `progress` / `favorite` / `download` / `count` / `resolve` / `imageHeaders`。
   详情推荐可声明 `similarItems` 并实现 `listSimilarItems`。确认合集成员后，可通过 `workCollection` 提供 `listWorkCollection`。接受候选数限制的搜索应声明 `boundedSearch`。
3. 宿主注入对象 `anikino` 提供：
   - `anikino.http.request(opts)`（需声明 `permissions: ["http"]`）
   - `anikino.crypto`（`md5` / `sha256` / `hmacSha256` / `base64Encode` / `base64Decode` / `rsaEncryptPKCS1` / `aesCbcEncrypt` / `aesCbcDecrypt` / `uuid`）
   - `anikino.kv`（`get` / `set` / `delete`）
   - `anikino.imageProxyUrl(sourceId, rawUrl)`
   - `anikino.log`（`info` / `warn` / `error`）
