/**
 * AniKino 官方在线字幕插件：OpenSubtitles (REST v1)
 * 基于官方 v1 API（https://api.opensubtitles.com/api/v1），欧美剧/电影/冷门老片覆盖最全。
 */

/** 读取配置中的 API 地址，去掉尾部斜杠后用于拼接接口路径。 */
function getApiBase(cfg) {
  var base = (cfg && cfg.apiBase ? String(cfg.apiBase) : '').trim()
  return (base || 'https://api.opensubtitles.com/api/v1').replace(/\/+$/, '')
}

/** 读取 OpenSubtitles 的 REST API Key。 */
function getApiKey(cfg) {
  var key = (cfg && cfg.apiKey ? String(cfg.apiKey) : '').trim()
  if (!key) throw new Error('请先在插件配置中填写 OpenSubtitles API Key')
  return key
}

/** 按片名或 TMDB ID 检索，可加季集和语言条件，保留文件 ID 供下载。 */
function search(req) {
  var q = (req.query || '').trim()
  var tmdbId = Number(req.tmdbId)
  var hasId = Number.isInteger(tmdbId) && tmdbId > 0
  if (!q && !hasId) return []

  var key = getApiKey(req.config)
  var base = getApiBase(req.config)
  var langs = (req.config && req.config.languages ? String(req.config.languages) : 'zh-cn,zh-tw,en,ja').trim()

  // 宿主传入作品级 ID。电影可能附带占位季集号，仅在缺少媒体类型时根据季集推断。
  var season = Number(req.season)
  var episode = Math.round(Number(req.episode))
  var isSeries = req.mediaType === 'series' || (!req.mediaType && (season > 0 || episode > 0))
  var params = []
  if (q) params.push('query=' + encodeURIComponent(q))
  if (hasId) params.push((isSeries ? 'parent_tmdb_id=' : 'tmdb_id=') + tmdbId)
  if (isSeries && season > 0) params.push('season_number=' + season)
  if (isSeries && episode > 0) params.push('episode_number=' + episode)
  if (langs) params.push('languages=' + encodeURIComponent(langs))

  var resp = anikino.http.request({
    method: 'GET',
    url: base + '/subtitles?' + params.join('&'),
    headers: {
      'Api-Key': key,
      Accept: 'application/json',
    },
    timeoutMs: 15000,
    proxyUrl: req.proxyUrl || '',
  })
  if (!resp || resp.status < 200 || resp.status >= 300) {
    throw new Error('OpenSubtitles 搜索失败（HTTP ' + (resp ? resp.status : 0) + '）')
  }
  var parsed = JSON.parse(resp.body || '{}')
  var list = Array.isArray(parsed.data) ? parsed.data : []

  var out = []
  for (var i = 0; i < list.length && out.length < 25; i++) {
    var item = list[i]
    var attr = item && item.attributes
    if (!attr || !Array.isArray(attr.files) || attr.files.length === 0) continue
    var file = attr.files[0]
    if (!file || !file.file_id) continue
    out.push({
      id: String(file.file_id),
      title: String(attr.release || file.file_name || ('OpenSubtitles #' + file.file_id)).trim(),
      language: String(attr.language || ''),
      format: 'srt',
      downloads: Number(attr.download_count || 0),
      score: Number(attr.ratings || 0),
    })
  }
  return out
}

/** 用候选文件 ID 换取下载链接，链接缺失时向宿主报告错误。 */
function resolveDownload(req) {
  var fileId = parseInt(String(req.id || '').trim(), 10)
  if (!fileId || isNaN(fileId)) throw new Error('无效的 OpenSubtitles 文件 ID')

  var key = getApiKey(req.config)
  var base = getApiBase(req.config)
  var resp = anikino.http.request({
    method: 'POST',
    url: base + '/download',
    headers: {
      'Api-Key': key,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ file_id: fileId }),
    timeoutMs: 15000,
    proxyUrl: req.proxyUrl || '',
  })
  if (!resp || resp.status < 200 || resp.status >= 300) {
    throw new Error('OpenSubtitles 获取下载链接失败（HTTP ' + (resp ? resp.status : 0) + '）')
  }
  var parsed = JSON.parse(resp.body || '{}')
  if (!parsed.link) throw new Error('OpenSubtitles 未返回下载链接（可能已达当日免费配额）')
  return { url: String(parsed.link) }
}

module.exports = {
  search: search,
  resolveDownload: resolveDownload,
}
