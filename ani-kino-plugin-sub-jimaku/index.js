/**
 * AniKino 官方在线字幕插件：Jimaku（日漫日语原文字幕）
 * 基于 https://jimaku.cc/api：按番名检索条目，再列出该条目下的字幕文件。
 */

/** 读取配置中的 API 地址，去掉尾部斜杠后用于拼接接口路径。 */
function getApiBase(cfg) {
  var base = (cfg && cfg.apiBase ? String(cfg.apiBase) : '').trim()
  return (base || 'https://jimaku.cc/api').replace(/\/+$/, '')
}

/** 读取 Jimaku 账号 Key，供请求的 Authorization 头使用。 */
function getKey(cfg) {
  var key = (cfg && cfg.apiKey ? String(cfg.apiKey) : '').trim()
  if (!key) throw new Error('请先在插件配置中填写 Jimaku API Key')
  return key
}

/** 读取经过鉴权的 Jimaku JSON，HTTP 失败时报告状态码。 */
function getJson(url, req) {
  var resp = anikino.http.request({
    method: 'GET',
    url: url,
    headers: { Authorization: getKey(req.config), Accept: 'application/json' },
    timeoutMs: 15000,
    proxyUrl: req.proxyUrl || '',
  })
  if (!resp || resp.status < 200 || resp.status >= 300) {
    throw new Error('Jimaku 请求失败（HTTP ' + (resp ? resp.status : 0) + '）')
  }
  return JSON.parse(resp.body || 'null')
}

/** 先按番名查条目，再按集数读取前几个条目的字幕文件并返回直链。 */
function search(req) {
  var q = (req.query || '').trim()
  if (!q) return []
  var base = getApiBase(req.config)

  var entries = getJson(base + '/entries/search?anime=true&query=' + encodeURIComponent(q), req)
  if (!Array.isArray(entries) || entries.length === 0) return []

  var out = []
  for (var i = 0; i < entries.length && i < 3 && out.length < 30; i++) {
    var entry = entries[i]
    if (!entry || !entry.id) continue
    var entryName = String(entry.name || entry.japanese_name || '').trim()
    var url = base + '/entries/' + entry.id + '/files'
    if (req.episode && Number(req.episode) > 0) {
      url += '?episode=' + Math.round(Number(req.episode))
    }
    var files = getJson(url, req)
    if (!Array.isArray(files)) continue
    for (var j = 0; j < files.length && out.length < 30; j++) {
      var f = files[j]
      if (!f || !f.url || !f.name) continue
      var ext = String(f.name).split('.').pop().toLowerCase()
      out.push({
        id: entry.id + ':' + j,
        title: entryName + ' · ' + f.name,
        language: '日语',
        format: ext,
        downloadUrl: String(f.url),
      })
    }
  }
  return out
}

module.exports = {
  search: search,
}
