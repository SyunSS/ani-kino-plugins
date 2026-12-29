/**
 * AniKino 官方插件：夸克网盘直连 (Quark Cloud Drive)
 *
 * 设计说明：
 * 1. 免部署 OpenList/AList，直接使用浏览器登录 pan.quark.cn 后的 Cookie 访问夸克网盘 PC Web API。
 * 2. 根目录下的子目录自动映射为首页分类书架；视频目录内自动识别剧集季/集号，并自动关联同目录同前缀外挂字幕。
 * 3. 起播与下载前通过 /1/clouddrive/file/v2/download 实时获取原画直链，并附带 Cookie 与 Referer: https://pan.quark.cn/
 *    经由 AniKino 本机 Range 预读代理播放与断点续传下载；User-Agent 由宿主强制锁定。
 */

const DEFAULT_BASE = 'https://drive-pc.quark.cn'
const QUARK_REFERER = 'https://pan.quark.cn/'
const VIDEO_EXTS = { mkv: 1, mp4: 1, mov: 1, avi: 1, ts: 1, m2ts: 1, flv: 1, webm: 1, m4v: 1, rmvb: 1, iso: 1 }
const SUB_EXTS = { ass: 1, ssa: 1, srt: 1, vtt: 1, sup: 1 }

/**
 * 规范化夸克网盘 API 根地址。
 * @param {object} src 播放源配置
 * @returns {string}
 */
function getBaseURL(src) {
  const raw = String((src && src.url) || DEFAULT_BASE).trim().replace(/\/+$/, '')
  return raw || DEFAULT_BASE
}

/**
 * 提取并校验夸克网盘 Cookie。
 * @param {object} src 播放源配置
 * @returns {string}
 */
function getCookie(src) {
  const ck = String((src && (src.apiKey || src.token)) || '').trim()
  if (!ck) throw new Error('请填写夸克网盘 Cookie')
  return ck
}

/**
 * 获取配置的起始根目录 FID（默认 "0" 表示网盘根目录）。
 * @param {object} src 播放源配置
 * @returns {string}
 */
function getRootFid(src) {
  const fid = String((src && src.extra && src.extra.rootFid) || '0').trim()
  return fid || '0'
}

/**
 * 构造夸克网盘鉴权请求头（不设置 User-Agent，由宿主强制锁定）。
 * @param {object} src 播放源配置
 * @returns {Record<string, string>}
 */
function buildHeaders(src) {
  return {
    Accept: 'application/json, text/plain, */*',
    Cookie: getCookie(src),
    Referer: QUARK_REFERER,
    Origin: 'https://pan.quark.cn',
  }
}

/**
 * 发起夸克网盘 API 请求并校验业务状态码。
 * @param {object} src 播放源配置
 * @param {string} method HTTP 方法
 * @param {string} path 接口路径
 * @param {object} [jsonBody] 可选 JSON 请求体
 * @returns {object}
 */
function quarkRequest(src, method, path, jsonBody) {
  const headers = buildHeaders(src)
  let body = ''
  if (jsonBody !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(jsonBody)
  }
  const resp = anikino.http.request({
    method: method,
    url: getBaseURL(src) + path,
    headers: headers,
    body: body,
    timeoutMs: 15000,
    skipTlsVerify: Boolean(src && src.skipTlsVerify),
    proxyUrl: String((src && src.proxyUrl) || ''),
  })
  if (resp.status === 401 || resp.status === 403) {
    throw new Error('夸克网盘 Cookie 已失效或无权限，请重新获取 Cookie')
  }
  if (resp.status >= 400) {
    anikino.http.failStatus(resp.status, '夸克网盘请求失败：HTTP ' + resp.status)
  }
  let parsed = {}
  try {
    parsed = JSON.parse(resp.body || '{}')
  } catch (_) {
    throw new Error('夸克网盘响应格式异常')
  }
  if (parsed.status !== undefined && parsed.status >= 400) {
    throw new Error('夸克网盘返回错误：' + (parsed.message || parsed.code || parsed.status))
  }
  if (parsed.code !== undefined && parsed.code !== 0) {
    throw new Error('夸克网盘返回错误：' + (parsed.message || parsed.code))
  }
  return parsed.data || {}
}

