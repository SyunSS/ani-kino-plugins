/**
 * AniKino 官方插件：IPTV 直播源 (M3U / M3U8 / TXT)
 *
 * 设计说明：
 * 1. 同时支持标准 #EXTM3U（解析 tvg-name、tvg-logo、group-title、#EXTVLCOPT:http-referrer）
 *    与国内常用的 TXT 直播源格式（"分组名,#genre#" + "频道名,http://..."）。
 * 2. 同名频道的多条线路自动合并为同一条目的多个可选线路（Episodes），方便一键切换源。
 * 3. 解析结果在内存中按订阅地址缓存 5 分钟，避免切页时重复拉取大型 M3U 文件。
 * 4. 严格遵循宿主安全边界，不修改 User-Agent（由宿主强制锁定）。
 */

const CACHE_TTL_MS = 5 * 60 * 1000
const playlistCache = {}

/**
 * 规范化订阅地址。
 * @param {object} src 播放源配置
 * @returns {string}
 */
function getPlaylistURL(src) {
  const url = String((src && src.url) || '').trim()
  if (!url) throw new Error('请填写 IPTV 直播源订阅地址')
  return url
}

/**
 * 从 #EXTINF 属性行中提取指定键值（支持双引号与单引号）。
 * @param {string} line EXTINF 行文本
 * @param {string} attr 属性名（如 group-title / tvg-logo / tvg-name）
 * @returns {string}
 */
function parseAttr(line, attr) {
  const re = new RegExp(attr + '\\s*=\\s*"([^"]*)"', 'i')
  const m = line.match(re)
  if (m && m[1]) return m[1].trim()
  const re2 = new RegExp(attr + "\\s*=\\s*'([^']*)'", 'i')
  const m2 = line.match(re2)
  return m2 && m2[1] ? m2[1].trim() : ''
}

/**
 * 解析 M3U / M3U8 文本为标准化频道列表（合并同名多线路）。
 * @param {string} text 原始订阅文本
 * @returns {{channels: Array<object>, groups: Array<string>}}
 */
function parseM3U(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const channelMap = {}
  const channels = []
  const groupSet = {}
  const groups = []

  let curName = ''
  let curGroup = '默认频道'
  let curLogo = ''
  let curReferer = ''

  function addEntry(name, group, logo, url, referer) {
    const cleanName = String(name || '').trim() || '未命名频道'
    const cleanGroup = String(group || '').trim() || '默认频道'
    const cleanURL = String(url || '').trim()
    if (!cleanURL || (cleanURL.indexOf('http://') !== 0 && cleanURL.indexOf('https://') !== 0 && cleanURL.indexOf('rtmp://') !== 0 && cleanURL.indexOf('rtsp://') !== 0 && cleanURL.indexOf('udp://') !== 0)) {
      return
    }
    if (!groupSet[cleanGroup]) {
      groupSet[cleanGroup] = true
      groups.push(cleanGroup)
    }
    const key = cleanGroup + '::' + cleanName
    let ch = channelMap[key]
    if (!ch) {
      ch = {
        id: 'ch_' + anikino.crypto.md5(key).slice(0, 12),
        name: cleanName,
        group: cleanGroup,
        logo: logo || '',
        lines: [],
      }
      channelMap[key] = ch
      channels.push(ch)
    } else if (!ch.logo && logo) {
      ch.logo = logo
    }
    ch.lines.push({
      id: ch.id + '_l' + (ch.lines.length + 1),
      index: ch.lines.length + 1,
      url: cleanURL,
      referer: referer || '',
    })
  }

  let isM3U = false
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim()
    if (!raw) continue
    if (raw.indexOf('#EXTM3U') === 0) {
      isM3U = true
      continue
    }
    if (raw.indexOf('#EXTINF') === 0) {
      isM3U = true
      curGroup = parseAttr(raw, 'group-title') || '默认频道'
      curLogo = parseAttr(raw, 'tvg-logo') || ''
      const commaIdx = raw.lastIndexOf(',')
      const tailName = commaIdx >= 0 ? raw.slice(commaIdx + 1).trim() : ''
      curName = tailName || parseAttr(raw, 'tvg-name') || '未命名频道'
      curReferer = ''
      continue
    }
    if (raw.indexOf('#EXTVLCOPT:http-referrer=') === 0) {
      curReferer = raw.slice('#EXTVLCOPT:http-referrer='.length).trim()
      continue
    }
    if (raw.indexOf('#') === 0) continue

    if (isM3U) {
      addEntry(curName, curGroup, curLogo, raw, curReferer)
      curName = ''
      curReferer = ''
    } else {
      // 兼容国内 TXT 格式："分组名,#genre#" 与 "频道名,http://..."
      const idx = raw.indexOf(',')
      if (idx > 0) {
        const left = raw.slice(0, idx).trim()
        const right = raw.slice(idx + 1).trim()
        if (right === '#genre#') {
          curGroup = left || '默认频道'
        } else {
          addEntry(left, curGroup, '', right, '')
        }
      }
    }
  }

  return { channels: channels, groups: groups }
}

