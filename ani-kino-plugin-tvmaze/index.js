/**
 * AniKino 官方刮削插件：TVmaze
 * 基于 TVmaze 官方公开 REST API（https://api.tvmaze.com），免 API Key 开箱即用。
 * 特色：欧美剧/英剧/综艺更新极快，支持完整分季、单集简介、首播日与单集高清剧照。
 */

/** 读取配置中的 API 地址，去掉尾部斜杠后用于拼接接口路径。 */
function getApiBase(cfg) {
  var base = (cfg && cfg.apiBase ? String(cfg.apiBase) : '').trim()
  if (!base) base = 'https://api.tvmaze.com'
  return base.replace(/\/+$/, '')
}

/** 通过宿主读取 TVmaze JSON，HTTP 失败时返回明确的错误。 */
function getJson(url, req) {
  var resp = anikino.http.request({
    method: 'GET',
    url: url,
    headers: { Accept: 'application/json' },
    timeoutMs: 15000,
    proxyUrl: req.proxyUrl || '',
  })
  if (!resp || resp.status < 200 || resp.status >= 300) {
    throw new Error('TVmaze API 请求失败（HTTP ' + (resp ? resp.status : 0) + '）')
  }
  return JSON.parse(resp.body || 'null')
}

/** 把简介 HTML 转为纯文本，保留换行并处理常见实体。 */
function stripHtml(raw) {
  if (!raw) return ''
  return String(raw)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()
}

/** 提取日期开头的四位年份，缺少有效年份时返回 0。 */
function parseYear(dateStr) {
  if (!dateStr) return 0
  var m = String(dateStr).match(/^(\d{4})/)
  return m ? parseInt(m[1], 10) : 0
}

/** 优先选用原尺寸图片，缺失时使用中等尺寸。 */
function pickImage(img) {
  if (!img) return ''
  return img.original || img.medium || ''
}

/**
 * 搜索剧集候选
 */
function search(req) {
  var q = (req.query || '').trim()
  if (!q) return []

  var base = getApiBase(req.config)
  var list = getJson(base + '/search/shows?q=' + encodeURIComponent(q), req)
  if (!Array.isArray(list)) return []

  var out = []
  for (var i = 0; i < list.length && out.length < 12; i++) {
    var show = list[i] && list[i].show
    if (!show || !show.id) continue
    var aired = (show.premiered || '').trim()
    out.push({
      externalId: String(show.id),
      mediaType: 'series',
      title: (show.name || '').trim(),
      originalTitle: (show.name || '').trim(),
      year: parseYear(aired),
      premiered: aired,
      overview: stripHtml(show.summary),
      rating: show.rating && show.rating.average ? Number(show.rating.average) : 0,
      posterUrl: pickImage(show.image),
    })
  }
  return out
}

/**
 * 拉取剧集详情、演职员、高清剧照与全部分集
 */
function getDetail(req) {
  var id = String(req.externalId || '').trim()
  if (!id) {
    throw new Error('缺少 TVmaze Show ID')
  }

  var base = getApiBase(req.config)
  var show = getJson(
    base + '/shows/' + encodeURIComponent(id) + '?embed[]=episodes&embed[]=cast&embed[]=seasons&embed[]=images',
    req
  )
  if (!show || !show.id) {
    throw new Error('未找到 TVmaze 剧集 #' + id)
  }

  var aired = (show.premiered || '').trim()
  var poster = pickImage(show.image)
  var backdrops = []
  var logoUrl = ''

  var embedded = show._embedded || {}
  if (Array.isArray(embedded.images)) {
    for (var im = 0; im < embedded.images.length; im++) {
      var img = embedded.images[im]
      var origUrl = img && img.resolutions && img.resolutions.original && img.resolutions.original.url
      if (!origUrl) continue
      if (img.type === 'background' && backdrops.length < 5) {
        backdrops.push(origUrl)
      } else if (img.type === 'poster' && !poster) {
        poster = origUrl
      } else if (img.type === 'banner' && !logoUrl && backdrops.length < 5) {
        backdrops.push(origUrl)
      }
    }
  }
  if (backdrops.length === 0 && poster) {
    backdrops.push(poster)
  }

  var actors = []
  if (Array.isArray(embedded.cast)) {
    for (var c = 0; c < embedded.cast.length && actors.length < 16; c++) {
      var entry = embedded.cast[c]
      var person = entry && entry.person
      if (!person || !person.name) continue
      var charName = entry.character && entry.character.name ? String(entry.character.name).trim() : ''
      actors.push({
        name: String(person.name).trim(),
        role: charName,
        thumb: pickImage(person.image) || pickImage(entry.character && entry.character.image),
        type: 'Actor',
      })
    }
  }

  var seasons = []
  var seasonNameMap = {}
  if (Array.isArray(embedded.seasons)) {
    for (var s = 0; s < embedded.seasons.length; s++) {
      var se = embedded.seasons[s]
      if (!se || !se.number) continue
      var sTitle = (se.name || '').trim() || ('第 ' + se.number + ' 季')
      seasonNameMap[se.number] = sTitle
      seasons.push({
        season: Number(se.number),
        title: sTitle,
        plot: stripHtml(se.summary),
        premiered: (se.premiereDate || '').trim(),
        year: parseYear(se.premiereDate),
      })
    }
  }

  var episodes = []
  if (Array.isArray(embedded.episodes)) {
    for (var e = 0; e < embedded.episodes.length; e++) {
      var ep = embedded.episodes[e]
      if (!ep) continue
      var sNum = Number(ep.season || 1)
      var eNum = Number(ep.number || 0)
      if (eNum <= 0) continue
      episodes.push({
        season: sNum,
        episode: eNum,
        title: (ep.name || '').trim(),
        overview: stripHtml(ep.summary),
        aired: (ep.airdate || '').trim(),
        runtime: ep.runtime ? ep.runtime + '分钟' : '',
        thumbUrl: pickImage(ep.image),
        seasonTitle: seasonNameMap[sNum] || ('第 ' + sNum + ' 季'),
      })
    }
  }

  return {
    externalId: String(show.id),
    mediaType: 'series',
    title: (show.name || '').trim(),
    originalTitle: (show.name || '').trim(),
    plot: stripHtml(show.summary),
    rating: show.rating && show.rating.average ? Number(show.rating.average) : 0,
    year: parseYear(aired),
    premiered: aired,
    runtime: Number(show.averageRuntime || show.runtime || 0),
    genres: Array.isArray(show.genres) ? show.genres : [],
    actors: actors,
    posterUrl: poster,
    backdropUrls: backdrops,
    logoUrl: logoUrl,
    seasons: seasons,
    episodes: episodes,
  }
}

module.exports = {
  search: search,
  getDetail: getDetail,
}
