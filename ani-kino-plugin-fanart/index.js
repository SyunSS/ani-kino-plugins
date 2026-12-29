/**
 * AniKino 官方刮削插件：Fanart.tv
 * 基于 Fanart.tv 官方 v3 API（https://webservice.fanart.tv/v3），专精高清无字 ClearLogo、4K 背景剧照与海报。
 * - 电影接口：/v3/movies/{tmdb_id}
 * - 剧集接口：/v3/tv/{tvdb_id}
 * 支持直接输入 ID 匹配，也支持填写可选 TMDB Key 实现按片名搜索并自动映射 ID。
 */

function getApiBase(cfg) {
  var base = (cfg && cfg.apiBase ? String(cfg.apiBase) : '').trim()
  if (!base) base = 'https://webservice.fanart.tv/v3'
  return base.replace(/\/+$/, '')
}

/** 复用 Fanart.tv 与 TMDB 的 JSON 请求逻辑，并合并各服务需要的请求头。 */
function httpGetJson(url, req, extraHeaders) {
  var headers = { Accept: 'application/json' }
  if (extraHeaders) {
    for (var k in extraHeaders) {
      headers[k] = extraHeaders[k]
    }
  }
  var resp = anikino.http.request({
    method: 'GET',
    url: url,
    headers: headers,
    timeoutMs: 15000,
    proxyUrl: req.proxyUrl || '',
  })
  if (!resp || resp.status < 200 || resp.status >= 300) {
    throw new Error('HTTP ' + (resp ? resp.status : 0))
  }
  return JSON.parse(resp.body || '{}')
}

/** 可选地请求 TMDB，用片名查找匹配所需的外部 ID。 */
function tmdbGet(path, req) {
  var key = (req.config && req.config.tmdbApiKey ? String(req.config.tmdbApiKey) : '').trim()
  if (!key) return null
  var isBearer = key.indexOf('eyJ') === 0 || key.length > 64
  var sep = path.indexOf('?') >= 0 ? '&' : '?'
  var url = 'https://api.themoviedb.org/3' + path + (isBearer ? '' : sep + 'api_key=' + encodeURIComponent(key))
  var headers = isBearer ? { Authorization: 'Bearer ' + key } : null
  return httpGetJson(url, req, headers)
}

/** 凭项目 Key 请求艺术图，配置个人 Client Key 时同时传入。 */
function fanartGet(path, req) {
  var cfg = req.config || {}
  var apiKey = (cfg.apiKey ? String(cfg.apiKey) : '').trim()
  if (!apiKey) {
    throw new Error('请先在插件配置中填写 Fanart.tv API Key')
  }
  var url = getApiBase(cfg) + path + '?api_key=' + encodeURIComponent(apiKey)
  var clientKey = (cfg.clientKey ? String(cfg.clientKey) : '').trim()
  if (clientKey) {
    url += '&client_key=' + encodeURIComponent(clientKey)
  }
  try {
    return httpGetJson(url, req, null)
  } catch (e) {
    throw new Error('Fanart.tv 请求失败（' + e + '）')
  }
}

/** 按首选语言和备用语言对艺术图打分。 */
function langScore(lang, prefLang) {
  var l = String(lang || '').trim().toLowerCase()
  var pref = String(prefLang || 'zh').split('-')[0].toLowerCase()
  if (l === pref) return 400
  if (l === 'zh') return 350
  if (l === 'ja') return 260
  if (l === 'en') return 220
  if (l === '' || l === '00') return 180
  return 80
}

/** 复制后排序，优先比较语言偏好，再比较点赞数。 */
function sortArtworks(list, prefLang, preferNoLang) {
  if (!Array.isArray(list) || list.length === 0) return []
  var copy = list.slice()
  copy.sort(function (a, b) {
    var la = String((a && a.lang) || '').trim().toLowerCase()
    var lb = String((b && b.lang) || '').trim().toLowerCase()
    var sa = preferNoLang && (la === '' || la === '00') ? 500 : langScore(la, prefLang)
    var sb = preferNoLang && (lb === '' || lb === '00') ? 500 : langScore(lb, prefLang)
    if (sa !== sb) return sb - sa
    return Number((b && b.likes) || 0) - Number((a && a.likes) || 0)
  })
  return copy
}

/** 按图片类别顺序返回首个可用 URL。 */
function pickFirstUrl(lists, prefLang, preferNoLang) {
  for (var i = 0; i < lists.length; i++) {
    var sorted = sortArtworks(lists[i], prefLang, preferNoLang)
    for (var j = 0; j < sorted.length; j++) {
      if (sorted[j] && sorted[j].url) return String(sorted[j].url)
    }
  }
  return ''
}

/** 按图片类别和排序结果收集有限数量的 URL，并去重。 */
function pickMultipleUrls(lists, prefLang, preferNoLang, limit) {
  var out = []
  var seen = {}
  for (var i = 0; i < lists.length && out.length < limit; i++) {
    var sorted = sortArtworks(lists[i], prefLang, preferNoLang)
    for (var j = 0; j < sorted.length && out.length < limit; j++) {
      var u = sorted[j] && sorted[j].url ? String(sorted[j].url) : ''
      if (u && !seen[u]) {
        seen[u] = true
        out.push(u)
      }
    }
  }
  return out
}

/**
 * 搜索候选（支持直接输入 TMDB/TVDB ID，或借助可选 TMDB Key 按片名检索）
 */