/**
 * 拉取并解析直播源订阅（带 5 分钟内存缓存）。
 * @param {object} src 播放源配置
 * @param {boolean} forceRefresh 是否强制刷新缓存
 * @returns {{channels: Array<object>, groups: Array<string>}}
 */
function fetchPlaylist(src, forceRefresh) {
  const url = getPlaylistURL(src)
  const now = Date.now()
  const cached = playlistCache[url]
  if (!forceRefresh && cached && now - cached.ts < CACHE_TTL_MS) {
    return cached.data
  }
  const resp = anikino.http.request({
    method: 'GET',
    url: url,
    timeoutMs: 20000,
    skipTlsVerify: Boolean(src && src.skipTlsVerify),
    proxyUrl: String((src && src.proxyUrl) || ''),
  })
  if (resp.status >= 400) {
    throw new Error('拉取直播源订阅失败：HTTP ' + resp.status)
  }
  const parsed = parseM3U(resp.body)
  if (parsed.channels.length === 0) {
    throw new Error('订阅内容中未解析到有效的直播频道')
  }
  playlistCache[url] = { ts: now, data: parsed }
  return parsed
}

/**
 * 将频道对象映射为 AniKino 标准 MediaItem。
 * @param {object} src 播放源配置
 * @param {object} ch 频道对象
 * @returns {object}
 */
function mapChannelToItem(src, ch) {
  const lineDesc = ch.lines.length > 1 ? '共 ' + ch.lines.length + ' 条可用线路' : '直播频道'
  return {
    id: ch.id,
    sourceId: src.id || '',
    sourceType: src.type || 'iptv',
    libraryId: ch.group,
    mediaType: 'movie',
    title: ch.name,
    plot: ch.group + ' · ' + lineDesc,
    genres: [ch.group],
    posterUrl: ch.logo || '',
    backdropUrl: ch.logo || '',
    totalEpisodes: ch.lines.length,
    episodeCount: ch.lines.length,
  }
}

// ==================== 导出标准 AniKino 媒体源插件钩子 ====================

/**
 * 校验订阅地址可用性并确认可解析出频道。
 */
function testConnection(src) {
  fetchPlaylist(src, true)
  return Object.assign({}, src, { online: true })
}

/**
 * 返回频道总数。
 */
function countItems(src) {
  return fetchPlaylist(src, false).channels.length
}

/**
 * 按频道分组（group-title / #genre#）生成首页书架。
 */