/**
 * 列出指定目录下的文件与子文件夹。
 * @param {object} src 播放源配置
 * @param {string} pdirFid 父目录 FID
 * @param {number} [size] 单页条数，默认 100
 * @param {number} [page] 从 1 开始的页码
 * @returns {Array<object>}
 */
function listDir(src, pdirFid, size, page, ascending, order) {
  const limit = size || 100
  const data = quarkRequest(
    src,
    'GET',
    '/1/clouddrive/file/sort?pr=ucpro&fr=pc&pdir_fid=' +
      encodeURIComponent(pdirFid) +
      '&_page=' + (page || 1) + '&_size=' + limit +
      '&_fetch_total=1&_sort=' + (order || 'file_type:asc,updated_at:' + (ascending ? 'asc' : 'desc')),
  )
  return Array.isArray(data.list) ? data.list : []
}

/**
 * 获取文件扩展名（小写，不含点）。
 * @param {string} name 文件名
 * @returns {string}
 */
function extOf(name) {
  const s = String(name || '')
  const idx = s.lastIndexOf('.')
  return idx >= 0 ? s.slice(idx + 1).toLowerCase() : ''
}

/**
 * 剥离文件扩展名，用于标题展示与外挂字幕前缀匹配。
 * @param {string} name 文件名
 * @returns {string}
 */
function stemOf(name) {
  const s = String(name || '')
  const idx = s.lastIndexOf('.')
  return idx > 0 ? s.slice(0, idx) : s
}

/** 按扩展名识别可播放文件，跳过目录。 */
function isVideoFile(f) {
  return f && !f.dir && Boolean(VIDEO_EXTS[extOf(f.file_name)])
}

/** 按支持的扩展名识别外挂字幕文件，跳过目录。 */
function isSubtitleFile(f) {
  return f && !f.dir && Boolean(SUB_EXTS[extOf(f.file_name)])
}

/**
 * 从视频文件名中智能提取季号与集号（支持 S01E02 / EP02 / 第02集 / [02]）。
 * @param {string} name 文件名
 * @param {number} fallbackIdx 兜底序号
 * @returns {{season: number, episode: number}}
 */
function parseSeasonEpisode(name, fallbackIdx) {
  const s = String(name || '')
  let m = s.match(/S(\d{1,2})\s*E(\d{1,3})/i)
  if (m) return { season: parseInt(m[1], 10) || 1, episode: parseInt(m[2], 10) || fallbackIdx }
  m = s.match(/第\s*(\d{1,3})\s*[集话話]/)
  if (m) return { season: 1, episode: parseInt(m[1], 10) || fallbackIdx }
  m = s.match(/(?:EP|E)\s*(\d{1,3})(?:\D|$)/i)
  if (m) return { season: 1, episode: parseInt(m[1], 10) || fallbackIdx }
  m = s.match(/\[(\d{1,3})\]/)
  if (m) return { season: 1, episode: parseInt(m[1], 10) || fallbackIdx }
  return { season: 1, episode: fallbackIdx }
}

const knownWorks = new Map()

// 同一 FID 的媒体库归属按播放源隔离。
function workKey(src, itemID) {
  return JSON.stringify([src.id, src.url, itemID])
}

/**
 * 将网盘文件或文件夹映射为 AniKino 标准 MediaItem。
 * 目录使用 `dir:<fid>` 编码 ID，单视频文件使用 `file:<fid>` 编码 ID。
 * @param {object} src 播放源配置
 * @param {object} f 夸克文件对象
 * @param {string} libraryId 所属书架 ID
 * @returns {object}
 */
