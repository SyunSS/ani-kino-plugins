/**
 * AniKino 官方插件：飞牛影视 (fnOS)
 *
 * 设计说明：
 * 1. 基于飞牛私有云（fnOS）影视应用的 HTTP API 协议实现，所有接口路径集中定义在 ENDPOINTS 常量中；
 *    如遇飞牛固件大版本调整接口路径，仅需修改 ENDPOINTS 或对应映射函数并发布新版 .akpkg 即可热更新。
 * 2. 运行于 AniKino 内置的纯 Go JavaScript 沙箱（dop251/goja），通过宿主注入的 anikino 对象执行：
 *    - anikino.http.request(...)：发起受控网络请求（自动沿用宿主代理策略并强制锁定 User-Agent）
 *    - anikino.crypto.*：MD5 / SHA256 / HMAC / Base64 / RSA / AES / UUID 等加解密能力
 *    - anikino.kv.*：按插件隔离的本地轻量持久化缓存（用于缓存登录 Token）
 *    - anikino.imageProxyUrl(sourceId, rawUrl)：将需鉴权的远端海报转为本机回环缓存代理地址
 */

// 飞牛影视 API 端点映射表（相对于 <url>/<appName> 根路径）
const ENDPOINTS = {
  login: '/api/v1/login',              // 账号密码登录获取 Token
  mdbList: '/api/v1/mdb/list',         // 获取全部媒体库（书架）列表
  itemList: '/api/v1/item/list',       // 分页获取媒体库下或全库作品列表
  itemDetail: '/api/v1/item',          // 获取单部作品详情（/{guid}）
  seasonList: '/api/v1/season/list',   // 获取剧集分季列表（/{guid}）
  episodeList: '/api/v1/episode/list', // 获取指定季的分集列表（/{seasonGuid}）
  playInfo: '/api/v1/play/info',       // 解析播放直链与外挂字幕
  streamList: '/api/v1/stream/list',   // 媒体流信息列表（预留）
  playList: '/api/v1/play/list',       // 获取继续观看 / 最近播放记录
  playRecord: '/api/v1/play/record',   // 上报播放进度与完成状态
  itemWatched: '/api/v1/item/watched', // 手动标记作品或单集已看/未看
  search: '/api/v1/search',            // 关键字全库搜索
  image: '/api/v1/sys/img',            // 海报/剧照相对路径前缀
  directVideo: '/api/v1/media/direct', // 原画视频直链兜底前缀
}

/**
 * 规范化飞牛影视服务根地址，自动拼接应用路径前缀（默认 /v）。
 * @param {object} src 播放源配置对象
 * @returns {string} 不带末尾斜杠的完整服务根地址
 */
function normalizeBaseURL(src) {
  const raw = String((src && src.url) || '').trim().replace(/\/+$/, '')
  if (!raw) throw new Error('请填写飞牛影视服务器地址')
  const prefix = String((src && src.extra && src.extra.appName) || 'v').trim().replace(/^\/+|\/+$/g, '')
  if (!prefix) return raw
  // 若用户已在地址末尾填过 /v，避免重复拼接
  if (raw.endsWith('/' + prefix)) return raw
  return raw + '/' + prefix
}

/**
 * 生成当前播放源（地址 + 用户名维度）的 Token 本地缓存键。
 * @param {object} src 播放源配置对象
 * @returns {string}
 */
function tokenCacheKey(src) {
  const base = normalizeBaseURL(src)
  const user = String((src && src.username) || '').trim()
  return 'token:' + anikino.crypto.md5(base + '|' + user)
}

/**
 * 构造飞牛鉴权请求头（同时携带 Authorization 与 Cookie，兼容不同固件版本）。
 * 注意：User-Agent 由宿主强制锁定，插件不设置 UA。
 * @param {string} token 登录令牌
 * @returns {Record<string, string>}
 */
function buildAuthHeaders(token) {
  const headers = {
    Accept: 'application/json',
  }
  if (token) {
    headers['Authorization'] = token
    headers['Cookie'] = 'mode=relay; fnos-token=' + token
  }
  return headers
}

