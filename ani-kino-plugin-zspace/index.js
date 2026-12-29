/**
 * AniKino 官方插件：极空间 (极影视 ZSpace)
 *
 * 设计说明：
 * 1. 对接极空间「极影视 → 设置 → 媒体库服务」原生提供的 Emby 兼容协议，实现免重复刮削。
 * 2. 针对极影视兼容层做了以下适配：
 *    - 登录时自动兼容无 `/emby` 前缀与带 `/emby` 前缀两种路由；
 *    - 播放与下载统一使用 `/Videos/{id}/stream?static=true` 原画直链，避免触发极空间服务端转码；
 *    - 持久化设备标识（DeviceId）、Token 与 UserId 至插件隔离 KV，Token 失效（401）时自动重登；
 *    - 海报/背景图走本机图片代理并自动附加 `X-Emby-Token`，User-Agent 由宿主强制锁定。
 */

const CLIENT_NAME = 'AniKino'
const DEVICE_NAME = 'AniKino Desktop'
const CLIENT_VERSION = '1.0.1'

/**
 * 规范化极影视媒体库服务地址，去除末尾多余斜杠。
 * @param {object} src 播放源配置
 * @returns {string}
 */
function normalizeBaseURL(src) {
  const raw = String((src && src.url) || '').trim().replace(/\/+$/, '')
  if (!raw) throw new Error('请填写极影视媒体库服务地址')
  return raw
}

/**
 * 生成当前极空间源（地址 + 账号维度）的本地 KV 缓存键。
 * @param {object} src 播放源配置
 * @param {string} suffix 键后缀（dev | token | uid）
 * @returns {string}
 */
function cacheKey(src, suffix) {
  const base = normalizeBaseURL(src)
  const user = String((src && src.username) || '').trim()
  return 'zspace:' + suffix + ':' + anikino.crypto.md5(base + '|' + user)
}

/**
 * 获取或生成稳定的客户端 DeviceId，避免每次请求在极影视端产生大量新设备会话。
 * @param {object} src 播放源配置
 * @returns {string}
 */
function getDeviceId(src) {
  const k = cacheKey(src, 'dev')
  let id = anikino.kv.get(k)
  if (!id) {
    id = 'anikino-zspace-' + anikino.crypto.uuid()
    anikino.kv.set(k, id)
  }
  return id
}

/**
 * 拼装 Emby 协议要求的 X-Emby-Authorization 鉴权头。
 * @param {object} src 播放源配置
 * @param {string} token 访问令牌
 * @returns {string}
 */
function buildAuthHeader(src, token) {
  let h =
    'MediaBrowser Client="' + CLIENT_NAME + '", ' +
    'Device="' + DEVICE_NAME + '", ' +
    'DeviceId="' + getDeviceId(src) + '", ' +
    'Version="' + CLIENT_VERSION + '"'
  if (token) {
    h += ', Token="' + token + '"'
  }
  return h
}

/**
 * 构造极影视通用请求头（注意：User-Agent 由宿主强制锁定，插件不覆写 UA）。
 * @param {object} src 播放源配置
 * @param {string} token 访问令牌
 * @returns {Record<string, string>}
 */
function buildHeaders(src, token) {
  const headers = {
    Accept: 'application/json',
    'X-Emby-Authorization': buildAuthHeader(src, token),
  }
  if (token) {
    headers['X-Emby-Token'] = token
  }
  return headers
}

/**
 * 安全解析 JSON 响应体，解析失败返回空对象。
 * @param {string} body 响应文本
 * @returns {object}
 */
function parseJSONSafe(body) {
  if (!body) return {}
  try {
    return JSON.parse(body)
  } catch (_) {
    return {}
  }
}

/**
 * 发起单次 HTTP 请求（通过宿主 anikino.http.request 复用代理与 TLS 配置）。
 * @param {object} src 播放源配置
 * @param {string} method HTTP 方法
 * @param {string} path 相对路径或完整 URL
 * @param {object} [opts] 可选参数：token / headers / json / timeoutMs
 * @returns {{status: number, headers: object, data: object, rawBody: string}}
 */
function doRequest(src, method, path, opts) {
  opts = opts || {}
  const base = normalizeBaseURL(src)
  const fullURL = path.indexOf('http://') === 0 || path.indexOf('https://') === 0 ? path : base + path
  const headers = Object.assign({}, buildHeaders(src, opts.token || ''), opts.headers || {})
  let bodyStr = ''
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json'
    bodyStr = JSON.stringify(opts.json)
  }
  const resp = anikino.http.request({
    method: method,
    url: fullURL,
    headers: headers,
    body: bodyStr,
    timeoutMs: opts.timeoutMs || 15000,
    skipTlsVerify: Boolean(src && src.skipTlsVerify),
    proxyUrl: String((src && src.proxyUrl) || ''),
  })
  return {
    status: resp.status,
    headers: resp.headers || {},
    data: parseJSONSafe(resp.body),
    rawBody: resp.body,
  }
}