function mapEntryToItem(src, f, libraryId) {
  const isDir = Boolean(f.dir)
  const name = isDir ? String(f.file_name || '未命名目录') : stemOf(f.file_name || '未命名视频')
  // 只有带明确年份的目录名才提供跨源兜底所需的年份。
  const tagged = /^(.*?)\s*[（(]((?:19|20)\d{2})[）)]$/.exec(name)
  const item = {
    id: (isDir ? 'dir:' : 'file:') + String(f.fid || ''),
    sourceId: src.id || '',
    sourceType: src.type || 'quark',
    libraryId: String(libraryId || ''),
    mediaType: isDir ? 'series' : 'movie',
    title: tagged && tagged[1].trim() ? tagged[1].trim() : name,
    year: tagged ? Number(tagged[2]) : 0,
    plot: isDir ? '夸克网盘影视文件夹' : String(f.file_name || ''),
    posterUrl: String(f.preview_url || ''),
    backdropUrl: String(f.preview_url || ''),
    updatedAt: Number(f.updated_at || f.l_updated_at || 0) || 0,
  }

  if (item.libraryId) {
    if (knownWorks.size >= 300) knownWorks.delete(knownWorks.keys().next().value)
    knownWorks.set(workKey(src, item.id), item)
  }
  return item
}

/**
 * 批量获取指定 FID 列表的原画下载直链映射（fid -> download_url）。
 * @param {object} src 播放源配置
 * @param {Array<string>} fids 文件 FID 列表
 * @returns {Record<string, string>}
 */
function fetchDownloadURLs(src, fids) {
  if (!fids || fids.length === 0) return {}
  const data = quarkRequest(src, 'POST', '/1/clouddrive/file/v2/download?pr=ucpro&fr=pc', {
    fids: fids,
  })
  const list = Array.isArray(data) ? data : (Array.isArray(data.list) ? data.list : [])
  const out = {}
  for (let i = 0; i < list.length; i++) {
    const it = list[i]
    if (it && it.fid && it.download_url) {
      out[String(it.fid)] = String(it.download_url)
    }
  }
  return out
}

// ==================== 导出标准 AniKino 媒体源插件钩子 ====================

/**
 * 校验夸克网盘 Cookie 有效性并尝试读取起始目录。
 */
function testConnection(src) {
  listDir(src, getRootFid(src), 10)
  return Object.assign({}, src, { online: true })
}

/**
 * 统计起始目录下的文件夹与视频条目数。
 */
function countItems(src) {
  const list = listDir(src, getRootFid(src), 100)
  let cnt = 0
  for (let i = 0; i < list.length; i++) {
    if (list[i].dir || isVideoFile(list[i])) cnt++
  }
  return cnt
}

/**
 * 将起始目录的子文件夹生成首页书架（若根目录直接有散落视频，归入「网盘视频」书架）。
 */
function listHomeShelves(src) {
  const rootFid = getRootFid(src)
  const rootEntries = listDir(src, rootFid, 50)
  const shelves = []

  for (let i = 0; i < rootEntries.length; i++) {
    const entry = rootEntries[i]
    if (!entry.dir) continue
    shelves.push({
      id: String(entry.fid),
      sourceId: src.id || '',
      title: String(entry.file_name || '网盘目录'),
      kind: 'library',
      items: [],
    })
  }

  // 根入口始终保留，首页未展示的目录可以从文件夹页继续浏览。
  const rootPreview = rootEntries.filter(function (entry) {
    return entry.dir || isVideoFile(entry)
  }).slice(0, 24).map(function (entry) {
    return mapEntryToItem(src, entry, rootFid)
  })
  shelves.unshift({
    id: rootFid,
    sourceId: src.id || '',
    title: '夸克网盘',
    kind: 'library',
    items: rootPreview,
  })
  return shelves
}

/**
 * 返回当前目录的一页子目录及影片。按原始目录下标前进，以免过滤杂项后跳过目录。
 */
