/**
 * AniKino 官方刮削插件：Bangumi（番组计划）
 * 基于 Bangumi 官方公开 API v0（https://api.bgm.tv/v0），国内直连、免 API Key 开箱即用。
 *
 * 导出协议：
 *   - search(req): 搜索候选条目，返回统一候选数组
 *   - getDetail(req): 拉取条目详情、角色声优与全部单集信息，返回 ScrapedDetail
 */

function getApiBase(cfg) {
  var base = (cfg && cfg.apiBase ? String(cfg.apiBase) : '').trim()
  if (!base) {
    base = 'https://api.bgm.tv'
  }
  return base.replace(/\/+$/, '')
}

/** 为公开和鉴权请求组装请求头，仅在提交 JSON 时设置内容类型。 */
function buildHeaders(cfg, isJsonPost) {
  var headers = {
    Accept: 'application/json',
  }
  if (isJsonPost) {
    headers['Content-Type'] = 'application/json'
  }
  var token = (cfg && cfg.accessToken ? String(cfg.accessToken) : '').trim()
  if (token) {
    headers.Authorization = 'Bearer ' + token
  }
  return headers
}

/** 通过宿主发起 Bangumi 请求，并把 HTTP 失败转为插件错误。 */
function httpJson(method, url, req, bodyObj) {
  var opts = {
    method: method,
    url: url,
    headers: buildHeaders(req.config, bodyObj !== undefined),
    timeoutMs: 15000,
    proxyUrl: req.proxyUrl || '',
  }
  if (bodyObj !== undefined) {
    opts.body = JSON.stringify(bodyObj)
  }
  var resp = anikino.http.request(opts)
  if (!resp || resp.status < 200 || resp.status >= 300) {
    throw new Error('Bangumi API 请求失败（HTTP ' + (resp ? resp.status : 0) + '）')
  }
  return JSON.parse(resp.body || '{}')
}

/** 提取日期开头的四位年份，缺少有效年份时返回 0。 */
function parseYear(dateStr) {
  if (!dateStr) return 0
  var m = String(dateStr).match(/^(\d{4})/)
  return m ? parseInt(m[1], 10) : 0
}

/** 按设置优先保留中文译名或原名，同时返回原始标题。 */
function pickTitle(subject, cfg) {
  var cn = (subject.name_cn || '').trim()
  var orig = (subject.name || '').trim()
  var preferOrig = cfg && String(cfg.preferOriginalTitle) === 'true'
  if (preferOrig) {
    return {
      title: orig || cn,
      originalTitle: orig || cn,
    }
  }
  return {
    title: cn || orig,
    originalTitle: orig,
  }
}

/** 从大图到网格缩略图依次选择可用海报。 */
function pickPoster(images) {
  if (!images) return ''
  return images.large || images.common || images.medium || images.grid || ''
}

/** 根据条目平台和类别识别电影或剧集，信息不足时沿用搜索类型。 */
function inferMediaType(subject, fallbackType) {
  var platform = String(subject.platform || '').toLowerCase()
  if (platform.indexOf('剧场版') >= 0 || platform.indexOf('电影') >= 0 || platform === 'movie') {
    return 'movie'
  }
  var totalEps = Number(subject.total_episodes || subject.eps || 0)
  if (totalEps === 1 && (platform.indexOf('ova') >= 0 || fallbackType === 'movie')) {
    return 'movie'
  }
  if (fallbackType === 'movie' && totalEps <= 1) {
    return 'movie'
  }
  return 'series'
}

/** 按别名查找资料框字段，兼容单个文本值和多值数组。 */
function extractInfoboxValue(infobox, keys) {
  if (!Array.isArray(infobox)) return ''
  for (var i = 0; i < infobox.length; i++) {
    var entry = infobox[i]
    if (!entry || !entry.key) continue
    var k = String(entry.key).trim()
    for (var j = 0; j < keys.length; j++) {
      if (k === keys[j]) {
        if (typeof entry.value === 'string') {
          return entry.value.trim()
        }
        if (Array.isArray(entry.value)) {
          var parts = []
          for (var m = 0; m < entry.value.length; m++) {
            var v = entry.value[m]
            if (v && v.v) parts.push(String(v.v).trim())
          }
          return parts.join(' / ')
        }
      }
    }
  }
  return ''
}