/**
 * 使用极影视媒体库账号密码登录，获取并缓存 AccessToken 与 UserId。
 * @param {object} src 播放源配置
 * @returns {{token: string, userId: string}}
 */
function login(src) {
  const username = String((src && src.username) || '').trim()
  const password = String((src && src.password) || '')
  if (!username) {
    throw new Error('请填写极影视媒体库账号')
  }

  // 优先请求标准路径，若返回 404 则回退带 /emby 前缀的路径
  let res = doRequest(src, 'POST', '/Users/AuthenticateByName', {
    json: { Username: username, Pw: password },
  })
  if (res.status === 404) {
    res = doRequest(src, 'POST', '/emby/Users/AuthenticateByName', {
      json: { Username: username, Pw: password },
    })
  }
  if (res.status >= 400) {
    anikino.http.failStatus(res.status, '极影视登录失败（HTTP ' + res.status + '），请确认已开启媒体库服务且账号密码正确')
  }
  const token = String((res.data && res.data.AccessToken) || '')
  const userId = String((res.data && res.data.User && res.data.User.Id) || '')
  if (!token || !userId) {
    throw new Error('极影视登录响应缺少 AccessToken 或 UserId')
  }
  anikino.kv.set(cacheKey(src, 'token'), token)
  anikino.kv.set(cacheKey(src, 'uid'), userId)
  return { token: token, userId: userId }
}

/**
 * 获取当前有效会话（Token + UserId）；缺失或强制刷新时重新登录。
 * @param {object} src 播放源配置
 * @param {boolean} forceRefresh 是否强制刷新会话
 * @returns {{token: string, userId: string}}
 */
function ensureSession(src, forceRefresh) {
  if (!forceRefresh) {
    const token = (src && (src.token || src.apiKey)) || anikino.kv.get(cacheKey(src, 'token'))
    const userId = (src && src.userId) || anikino.kv.get(cacheKey(src, 'uid'))
    if (token && userId) {
      return { token: token, userId: userId }
    }
  }
  return login(src)
}

/**
 * 发起带鉴权的极影视 API 请求，自动替换路径中的 {userId} 占位符并在 401 时重登重试一次。
 * @param {object} src 播放源配置
 * @param {string} method HTTP 方法
 * @param {string} path 含可选 {userId} 占位符的接口路径
 * @param {object} [opts] 请求参数
 * @returns {object}
 */
function authedRequest(src, method, path, opts) {
  let sess = ensureSession(src, false)
  const resolvedPath = path.replace(/\{userId\}/g, encodeURIComponent(sess.userId))
  let res = doRequest(src, method, resolvedPath, Object.assign({}, opts, { token: sess.token }))
  if (res.status === 401) {
    sess = ensureSession(src, true)
    const retryPath = path.replace(/\{userId\}/g, encodeURIComponent(sess.userId))
    res = doRequest(src, method, retryPath, Object.assign({}, opts, { token: sess.token }))
  }
  if (res.status >= 400) {
    anikino.http.failStatus(res.status, '极影视接口请求失败：HTTP ' + res.status)
  }
  return res.data
}

/**
 * 构造极影视图片地址并转换为本机图片代理 URL（自动附带鉴权头与本地缓存）。
 * @param {object} src 播放源配置
 * @param {string} itemId 条目或人物 ID
 * @param {string} imgType 图片类型（Primary | Backdrop/0）
 * @param {string} tag 图片缓存指纹 tag
 * @param {number} maxWidth 目标最大宽度
 * @returns {string}
 */
function buildImageURL(src, itemId, imgType, tag, maxWidth) {
  if (!itemId) return ''
  const base = normalizeBaseURL(src)
  const w = maxWidth || 600
  let raw = base + '/Items/' + encodeURIComponent(itemId) + '/Images/' + imgType + '?maxWidth=' + w + '&quality=90'
  if (tag) {
    raw += '&tag=' + encodeURIComponent(tag)
  }
  if (src && src.id) {
    return anikino.imageProxyUrl(src.id, raw)
  }
  return raw
}

/**
 * 将 Emby 协议的 100 纳秒刻度（Ticks）换算为秒。
 * @param {number} ticks
 * @returns {number}
 */
function ticksToSec(ticks) {
  const n = Number(ticks || 0)
  return n > 0 ? n / 10000000 : 0
}

/**
 * 将秒数换算为 Emby 协议的 100 纳秒刻度（Ticks）。
 * @param {number} sec
 * @returns {number}
 */
function secToTicks(sec) {
  const n = Number(sec || 0)
  return n > 0 ? Math.floor(n * 10000000) : 0
}

/**
 * 将 Emby 条目类型映射为 AniKino 标准媒体类型（movie | series）。
 * @param {string} rawType
 * @returns {'movie'|'series'}
 */
function mapMediaType(rawType) {
  return String(rawType || '').toLowerCase() === 'movie' ? 'movie' : 'series'
}

/**
 * 将极影视返回的原始条目映射为 AniKino 标准 MediaItem 结构（含演职员与收藏/已看状态）。
 * @param {object} src 播放源配置
 * @param {object} raw 极影视条目对象
 * @param {string} libraryId 所属媒体库 ID
 * @returns {object}
 */