function browseShelfFolder(src, shelfID, folderID, start) {
  const size = 50
  const parent = folderID || shelfID || getRootFid(src)
  const raw = listDir(src, parent, size, Math.floor(start / size) + 1)
  const entries = []
  for (const entry of raw) {
    if (entry.dir) {
      entries.push({ id: String(entry.fid), name: String(entry.file_name || ''), kind: 'folder', item: mapEntryToItem(src, entry, parent) })
    } else if (isVideoFile(entry)) {
      const item = mapEntryToItem(src, entry, parent)
      entries.push({ id: item.id, name: item.title, kind: 'item', posterUrl: item.posterUrl || '', item: item })
    }
  }
  return { folderId: parent, entries: entries, nextStart: raw.length === size ? start + size : 0 }
}

const readFilteredShelfPage = anikino.createFilteredShelfPager()

/** 网盘目录包含杂项，浏览影视列表时按原始文件页增量过滤。 */
function queryShelfPage(src, shelfID, ascending, start, filter, session) {
  const size = 50
  const folderId = shelfID || getRootFid(src)
  const keyword = String((filter && filter.keyword) || '').trim().toLowerCase()
  const key = JSON.stringify([session || "", src.id, src.activeLineId, src.url, folderId, ascending, keyword])
  return readFilteredShelfPage(key, start, 1, function (page) {
    const items = listDir(src, folderId, size, page, ascending)
    return { items: items, next: items.length === size ? page + 1 : null }
  }, function (entry) {
    const name = String(entry.file_name || '').toLowerCase()
    const matches = (entry.dir || isVideoFile(entry)) && (!keyword || name.includes(keyword))
    return matches ? mapEntryToItem(src, entry, folderId) : null
  }, '当前目录待筛选文件较多，请继续读取下一批')
}

/** 获取指定媒体库的当前页。 */
function listShelfItemsPage(src, shelfID, ascending, start) {
  return queryShelfPage(src, shelfID, ascending, start, {})
}

/**
 * 调用夸克网盘全盘搜索接口，筛选视频文件与目录返回。
 */
function searchItems(src, keyword, limit) {
  const kw = String(keyword || '').trim()
  if (!kw) return []
  const data = quarkRequest(
    src,
    'GET',
    '/1/clouddrive/file/search?pr=ucpro&fr=pc&q=' + encodeURIComponent(kw) + '&_page=1&_size=' + (limit || 50),
  )
  const list = Array.isArray(data.list) ? data.list : []
  const out = []
  for (let i = 0; i < list.length; i++) {
    if (list[i].dir || isVideoFile(list[i])) {
      out.push(mapEntryToItem(src, list[i], ''))
    }
  }
  return out
}

const episodeFiles = new Map()

// 保存已见过的文件元数据，供指定 FID 恢复播放和按需识别字幕。
function episodeFileKey(src, itemID, episodeID) {
  return JSON.stringify([src.id, src.url, src.activeLineId, itemID, episodeID])
}

/** 使用文件 FID 标识分集，从文件名解析季集并附上已匹配的字幕。 */
function quarkEpisode(itemID, entry, ordinal, subtitles) {
  const name = String(entry.file_name || '')
  const se = parseSeasonEpisode(name, ordinal)
  return {
    id: String(entry.fid || ''),
    itemId: itemID,
    season: se.season,
    seasonTitle: '第 ' + se.season + ' 季',
    episode: se.episode,
    episodeTitle: stemOf(name),
    fileName: name,
    extName: extOf(name),
    fileSize: Number(entry.size || 0) || 0,
    thumbUrl: String(entry.preview_url || ''),
    streamUrl: '',
    subtitles: subtitles,
  }
}

