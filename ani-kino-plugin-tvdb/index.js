/**
 * AniKino 官方刮削插件：TheTVDB (v4)
 * 基于 TheTVDB 官方 v4 API（https://api4.thetvdb.com/v4），自动登录换取并缓存 JWT Token。
 * 支持剧集（series）与电影（movie）双类型，优先拉取中文翻译并自动回退英文。
 */

function getApiBase(cfg) {
  var base = (cfg && cfg.apiBase ? String(cfg.apiBase) : '').trim()
  if (!base) base = 'https://api4.thetvdb.com/v4'
  return base.replace(/\/+$/, '')
}

/** 读取 TVDB 翻译语言代码，缺省使用简体中文。 */
function getLangCode(cfg) {
  var l = (cfg && cfg.language ? String(cfg.language) : 'zho').trim().toLowerCase()
  return l || 'zho'
}

/** 复用尚在本地有效期内的登录令牌，必要时使用插件配置重新登录。 */
function getToken(req, forceRefresh) {
  var cfg = req.config || {}
  var apiKey = (cfg.apiKey ? String(cfg.apiKey) : '').trim()
  if (!apiKey) {
    throw new Error('请先在插件配置中填写 TVDB API Key')
  }
  var base = getApiBase(cfg)
  var cacheKey = 'jwt:' + base + ':' + apiKey.slice(0, 8)
  if (!forceRefresh) {
    var cached = anikino.kv.get(cacheKey)
    if (cached) {
      try {
        var obj = JSON.parse(cached)
        if (obj && obj.token && obj.exp && Date.now() < obj.exp) {
          return obj.token
        }
      } catch (e) {}
    }
  }

  var body = { apikey: apiKey }
  var pin = (cfg.pin ? String(cfg.pin) : '').trim()
  if (pin) body.pin = pin

  var resp = anikino.http.request({
    method: 'POST',
    url: base + '/login',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
    timeoutMs: 15000,
    proxyUrl: req.proxyUrl || '',
  })
  if (!resp || resp.status < 200 || resp.status >= 300) {
    throw new Error('TVDB 登录失败（HTTP ' + (resp ? resp.status : 0) + '），请检查 API Key')
  }
  var parsed = JSON.parse(resp.body || '{}')
  var token = parsed && parsed.data && parsed.data.token ? String(parsed.data.token) : ''
  if (!token) {
    throw new Error('TVDB 登录未返回有效 Token')
  }
  // 缓存 20 天（TVDB JWT 有效期 30 天）
  anikino.kv.set(cacheKey, JSON.stringify({ token: token, exp: Date.now() + 20 * 24 * 3600 * 1000 }))
  return token
}

/** 读取 TVDB 数据，收到 401 后刷新会话并重试一次。 */
function tvdbGet(path, req) {
  var base = getApiBase(req.config)
  var token = getToken(req, false)
  var resp = anikino.http.request({
    method: 'GET',
    url: base + path,
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/json',
    },
    timeoutMs: 15000,
    proxyUrl: req.proxyUrl || '',
  })
  if (resp && resp.status === 401) {
    token = getToken(req, true)
    resp = anikino.http.request({
      method: 'GET',
      url: base + path,
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/json',
      },
      timeoutMs: 15000,
      proxyUrl: req.proxyUrl || '',
    })
  }
  if (!resp || resp.status < 200 || resp.status >= 300) {
    throw new Error('TVDB 请求失败（HTTP ' + (resp ? resp.status : 0) + '）')
  }
  var parsed = JSON.parse(resp.body || '{}')
  return parsed.data
}

/** 提取日期开头的四位年份，缺少有效年份时返回 0。 */
function parseYear(dateStr) {
  if (!dateStr) return 0
  var m = String(dateStr).match(/^(\d{4})/)
  return m ? parseInt(m[1], 10) : 0
}

/** 优先选择指定语言的译文，再按备用语言顺序回退。 */
function pickTranslation(mapObj, lang) {
  if (!mapObj || typeof mapObj !== 'object') return ''
  return (
    mapObj[lang] ||
    mapObj.zho ||
    mapObj.zhtw ||
    mapObj.zh ||
    mapObj.eng ||
    mapObj.jpn ||
    ''
  )
}

/** 规范化 TVDB 艺术图地址，保留已完整的 HTTP 或 HTTPS URL。 */
function fixImageUrl(raw) {
  if (!raw) return ''
  var s = String(raw).trim()
  if (s.indexOf('http://') === 0 || s.indexOf('https://') === 0) return s
  if (s.charAt(0) === '/') return 'https://artworks.thetvdb.com' + s
  return 'https://artworks.thetvdb.com/' + s
}

/**
 * 搜索候选条目
 */
function search(req) {
  var q = (req.query || '').trim()
  if (!q) return []

  var lang = getLangCode(req.config)
  var url = '/search?query=' + encodeURIComponent(q) + '&limit=12'
  if (req.mediaType === 'movie') {
    url += '&type=movie'
  } else if (req.mediaType === 'series') {
    url += '&type=series'
  }
  if (req.year && Number(req.year) > 1900) {
    url += '&year=' + Number(req.year)
  }

  var list = tvdbGet(url, req)
  if (!Array.isArray(list)) return []

  var out = []
  for (var i = 0; i < list.length && out.length < 12; i++) {
    var item = list[i]
    if (!item) continue
    var rawType = String(item.type || '').toLowerCase()
    if (rawType !== 'series' && rawType !== 'movie') continue
    var tvdbId = String(item.tvdb_id || item.id || '').replace(/^(series|movie)-/i, '')
    if (!tvdbId) continue

    var title = pickTranslation(item.translations, lang) || (item.name || '').trim()
    var overview = pickTranslation(item.overviews, lang) || (item.overview || '').trim()
    var aired = (item.first_air_time || '').trim()
    var yr = Number(item.year || 0) || parseYear(aired)

    out.push({
      externalId: rawType + ':' + tvdbId,
      mediaType: rawType === 'movie' ? 'movie' : 'series',
      title: String(title).trim(),
      originalTitle: (item.name || '').trim(),
      year: yr,
      premiered: aired,
      overview: String(overview).trim(),
      rating: 0,
      posterUrl: fixImageUrl(item.image_url || item.thumbnail),
    })
  }
  return out
}