function mapMediaItem(src, raw, libraryId) {
  raw = raw || {}
  const id = String(raw.Id || '')
  const tags = raw.ImageTags || {}
  const backdropTags = Array.isArray(raw.BackdropImageTags) ? raw.BackdropImageTags : []
  const poster = tags.Primary ? buildImageURL(src, id, 'Primary', tags.Primary, 600) : ''
  const backdrop = backdropTags.length > 0 ? buildImageURL(src, id, 'Backdrop/0', backdropTags[0], 1440) : ''
  const userData = raw.UserData || {}
  // 极影视兼容 Emby 的 ProviderIds，统一键名大小写后读取作品 ID。
  const providerIds = {}
  Object.keys(raw.ProviderIds || {}).forEach(function (key) {
    providerIds[key.toLowerCase()] = raw.ProviderIds[key]
  })
  const actors = []
  if (Array.isArray(raw.People)) {
    for (let i = 0; i < raw.People.length && actors.length < 12; i++) {
      const p = raw.People[i]
      actors.push({
        name: String(p.Name || ''),
        role: String(p.Role || ''),
        type: String(p.Type || 'Actor'),
        thumb: p.PrimaryImageTag && p.Id ? buildImageURL(src, p.Id, 'Primary', p.PrimaryImageTag, 240) : '',
      })
    }
  }
  return {
    id: id,
    sourceId: src.id || '',
    sourceType: src.type || 'zspace',
    libraryId: String(libraryId || raw.ParentId || ''),
    mediaType: mapMediaType(raw.Type),
    title: String(raw.Name || '未命名作品'),
    originalTitle: String(raw.OriginalTitle || ''),
    plot: String(raw.Overview || ''),
    rating: Number(raw.CommunityRating || 0) || 0,
    year: Number(raw.ProductionYear || 0) || 0,
    tmdbId: Number(providerIds.tmdb) || 0,
    bangumiId: Number(providerIds.bangumi || providerIds.bgm || providerIds.bgmtv || providerIds.bangumitv) || 0,
    premiered: String(raw.PremiereDate || '').slice(0, 10),
    runtime: Math.round(ticksToSec(raw.RunTimeTicks) / 60),
    genres: Array.isArray(raw.Genres) ? raw.Genres.map(String) : [],
    actors: actors,
    posterUrl: poster,
    backdropUrl: backdrop,
    backdropUrls: backdrop ? [backdrop] : [],
    favorite: Boolean(userData.IsFavorite),
    played: Boolean(userData.Played),
    totalEpisodes: Number(raw.ChildCount || 0) || 0,
    episodeCount: Number(raw.ChildCount || 0) || 0,
  }
}

/**
 * 根据视频流宽高推导清晰度标签（8K / 4K / 2K / 1080P / 720P / SD）。
 * @param {number} w 视频宽度
 * @param {number} h 视频高度
 * @returns {string}
 */
function detectResolution(w, h) {
  if (w >= 7000 || h >= 4000) return '8K'
  if (w >= 3200 || h >= 1800) return '4K'
  if (w >= 2400 || h >= 1300) return '2K'
  if (w >= 1800 || h >= 1000) return '1080P'
  if (w >= 1200 || h >= 700) return '720P'
  return w > 0 ? 'SD' : ''
}

/**
 * 将极影视分集或电影正片映射为 AniKino 标准 EpisodeItem 结构（含画质规格与外挂字幕提取）。
 * @param {object} src 播放源配置
 * @param {string} itemId 所属作品 ID
 * @param {object} raw 极影视条目对象
 * @returns {object}
 */
