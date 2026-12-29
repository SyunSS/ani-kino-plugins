/**
 * AniKino 官方刮削插件：MyAnimeList (Jikan v4)
 * 基于 Jikan v4 公开 REST API（https://api.jikan.moe/v4），免 API Key 开箱即用。
 */

/** 读取配置中的 API 地址，去掉尾部斜杠后用于拼接接口路径。 */
function getApiBase(cfg) {
  var base = (cfg && cfg.apiBase ? String(cfg.apiBase) : '').trim()
  if (!base) base = 'https://api.jikan.moe/v4'
  return base.replace(/\/+$/, '')
}

/** 通过宿主请求 Jikan JSON，并向调用方报告 HTTP 错误。 */
function getJson(url, req) {
  var resp = anikino.http.request({
    method: 'GET',
    url: url,
    headers: { Accept: 'application/json' },
    timeoutMs: 15000,
    proxyUrl: req.proxyUrl || '',
  })
  if (!resp || resp.status < 200 || resp.status >= 300) {
    throw new Error('Jikan (MAL) 请求失败（HTTP ' + (resp ? resp.status : 0) + '）')
  }
  return JSON.parse(resp.body || '{}')
}

/** 从发行时间中截取日期部分，忽略时区和具体时间。 */
function parseDatePrefix(iso) {
  if (!iso) return ''
  var m = String(iso).match(/^(\d{4}-\d{2}-\d{2})/)
  return m ? m[1] : ''
}

/** 把 Jikan 的小时和分钟文本合并为整数分钟。 */
function parseMinutes(dur) {
  if (!dur) return 0
  var s = String(dur)
  var hr = s.match(/(\d+)\s*hr/i)
  var mn = s.match(/(\d+)\s*min/i)
  return (hr ? parseInt(hr[1], 10) * 60 : 0) + (mn ? parseInt(mn[1], 10) : 0)
}

/** 根据首选语言挑选 MAL 标题，并保留日文原名。 */
function pickTitle(item, cfg) {
  var def = (item.title || '').trim()
  var jp = (item.title_japanese || '').trim()
  var en = (item.title_english || '').trim()
  var pref = (cfg && cfg.titleLanguage ? String(cfg.titleLanguage) : 'default').toLowerCase()
  var main = def || jp || en
  if (pref === 'japanese') {
    main = jp || def || en
  } else if (pref === 'english') {
    main = en || def || jp
  }
  return {
    title: main,
    originalTitle: jp || def,
  }
}

/** 优先从 JPEG 图组挑选大图，JPEG 图组缺失时使用 WebP 图组。 */
function pickPoster(images) {
  if (!images) return ''
  var jpg = images.jpg || images.webp || {}
  return jpg.large_image_url || jpg.image_url || ''
}

/** 把 MAL 的发行类别映射为电影或剧集。 */
function inferMediaType(malType, fallback) {
  var t = String(malType || '').toLowerCase()
  if (t === 'movie') return 'movie'
  if (t === 'tv' || t === 'ova' || t === 'ona' || t === 'special') return 'series'
  return fallback === 'movie' ? 'movie' : 'series'
}

/**
 * 搜索候选动漫
 */
function search(req) {
  var q = (req.query || '').trim()
  if (!q) return []

  var base = getApiBase(req.config)
  var data = getJson(base + '/anime?q=' + encodeURIComponent(q) + '&limit=12', req)
  var list = Array.isArray(data.data) ? data.data : []

  var out = []
  for (var i = 0; i < list.length; i++) {
    var a = list[i]
    if (!a || !a.mal_id) continue
    var names = pickTitle(a, req.config)
    var aired = parseDatePrefix(a.aired && a.aired.from)
    out.push({
      externalId: String(a.mal_id),
      mediaType: inferMediaType(a.type, req.mediaType),
      title: names.title,
      originalTitle: names.originalTitle,
      year: Number(a.year || 0) || (aired ? parseInt(aired.slice(0, 4), 10) : 0),
      premiered: aired,
      overview: (a.synopsis || '').trim(),
      rating: Number(a.score || 0),
      posterUrl: pickPoster(a.images),
    })
  }
  return out
}