/** 把时分秒或带分钟单位的资料转换为宿主使用的分钟数。 */
function parseMinutes(str) {
  if (!str) return 0
  var s = String(str)
  // 支持 "00:24:00" 或 "24分钟" / "24m"
  var hms = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (hms) {
    return parseInt(hms[1], 10) * 60 + parseInt(hms[2], 10)
  }
  var num = s.match(/(\d+)/)
  return num ? parseInt(num[1], 10) : 0
}

/** 统一大小写和空白，保留季号、标点及副标题以区分正片和衍生节目。 */
function normalizeTitle(title) {
  return String(title || '').trim().replace(/\s+/g, ' ').toLowerCase()
}

/** 搜索候选作品，优先返回标题和年份都匹配的条目。 */
function search(req) {
  var query = (req.query || '').trim()
  if (!query) return []

  var base = getApiBase(req.config)
  // Bangumi SubjectType: 2=动画, 6=三次元（电影/日剧/美剧等）
  var filter = {
    type: [2, 6],
  }
  var yr = Number(req.year)
  if (yr > 1900) {
    filter.air_date = ['>=' + (yr - 1) + '-01-01', '<=' + (yr + 1) + '-12-31']
  }

  var payload = {
    keyword: query,
    sort: 'match',
    filter: filter,
  }

  var data = httpJson('POST', base + '/v0/search/subjects?limit=12&offset=0', req, payload)
  var list = Array.isArray(data.data) ? data.data : []

  // 若带年份过滤未命中，去掉年份再宽搜一次提升命中率
  if (list.length === 0 && filter.air_date) {
    delete filter.air_date
    data = httpJson('POST', base + '/v0/search/subjects?limit=12&offset=0', req, payload)
    list = Array.isArray(data.data) ? data.data : []
  }

  // 自动刮削采用首条候选。匹配时同时看中文名和原名，不受显示语言设置影响。
  var keyword = normalizeTitle(query)
  var exactYear = []
  var exactTitle = []
  var others = []
  for (var i = 0; i < list.length; i++) {
    var s = list[i]
    if (!s || !s.id) continue
    var names = pickTitle(s, req.config)
    var aired = (s.date || '').trim()
    var item = {
      externalId: String(s.id),
      mediaType: inferMediaType(s, req.mediaType),
      title: names.title,
      originalTitle: names.originalTitle,
      year: parseYear(aired),
      premiered: aired,
      overview: (s.summary || '').trim(),
      rating: Number(s.rating && s.rating.score ? s.rating.score : s.score || 0),
      posterUrl: pickPoster(s.images) || (s.image || ''),
    }
    if (normalizeTitle(s.name_cn) === keyword || normalizeTitle(s.name) === keyword) {
      if (yr > 1900 && item.year === yr) exactYear.push(item)
      else exactTitle.push(item)
    } else {
      others.push(item)
    }
  }
  // 同一组保持 Bangumi 的相关性顺序，未精确匹配时仍能按原排序手动选择。
  return exactYear.concat(exactTitle, others)
}

/**
 * 拉取条目详情、声优角色与全部分集信息
 */