/**
 * 拉取剧集或电影详情、中文翻译、高清艺术图与全部分集
 */
function getDetail(req) {
  var rawId = String(req.externalId || '').trim()
  if (!rawId) throw new Error('缺少 TVDB ID')

  var mediaType = req.mediaType === 'movie' ? 'movie' : 'series'
  var numId = rawId
  if (rawId.indexOf(':') > 0) {
    var parts = rawId.split(':')
    mediaType = parts[0] === 'movie' ? 'movie' : 'series'
    numId = parts[1]
  }
  var lang = getLangCode(req.config)
  var basePath = mediaType === 'movie' ? '/movies/' : '/series/'
  var data = tvdbGet(basePath + encodeURIComponent(numId) + '/extended', req)
  if (!data) throw new Error('未找到 TVDB 条目 #' + numId)

  // 尝试拉取中文翻译覆盖标题与简介
  var title = (data.name || '').trim()
  var originalTitle = title
  var plot = (data.overview || '').trim()
  try {
    var tr = tvdbGet(basePath + encodeURIComponent(numId) + '/translations/' + encodeURIComponent(lang), req)
    if (tr) {
      if (tr.name && String(tr.name).trim()) title = String(tr.name).trim()
      if (tr.overview && String(tr.overview).trim()) plot = String(tr.overview).trim()
    }
  } catch (e) {}

  var aired = (data.firstAired || data.year || '').toString().trim()
  var year = Number(data.year || 0) || parseYear(aired)

  // 分类解析艺术图：TVDB artworks type: 2/14=海报, 3/15=背景剧照, 23/25=ClearLogo
  var poster = fixImageUrl(data.image)
  var backdrops = []
  var logoUrl = ''
  if (Array.isArray(data.artworks)) {
    for (var a = 0; a < data.artworks.length; a++) {
      var art = data.artworks[a]
      if (!art || !art.image) continue
      var imgUrl = fixImageUrl(art.image)
      var t = Number(art.type || 0)
      if ((t === 3 || t === 15) && backdrops.length < 5) {
        backdrops.push(imgUrl)
      } else if ((t === 23 || t === 25) && !logoUrl) {
        logoUrl = imgUrl
      } else if ((t === 2 || t === 14) && !poster) {
        poster = imgUrl
      }
    }
  }
  if (backdrops.length === 0 && poster) backdrops.push(poster)

  var genres = []
  if (Array.isArray(data.genres)) {
    for (var g = 0; g < data.genres.length; g++) {
      if (data.genres[g] && data.genres[g].name) {
        genres.push(String(data.genres[g].name).trim())
      }
    }
  }

  var director = ''
  var actors = []
  if (Array.isArray(data.characters)) {
    for (var c = 0; c < data.characters.length; c++) {
      var ch = data.characters[c]
      if (!ch || !ch.personName) continue
      var pType = String(ch.peopleType || '').toLowerCase()
      if (pType === 'director' && !director) {
        director = String(ch.personName).trim()
        continue
      }
      if (actors.length < 16) {
        actors.push({
          name: String(ch.personName).trim(),
          role: (ch.name || '').trim(),
          thumb: fixImageUrl(ch.personImgURL || ch.image),
          type: 'Actor',
        })
      }
    }
  }

  // 拉取剧集分集（优先翻译语言，失败回退默认）
  var episodes = []
  if (mediaType === 'series') {
    var epData = null
    try {
      epData = tvdbGet('/series/' + encodeURIComponent(numId) + '/episodes/default/' + encodeURIComponent(lang) + '?page=0', req)
    } catch (e) {
      try {
        epData = tvdbGet('/series/' + encodeURIComponent(numId) + '/episodes/default?page=0', req)
      } catch (e2) {}
    }
    var epList = epData && Array.isArray(epData.episodes) ? epData.episodes : []
    for (var eIdx = 0; eIdx < epList.length; eIdx++) {
      var ep = epList[eIdx]
      if (!ep) continue
      var sNum = Number(ep.seasonNumber != null ? ep.seasonNumber : 1)
      var eNum = Number(ep.number || 0)
      if (eNum <= 0) continue
      episodes.push({
        season: sNum,
        episode: eNum,
        title: (ep.name || '').trim(),
        overview: (ep.overview || '').trim(),
        aired: (ep.aired || '').trim(),
        runtime: ep.runtime ? ep.runtime + '分钟' : '',
        thumbUrl: fixImageUrl(ep.image),
        seasonTitle: sNum === 0 ? '特别篇' : '第 ' + sNum + ' 季',
      })
    }
  }

  return {
    externalId: mediaType + ':' + numId,
    mediaType: mediaType,
    title: title,
    originalTitle: originalTitle,
    plot: plot,
    rating: 0,
    year: year,
    premiered: aired,
    runtime: Number(data.averageRuntime || data.runtime || 0),
    genres: genres,
    director: director,
    actors: actors,
    posterUrl: poster,
    backdropUrls: backdrops,
    logoUrl: logoUrl,
    episodes: episodes,
  }
}

module.exports = {
  search: search,
  getDetail: getDetail,
}