function mapEpisode(src, itemId, raw) {
  raw = raw || {}
  const epId = String(raw.Id || '')
  const userData = raw.UserData || {}
  const tags = raw.ImageTags || {}
  const ms = Array.isArray(raw.MediaSources) && raw.MediaSources.length > 0 ? raw.MediaSources[0] : null
  let videoWidth = 0
  let videoHeight = 0
  let videoCodec = ''
  let videoRange = ''
  const subs = []
  if (ms && Array.isArray(ms.MediaStreams)) {
    for (let i = 0; i < ms.MediaStreams.length; i++) {
      const st = ms.MediaStreams[i]
      if (st.Type === 'Video' && !videoWidth) {
        videoWidth = Number(st.Width || 0) || 0
        videoHeight = Number(st.Height || 0) || 0
        videoCodec = String(st.Codec || '').toUpperCase()
        videoRange = String(st.VideoRange || '')
      } else if (st.Type === 'Subtitle' && st.IsExternal) {
        // 提取外挂字幕下载直链，供播放器挂载与离线下载联动保存
        const fmt = String(st.Codec || 'srt').toLowerCase()
        const base = normalizeBaseURL(src)
        const sess = ensureSession(src, false)
        const subURL =
          base +
          '/Videos/' + encodeURIComponent(epId) +
          '/' + encodeURIComponent(ms.Id || epId) +
          '/Subtitles/' + String(st.Index) +
          '/Stream.' + encodeURIComponent(fmt) +
          '?api_key=' + encodeURIComponent(sess.token)
        subs.push({
          title: String(st.DisplayTitle || st.Title || st.Language || ('字幕 ' + (subs.length + 1))),
          language: String(st.Language || ''),
          format: fmt,
          url: subURL,
        })
      }
    }
  }
  const filePath = String((ms && ms.Path) || raw.Path || '')
  const segs = filePath.split(/[/\\]/)
  const fileName = segs.length > 0 ? segs[segs.length - 1] : ''

  return {
    id: epId,
    itemId: itemId,
    season: Number(raw.ParentIndexNumber != null ? raw.ParentIndexNumber : 1) || 1,
    seasonTitle: String(raw.SeasonName || ('第 ' + (raw.ParentIndexNumber || 1) + ' 季')),
    episode: Number(raw.IndexNumber != null ? raw.IndexNumber : 1) || 1,
    episodeTitle: String(raw.Name || ('第 ' + (raw.IndexNumber || 1) + ' 集')),
    overview: String(raw.Overview || ''),
    aired: String(raw.PremiereDate || '').slice(0, 10),
    filePath: filePath,
    fileName: fileName,
    fileSize: Number((ms && ms.Size) || 0) || 0,
    thumbUrl: tags.Primary ? buildImageURL(src, epId, 'Primary', tags.Primary, 640) : '',
    streamUrl: '', // 起播与下载时由 resolveStream 动态构造原画直链
    videoResolution: detectResolution(videoWidth, videoHeight),
    videoWidth: videoWidth,
    videoHeight: videoHeight,
    videoCodec: videoCodec,
    videoRange: videoRange,
    bitrate: Number((ms && ms.Bitrate) || 0) || 0,
    subtitles: subs,
    played: Boolean(userData.Played),
    positionSec: ticksToSec(userData.PlaybackPositionTicks),
    durationSec: ticksToSec(raw.RunTimeTicks),
  }
}

// ==================== 导出标准 AniKino 媒体源插件钩子 ====================

/**
 * 校验极影视媒体库服务连通性并完成登录，返回附带 Token 与 UserId 的配置。
 */
function testConnection(src) {
  const sess = login(src)
  return Object.assign({}, src, {
    token: sess.token,
    userId: sess.userId,
    online: true,
  })
}

/**
 * 判断播放源是否已具备地址与有效登录令牌。
 */
function isOnline(src) {
  return Boolean(src && src.url && (src.token || anikino.kv.get(cacheKey(src, 'token'))))
}

/**
 * 查询极影视中电影与剧集的总条目数。
 */
function countItems(src) {
  const data = authedRequest(
    src,
    'GET',
    '/Users/{userId}/Items?Recursive=true&IncludeItemTypes=Movie,Series&Limit=1&EnableTotalRecordCount=true',
  )
  return Number((data && data.TotalRecordCount) || 0) || 0
}

/**
 * 拉取首页分类书架（按极影视媒体库视图分组，每库取最新 24 部作品）。
 */
function listHomeShelves(src) {
  const viewsData = authedRequest(src, 'GET', '/Users/{userId}/Views')
  const views = (viewsData && viewsData.Items) || []
  const shelves = []
  for (let i = 0; i < views.length; i++) {
    const v = views[i]
    const vId = String(v.Id || '')
    if (!vId) continue
    const itemsData = authedRequest(
      src,
      'GET',
      '/Users/{userId}/Items?ParentId=' + encodeURIComponent(vId) +
        '&Recursive=true&IncludeItemTypes=Movie,Series&SortBy=DateCreated,SortName&SortOrder=Descending&Limit=24&Fields=Overview,Genres,ProductionYear,ProviderIds',
    )
    const rawItems = (itemsData && itemsData.Items) || []
    shelves.push({
      id: vId,
      sourceId: src.id || '',
      title: String(v.Name || '极影视媒体库'),
      kind: 'library',
      totalCount: Number(itemsData && itemsData.TotalRecordCount) || 0,
      items: rawItems.map(function (it) {
        return mapMediaItem(src, it, vId)
      }),
    })
  }
  return shelves
}

/**
 * 统一构造极影视的媒体库列表请求。普通分页和随机选片使用相同的媒体类型和字段。
 */
function requestShelfItems(src, shelfID, start, limit, order, ascending) {
  return authedRequest(
    src,
    'GET',
    '/Users/{userId}/Items?ParentId=' + encodeURIComponent(shelfID) +
      '&Recursive=true&IncludeItemTypes=Movie,Series&SortBy=' + order + '&SortOrder=' +
      (ascending ? 'Ascending' : 'Descending') + '&StartIndex=' + start + '&Limit=' + limit +
      '&Fields=Overview,Genres,ProductionYear,ProviderIds',
  )
}

/**
 * 按服务端的加入日期顺序读取 50 条作品。支持从任意标准分页位置读取。
 */
