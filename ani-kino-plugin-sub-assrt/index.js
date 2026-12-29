/**
 * AniKino 官方在线字幕插件：Assrt（伪射手）
 * 基于官方 REST v1 接口（https://api.assrt.net/v1），国内直连，中文 ASS/SRT 覆盖丰富。
 */

/** 读取配置中的 API 地址，去掉尾部斜杠后用于拼接接口路径。 */
function getApiBase(cfg) {
  var base = (cfg && cfg.apiBase ? String(cfg.apiBase) : '').trim()
  return (base || 'https://api.assrt.net/v1').replace(/\/+$/, '')
}

/** 读取个人 Token，缺少凭据时提示先配置插件。 */
function getToken(cfg) {
  var token = (cfg && cfg.token ? String(cfg.token) : '').trim()
  if (!token) {
    throw new Error('请先在插件配置中填写 Assrt API Token')
  }
  return token
}

/** 同时检查 HTTP 状态和 Assrt 返回的业务状态。 */
function getJson(url, req) {
  var resp = anikino.http.request({
    method: 'GET',
    url: url,
    headers: { Accept: 'application/json' },
    timeoutMs: 15000,
    proxyUrl: req.proxyUrl || '',
  })
  if (!resp || resp.status < 200 || resp.status >= 300) {
    throw new Error('Assrt 请求失败（HTTP ' + (resp ? resp.status : 0) + '）')
  }
  var parsed = JSON.parse(resp.body || '{}')
  if (parsed.status && parsed.status !== 0) {
    throw new Error('Assrt 错误：' + (parsed.errmsg || ('状态码 ' + parsed.status)))
  }
  return parsed
}

/**
 * 搜索候选字幕
 */
function search(req) {
  var q = (req.query || '').trim()
  if (!q) return []

  var token = getToken(req.config)
  var base = getApiBase(req.config)
  var url = base + '/sub/search?token=' + encodeURIComponent(token) + '&q=' + encodeURIComponent(q) + '&cnt=15'
  var data = getJson(url, req)
  var list = data.sub && Array.isArray(data.sub.subs) ? data.sub.subs : []

  var out = []
  for (var i = 0; i < list.length; i++) {
    var s = list[i]
    if (!s || !s.id) continue
    var langDesc = s.lang && s.lang.desc ? String(s.lang.desc) : ''
    out.push({
      id: String(s.id),
      title: String(s.native_name || s.videoname || ('Assrt #' + s.id)).trim(),
      language: langDesc,
      format: String(s.subtype || 'zip').toLowerCase(),
      score: Number(s.vote_score || 0),
    })
  }
  return out
}

/**
 * 解析真实字幕下载地址（优先提取包内中文 ASS/SRT 文件直链，或回退整包 ZIP）
 */
function resolveDownload(req) {
  var id = String(req.id || '').trim()
  if (!id) throw new Error('缺少 Assrt 字幕 ID')

  var token = getToken(req.config)
  var base = getApiBase(req.config)
  var data = getJson(base + '/sub/detail?token=' + encodeURIComponent(token) + '&id=' + encodeURIComponent(id), req)
  var subs = data.sub && Array.isArray(data.sub.subs) ? data.sub.subs : []
  if (subs.length === 0) {
    throw new Error('未获取到 Assrt 字幕详情')
  }
  var detail = subs[0]
  if (Array.isArray(detail.filelist) && detail.filelist.length > 0) {
    for (var i = 0; i < detail.filelist.length; i++) {
      var f = detail.filelist[i]
      if (f && f.url && /\.(ass|ssa|srt|vtt)$/i.test(String(f.f || ''))) {
        return { url: String(f.url) }
      }
    }
  }
  if (detail.url) {
    return { url: String(detail.url) }
  }
  throw new Error('该 Assrt 字幕未返回可用下载链接')
}

module.exports = {
  search: search,
  resolveDownload: resolveDownload,
}
