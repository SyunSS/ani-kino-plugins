/**
 * AniKino 官方刮削插件：AniList
 * 基于 AniList 官方 GraphQL v2 API（https://graphql.anilist.co），免 API Key 开箱即用。
 * 特色：提供高清横幅剧照（bannerImage）、角色声优与高质量动漫元数据，适合与 Bangumi / TMDB 搭配。
 */

function getEndpoint(cfg) {
  var u = (cfg && cfg.apiUrl ? String(cfg.apiUrl) : '').trim()
  return u || 'https://graphql.anilist.co'
}

/** 通过宿主发送 GraphQL 查询，同时检查 HTTP 状态和 GraphQL errors。 */
function gqlRequest(query, variables, req) {
  var resp = anikino.http.request({
    method: 'POST',
    url: getEndpoint(req.config),
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ query: query, variables: variables }),
    timeoutMs: 15000,
    proxyUrl: req.proxyUrl || '',
  })
  if (!resp || resp.status < 200 || resp.status >= 300) {
    throw new Error('AniList 请求失败（HTTP ' + (resp ? resp.status : 0) + '）')
  }
  var parsed = JSON.parse(resp.body || '{}')
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error('AniList GraphQL 错误：' + (parsed.errors[0].message || '未知错误'))
  }
  return parsed.data || {}
}

/** 把简介 HTML 转为纯文本，保留换行并处理常见实体。 */
function stripHtml(raw) {
  if (!raw) return ''
  return String(raw)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .trim()
}

/** 把 AniList 的日期对象转成日期字符串，缺失月或日时使用 01。 */
function formatDate(d) {
  if (!d || !d.year) return ''
  var y = String(d.year)
  var m = d.month ? (d.month < 10 ? '0' + d.month : String(d.month)) : '01'
  var day = d.day ? (d.day < 10 ? '0' + d.day : String(d.day)) : '01'
  return y + '-' + m + '-' + day
}

/** 按配置选择主标题，原名优先使用 native 字段。 */
function pickTitle(titleObj, cfg) {
  if (!titleObj) return { title: '', originalTitle: '' }
  var nativeTitle = (titleObj.native || '').trim()
  var romaji = (titleObj.romaji || '').trim()
  var english = (titleObj.english || '').trim()
  var pref = (cfg && cfg.titleLanguage ? String(cfg.titleLanguage) : 'native').toLowerCase()
  var main = nativeTitle || romaji || english
  if (pref === 'english') {
    main = english || romaji || nativeTitle
  } else if (pref === 'romaji') {
    main = romaji || nativeTitle || english
  }
  return {
    title: main,
    originalTitle: nativeTitle || romaji || english,
  }
}

/** 把 AniList 的番剧格式映射为宿主的 movie 或 series。 */
function inferMediaType(format, fallback) {
  if (format === 'MOVIE') return 'movie'
  if (format === 'TV' || format === 'TV_SHORT' || format === 'ONA' || format === 'OVA' || format === 'SPECIAL') {
    return 'series'
  }
  return fallback === 'movie' ? 'movie' : 'series'
}

/**
 * 搜索候选作品
 */
function search(req) {
  var q = (req.query || '').trim()
  if (!q) return []

  var gql = [
    'query ($search: String, $year: Int) {',
    '  Page(page: 1, perPage: 12) {',
    '    media(search: $search, type: ANIME, seasonYear: $year, sort: SEARCH_MATCH) {',
    '      id',
    '      format',
    '      title { native romaji english }',
    '      startDate { year month day }',
    '      averageScore',
    '      description(asHtml: false)',
    '      coverImage { extraLarge large }',
    '    }',
    '  }',
    '}',
  ].join('\n')

  var vars = { search: q }
  if (req.year && Number(req.year) > 1900) {
    vars.year = Number(req.year)
  }

  var data = gqlRequest(gql, vars, req)
  var list = data.Page && Array.isArray(data.Page.media) ? data.Page.media : []

  // 若按年份未搜到结果，去掉年份再宽搜一次
  if (list.length === 0 && vars.year) {
    delete vars.year
    data = gqlRequest(gql, vars, req)
    list = data.Page && Array.isArray(data.Page.media) ? data.Page.media : []
  }

  var out = []
  for (var i = 0; i < list.length; i++) {
    var m = list[i]
    if (!m || !m.id) continue
    var names = pickTitle(m.title, req.config)
    var aired = formatDate(m.startDate)
    var poster = (m.coverImage && (m.coverImage.extraLarge || m.coverImage.large)) || ''
    out.push({
      externalId: String(m.id),
      mediaType: inferMediaType(m.format, req.mediaType),
      title: names.title,
      originalTitle: names.originalTitle,
      year: (m.startDate && m.startDate.year) || 0,
      premiered: aired,
      overview: stripHtml(m.description),
      rating: m.averageScore ? Number(m.averageScore) / 10 : 0,
      posterUrl: poster,
    })
  }
  return out
}