function listShelfItemsPage(src, shelfID, ascending, start) {
  const limit = 50
  const data = requestShelfItems(src, shelfID, start, limit, 'DateCreated,SortName', ascending)
  const raw = (data && data.Items) || []
  const total = Number(data && data.TotalRecordCount) || 0
  const end = start + raw.length
  const hasNext = raw.length > 0 && (total > 0 ? end < total : raw.length === limit)
  return {
    items: raw.map(function (it) { return mapMediaItem(src, it, shelfID) }),
    total: total,
    start: start,
    nextStart: hasNext ? end : 0,
  }
}

/**
 * 先由极影视筛选，再读取一页结果，保持同一条件下的稳定顺序。
 */
function queryShelfPage(src, shelfID, ascending, start, filter) {
  const size = 50
  const flags = []
  if (filter.played === 'watched') flags.push('IsPlayed')
  if (filter.played === 'unwatched') flags.push('IsUnplayed')
  if (filter.favorite) flags.push('IsFavorite')
  if (filter.resumable) flags.push('IsResumable')
  const parent = shelfID ? 'ParentId=' + encodeURIComponent(shelfID) + '&' : ''
  let path = '/Users/{userId}/Items?' + parent +
    'Recursive=true&IncludeItemTypes=Movie,Series&SortBy=DateCreated,SortName&SortOrder=' +
    (ascending ? 'Ascending' : 'Descending') + '&StartIndex=' + start + '&Limit=' + size +
    '&Fields=Overview,Genres,ProductionYear,ProviderIds'
  if (filter.keyword) path += '&SearchTerm=' + encodeURIComponent(filter.keyword)
  if (filter.genre) path += '&Genres=' + encodeURIComponent(filter.genre)
  if (filter.year) path += '&Years=' + encodeURIComponent(filter.year)
  if (filter.minRating) path += '&MinCommunityRating=' + encodeURIComponent(filter.minRating)
  if (flags.length) path += '&Filters=' + encodeURIComponent(flags.join(','))
  const response = authedRequest(src, 'GET', path)
  const raw = (response && response.Items) || []
  const total = Number(response && response.TotalRecordCount) || 0
  const end = start + raw.length
  const hasNext = raw.length && (total > 0 ? end < total : raw.length === size)
  return {
    items: raw.map(function (item) { return mapMediaItem(src, item, shelfID) }),
    total: total,
    start: start,
    nextStart: hasNext ? end : 0,
  }
}

/**
 * 按服务端 ProviderIds 查找作品，宿主仍会核对返回记录的真实 ID。
 */
function findWorksByID(src, work, limit) {
  const ids = []
  if (work.tmdbId) ids.push('tmdb.' + work.tmdbId)
  if (work.bangumiId) ids.push('bangumi.' + work.bangumiId, 'bgm.' + work.bangumiId)
  if (!ids.length) return []
  const type = work.mediaType === 'movie' ? 'Movie' : 'Series'
  const response = authedRequest(src, 'GET', '/Users/{userId}/Items?Recursive=true&IncludeItemTypes=' + type +
    '&AnyProviderIdEquals=' + encodeURIComponent(ids.join(',')) + '&Limit=' + limit +
    '&Fields=ProviderIds,ProductionYear,OriginalTitle,RecursiveItemCount')
  return ((response && response.Items) || []).slice(0, limit).map(function (item) {
    return mapMediaItem(src, item, '')
  })
}

/**
 * 通过极影视的 Emby 兼容接口取一小批随机作品。
 */
function listRandomShelfItems(src, shelfID, limit) {
  const data = requestShelfItems(src, shelfID, 0, limit, 'Random', true)
  const raw = (data && data.Items) || []
  return raw.slice(0, limit).map(function (it) {
    return mapMediaItem(src, it, shelfID)
  })
}

/**
 * 按关键字在极影视全库检索电影与剧集。
 */
function searchItems(src, keyword, limit) {
  const data = authedRequest(
    src,
    'GET',
    '/Users/{userId}/Items?Recursive=true&IncludeItemTypes=Movie,Series&SearchTerm=' +
      encodeURIComponent(keyword || '') +
      '&Limit=' + (limit || 40) + '&Fields=Overview,Genres,ProductionYear,ProviderIds',
  )
  return ((data && data.Items) || []).map(function (it) {
    return mapMediaItem(src, it, '')
  })
}

/** 读取极影视针对当前作品返回的少量相似推荐。 */
function listSimilarItems(src, itemID, limit) {
  const data = authedRequest(src, 'GET', '/Items/' + encodeURIComponent(itemID) +
    '/Similar?UserId={userId}&Limit=' + limit + '&Fields=ProviderIds,ProductionYear')
  return ((data && data.Items) || []).slice(0, limit).map(function (item) {
    return mapMediaItem(src, item, '')
  })
}