/**
 * 安全解析 JSON 字符串，解析失败时返回空对象避免抛出未捕获异常。
 * @param {string} body HTTP 响应体文本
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
 * 发起单次 HTTP 请求（底层走宿主 anikino.http.request）。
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
  const headers = Object.assign({}, buildAuthHeaders(opts.token || ''), opts.headers || {})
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
  const parsed = parseJSONSafe(resp.body)
  return { status: resp.status, headers: resp.headers || {}, data: parsed, rawBody: resp.body }
}

/**
 * 从登录响应体或响应头中提取有效 Token（兼容 token / accessToken / Authorization）。
 * @param {object} res doRequest 返回值
 * @returns {string}
 */
function extractToken(res) {
  const d = res.data && (res.data.data || res.data)
  if (d && typeof d.token === 'string' && d.token) return d.token
  if (d && typeof d.accessToken === 'string' && d.accessToken) return d.accessToken
  if (res.headers && res.headers['authorization']) return res.headers['authorization']
  return ''
}

/**
 * 使用账号密码登录飞牛影视并将 Token 写入插件隔离缓存。
 * @param {object} src 播放源配置
 * @returns {string} 登录令牌
 */
function login(src) {
  const username = String((src && src.username) || '').trim()
  const password = String((src && src.password) || '')
  if (!username || !password) {
    throw new Error('请填写飞牛账号与密码')
  }
  const res = doRequest(src, 'POST', ENDPOINTS.login, {
    json: {
      app_name: 'trimemedia-web',
      username: username,
      password: password,
    },
  })
  if (res.status >= 400 || (res.data && res.data.code !== undefined && res.data.code !== 0 && res.data.code !== 200)) {
    const msg = (res.data && (res.data.msg || res.data.message)) || ('HTTP ' + res.status)
    if (res.status >= 400) anikino.http.failStatus(res.status, '飞牛登录失败：' + msg)
    throw new Error('飞牛登录失败：' + msg)
  }
  const token = extractToken(res)
  if (!token) {
    throw new Error('飞牛登录成功但未返回有效 Token')
  }
  anikino.kv.set(tokenCacheKey(src), token)
  return token
}

/**
 * 获取可用 Token：优先使用插件最近登录取得的 Token，再回退到源配置。
 * @param {object} src 播放源配置
 * @param {boolean} forceRefresh 是否强制重新登录
 * @returns {string}
 */
function ensureToken(src, forceRefresh) {
  if (!forceRefresh) {
    const cached = anikino.kv.get(tokenCacheKey(src))
    if (cached) return cached
    if (src && src.token) return src.token
  }
  return login(src)
}

/**
 * 发起带鉴权的飞牛 API 请求；会话校验失败时使用账号密码重新登录一次。
 * @param {object} src 播放源配置
 * @param {string} method HTTP 方法
 * @param {string} path 接口路径
 * @param {object} [opts] 请求参数
 * @returns {any} 解包后的 data 字段或完整响应对象
 */
function authedRequest(src, method, path, opts) {
  let token = ensureToken(src, false)
  let res = doRequest(src, method, path, Object.assign({}, opts, { token: token }))
  const errorMessage = String((res.data && (res.data.msg || res.data.message)) || '').trim().toLowerCase()
  if (res.status === 401 || (res.data && (res.data.code === 401 || res.data.code === 10001)) ||
      errorMessage === 'invalid sign') {
    token = ensureToken(src, true)
    res = doRequest(src, method, path, Object.assign({}, opts, { token: token }))
  }
  if (res.status >= 400) {
    const msg = (res.data && (res.data.msg || res.data.message)) || ('HTTP ' + res.status)
    anikino.http.failStatus(res.status, '飞牛接口请求失败：' + msg)
  }
  if (res.data && res.data.code !== undefined && res.data.code !== 0 && res.data.code !== 200) {
    throw new Error('飞牛接口返回错误：' + (res.data.msg || res.data.message || res.data.code))
  }
  return res.data && res.data.data !== undefined ? res.data.data : res.data
}

/**
 * 将飞牛图片路径转为本机图片代理 URL（自动附带鉴权头并启用磁盘缓存）。
 * @param {object} src 播放源配置
 * @param {string} imgPath 飞牛返回的图片相对路径或完整 URL
 * @returns {string}
 */
