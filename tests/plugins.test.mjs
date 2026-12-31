import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

/** 用本地响应运行插件公开入口，每个用例独享宿主缓存。 */
function loadPlugin(name, respond) {
  const file = new URL(`../ani-kino-plugin-${name}/index.js`, import.meta.url)
  const module = { exports: {} }
  const anikino = {
    kv: new Map(),
    crypto: { md5: value => value },
    // 飞牛在加载时初始化旧版接口的分页器，兼容接口不需要调用它。
    createFilteredShelfPager: () => assert.fail,
    http: {
      // 模拟宿主返回的 JSON 文本，插件仍执行自己的请求构造和解析。
      request({ url }) {
        return { status: 200, body: JSON.stringify(respond(new URL(url))) }
      },
    },
  }
  runInNewContext(readFileSync(file, 'utf8'), { module, anikino }, { filename: file.pathname })
  return module.exports
}

// 作品时长进入 Go 的整数分钟字段，单集和播放进度保留秒的小数部分。
test('飞牛兼容接口区分作品分钟数与播放秒数', () => {
  const film = {
    Id: 'film', Type: 'Movie', Name: '示例', RunTimeTicks: 54001250000,
    UserData: { PlaybackPositionTicks: 73250000 },
  }
  const plugin = loadPlugin('fnos', ({ pathname }) => {
    switch (pathname) {
      case '/Users/AuthenticateByName': return { User: { Id: 'user' }, AccessToken: 'test' }
      case '/Users/user/Views': return { Items: [{ Id: 'films', Name: '电影' }] }
      case '/Users/user/Items/Latest': return [film]
      case '/Users/user/Items': return { Items: [film] }
      case '/Users/user/Items/film': return film
      default: assert.fail(pathname)
    }
  })
  const src = { url: 'https://example.test', username: 'test' }
  assert.equal(plugin.listHomeShelves(src)[0].items[0].runtime, 90)
  assert.equal(plugin.searchItems(src, '示例', 1)[0].runtime, 90)
  const detail = plugin.getPlayDetail(src, 'film')
  assert.equal(detail.item.runtime, 90)
  assert.equal(detail.episodes[0].durationSec, 5400.125)
  assert.equal(detail.lastPosition, 7.325)
})

// 即使配置为显示原名，中文片名也应命中正片，衍生节目仍可手动选择。
test('Bangumi 优先完整片名，保留其他候选的顺序', () => {
  const plugin = loadPlugin('bangumi', () => ({ data: [
    { id: 369189, name_cn: '葬送的芙莉莲 ～谈话的魔法～' },
    { id: 400602, name_cn: '葬送的芙莉莲', name: '葬送のフリーレン', date: '2023-09-29' },
    { id: 459283, name_cn: '葬送的芙莉莲 ～●●的魔法～' },
  ] }))
  const results = plugin.search({ query: '葬送的芙莉莲', config: { preferOriginalTitle: 'true' } })
  assert.deepEqual(Array.from(results, item => item.externalId), ['400602', '369189', '459283'])
  assert.equal(results[0].title, '葬送のフリーレン')
  assert.equal(plugin.search({ query: '葬送のフリーレン' })[0].externalId, '400602')
  assert.equal(plugin.search({ query: '芙莉莲' })[0].externalId, '369189')
})

// 同名时只在精确命中的候选中比较年份，年份不明时沿用服务端顺序。
test('Bangumi 在同名候选中优先匹配年份', () => {
  const plugin = loadPlugin('bangumi', () => ({ data: [
    { id: 1, name: 'Example', date: '2022-01-01' },
    { id: 2, name: 'Example', date: '2023-01-01' },
  ] }))
  assert.equal(plugin.search({ query: 'example', year: 2023 })[0].externalId, '2')
  assert.equal(plugin.search({ query: 'Example' })[0].externalId, '1')
})

// 宿主给电影也可能附带占位季集号，避免将电影误当成剧集检索。
test('OpenSubtitles 按媒体类型发送 TMDB ID 和季集参数', () => {
  const requests = []
  const plugin = loadPlugin('sub-opensubtitles', ({ searchParams }) => {
    requests.push(Object.fromEntries(searchParams))
    return { data: [] }
  })
  const req = { config: { apiKey: 'test', languages: 'en' }, tmdbId: 123, season: 1, episode: 2 }
  plugin.search({ ...req, mediaType: 'series' })
  plugin.search({ ...req, mediaType: 'movie' })
  plugin.search({ ...req, tmdbId: 0, query: 'Sample' })
  assert.deepEqual(requests, [
    { parent_tmdb_id: '123', season_number: '1', episode_number: '2', languages: 'en' },
    { tmdb_id: '123', languages: 'en' },
    { query: 'Sample', season_number: '1', episode_number: '2', languages: 'en' },
  ])
})