/** 优先读取服务端声明的合集。旧版按片名找少量候选，再核对合集成员 ID。 */
function listWorkCollection(src, item, limit) {
  let boxes = []
  let verify = false
  try {
    const data = authedRequest(src, 'GET', '/Items/' + encodeURIComponent(item.id) +
      '/Collections?UserId={userId}&Limit=3')
    boxes = ((data && data.Items) || []).slice(0, 3)
  } catch (error) {
    if (!/HTTP (400|404|405|501)\b/.test(String(error.message || error))) throw error
    verify = true
    if (!item.title) return { name: '', items: [] }
    const data = authedRequest(src, 'GET', '/Users/{userId}/Items?Recursive=true&IncludeItemTypes=BoxSet&Limit=6&SearchTerm=' +
      encodeURIComponent(item.title))
    boxes = ((data && data.Items) || []).slice(0, 6)
  }
  for (const box of boxes) {
    if (!box.Id || String(box.Type).toLowerCase() !== 'boxset') continue
    const parent = '/Users/{userId}/Items?IncludeItemTypes=Movie,Series&ParentId=' + encodeURIComponent(box.Id)
    const page = authedRequest(src, 'GET', parent + '&SortBy=PremiereDate,SortName&SortOrder=Ascending&Limit=' +
      limit + '&Fields=ProviderIds,ProductionYear,PremiereDate')
    const items = ((page && page.Items) || []).slice(0, limit).map(row => mapMediaItem(src, row, ''))
    if ((!verify || items.some(row => row.id === item.id)) && items.some(row => row.id !== item.id)) {
      return { name: String(box.Name || ''), items: items }
    }
  }
  return { name: '', items: [] }
}

/** 读取一页合集成员，保持原始偏移供过滤后的结果继续翻页。 */
function getCollectionRows(src, collectionID, keyword, start, limit) {
  let path = '/Users/{userId}/Items?IncludeItemTypes=Movie,Series&ParentId=' + encodeURIComponent(collectionID) +
    '&Recursive=true&SortBy=SortName&SortOrder=Ascending&StartIndex=' + start + '&Limit=' + limit +
    '&Fields=ProviderIds,ProductionYear,PremiereDate'
  if (keyword) path += '&SearchTerm=' + encodeURIComponent(keyword)
  const data = authedRequest(src, 'GET', path)
  const rows = ((data && data.Items) || []).slice(0, limit)
  const total = Number(data && data.TotalRecordCount) || 0
  const end = start + rows.length
  return { rows: rows, next: rows.length && (total ? end < total : rows.length === limit) ? end : 0 }
}

/** 用带 ParentId 的小批 ID 查询证明作品属于当前媒体库。 */
function collectionLibraryIDs(src, shelfID, candidates) {
  const ids = [...new Set(candidates.map(item => String(item.Id || '')).filter(Boolean))]
  const matches = new Set()
  const parents = new Map()
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50)
    const data = authedRequest(src, 'GET', '/Users/{userId}/Items?ParentId=' + encodeURIComponent(shelfID) +
      '&Ids=' + encodeURIComponent(batch.join(',')) + '&IncludeItemTypes=Movie,Series&Recursive=true' +
      '&GroupItemsIntoCollections=false&CollapseBoxSetItems=false&Fields=ParentId&EnableImages=false&Limit=' + batch.length)
    for (const item of (data && data.Items) || []) {
      const id = String(item.Id || '')
      if (!batch.includes(id)) continue
      const parent = String(item.ParentId || '')
      if (parent === shelfID) {
        matches.add(id)
        continue
      }
      // 作品可能位于子目录中，按父节点复用祖先查询确认媒体库归属。
      const origin = parent || id
      if (!parents.has(origin)) {
        try {
          const ancestors = authedRequest(src, 'GET', '/Items/' + encodeURIComponent(origin) + '/Ancestors?UserId={userId}')
          parents.set(origin, Array.isArray(ancestors) && ancestors.some(row => String(row.Id) === shelfID))
        } catch (error) {
          if (!/HTTP (403|404)\b/.test(String(error.message || error))) throw error
          parents.set(origin, false)
        }
      }
      if (parents.get(origin)) matches.add(id)
    }
  }
  return matches
}

/** 只展示当前媒体库存在成员的合集，每次最多核对一批真实 BoxSet。 */
function listShelfCollections(src, shelfID, keyword, start) {
  if (!shelfID) return { entries: [], nextStart: 0 }
  const limit = 8
  let path = '/Users/{userId}/Items?Recursive=true&IncludeItemTypes=BoxSet&SortBy=SortName&SortOrder=Ascending' +
    '&StartIndex=' + start + '&Limit=' + limit
  if (keyword) path += '&SearchTerm=' + encodeURIComponent(keyword)
  const data = authedRequest(src, 'GET', path)
  const raw = ((data && data.Items) || []).slice(0, limit)
  const boxes = raw.filter(row => row.Id && String(row.Type).toLowerCase() === 'boxset')
  const pages = boxes.map(box => getCollectionRows(src, box.Id, '', 0, 16))
  const ids = collectionLibraryIDs(src, shelfID, pages.flatMap(page => page.rows))
  const entries = []
  for (let i = 0; i < boxes.length; i++) {
    const count = pages[i].rows.filter(row => ids.has(String(row.Id))).length
    if (!count) continue
    const box = boxes[i]
    entries.push({ id: String(box.Id), name: String(box.Name || ''), kind: 'collection',
      posterUrl: mapMediaItem(src, box, '').posterUrl, itemCount: pages[i].next ? 0 : count })
  }
  const total = Number(data && data.TotalRecordCount) || 0
  const end = start + raw.length
  return { entries: entries, nextStart: raw.length && (total ? end < total : raw.length === limit) ? end : 0 }
}