function buildImageURL(src, imgPath) {
  if (!imgPath) return ''
  let raw = String(imgPath).trim()
  if (!raw) return ''
  if (raw.indexOf('http://') !== 0 && raw.indexOf('https://') !== 0) {
    const base = normalizeBaseURL(src)
    if (raw.indexOf('/api/') === 0) {
      raw = base + raw
    } else {
      raw = base + ENDPOINTS.image + raw
    }
  }
  if (src && src.id) {
    return anikino.imageProxyUrl(src.id, raw)
  }
  return raw
}

/**
 * 将飞牛媒体类型字段统一映射为 AniKino 标准枚举（movie | series）。
 * @param {string|number} rawType 飞牛原始类型值
 * @returns {'movie'|'series'}
 */
function mapMediaType(rawType) {
  const t = String(rawType || '').toLowerCase()
  if (t === 'movie' || t === 'film' || t === '1') return 'movie'
  return 'series'
}

/**
 * 从年份数字或日期字符串（如 "2023-09-29"）中提取四位年份。
 * @param {string|number} raw 原始年份或日期
 * @returns {number}
 */
function parseYear(raw) {
  if (!raw) return 0
  if (typeof raw === 'number') return raw > 1000 ? raw : 0
  const m = String(raw).match(/\d{4}/)
  return m ? parseInt(m[0], 10) : 0
}

/**
 * 将飞牛原始作品对象转换为 AniKino 标准 MediaItem 结构。
 * @param {object} src 播放源配置
 * @param {object} raw 飞牛作品对象
 * @param {string} libraryId 所属媒体库 ID
 * @returns {object}
 */
function mapMediaItem(src, raw, libraryId) {
  raw = raw || {}
  const id = String(raw.guid || raw.id || '')
  const poster = buildImageURL(src, raw.poster || raw.poster_path || raw.thumb || '')
  const backdrop = buildImageURL(src, raw.backdrop || raw.backdrop_path || raw.fanart || '')
  const rating = Number(raw.vote_average || raw.rating || 0) || 0
  return {
    id: id,
    sourceId: src.id || '',
    sourceType: src.type || 'fnos',
    libraryId: String(libraryId || raw.ancestor_guid || raw.mdb_guid || ''),
    mediaType: mapMediaType(raw.type || raw.media_type),
    title: String(raw.title || raw.name || '未命名作品'),
    originalTitle: String(raw.original_title || raw.original_name || ''),
    plot: String(raw.overview || raw.plot || raw.summary || ''),
    rating: rating,
    // 飞牛作品的 GUID 是站内标识，外部 ID 使用独立字段。
    tmdbId: Number(raw.tmdb_id || raw.tmdbid) || 0,
    bangumiId: Number(raw.bangumi_id || raw.bgm_id) || 0,
    year: parseYear(raw.year || raw.release_date || raw.first_air_date),
    premiered: String(raw.release_date || raw.first_air_date || ''),
    runtime: Number(raw.runtime || 0) || 0,
    genres: Array.isArray(raw.genres) ? raw.genres.map(String) : [],
    posterUrl: poster,
    backdropUrl: backdrop,
    backdropUrls: backdrop ? [backdrop] : [],
    totalEpisodes: Number(raw.number_of_episodes || raw.episode_count || 0) || 0,
    episodeCount: Number(raw.local_number_of_episodes || raw.number_of_episodes || 0) || 0,
    played: Boolean(raw.watched || raw.is_watched),
    updatedAt: Number(raw.update_time || raw.updated_at || 0) || 0,
    dateAdded: Number(raw.create_time || raw.created_at || 0) || 0,
  }
}

/**
 * 将飞牛单集（或电影正片）对象转换为 AniKino 标准 EpisodeItem 结构。
 * @param {object} src 播放源配置
 * @param {string} itemId 所属作品 ID
 * @param {object} raw 飞牛单集对象
 * @param {number} fallbackSeason 缺省季号
 * @returns {object}
 */