/**
 * 拉取详情、声优与分集标题
 */
function getDetail(req) {
  var id = String(req.externalId || '').trim()
  if (!id) throw new Error('缺少 MAL ID')

  var base = getApiBase(req.config)
  var resp = getJson(base + '/anime/' + encodeURIComponent(id) + '/full', req)
  var a = resp.data
  if (!a || !a.mal_id) throw new Error('未找到 MAL 条目 #' + id)

  var names = pickTitle(a, req.config)
  var mediaType = inferMediaType(a.type, req.mediaType)
  var aired = parseDatePrefix(a.aired && a.aired.from)
  var poster = pickPoster(a.images)
  var backdrops = []
  if (a.trailer && a.trailer.images && a.trailer.images.maximum_image_url) {
    backdrops.push(a.trailer.images.maximum_image_url)
  }
  if (backdrops.length === 0 && poster) backdrops.push(poster)

  var genres = []
  var rawGenres = (a.genres || []).concat(a.themes || [])
  for (var g = 0; g < rawGenres.length && genres.length < 6; g++) {
    if (rawGenres[g] && rawGenres[g].name && genres.indexOf(rawGenres[g].name) < 0) {
      genres.push(rawGenres[g].name)
    }
  }

  // 拉取角色与日语声优
  var actors = []
  try {
    var chResp = getJson(base + '/anime/' + encodeURIComponent(id) + '/characters', req)
    var chList = Array.isArray(chResp.data) ? chResp.data : []
    for (var c = 0; c < chList.length && actors.length < 16; c++) {
      var entry = chList[c]
      if (!entry || !entry.character) continue
      var roleName = (entry.character.name || '').trim()
      var vaName = ''
      var vaThumb = ''
      if (Array.isArray(entry.voice_actors)) {
        for (var v = 0; v < entry.voice_actors.length; v++) {
          var va = entry.voice_actors[v]
          if (va && va.language === 'Japanese' && va.person) {
            vaName = (va.person.name || '').trim()
            vaThumb = pickPoster(va.person.images)
            break
          }
        }
      }
      var displayName = vaName || roleName
      if (!displayName) continue
      actors.push({
        name: displayName,
        role: vaName ? roleName : (entry.role || ''),
        thumb: vaThumb || pickPoster(entry.character.images),
        type: 'Actor',
      })
    }
  } catch (e) {
    anikino.log.warn('拉取 MAL 角色列表失败：' + e)
  }

  // 拉取分集标题与首播日期
  var episodes = []
  if (mediaType === 'series') {
    try {
      var epResp = getJson(base + '/anime/' + encodeURIComponent(id) + '/episodes?page=1', req)
      var epList = Array.isArray(epResp.data) ? epResp.data : []
      for (var eIdx = 0; eIdx < epList.length; eIdx++) {
        var ep = epList[eIdx]
        if (!ep || !ep.mal_id) continue
        episodes.push({
          season: 1,
          episode: Number(ep.mal_id),
          title: (ep.title || ep.title_japanese || '').trim(),
          aired: parseDatePrefix(ep.aired),
          seasonTitle: '第 1 季',
        })
      }
    } catch (e) {
      anikino.log.warn('拉取 MAL 分集列表失败：' + e)
    }
  }

  return {
    externalId: String(a.mal_id),
    mediaType: mediaType,
    title: names.title,
    originalTitle: names.originalTitle,
    plot: (a.synopsis || '').trim(),
    rating: Number(a.score || 0),
    year: Number(a.year || 0) || (aired ? parseInt(aired.slice(0, 4), 10) : 0),
    premiered: aired,
    runtime: parseMinutes(a.duration),
    genres: genres,
    actors: actors,
    posterUrl: poster,
    backdropUrls: backdrops,
    episodes: episodes,
  }
}

module.exports = {
  search: search,
  getDetail: getDetail,
}