/** 打开合集后仍按当前媒体库核对成员。 */
function listScopedCollectionPage(src, shelfID, collectionID, keyword, start) {
  if (!shelfID || !collectionID) return { items: [], start: start, total: 0, nextStart: 0 }
  const page = getCollectionRows(src, collectionID, keyword, start, 50)
  const ids = collectionLibraryIDs(src, shelfID, page.rows)
  const items = page.rows.filter(row => ids.has(String(row.Id))).map(row => mapMediaItem(src, row, shelfID))
  return { items: items, start: start, total: 0, nextStart: page.next }
}

/** 读取作品元数据，不请求全部分集。 */
function getWorkSummary(src, itemID) {
  const row = authedRequest(src, 'GET', '/Users/{userId}/Items/' + encodeURIComponent(itemID) +
    '?Fields=ProviderIds,OriginalTitle,ProductionYear,RecursiveItemCount,UserData')
  return mapMediaItem(src, row, '')
}

/**
 * 拉取作品详情与全部分集列表，并自动定位最近未看完的续播分集。
 */
function getPlayDetail(src, itemID) {
  const info = authedRequest(
    src,
    'GET',
    '/Users/{userId}/Items/' + encodeURIComponent(itemID) + '?Fields=Overview,Genres,People,MediaSources,Path,ProviderIds',
  )
  const item = mapMediaItem(src, info, '')
  const episodes = []

  if (item.mediaType === 'movie') {
    episodes.push(mapEpisode(src, item.id, info))
  } else {
    const epData = authedRequest(
      src,
      'GET',
      '/Shows/' + encodeURIComponent(itemID) +
        '/Episodes?UserId={userId}&Fields=Overview,MediaSources,Path,UserData',
    )
    const rawEps = (epData && epData.Items) || []
    for (let i = 0; i < rawEps.length; i++) {
      episodes.push(mapEpisode(src, item.id, rawEps[i]))
    }
  }

  // 优先定位到有播放进度且尚未看完的分集，否则默认选中第一集
  let lastEpisodeId = ''
  let lastPosition = 0
  for (let i = 0; i < episodes.length; i++) {
    if (!episodes[i].played && episodes[i].positionSec > 5) {
      lastEpisodeId = episodes[i].id
      lastPosition = episodes[i].positionSec
      break
    }
  }
  if (!lastEpisodeId && episodes.length > 0) {
    lastEpisodeId = episodes[0].id
  }

  return {
    item: item,
    episodes: episodes,
    lastEpisodeId: lastEpisodeId,
    lastPosition: lastPosition,
    isAdmin: false,
  }
}

/**
 * 构造原画静态直链（static=true 不触发极空间转码）并附带鉴权头与外挂字幕列表。
 */
function resolveStream(src, itemID, episodeID) {
  const targetId = episodeID || itemID
  const sess = ensureSession(src, false)
  const base = normalizeBaseURL(src)
  const info = authedRequest(
    src,
    'GET',
    '/Users/{userId}/Items/' + encodeURIComponent(targetId) + '?Fields=MediaSources,Path',
  )
  const ms = info && Array.isArray(info.MediaSources) && info.MediaSources.length > 0 ? info.MediaSources[0] : null
  const mediaSourceId = (ms && ms.Id) || targetId
  const streamURL =
    base +
    '/Videos/' + encodeURIComponent(targetId) +
    '/stream?static=true&MediaSourceId=' + encodeURIComponent(mediaSourceId) +
    '&api_key=' + encodeURIComponent(sess.token)

  const ep = mapEpisode(src, itemID, info)
  return {
    url: streamURL,
    headers: buildHeaders(src, sess.token),
    subtitles: ep.subtitles || [],
  }
}

/**
 * 为本机图片代理提供 X-Emby-Token 鉴权请求头。
 */
function getImageHeaders(src) {
  const sess = ensureSession(src, false)
  return buildHeaders(src, sess.token)
}

/**
 * 拉取极影视「继续观看」列表，单集条目自动归并为其所属剧集信息。
 */