function mapEpisode(src, itemId, raw, fallbackSeason) {
  raw = raw || {}
  const epGuid = String(raw.guid || raw.id || '')
  const season = Number(raw.season_number != null ? raw.season_number : (fallbackSeason || 1)) || 1
  const episode = Number(raw.episode_number != null ? raw.episode_number : 1) || 1
  const dur = Number(raw.duration || raw.runtime_sec || 0) || 0
  const pos = Number(raw.ts || raw.position || raw.watched_ts || 0) || 0
  const fileName = String(raw.file_name || raw.filename || raw.title || '')
  return {
    id: epGuid,
    itemId: itemId,
    season: season,
    seasonTitle: String(raw.season_title || ('第 ' + season + ' 季')),
    episode: episode,
    episodeTitle: String(raw.title || raw.name || ('第 ' + episode + ' 集')),
    overview: String(raw.overview || ''),
    aired: String(raw.air_date || ''),
    filePath: String(raw.path || raw.file_path || ''),
    fileName: fileName,
    fileSize: Number(raw.size || raw.file_size || 0) || 0,
    thumbUrl: buildImageURL(src, raw.still_path || raw.poster || raw.thumb || ''),
    streamUrl: '', // 播放与下载前由 resolveStream 按需解析实时直链
    videoResolution: String(raw.resolution || ''),
    videoCodec: String(raw.video_codec || ''),
    videoRange: String(raw.video_range || ''),
    bitrate: Number(raw.bitrate || 0) || 0,
    played: Boolean(raw.watched || raw.is_watched),
    positionSec: pos,
    durationSec: dur,
  }
}

/**
 * 兼容不同接口返回的列表包裹格式（直接数组、data.list、data.items、data.rows）。
 * @param {any} data 接口返回数据
 * @returns {Array<object>}
 */
function extractArray(data) {
  if (Array.isArray(data)) return data
  if (data && Array.isArray(data.list)) return data.list
  if (data && Array.isArray(data.items)) return data.items
  if (data && Array.isArray(data.rows)) return data.rows
  return []
}

// ==================== 导出标准 AniKino 媒体源插件钩子 ====================

/**
 * 登录后验证首页用到的媒体库与首个作品页，避免单凭拿到 Token 就报告成功。
 */
function testConnection(src) {
  login(src)
  const libraries = extractArray(authedRequest(src, 'GET', ENDPOINTS.mdbList))
  const first = libraries.find(lib => lib && (lib.guid || lib.id))
  if (first) listHomeShelfItems(src, String(first.guid || first.id), 1)
  return Object.assign({}, src, {
    token: ensureToken(src, false),
    online: true,
  })
}

/**
 * 快速判断当前播放源是否具备可用地址与登录凭据。
 */
function isOnline(src) {
  return Boolean(src && src.url && (src.token || anikino.kv.get(tokenCacheKey(src))))
}

/**
 * 汇总各飞牛媒体库的作品总数（供播放源卡片展示计数）。
 */
function countItems(src) {
  const mdbData = authedRequest(src, 'GET', ENDPOINTS.mdbList)
  const libs = extractArray(mdbData)
  let total = 0
  for (let i = 0; i < libs.length; i++) {
    total += Number(libs[i].count || libs[i].total || 0) || 0
  }
  return total
}

/** 读取首页书架的第一页，连接测试也使用相同的请求参数。 */
function listHomeShelfItems(src, libId, pageSize) {
  return authedRequest(src, 'POST', ENDPOINTS.itemList, {
    json: {
      ancestor_guid: libId,
      page: 1,
      page_size: pageSize,
      sort_column: 'create_time',
      sort_type: 'DESC',
    },
  })
}

/**
 * 拉取首页分类书架（每个飞牛媒体库映射为一个书架，展示最新入库的前 24 部作品）。
 */
function listHomeShelves(src) {
  const mdbData = authedRequest(src, 'GET', ENDPOINTS.mdbList)
  const libs = extractArray(mdbData)
  const shelves = []
  for (let i = 0; i < libs.length; i++) {
    const lib = libs[i]
    const libId = String(lib.guid || lib.id || '')
    if (!libId) continue
    const itemsData = listHomeShelfItems(src, libId, 24)
    const rawItems = extractArray(itemsData)
    shelves.push({
      id: libId,
      sourceId: src.id || '',
      title: String(lib.name || lib.title || '影视库'),
      kind: 'library',
      totalCount: Number((itemsData && itemsData.total) || lib.count) || 0,
      items: rawItems.map(function (it) {
        return mapMediaItem(src, it, libId)
      }),
    })
  }
  return shelves
}

/**
 * 按服务端的加入日期顺序读取 50 条作品。支持从任意标准分页位置读取。
 */