/** 分集按目录页增量返回。没有影片的原始页也保留下一页偏移。 */
function getEpisodePage(src, itemID, start) {
  const size = 50
  const folder = String(itemID).replace(/^dir:/, '')
  const entries = listDir(src, folder, size, Math.floor(start / size) + 1, true, 'file_name:asc')
  const subtitles = entries.filter(isSubtitleFile)
  const episodes = []
  for (let i = 0; i < entries.length; i++) {
    const file = entries[i]
    if (!isVideoFile(file)) continue
    const base = stemOf(file.file_name).toLowerCase()
    const nearby = subtitles.filter(sub => String(sub.file_name || '').toLowerCase().startsWith(base + '.'))
    const episode = quarkEpisode(itemID, file, start + i + 1, nearby.map(sub => ({
      title: String(sub.file_name || ''), format: extOf(sub.file_name), filePath: String(sub.fid || ''),
    })))
    if (episodeFiles.size >= 300) episodeFiles.delete(episodeFiles.keys().next().value)
    episodeFiles.set(episodeFileKey(src, itemID, episode.id), episode)
    episodes.push(episode)
  }
  return { episodes: episodes, nextStart: entries.length === size ? start + size : 0 }
}

/** 起播只需要已保存的文件 FID，即使该集尚未出现在详情页中。 */
function getEpisodeByID(src, itemID, episodeID, title) {
  const key = episodeFileKey(src, itemID, episodeID)
  const known = episodeFiles.get(key)
  if (known) return known
  // 历史保存的是去掉扩展名的分集名，可直接用它补搜关联字幕。
  const episode = quarkEpisode(itemID, { fid: episodeID, file_name: title ? title + '.mkv' : '' }, 1, [])
  if (title) {
    if (episodeFiles.size >= 300) episodeFiles.delete(episodeFiles.keys().next().value)
    episodeFiles.set(key, episode)
  }
  return episode
}

/** 用父目录隔离同名字幕。搜索不可用时仍可播放视频并使用本页字幕。 */
function lookupEpisodeSubtitles(src, itemID, episode) {
  const subtitles = new Map(episode.subtitles.map(sub => [sub.filePath, sub]))
  const folder = String(itemID).replace(/^dir:/, '')
  const stem = stemOf(episode.fileName)
  if (stem && String(itemID).startsWith('dir:')) {
    try {
      const uri = '/1/clouddrive/file/search?pr=ucpro&fr=pc&q=' + encodeURIComponent(stem) +
        '&pdir_fid=' + encodeURIComponent(folder) + '&_page=1&_size=50'
      const data = quarkRequest(src, 'GET', uri)
      for (const entry of (Array.isArray(data.list) ? data.list : [])) {
        const name = String(entry.file_name || '')
        if (String(entry.pdir_fid || '') !== folder || !isSubtitleFile(entry) ||
            !name.toLowerCase().startsWith(stem.toLowerCase() + '.')) continue
        const fid = String(entry.fid || '')
        if (fid) subtitles.set(fid, { title: name, format: extOf(name), filePath: fid })
      }
    } catch (error) {
      anikino.log.warn('夸克字幕查询失败：' + String(error.message || error))
    }
  }
  return [...subtitles.values()]
}

// 播放过的作品保留少量名称与目录归属，供重启后的收藏和续播使用。
function rememberWork(src, itemID) {
  const item = knownWorks.get(workKey(src, itemID))
  if (!item) return
  const key = 'quark-work:' + JSON.stringify([src.id])
  const entries = JSON.parse(anikino.kv.get(key) || '{}')
  if (entries[itemID]?.libraryId === item.libraryId && entries[itemID]?.title === item.title) return
  delete entries[itemID]
  entries[itemID] = { libraryId: item.libraryId, title: item.title, year: item.year, mediaType: item.mediaType }
  const ids = Object.keys(entries)
  if (ids.length > 200) delete entries[ids[0]]
  anikino.kv.set(key, JSON.stringify(entries))
}