function listContinueWatching(src, limit) {
  const maxN = limit > 0 ? limit : 24
  const data = authedRequest(
    src,
    'GET',
    '/Users/{userId}/Items/Resume?Recursive=true&MediaTypes=Video&Limit=' + maxN + '&Fields=Overview,ProductionYear,ProviderIds',
  )
  const arr = (data && data.Items) || []
  const out = []
  for (let i = 0; i < arr.length; i++) {
    const r = arr[i]
    const ud = r.UserData || {}
    const pos = ticksToSec(ud.PlaybackPositionTicks)
    const dur = ticksToSec(r.RunTimeTicks)
    const pct = dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : 0
    const isEp = String(r.Type || '').toLowerCase() === 'episode'
    const item = mapMediaItem(
      src,
      isEp ? Object.assign({}, r, { Id: r.SeriesId || r.Id, Name: r.SeriesName || r.Name, Type: 'Series', ProviderIds: {} }) : r,
      '',
    )
    out.push({
      historyId: 'remote:' + (src.id || '') + ':' + String(r.Id || ''),
      item: item,
      episodeId: String(r.Id || ''),
      season: Number(r.ParentIndexNumber || 0) || 0,
      episode: Number(r.IndexNumber || 0) || 0,
      episodeTitle: String(r.Name || ''),
      positionSec: pos,
      durationSec: dur,
      progressPct: pct,
      completed: Boolean(ud.Played || pct >= 90),
      updatedAt: Date.parse(ud.LastPlayedDate || '') || 0,
    })
  }
  return out
}

/**
 * 同步切换极影视服务端收藏状态。
 */
function setFavorite(src, itemID, favorite) {
  authedRequest(
    src,
    favorite ? 'POST' : 'DELETE',
    '/Users/{userId}/FavoriteItems/' + encodeURIComponent(itemID),
  )
}

/**
 * 读取单集真实的用户进度，用于判断延迟补传是否会覆盖其他设备的操作。
 */
function getPlaybackBookmark(src, _itemID, epID) {
  const item = authedRequest(src, 'GET', '/Users/{userId}/Items/' + encodeURIComponent(epID) + '?Fields=UserData')
  const data = item && item.UserData
  if (!data) return null
  const positionSec = ticksToSec(data.PlaybackPositionTicks)
  const updatedAt = Date.parse(data.LastPlayedDate || '') || 0
  if (!updatedAt && (positionSec > 0 || data.Played)) return null
  return { positionSec: positionSec, played: Boolean(data.Played), updatedAt: updatedAt }
}

/**
 * 播放中周期向极影视服务端上报播放进度。
 */
function reportProgress(src, epID, posSec, _durSec, _completed, state) {
  authedRequest(src, 'POST', '/Sessions/Playing/Progress', {
    json: {
      ItemId: epID,
      PositionTicks: secToTicks(posSec),
      IsPaused: state === 'paused',
    },
  })
}

/**
 * 退出播放时向极影视服务端上报停止位置。
 */
function reportStopped(src, epID, posSec) {
  authedRequest(src, 'POST', '/Sessions/Playing/Stopped', {
    json: {
      ItemId: epID,
      PositionTicks: secToTicks(posSec),
    },
  })
}

/**
 * 手动标记作品或单集为已看 / 未看。
 */
function setPlayed(src, itemID, episodeID, played) {
  const target = episodeID || itemID
  authedRequest(
    src,
    played ? 'POST' : 'DELETE',
    '/Users/{userId}/PlayedItems/' + encodeURIComponent(target),
  )
}

/**
 * 调用极影视（Emby 兼容）HideFromResume 接口将作品移出继续观看并保留已看状态。
 */
function hideFromResume(src, itemID, episodeID) {
  const itemReal = String(itemID || '').split('::')[0].trim()
  const epReal = String(episodeID || '').split('::')[0].trim()
  if (!itemReal) {
    throw new Error('无效的条目 ID')
  }
  authedRequest(
    src,
    'POST',
    '/Users/{userId}/Items/' + encodeURIComponent(itemReal) + '/HideFromResume?Hide=true',
  )
  if (epReal && epReal !== itemReal) {
    try {
      authedRequest(
        src,
        'POST',
        '/Users/{userId}/Items/' + encodeURIComponent(epReal) + '/HideFromResume?Hide=true',
      )
    } catch (_e) {
      // 忽略单集重复隐藏失败，以作品级隐藏结果为准
    }
  }
}

module.exports = {
  testConnection: testConnection,
  isOnline: isOnline,
  countItems: countItems,
  listHomeShelves: listHomeShelves,
  listShelfItemsPage: listShelfItemsPage,
  queryShelfPage: queryShelfPage,
  findWorksByID: findWorksByID,
  listRandomShelfItems: listRandomShelfItems,
  searchItems: searchItems,
  getPlayDetail: getPlayDetail,
  getWorkSummary: getWorkSummary,
  listSimilarItems: listSimilarItems,
  listWorkCollection: listWorkCollection,
  listShelfCollections: listShelfCollections,
  listScopedCollectionPage: listScopedCollectionPage,
  resolveStream: resolveStream,
  getImageHeaders: getImageHeaders,
  listContinueWatching: listContinueWatching,
  listWatchHistory: listContinueWatching,
  hideFromResume: hideFromResume,
  setFavorite: setFavorite,
  getPlaybackBookmark: getPlaybackBookmark,
  reportProgress: reportProgress,
  reportStopped: reportStopped,
  setPlayed: setPlayed,
}