function search(req) {
  var q = (req.query || '').trim()
  if (!q) return []

  // 直接输入纯数字或 IMDb tt ID 时直接返回候选
  if (/^\d{2,10}$/.test(q) || /^tt\d{5,10}$/i.test(q)) {
    var mt = req.mediaType === 'movie' ? 'movie' : 'series'
    return [
      {
        externalId: mt + ':' + q,
        mediaType: mt,
        title: 'Fanart.tv #' + q,
        originalTitle: '',
        year: 0,
        premiered: '',
        overview: '按 ID 直接拉取 Fanart.tv 高清 ClearLogo、背景剧照与海报',
        rating: 0,
        posterUrl: '',
      },
    ]
  }

  // 配置了可选 TMDB Key 时按片名辅助检索
  var hasTmdbKey = Boolean(req.config && req.config.tmdbApiKey && String(req.config.tmdbApiKey).trim())
  if (!hasTmdbKey) {
    return []
  }

  var lang = (req.language || 'zh-CN').trim()
  var isMovie = req.mediaType === 'movie'
  var endpoint = isMovie ? '/search/movie' : '/search/tv'
  var path = endpoint + '?query=' + encodeURIComponent(q) + '&language=' + encodeURIComponent(lang)
  if (req.year && Number(req.year) > 1900) {
    path += (isMovie ? '&year=' : '&first_air_date_year=') + Number(req.year)
  }

  var data = tmdbGet(path, req)
  var list = data && Array.isArray(data.results) ? data.results : []
  var out = []
  for (var i = 0; i < list.length && out.length < 10; i++) {
    var r = list[i]
    if (!r || !r.id) continue
    var aired = isMovie ? (r.release_date || '') : (r.first_air_date || '')
    out.push({
      externalId: (isMovie ? 'movie:' : 'tmdb_tv:') + r.id,
      tmdbId: Number(r.id),
      mediaType: isMovie ? 'movie' : 'series',
      title: String(isMovie ? (r.title || r.original_title || '') : (r.name || r.original_name || '')).trim(),
      originalTitle: String(isMovie ? (r.original_title || '') : (r.original_name || '')).trim(),
      year: aired.length >= 4 ? parseInt(aired.slice(0, 4), 10) : 0,
      premiered: aired,
      overview: (r.overview || '').trim(),
      rating: Number(r.vote_average || 0),
      posterUrl: r.poster_path ? 'https://image.tmdb.org/t/p/w342' + r.poster_path : '',
    })
  }
  return out
}

/**
 * 拉取高清无字 ClearLogo、4K 背景剧照与海报
 */
function getDetail(req) {
  var rawId = String(req.externalId || '').trim()
  if (!rawId) throw new Error('缺少 Fanart.tv 匹配 ID')

  var mediaType = req.mediaType === 'movie' ? 'movie' : 'series'
  var targetId = rawId
  var needsTvdbLookup = false

  if (rawId.indexOf('movie:') === 0) {
    mediaType = 'movie'
    targetId = rawId.slice(6)
  } else if (rawId.indexOf('tmdb_tv:') === 0) {
    mediaType = 'series'
    targetId = rawId.slice(8)
    needsTvdbLookup = true
  } else if (rawId.indexOf('series:') === 0) {
    mediaType = 'series'
    targetId = rawId.slice(7)
  }

  // 若传入的是 TMDB 剧集 ID，先通过 TMDB external_ids 反查 TVDB ID（Fanart.tv 剧集接口要求 TVDB ID）
  if (needsTvdbLookup) {
    var ext = tmdbGet('/tv/' + encodeURIComponent(targetId) + '/external_ids', req)
    if (!ext || !ext.tvdb_id) {
      throw new Error('该剧集未在 TMDB 关联 TVDB ID，无法查询 Fanart.tv')
    }
    targetId = String(ext.tvdb_id)
  }

  var endpoint = mediaType === 'movie' ? '/movies/' + encodeURIComponent(targetId) : '/tv/' + encodeURIComponent(targetId)
  var data = fanartGet(endpoint, req)
  var prefLang = req.language || 'zh-CN'

  var logoUrl = ''
  var posterUrl = ''
  var backdrops = []
  var tmdbId = 0

  if (mediaType === 'movie') {
    logoUrl = pickFirstUrl([data.hdmovielogo, data.movielogo], prefLang, false)
    posterUrl = pickFirstUrl([data.movieposter], prefLang, false)
    backdrops = pickMultipleUrls([data.moviebackground, data.moviethumb], prefLang, true, 5)
    tmdbId = parseInt(String(data.tmdb_id || '0'), 10) || 0
  } else {
    logoUrl = pickFirstUrl([data.hdtvlogo, data.clearlogo], prefLang, false)
    posterUrl = pickFirstUrl([data.tvposter], prefLang, false)
    backdrops = pickMultipleUrls([data.showbackground, data.tvthumb], prefLang, true, 5)
  }

  return {
    externalId: mediaType + ':' + targetId,
    tmdbId: tmdbId,
    mediaType: mediaType,
    title: String(data.name || req.cleanTitle || '').trim(),
    posterUrl: posterUrl,
    backdropUrls: backdrops,
    logoUrl: logoUrl,
  }
}

module.exports = {
  search: search,
  getDetail: getDetail,
}
