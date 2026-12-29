/**
 * AniKino 官方在线字幕插件：SubDL
 * 基于 https://api.subdl.com/api/v1/subtitles，返回 zip 字幕包，由宿主自动解压挂载。
 */

/** 读取配置中的 API 地址，去掉尾部斜杠后用于拼接接口路径。 */
function getApiBase(cfg) {
  var base = (cfg && cfg.apiBase ? String(cfg.apiBase) : '').trim()
  return (base || 'https://api.subdl.com/api/v1').replace(/\/+$/, '')
}

/** 按片名或 TMDB ID 检索影片及季集，返回由宿主处理的 ZIP 下载链接。 */
function search(req) {
  var q = (req.query || '').trim()
  if (!q && !req.tmdbId) return []

  var key = (req.config && req.config.apiKey ? String(req.config.apiKey) : '').trim()
  if (!key) throw new Error('请先在插件配置中填写 SubDL API Key')
  var langs = (req.config && req.config.languages ? String(req.config.languages) : 'ZH,EN').trim()

  var params = ['api_key=' + encodeURIComponent(key), 'subs_per_page=20']
  if (q) params.push('film_name=' + encodeURIComponent(q))
  if (req.tmdbId && Number(req.tmdbId) > 0) params.push('tmdb_id=' + Number(req.tmdbId))
  if (req.season && Number(req.season) > 0) params.push('season_number=' + Number(req.season))
  if (req.episode && Number(req.episode) > 0) params.push('episode_number=' + Math.round(Number(req.episode)))
  if (req.mediaType === 'movie') params.push('type=movie')
  else if (req.mediaType === 'series') params.push('type=tv')
  if (langs) params.push('languages=' + encodeURIComponent(langs))

  var resp = anikino.http.request({
    method: 'GET',
    url: getApiBase(req.config) + '/subtitles?' + params.join('&'),
    headers: { Accept: 'application/json' },
    timeoutMs: 15000,
    proxyUrl: req.proxyUrl || '',
  })
  if (!resp || resp.status < 200 || resp.status >= 300) {
    throw new Error('SubDL 搜索失败（HTTP ' + (resp ? resp.status : 0) + '）')
  }
  var parsed = JSON.parse(resp.body || '{}')
  if (parsed.status === false) {
    throw new Error('SubDL 错误：' + (parsed.error || '未知错误'))
  }
  var list = Array.isArray(parsed.subtitles) ? parsed.subtitles : []

  var out = []
  for (var i = 0; i < list.length && out.length < 30; i++) {
    var s = list[i]
    if (!s || !s.url) continue
    out.push({
      id: String(s.url),
      title: String(s.release_name || s.name || 'SubDL').trim(),
      language: String(s.lang || s.language || ''),
      format: 'zip',
      downloadUrl: 'https://dl.subdl.com' + String(s.url),
    })
  }
  return out
}

module.exports = {
  search: search,
}