function listShelfItemsPage(src, shelfID, ascending, start) {
  const limit = 50
  const data = authedRequest(src, 'POST', ENDPOINTS.itemList, {
    json: {
      ancestor_guid: shelfID,
      page: Math.floor(start / limit) + 1,
      page_size: limit,
      sort_column: 'create_time',
      sort_type: ascending ? 'ASC' : 'DESC',
    },
  })
  const raw = extractArray(data)
  const total = Number(data && data.total) || 0
  const end = start + raw.length
  const hasNext = raw.length > 0 && (total > 0 ? end < total : raw.length === limit)
  return {
    items: raw.map(function (it) { return mapMediaItem(src, it, shelfID) }),
    total: total,
    start: start,
    nextStart: hasNext ? end : 0,
  }
}

const readFilteredShelfPage = anikino.createFilteredShelfPager()

/** 飞牛全局搜索没有媒体库范围，库内按原始作品页增量过滤。 */
function queryShelfPage(src, shelfID, ascending, start, filter, session) {
  const keyword = String((filter && filter.keyword) || '').trim().toLowerCase()
  if (!keyword) return listShelfItemsPage(src, shelfID, ascending, start)
  const key = JSON.stringify([session || "", src.id, src.activeLineId, src.url, shelfID, ascending, keyword])
  return readFilteredShelfPage(key, start, 0, function (offset) {
    const page = listShelfItemsPage(src, shelfID, ascending, offset)
    return { items: page.items, next: page.nextStart || null }
  }, function (item) {
    const matches = String(item.title || '').toLowerCase().includes(keyword) ||
      String(item.originalTitle || '').toLowerCase().includes(keyword)
    return matches ? item : null
  }, '当前媒体库待筛选作品较多，请继续读取下一批')
}

/**
 * 调用飞牛全库关键字搜索接口。
 */
function searchItems(src, keyword, limit) {
  const size = limit > 0 ? limit : 0
  const path = ENDPOINTS.search + '?keyword=' + encodeURIComponent(keyword || '') + (size ? '&limit=' + size : '')
  const data = authedRequest(src, 'GET', path)
  const rows = extractArray(data)
  return (size ? rows.slice(0, size) : rows).map(function (it) {
    return mapMediaItem(src, it, '')
  })
}

/** 读取作品元数据，不请求全部分集。 */
function getWorkSummary(src, itemID) {
  const row = authedRequest(src, 'GET', ENDPOINTS.itemDetail + '/' + encodeURIComponent(itemID))
  return mapMediaItem(src, row, '')
}

/**
 * 获取作品详情页完整数据：电影包装为单条正片，剧集按季递归拉取全部分集，并推导续播定位点。
 */
