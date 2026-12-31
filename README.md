# AniKino 官方插件

这里维护 AniKino 的播放源、刮削、在线字幕和主题插件。发布包是以 `.akpkg` 为扩展名的 ZIP 文件。脚本插件由 AniKino 的 goja 宿主运行，主题插件由宿主加载 CSS。

## 安装和配置

在 AniKino 打开 **设置 → 插件与商店**，从商店安装，或从 [插件发布页](https://github.com/wushuo894/ani-kino-plugins/releases) 下载对应的 `.akpkg`，点击「导入本地插件」。每个包的 `plugin.json` 中，`version` 是插件版本，`minVersion` 是最低 AniKino 版本。刮削插件也可以在 AniKinoServer 的「设置 → 刮削与插件」安装。

- **播放源**：启用插件后，在「播放源管理 → 添加播放源」选择对应类型并测试连接。地址、账号等按播放源分别填写。
- **刮削**：在已安装插件的「插件参数配置」中填写需要的凭据，再在「刮削与媒体」中启用。单个媒体库的刮削源及优先级在播放源管理中配置。
- **字幕**：在「插件参数配置」中填写对应服务的 Key 或 Token，启用后在播放页的在线字幕搜索中使用。
- **主题**：安装并启用后应用主题，配色跟随应用的浅色或深色外观。

## 插件目录

### 播放源

| 插件 | 配置 | 功能 |
| --- | --- | --- |
| [飞牛影视](./ani-kino-plugin-fnos) | 飞牛影视第三方兼容服务地址（默认端口 `8005`）、用户名、密码。旧版原生接口路径前缀默认为 `v` | 优先使用兼容接口，登录路由不存在时回退旧版原生接口。提供书架、搜索、分集、播放、下载和续播进度同步。 |
| [极空间](./ani-kino-plugin-zspace) | 在极影视设置中找到媒体库服务地址，填写该服务的账号和密码 | 提供分页和筛选、合集、随机选片、原画播放、下载、收藏以及观看进度同步。 |
| [IPTV](./ani-kino-plugin-iptv) | M3U、M3U8 或 TXT 订阅地址。线路明确要求时填写 Referer | 由宿主建立频道索引，按组展示频道并合并同名线路。 |
| [夸克网盘直连](./ani-kino-plugin-quark) | API 地址默认 `https://drive-pc.quark.cn`，填写自己的网盘 Cookie。根目录 FID 默认为 `0` | 提供目录浏览、搜索、分集分页、同目录外挂字幕匹配和原画下载。Cookie 过期后需要更新。 |

### 刮削

| 插件 | 配置 | 适用内容 |
| --- | --- | --- |
| [AniList](./ani-kino-plugin-anilist) | 无需 Key，可选标题语言和 GraphQL 地址 | 动漫及剧场版，支持横幅、角色和声优。 |
| [Bangumi](./ani-kino-plugin-bangumi) | Access Token 可选，可设主标题优先使用原名 | 优先匹配完整中文名或原名，同名时优先匹配年份。支持角色和分集资料。 |
| [Fanart.tv](./ani-kino-plugin-fanart) | 需要项目 API Key。个人 Client Key 和用于片名搜索的 TMDB 凭据可选 | 海报、背景图、ClearLogo。可直接使用 TMDB 或 TVDB ID。 |
| [MyAnimeList](./ani-kino-plugin-mal) | 通过 Jikan 公共 API 使用，无需 Key，可选标题语言 | 动漫评分、标题、声优和分集资料。 |
| [TheTVDB](./ani-kino-plugin-tvdb) | 需要 v4 API Key。按账号要求填写 PIN，可选翻译语言 | 剧集和电影的分季分集、译文与图片。 |
| [TVmaze](./ani-kino-plugin-tvmaze) | 无需 Key，可选 API 地址 | 电视剧及节目的分集简介和单集剧照。 |

### 在线字幕

| 插件 | 配置 | 搜索与下载 |
| --- | --- | --- |
| [Assrt 伪射手](./ani-kino-plugin-sub-assrt) | 个人 API Token | 按片名检索，选中后优先使用字幕文件直链，否则使用整包链接。 |
| [Jimaku](./ani-kino-plugin-sub-jimaku) | 账号 API Key | 先查日漫条目，再查指定集的日语字幕文件，搜索结果携带下载链接。 |
| [OpenSubtitles](./ani-kino-plugin-sub-opensubtitles) | REST API Key，语言默认 `zh-cn,zh-tw,en,ja` | 支持按片名或 TMDB ID 检索。剧集使用整部剧的 ID 和季集号，电影忽略季集号。 |
| [SubDL](./ani-kino-plugin-sub-subdl) | API Key，语言默认 `ZH,EN` | 支持片名、TMDB ID、季集和影片类型，宿主从 ZIP 中匹配字幕文件。 |

### 主题

| 插件 | 外观 |
| --- | --- |
| [黑金影院](./ani-kino-plugin-theme-cinema-gold) | 浅色暖金、深色黑金，定制背景、导航、卡片和主按钮。 |
| [樱吹雪](./ani-kino-plugin-theme-sakura) | 浅色樱粉、深色夜樱，配有花瓣纹理和柔和渐变。 |

## 开发约定

每个插件在独立的 `ani-kino-plugin-*` 目录中维护。清单的 `supportsServer` 声明是否支持 AniKinoServer，`minServerVersion` 声明最低服务器版本。现有刮削插件支持 AniKinoServer 0.1.0 起的版本。`plugin.json` 声明插件类型、入口、最低宿主版本和配置字段。脚本通过 `module.exports` 提供同步钩子，主题通过 `style` 指向 CSS。带有网络请求的脚本需声明 `permissions: ["http"]`。可提供 `icon.svg` 或 `icon.png`。

| 类型 | 入口约定 |
| --- | --- |
| `source` | 提供 `testConnection(src)` 和 `getPlayDetail(src, itemID)`。按实现声明能力，例如 `shelf` 对应 `listHomeShelves`，`shelfPaging` 对应 `listShelfItemsPage`，`shelfKeyword` 和 `shelfFilters` 对应 `queryShelfPage`，`resolve` 对应 `resolveStream`。 |
| `scraper` | `search(req)` 返回带 `externalId`、`title` 和 `mediaType` 的候选。宿主将选中的 `externalId` 连同语言和分集提示传给 `getDetail(req)`。 |
| `subtitle` | `search(req)` 接收片名、季集和可用的 TMDB ID。结果可返回 `downloadUrl`，或由 `resolveDownload(req)` 根据候选 ID 返回 `{ url, headers? }`。 |
| `theme` | 把样式限定在 `:root[data-plugin-theme="插件 ID"]` 下，使用 `data-appearance="dark"` 覆盖深色配色。 |

播放源只声明实际实现的能力。例如 `boundedSearch` 的 `searchItems(src, keyword, limit)` 要遵守候选上限。推荐使用 `similarItems` 和 `workCollection` 分别提供 `listSimilarItems` 和 `listWorkCollection`。只有能确认合集归属时才返回成员。分页返回 `{ items, start, total, nextStart }`，末页的 `nextStart` 为 `0`。客户端过滤的一页可能没有匹配项，此时有后续原始页仍需返回有效的 `nextStart`。

宿主提供 `anikino.http.request(opts)`、`anikino.http.failStatus(code, message)`、`anikino.kv`、`anikino.imageProxyUrl(sourceId, rawUrl)`、`anikino.crypto` 和 `anikino.log`。HTTP 请求使用宿主的代理设置。插件通过 `req.config` 读取刮削或字幕配置，通过 `src` 读取播放源配置。日志中避免输出账号密码、Cookie、Token、API Key 或含凭据的 URL。

## 本地测试与打包

运行 `pnpm test` 可离线测试飞牛兼容接口的时长转换、Bangumi 候选排序和 OpenSubtitles 的检索参数。测试使用模拟响应，无需账号或 API Key。

需要 Node.js 和系统的 `zip` 命令。可用 `node scripts/pack.mjs` 或：

```bash
pnpm build
```

生成的 `.akpkg` 位于 `dist/`。打包会重新生成该目录，并排除插件根目录下的 `.kv.json` 和 `.config.json`。导入测试后，可推送 `v<version>` 标签发布同版本的插件包，也可以手动运行 **Release Plugins** 工作流按各插件清单版本分组发布。确认发布附件可下载后，再更新商店索引。 [ani-kino-plugins-sources](https://github.com/wushuo894/ani-kino-plugins-sources)