function listHomeShelves(src) {
  const data = fetchPlaylist(src, false)
  const shelves = []
  for (let i = 0; i < data.groups.length; i++) {
    const g = data.groups[i]
    const items = []
    for (let j = 0; j < data.channels.length; j++) {
      if (data.channels[j].group === g) {
        items.push(mapChannelToItem(src, data.channels[j]))
      }
    }
    if (items.length === 0) continue
    shelves.push({
      id: g,
      sourceId: src.id || '',
      title: g,
      kind: 'library',
      totalCount: items.length,
      items: items.slice(0, 24),
    })
  }
  return shelves
}

/**
 * 返回指定分组下的全部频道。
 */
function listShelfItems(src, shelfID) {
  const data = fetchPlaylist(src, false)
  const out = []
  for (let i = 0; i < data.channels.length; i++) {
    if (data.channels[i].group === shelfID) {
      out.push(mapChannelToItem(src, data.channels[i]))
    }
  }
  return out
}

/**
 * 返回全部频道列表。
 */
function listItems(src) {
  const data = fetchPlaylist(src, false)
  return data.channels.map(function (ch) {
    return mapChannelToItem(src, ch)
  })
}

/**
 * 按频道名称或分组关键字搜索。
 */
function searchItems(src, keyword, limit) {
  const kw = String(keyword || '').trim().toLowerCase()
  if (!kw) return []
  const data = fetchPlaylist(src, false)
  const out = []
  for (let i = 0; i < data.channels.length; i++) {
    const ch = data.channels[i]
    if (ch.name.toLowerCase().indexOf(kw) >= 0 || ch.group.toLowerCase().indexOf(kw) >= 0) {
      out.push(mapChannelToItem(src, ch))
      if (limit > 0 && out.length >= limit) break
    }
  }
  return out
}

/**
 * 获取频道详情与多条可选线路（线路作为 Episodes 展示，方便切换）。
 */
function getPlayDetail(src, itemID) {
  const data = fetchPlaylist(src, false)
  let matched = null
  for (let i = 0; i < data.channels.length; i++) {
    if (data.channels[i].id === itemID) {
      matched = data.channels[i]
      break
    }
  }
  if (!matched) throw new Error('未找到指定直播频道')

  const episodes = matched.lines.map(function (line) {
    return {
      id: line.id,
      itemId: matched.id,
      season: 1,
      seasonTitle: matched.group,
      episode: line.index,
      episodeTitle: matched.lines.length > 1 ? matched.name + ' · 线路 ' + line.index : matched.name,
      thumbUrl: matched.logo || '',
      streamUrl: line.url,
      versionLabel: '线路 ' + line.index,
    }
  })

  return {
    item: mapChannelToItem(src, matched),
    episodes: episodes,
    lastEpisodeId: episodes.length > 0 ? episodes[0].id : '',
    lastPosition: 0,
    isAdmin: false,
  }
}

/**
 * 解析指定线路的直播流地址与可选 Referer 请求头。
 */
function resolveStream(src, itemID, episodeID) {
  const data = fetchPlaylist(src, false)
  let matched = null
  for (let i = 0; i < data.channels.length; i++) {
    if (data.channels[i].id === itemID) {
      matched = data.channels[i]
      break
    }
  }
  if (!matched || matched.lines.length === 0) {
    throw new Error('未找到可用的直播线路')
  }
  let targetLine = matched.lines[0]
  if (episodeID) {
    for (let i = 0; i < matched.lines.length; i++) {
      if (matched.lines[i].id === episodeID) {
        targetLine = matched.lines[i]
        break
      }
    }
  }
  const headers = {}
  const ref = targetLine.referer || String((src && src.extra && src.extra.referer) || '').trim()
  if (ref) {
    headers['Referer'] = ref
  }
  return {
    url: targetLine.url,
    headers: headers,
    subtitles: [],
  }
}

module.exports = {
  testConnection: testConnection,
  countItems: countItems,
  listHomeShelves: listHomeShelves,
  listShelfItems: listShelfItems,
  listItems: listItems,
  searchItems: searchItems,
  getPlayDetail: getPlayDetail,
  resolveStream: resolveStream,
}