/** 读取已知的文件名与库归属，无需浏览分集。 */
function getWorkSummary(src, itemID) {
  const cached = knownWorks.get(workKey(src, itemID))
  if (cached) return cached
  const key = 'quark-work:' + JSON.stringify([src.id])
  const entries = JSON.parse(anikino.kv.get(key) || '{}')
  return Object.assign({ id: itemID, sourceId: src.id || '', sourceType: 'quark' }, entries[itemID])
}

/**
 * 获取电影详情或影视文件夹的首批分集。
 */
function getPlayDetail(src, itemID) {
  const rawId = String(itemID || '')
  rememberWork(src, rawId)
  const work = getWorkSummary(src, rawId)
  if (rawId.indexOf('file:') === 0) {
    const fid = rawId.slice(5)
    return {
      item: {
        id: rawId,
        sourceId: src.id || '',
        sourceType: src.type || 'quark',
        mediaType: 'movie',
        title: work.title || '夸克网盘视频',
        year: work.year || 0,
        libraryId: work.libraryId || '',
      },
      episodes: [
        {
          id: fid,
          itemId: rawId,
          season: 1,
          seasonTitle: '正片',
          episode: 1,
          episodeTitle: '原画直连',
          streamUrl: '',
        },
      ],
      lastEpisodeId: fid,
      lastPosition: 0,
      isAdmin: false,
    }
  }

  const page = getEpisodePage(src, rawId, 0)
  const episodes = page.episodes
  const title = work.title || episodes[0]?.episodeTitle || '夸克影视目录'

  return {
    item: {
      id: rawId,
      sourceId: src.id || '',
      sourceType: src.type || 'quark',
      mediaType: page.nextStart || episodes.length !== 1 ? 'series' : 'movie',
      title: title,
      year: work.year || 0,
      libraryId: work.libraryId || '',
      totalEpisodes: episodes.length,
      episodeCount: episodes.length,
    },
    episodes: episodes,
    episodeNextStart: page.nextStart,
    lastEpisodeId: episodes.length > 0 ? episodes[0].id : '',
    lastPosition: 0,
    isAdmin: false,
  }
}

/**
 * 实时换取夸克网盘原画下载直链，并附带 Cookie 与 Referer 请求头供本机代理拉流与下载。
 */
function resolveStream(src, itemID, episodeID) {
  const targetFid = String(episodeID || '').replace(/^(file:|dir:)/, '')
  if (!targetFid) throw new Error('缺少文件 FID')

  const episode = getEpisodeByID(src, itemID, targetFid)
  const tracks = lookupEpisodeSubtitles(src, itemID, episode)
  const urlMap = fetchDownloadURLs(src, [targetFid])
  let subtitleURLs = {}
  if (tracks.length) {
    try {
      subtitleURLs = fetchDownloadURLs(src, tracks.map(track => track.filePath))
    } catch (error) {
      anikino.log.warn('夸克字幕直链读取失败：' + String(error.message || error))
    }
  }
  const directURL = urlMap[targetFid]
  if (!directURL) {
    throw new Error('未能获取夸克网盘直链，请确认文件存在且 Cookie 有效')
  }

  return {
    url: directURL,
    headers: {
      Cookie: getCookie(src),
      Referer: QUARK_REFERER,
    },
    subtitles: tracks.filter(track => subtitleURLs[track.filePath]).map(track => ({
      title: track.title, format: track.format, url: subtitleURLs[track.filePath],
    })),
  }
}

module.exports = {
  testConnection: testConnection,
  countItems: countItems,
  listHomeShelves: listHomeShelves,
  listShelfItemsPage: listShelfItemsPage,
  queryShelfPage: queryShelfPage,
  browseShelfFolder: browseShelfFolder,
  searchItems: searchItems,
  getPlayDetail: getPlayDetail,
  getWorkSummary: getWorkSummary,
  getEpisodePage: getEpisodePage,
  getEpisodeByID: getEpisodeByID,
  resolveStream: resolveStream,
}