function getDetail(req) {
  var subjectId = String(req.externalId || '').trim()
  if (!subjectId) {
    throw new Error('缺少 Bangumi 条目 ID')
  }

  var base = getApiBase(req.config)
  var subject = httpJson('GET', base + '/v0/subjects/' + encodeURIComponent(subjectId), req)
  var names = pickTitle(subject, req.config)
  var mediaType = inferMediaType(subject, req.mediaType)
  var aired = (subject.date || '').trim()
  var posterUrl = pickPoster(subject.images)

  // 提取标签作为类型（取前 6 个高权重标签）
  var genres = []
  if (Array.isArray(subject.tags)) {
    for (var i = 0; i < subject.tags.length && genres.length < 6; i++) {
      var tagName = subject.tags[i] && subject.tags[i].name ? String(subject.tags[i].name).trim() : ''
      if (tagName && genres.indexOf(tagName) < 0) {
        genres.push(tagName)
      }
    }
  }

  var director = extractInfoboxValue(subject.infobox, ['导演', '监督', '总导演', '总监督'])
  var runtime = parseMinutes(extractInfoboxValue(subject.infobox, ['片长', '时长']))

  // 拉取主要角色与声优（失败不影响主流程）
  var actors = []
  try {
    var chars = httpJson('GET', base + '/v0/subjects/' + encodeURIComponent(subjectId) + '/characters', req)
    if (Array.isArray(chars)) {
      for (var c = 0; c < chars.length && actors.length < 16; c++) {
        var ch = chars[c]
        if (!ch) continue
        var cvName = ''
        var cvThumb = ''
        if (Array.isArray(ch.actors) && ch.actors.length > 0 && ch.actors[0]) {
          cvName = (ch.actors[0].name || '').trim()
          cvThumb = pickPoster(ch.actors[0].images)
        }
        var roleName = (ch.name || '').trim()
        var displayName = cvName || roleName
        if (!displayName) continue
        actors.push({
          name: displayName,
          role: cvName ? roleName : (ch.relation || ''),
          thumb: cvThumb || pickPoster(ch.images),
          type: 'Actor',
        })
      }
    }
  } catch (e) {
    anikino.log.warn('获取 Bangumi 角色列表失败：' + e)
  }

  // 拉取单集列表（正片 type=0 归入第 1 季，SP type=1 归入第 0 季，最多分页 300 集）
  var episodes = []
  if (mediaType === 'series') {
    try {
      var offset = 0
      var limit = 100
      for (var page = 0; page < 3; page++) {
        var epResp = httpJson(
          'GET',
          base + '/v0/episodes?subject_id=' + encodeURIComponent(subjectId) + '&limit=' + limit + '&offset=' + offset,
          req
        )
        var epList = Array.isArray(epResp.data) ? epResp.data : []
        for (var eIdx = 0; eIdx < epList.length; eIdx++) {
          var ep = epList[eIdx]
          if (!ep) continue
          // Bangumi episode type: 0=本篇, 1=SP, 2=OP, 3=ED
          if (ep.type !== 0 && ep.type !== 1) continue
          var epNum = Number(ep.ep || ep.sort || 0)
          if (epNum <= 0) continue
          var epTitle = (ep.name_cn || '').trim() || (ep.name || '').trim()
          var durMin = parseMinutes(ep.duration)
          episodes.push({
            season: ep.type === 1 ? 0 : 1,
            episode: epNum,
            title: epTitle,
            overview: (ep.desc || '').trim(),
            aired: (ep.airdate || '').trim(),
            runtime: durMin > 0 ? durMin + '分钟' : '',
            seasonTitle: ep.type === 1 ? '特别篇' : '第 1 季',
          })
          if (runtime <= 0 && durMin > 0) {
            runtime = durMin
          }
        }
        if (epList.length < limit) break
        offset += limit
      }
    } catch (e) {
      anikino.log.warn('获取 Bangumi 分集列表失败：' + e)
    }
  }

  return {
    externalId: subjectId,
    mediaType: mediaType,
    title: names.title,
    originalTitle: names.originalTitle,
    plot: (subject.summary || '').trim(),
    rating: Number(subject.rating && subject.rating.score ? subject.rating.score : 0),
    year: parseYear(aired),
    premiered: aired,
    runtime: runtime,
    genres: genres,
    director: director,
    actors: actors,
    posterUrl: posterUrl,
    backdropUrls: posterUrl ? [posterUrl] : [],
    seasons:
      mediaType === 'series'
        ? [
            {
              season: 1,
              title: names.title,
              plot: (subject.summary || '').trim(),
              premiered: aired,
              year: parseYear(aired),
            },
          ]
        : [],
    episodes: episodes,
  }
}

module.exports = {
  search: search,
  getDetail: getDetail,
}