function getPlayDetail(src, itemID) {
  const info = authedRequest(src, 'GET', ENDPOINTS.itemDetail + '/' + encodeURIComponent(itemID))
  const item = mapMediaItem(src, info, '')
  const episodes = []

  if (item.mediaType === 'movie') {
    episodes.push(mapEpisode(src, item.id, Object.assign({}, info, { episode_number: 1, season_number: 1 }), 1))
  } else {
    const seasonsData = authedRequest(src, 'GET', ENDPOINTS.seasonList + '/' + encodeURIComponent(itemID))
    const seasons = extractArray(seasonsData)
    if (seasons.length > 0) {
      for (let i = 0; i < seasons.length; i++) {
        const s = seasons[i]
        const sGuid = String(s.guid || s.id || '')
        const sNum = Number(s.season_number != null ? s.season_number : (i + 1)) || 1
        if (!sGuid) continue
        const epData = authedRequest(src, 'GET', ENDPOINTS.episodeList + '/' + encodeURIComponent(sGuid))
        const epArr = extractArray(epData)
        for (let j = 0; j < epArr.length; j++) {
          episodes.push(mapEpisode(src, item.id, epArr[j], sNum))
        }
      }
    } else {
      // 部分单季番剧/短剧无独立分季节点时，直接按作品 GUID 拉取分集
      const epData = authedRequest(src, 'GET', ENDPOINTS.episodeList + '/' + encodeURIComponent(itemID))
      const epArr = extractArray(epData)
      for (let j = 0; j < epArr.length; j++) {
        episodes.push(mapEpisode(src, item.id, epArr[j], 1))
      }
    }
  }

  // 优先定位到最近一集未看完且有播放进度的分集，否则回退到第一集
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
 * 起播或离线下载前按需解析实时原画直链、鉴权请求头与外挂字幕列表（兼容 .strm 302 直链）。
 */
function resolveStream(src, itemID, episodeID) {
  const targetGuid = episodeID || itemID
  const playInfo = authedRequest(src, 'POST', ENDPOINTS.playInfo, {
    json: {
      item_guid: targetGuid,
    },
  })

  const token = ensureToken(src, false)
  const base = normalizeBaseURL(src)
  let streamURL = ''

  if (playInfo && typeof playInfo.direct_url === 'string' && playInfo.direct_url) {
    streamURL = playInfo.direct_url
  } else if (playInfo && typeof playInfo.stream_url === 'string' && playInfo.stream_url) {
    streamURL = playInfo.stream_url
  } else if (playInfo && playInfo.media_guid) {
    streamURL = base + ENDPOINTS.directVideo + '/' + encodeURIComponent(playInfo.media_guid)
  } else {
    streamURL = base + ENDPOINTS.directVideo + '/' + encodeURIComponent(targetGuid)
  }

  if (streamURL.indexOf('http://') !== 0 && streamURL.indexOf('https://') !== 0) {
    streamURL = base + (streamURL.indexOf('/') === 0 ? '' : '/') + streamURL
  }

  const subtitles = []
  const rawSubs = (playInfo && (playInfo.subtitles || playInfo.subtitle_streams)) || []
  if (Array.isArray(rawSubs)) {
    for (let i = 0; i < rawSubs.length; i++) {
      const sub = rawSubs[i]
      let subURL = String(sub.url || sub.download_url || '')
      if (!subURL) continue
      if (subURL.indexOf('http://') !== 0 && subURL.indexOf('https://') !== 0) {
        subURL = base + (subURL.indexOf('/') === 0 ? '' : '/') + subURL
      }
      subtitles.push({
        title: String(sub.title || sub.lang || ('字幕 ' + (i + 1))),
        language: String(sub.lang || sub.language || ''),
        format: String(sub.format || sub.codec || 'srt'),
        url: subURL,
      })
    }
  }

  return {
    url: streamURL,
    headers: buildAuthHeaders(token),
    subtitles: subtitles,
  }
}

/**
 * 为本机图片代理提供回源鉴权请求头，确保需登录才能拉取的飞牛海报正常加载。
 */
function getImageHeaders(src) {
  const token = ensureToken(src, false)
  return buildAuthHeaders(token)
}

/**
 * 拉取飞牛「继续观看 / 最近播放」列表。
 */
function listContinueWatching(src, limit) {
  const data = authedRequest(src, 'GET', ENDPOINTS.playList)
  const arr = extractArray(data)
  const maxN = limit > 0 ? limit : 24
  const out = []
  for (let i = 0; i < arr.length && out.length < maxN; i++) {
    const r = arr[i]
    const pos = Number(r.ts || r.position || 0) || 0
    const dur = Number(r.duration || 0) || 0
    const pct = dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : 0
    const item = mapMediaItem(src, r, '')
    out.push({
      historyId: 'remote:' + (src.id || '') + ':' + (r.guid || item.id),
      item: item,
      episodeId: String(r.episode_guid || r.guid || ''),
      season: Number(r.season_number || 0) || 0,
      episode: Number(r.episode_number || 0) || 0,
      episodeTitle: String(r.episode_title || r.title || ''),
      positionSec: pos,
      durationSec: dur,
      progressPct: pct,
      completed: Boolean(r.watched || pct >= 90),
      updatedAt: playbackRecordTime(r),
    })
  }
  return out
}

// 飞牛最近播放接口没有确认可用的媒体库筛选参数。复用短时记录快照，逐批筛选。
const resumeSnapshots = new Map()
function listShelfResumePage(src, shelfID, keyword, start) {
  const size = 50
  const key = JSON.stringify([src.id, src.url, src.activeLineId])
  let snapshot = resumeSnapshots.get(key)
  if (!snapshot || (start === 0 && snapshot.expiresAt <= Date.now())) {
    if (!snapshot && resumeSnapshots.size >= 8) resumeSnapshots.delete(resumeSnapshots.keys().next().value)
    const data = authedRequest(src, 'GET', ENDPOINTS.playList)
    const seen = new Set()
    const records = extractArray(data).slice().sort((a, b) => playbackRecordTime(b) - playbackRecordTime(a))
    const raw = records.filter(record => {
      const id = String(record.guid || record.id || '')
      if (!id || seen.has(id)) return false
      seen.add(id)
      const position = Number(record.ts || record.position || 0)
      const duration = Number(record.duration || 0)
      return !record.watched && position > 0 && (duration <= 0 || position < duration * 0.9)
    })
    snapshot = { raw: raw, libraryIds: new Map(), expiresAt: Date.now() + 30000 }
    resumeSnapshots.set(key, snapshot)
  }
  const normalized = String(keyword || '').toLowerCase()
  const items = []
  for (const raw of snapshot.raw.slice(start, start + size)) {
    const item = mapMediaItem(src, raw, '')
    const names = [item.title, item.originalTitle].map(name => String(name || '').toLowerCase())
    if (!names.some(name => name.includes(normalized))) continue
    if (!item.libraryId) {
      // 只补查本批中缺少归属的候选，复用该记录的归属。
      if (!snapshot.libraryIds.has(item.id)) {
        const summary = getWorkSummary(src, item.id)
        snapshot.libraryIds.set(item.id, summary.libraryId)
      }
      item.libraryId = snapshot.libraryIds.get(item.id)
    }
    if (item.libraryId === String(shelfID)) items.push(item)
  }
  return { items: items, start: start, total: 0, nextStart: start + size < snapshot.raw.length ? start + size : 0 }
}

/** 将飞牛播放记录中的秒、毫秒或日期字符串转换为真实的服务端时间。 */
function playbackRecordTime(record) {
  const rawTime = record.update_time || record.updated_at
  const numeric = Number(rawTime)
  return numeric > 0
    ? Math.floor(numeric < 10000000000 ? numeric * 1000 : numeric)
    : Date.parse(rawTime || '') || 0
}

/**
 * 读取单集记录用于比对，保留没有真实服务器时间的记录供本机续播。
 */
function getPlaybackBookmark(src, _itemID, epID) {
  const rows = extractArray(authedRequest(src, 'GET', ENDPOINTS.playList))
  const record = rows.find(function (row) { return String(row.episode_guid || row.guid || '') === epID })
  if (!record) return null
  const updatedAt = playbackRecordTime(record)
  if (!updatedAt) return null
  return {
    positionSec: Number(record.ts || record.position || 0) || 0,
    played: Boolean(record.watched),
    updatedAt: updatedAt,
  }
}

/**
 * 向飞牛服务端周期上报播放进度。
 */
function reportProgress(src, epID, posSec, durSec, completed) {
  authedRequest(src, 'POST', ENDPOINTS.playRecord, {
    json: {
      item_guid: epID,
      ts: Math.floor(posSec || 0),
      duration: Math.floor(durSec || 0),
      watched: Boolean(completed),
    },
  })
}

/**
 * 退出播放时向飞牛服务端上报最终播放进度与完成态。
 */
function reportStopped(src, epID, posSec, durSec, completed) {
  reportProgress(src, epID, posSec, durSec, completed)
}

/**
 * 手动标记整部作品或单集为已看 / 未看。
 */
function setPlayed(src, itemID, episodeID, played) {
  const target = episodeID || itemID
  authedRequest(src, 'POST', ENDPOINTS.itemWatched, {
    json: {
      item_guid: target,
      watched: Boolean(played),
    },
  })
}

module.exports = {
  testConnection: testConnection,
  isOnline: isOnline,
  countItems: countItems,
  listHomeShelves: listHomeShelves,
  listShelfItemsPage: listShelfItemsPage,
  queryShelfPage: queryShelfPage,
  searchItems: searchItems,
  getPlayDetail: getPlayDetail,
  getWorkSummary: getWorkSummary,
  resolveStream: resolveStream,
  getImageHeaders: getImageHeaders,
  listContinueWatching: listContinueWatching,
  listShelfResumePage: listShelfResumePage,
  listWatchHistory: listContinueWatching,
  getPlaybackBookmark: getPlaybackBookmark,
  reportProgress: reportProgress,
  reportStopped: reportStopped,
  setPlayed: setPlayed,
}