/**
 * 拉取详情、横幅剧照、角色声优与流媒体分集标题
 */
function getDetail(req) {
  var id = parseInt(String(req.externalId || '').trim(), 10)
  if (!id || isNaN(id)) {
    throw new Error('无效的 AniList ID')
  }

  var gql = [
    'query ($id: Int) {',
    '  Media(id: $id, type: ANIME) {',
    '    id',
    '    format',
    '    title { native romaji english }',
    '    startDate { year month day }',
    '    averageScore',
    '    duration',
    '    episodes',
    '    genres',
    '    description(asHtml: false)',
    '    coverImage { extraLarge large }',
    '    bannerImage',
    '    streamingEpisodes { title thumbnail }',
    '    staff(perPage: 10) {',
    '      edges {',
    '        role',
    '        node { name { native full } }',
    '      }',
    '    }',
    '    characters(sort: [ROLE, RELEVANCE], perPage: 16) {',
    '      edges {',
    '        node { name { native full } image { large medium } }',
    '        voiceActors(language: JAPANESE, sort: RELEVANCE) {',
    '          name { native full }',
    '          image { large medium }',
    '        }',
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n')

  var data = gqlRequest(gql, { id: id }, req)
  var m = data.Media
  if (!m) {
    throw new Error('未找到 AniList 条目 #' + id)
  }

  var names = pickTitle(m.title, req.config)
  var mediaType = inferMediaType(m.format, req.mediaType)
  var aired = formatDate(m.startDate)
  var poster = (m.coverImage && (m.coverImage.extraLarge || m.coverImage.large)) || ''
  var backdrops = []
  if (m.bannerImage) backdrops.push(m.bannerImage)
  if (poster && backdrops.length === 0) backdrops.push(poster)

  // 提取导演
  var director = ''
  if (m.staff && Array.isArray(m.staff.edges)) {
    for (var s = 0; s < m.staff.edges.length; s++) {
      var edge = m.staff.edges[s]
      if (!edge || !edge.role) continue
      if (String(edge.role).toLowerCase().indexOf('director') >= 0 && edge.node && edge.node.name) {
        director = (edge.node.name.native || edge.node.name.full || '').trim()
        if (director) break
      }
    }
  }

  // 提取角色与声优
  var actors = []
  if (m.characters && Array.isArray(m.characters.edges)) {
    for (var c = 0; c < m.characters.edges.length; c++) {
      var ce = m.characters.edges[c]
      if (!ce || !ce.node) continue
      var roleName = (ce.node.name && (ce.node.name.native || ce.node.name.full)) || ''
      var va = Array.isArray(ce.voiceActors) && ce.voiceActors.length > 0 ? ce.voiceActors[0] : null
      var vaName = va && va.name ? (va.name.native || va.name.full || '').trim() : ''
      var thumb =
        (va && va.image && (va.image.large || va.image.medium)) ||
        (ce.node.image && (ce.node.image.large || ce.node.image.medium)) ||
        ''
      var displayName = vaName || roleName
      if (!displayName) continue
      actors.push({
        name: displayName,
        role: vaName ? roleName : '',
        thumb: thumb,
        type: 'Actor',
      })
    }
  }

  // 提取流媒体单集标题与缩略图（格式通常为 "Episode 1 - Title"）
  var episodes = []
  if (mediaType === 'series' && Array.isArray(m.streamingEpisodes)) {
    for (var e = 0; e < m.streamingEpisodes.length; e++) {
      var se = m.streamingEpisodes[e]
      if (!se || !se.title) continue
      var epNum = e + 1
      var epTitle = String(se.title).trim()
      var match = epTitle.match(/Episode\s+(\d+(?:\.\d+)?)\s*[-–:]?\s*(.*)$/i)
      if (match) {
        epNum = parseFloat(match[1])
        if (match[2] && match[2].trim()) {
          epTitle = match[2].trim()
        }
      }
      episodes.push({
        season: 1,
        episode: epNum,
        title: epTitle,
        runtime: m.duration ? m.duration + '分钟' : '',
        thumbUrl: se.thumbnail || '',
        seasonTitle: '第 1 季',
      })
    }
  }

  return {
    externalId: String(m.id),
    mediaType: mediaType,
    title: names.title,
    originalTitle: names.originalTitle,
    plot: stripHtml(m.description),
    rating: m.averageScore ? Number(m.averageScore) / 10 : 0,
    year: (m.startDate && m.startDate.year) || 0,
    premiered: aired,
    runtime: Number(m.duration || 0),
    genres: Array.isArray(m.genres) ? m.genres : [],
    director: director,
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
