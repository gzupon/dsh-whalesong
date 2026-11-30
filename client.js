/**
 * 鱼的记忆 · 浏览器半侧（手写 __ModuleLoader__ bundle，不需要构建）
 *
 * 这一版是从零重写的页面，只保留宿主给的框架胶水：
 *   - window.__ModuleLoader__.load({ id, factory }) 注册一个模块
 *   - require('react') 拿 React，用 createElement（h）写虚拟 DOM
 *   - ctx.effect 往 <head> 塞一段 <style>
 *   - ctx.slots.inject('settings.section') + ctx.slots.register({ name, id, order, label }, render)
 *
 * 两个页签：
 *   鱼的记忆            fish-memory         order 49
 *   鱼的记忆 · 记忆系统  fish-memory-system  order 50
 *
 * 数据全部来自 /fish/api/*（同源 GET / POST）。页面只读卡片内容：
 * 写控件只有——首次载入人设、人设包增删切换、回收站清理、旧数据导入、
 * 重建最高指令、人格变更批准/拒绝/落地、跨人格发令牌/拒绝、立刻读一次大肥鱼。
 *
 * 两条纪律（旧版踩过坑，这里写死在结构里）：
 *   1) 所有从 status 或任何接口取出的字段，用之前一律 obj()/arr()/num()/str() 包一层；
 *      字段缺失时退回「—」，绝不直接访问深属性。
 *   2) 每个页签外面包一层错误边界（Boundary）；渲染抛错显示「页面渲染出错：…」而不是白屏。
 */

window.__ModuleLoader__.load({
  id: 'dsh-fish-memory',
  factory: function (require) {
    var module = { exports: {} }

    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect

    var API = '/fish/api'

    // =====================================================================
    // 0. 取值防御：所有服务端字段都从这里过一遍
    // =====================================================================

    function obj(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
    }

    function arr(value) {
      return Array.isArray(value) ? value : []
    }

    function str(value, fallback) {
      var text = typeof value === 'string' ? value : ''
      if (text) return text
      return typeof fallback === 'string' ? fallback : ''
    }

    function num(value, fallback) {
      var n = typeof value === 'number' ? value : Number(value)
      if (typeof n === 'number' && isFinite(n)) return n
      return typeof fallback === 'number' ? fallback : 0
    }

    function plain(value) {
      if (value === null || value === undefined || value === '') return ''
      return String(value)
    }

    function iso(value) {
      if (value === null || value === undefined || value === '') return '—'
      if (typeof value === 'number' && isFinite(value)) {
        try {
          return new Date(value).toISOString().slice(0, 19).replace('T', ' ')
        } catch (error) {
          return '—'
        }
      }
      var text = String(value).replace('T', ' ')
      return text.length > 19 ? text.slice(0, 19) : text
    }

    function pct(value) {
      var n = num(value)
      if (n < 0) return 0
      if (n > 100) return 100
      return Math.round(n * 10) / 10
    }

    function bytesText(value) {
      var n = num(value)
      if (n >= 1073741824) return (n / 1073741824).toFixed(1) + ' GB'
      if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB'
      if (n >= 1024) return (n / 1024).toFixed(1) + ' KB'
      return n + ' B'
    }

    function minutesText(ms) {
      var n = num(ms, 0)
      if (n <= 0) return '—'
      return String(Math.max(1, Math.round(n / 60000)))
    }

    function ttlText(ms) {
      var n = Number(ms)
      if (!isFinite(n)) return '—'
      if (n <= 0) return '已过期'
      if (n >= 86400000) return (Math.round(n / 8640000) / 10) + ' 天'
      if (n >= 3600000) return (Math.round(n / 360000) / 10) + ' 小时'
      return Math.max(1, Math.round(n / 60000)) + ' 分钟'
    }

    function roleText(role) {
      var key = String(role || '')
      if (key === 'assistant') return '我'
      if (key === 'user') return '对方'
      if (key === 'system') return '系统'
      return key || '未知'
    }

    function changeStateText(state) {
      var map = { pending: '待批准', approved: '已批准', denied: '已拒绝', applied: '已落地' }
      return map[String(state || '')] || (String(state || '') || '未知')
    }

    // =====================================================================
    // 1. 错误文案：把服务端的拒绝码翻成人话
    // =====================================================================

    var REASONS = {
      'already-seeded': '已经有人设包了，去「人设包」区新建或切换',
      'empty-persona': '人设是空的，写点再交',
      'too-large': '文本超过上限（20 万字 / 请求体 400KB）',
      'cross-origin': '请求不是同源，被挡了',
      'bad-json': '请求体不是合法 JSON',
      'not-found': '找不到这条记录（可能刚被删）',
      'archived': '这套人设已废弃，先恢复再切',
      'is-active': '当前正在用的包不能废弃或删除，先切到别的包',
      'bad-entry': '回收站条目名不合法',
      'not-importable': '这份旧数据导不了',
      'no-file': 'agentsFile 没配，写不了',
      'no-pack': '还没有人设包',
      'source-missing': '大肥鱼源文件不在',
      'no-source-file': '大肥鱼源文件没配置',
      'read-failed': '读源文件失败',
      'no-such-request': '找不到这条申请',
      'already-handled': '这条申请已经处理过了',
      'not-approved': '还没批准，不能落地',
      'already-applied': '这条申请已经落地过了',
      'change-empty': '这条申请没带 change 内容，没有东西可落地',
      'same-persona': '同一个包不需要令牌',
      'too-many-pending': '待处理的申请太多了',
      'need-request-id': '缺申请编号',
      'read-only': '这个接口只读',
      internal: '服务端内部出错',
      'fetch-failed': '接口没返回可用数据',
    }

    function reasonText(reason) {
      var key = String(reason === null || reason === undefined ? '' : reason).trim()
      if (!key) return '服务端拒绝了，没给原因'
      return REASONS[key] || key
    }

    function badText(data) {
      var body = obj(data)
      if (!body || body.ok !== false) return ''
      var reason = body.reason || body.error || ''
      var text = reason ? reasonText(reason) : '接口没给原因'
      if (typeof body.message === 'string' && body.message && body.message !== reason) {
        text += '（' + body.message + '）'
      }
      return text
    }

    function failText(error) {
      var key = error && error.message ? String(error.message) : String(error)
      return REASONS[key] || ('请求没成：' + key)
    }

    function errorText(error) {
      return error && error.message ? error.message : String(error)
    }

    // =====================================================================
    // 2. 取数：GET / POST，外加一个「读不到就当失败对象」的软包装
    // =====================================================================

    function parseResponse(res) {
      return res.text().then(function (text) {
        var data = null
        if (text) {
          try {
            data = JSON.parse(text)
          } catch (error) {
            data = null
          }
        }
        if (!res.ok) {
          throw new Error(obj(data) && typeof data.error === 'string' ? data.error : 'HTTP ' + res.status)
        }
        return data === null ? {} : data
      })
    }

    function getJson(path) {
      return fetch(API + path, { cache: 'no-store' }).then(parseResponse)
    }

    function postJson(path, body) {
      return fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      }).then(parseResponse)
    }

    /** 只读分区用：失败也把错误包成 {ok:false} 返回，别让整页跟着炸。 */
    function softGet(path) {
      return getJson(path).catch(function (error) {
        return { ok: false, reason: 'fetch-failed', message: errorText(error) }
      })
    }

    function merge(prev, patch) {
      var next = {}
      var key
      for (key in prev) if (Object.prototype.hasOwnProperty.call(prev, key)) next[key] = prev[key]
      for (key in patch) if (Object.prototype.hasOwnProperty.call(patch, key)) next[key] = patch[key]
      return next
    }

    // =====================================================================
    // 3. 样式（自带，不引第三方 CSS；颜色都用半透明，跟宿主主题走）
    // =====================================================================

    var CSS = [
      '.fsh-root{display:flex;flex-direction:column;gap:12px;padding:2px 0 26px;color:inherit}',
      '.fsh-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center}',
      '.fsh-title{font-size:15px;font-weight:600;margin-right:2px}',
      '.fsh-chip{font-size:11px;line-height:1.5;padding:1px 8px;border-radius:999px;border:1px solid rgba(127,127,127,.32);background:rgba(127,127,127,.08);white-space:nowrap}',
      '.fsh-chip.ok{border-color:rgba(88,170,120,.5);background:rgba(88,170,120,.14)}',
      '.fsh-chip.bad{border-color:rgba(220,90,90,.55);background:rgba(220,90,90,.15)}',
      '.fsh-chip.warn{border-color:rgba(220,170,80,.5);background:rgba(220,170,80,.14)}',
      '.fsh-chip.muted{opacity:.7}',
      '.fsh-card{border:1px solid rgba(127,127,127,.22);border-radius:12px;padding:11px 13px;display:flex;flex-direction:column;gap:8px;background:rgba(127,127,127,.035);min-width:0}',
      '.fsh-card-head{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}',
      '.fsh-card-title{font-size:13px;font-weight:600;margin:0}',
      '.fsh-spacer{flex:1 1 auto}',
      '.fsh-meta{font-size:11.5px;opacity:.64;line-height:1.55}',
      '.fsh-sub{font-size:11px;opacity:.55;margin-top:2px}',
      '.fsh-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(88px,1fr));gap:7px}',
      '.fsh-cell{border:1px solid rgba(127,127,127,.18);border-radius:9px;padding:6px 8px;display:flex;flex-direction:column;gap:3px;font-size:11px;min-width:0}',
      '.fsh-cell b{font-size:14px;font-weight:600;line-height:1.2}',
      '.fsh-kv{display:flex;gap:8px;font-size:12.5px;line-height:1.6;align-items:flex-start}',
      '.fsh-kv-k{flex:0 0 auto;font-size:11px;opacity:.6;min-width:56px;padding-top:1px}',
      '.fsh-kv-v{flex:1 1 auto;min-width:0;word-break:break-word}',
      '.fsh-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:12px;min-width:0}',
      '.fsh-text{font-size:12.5px;line-height:1.6;white-space:pre-wrap;word-break:break-word}',
      '.fsh-bar{height:4px;border-radius:999px;background:rgba(127,127,127,.2);overflow:hidden}',
      '.fsh-bar > span{display:block;height:100%;border-radius:999px;background:rgba(110,160,255,.75)}',
      '.fsh-list{display:flex;flex-direction:column;gap:6px;max-height:300px;overflow:auto;padding-right:2px}',
      '.fsh-line{border:1px solid rgba(127,127,127,.16);border-radius:9px;padding:6px 9px;display:flex;flex-direction:column;gap:4px;font-size:12px;min-width:0}',
      '.fsh-note{font-size:11.5px;line-height:1.6;padding:7px 9px;border-radius:8px;border:1px solid rgba(120,170,255,.26);background:rgba(120,170,255,.09)}',
      '.fsh-note.err{border-color:rgba(220,90,90,.42);background:rgba(220,90,90,.11)}',
      '.fsh-note.ok{border-color:rgba(88,170,120,.42);background:rgba(88,170,120,.11)}',
      '.fsh-note.warn{border-color:rgba(220,170,80,.42);background:rgba(220,170,80,.11)}',
      '.fsh-btn{padding:4px 10px;border-radius:8px;border:1px solid rgba(127,127,127,.34);background:transparent;color:inherit;font:inherit;font-size:11.5px;line-height:1.6;cursor:pointer}',
      '.fsh-btn[disabled]{opacity:.45;cursor:not-allowed}',
      '.fsh-btn.primary{border-color:rgba(110,160,255,.55);background:rgba(110,160,255,.16);font-weight:500}',
      '.fsh-btn.tiny{padding:2px 8px;font-size:11px}',
      '.fsh-input{width:100%;box-sizing:border-box;padding:5px 9px;border-radius:8px;border:1px solid rgba(127,127,127,.34);background:transparent;color:inherit;font:inherit;font-size:12.5px;outline:none}',
      '.fsh-area{width:100%;box-sizing:border-box;min-height:140px;resize:vertical;font:inherit;font-size:12.5px;line-height:1.6;padding:8px 10px;border-radius:8px;border:1px solid rgba(127,127,127,.34);background:transparent;color:inherit;outline:none}',
      '.fsh-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;opacity:.75;word-break:break-all}',
      '.fsh-pre{margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1.6;white-space:pre-wrap;word-break:break-word;border:1px solid rgba(127,127,127,.2);border-radius:8px;padding:8px 10px;max-height:280px;overflow:auto;background:rgba(127,127,127,.04)}',
      '.fsh-pack{border:1px solid rgba(127,127,127,.18);border-radius:10px;padding:8px 10px;display:flex;flex-direction:column;gap:5px;min-width:0}',
      '.fsh-pack.on{border-color:rgba(88,170,120,.5);background:rgba(88,170,120,.08)}',
      '.fsh-pack.off{opacity:.66}',
      '.fsh-tag{font-size:10.5px;padding:1px 7px;border-radius:999px;border:1px solid rgba(127,127,127,.3);opacity:.85;white-space:nowrap}',
      '.fsh-block{display:flex;flex-direction:column;gap:5px}',
      '.fsh-hr{height:1px;background:rgba(127,127,127,.16);margin:2px 0}',
    ].join('')

    // =====================================================================
    // 4. 小零件
    // =====================================================================

    function Chip(props) {
      return h('span', { className: 'fsh-chip' + (props.tone ? ' ' + props.tone : '') }, props.children)
    }

    function Card(props) {
      return h(
        'section',
        { className: 'fsh-card' },
        h(
          'div',
          { className: 'fsh-card-head' },
          h('h3', { className: 'fsh-card-title' }, props.title),
          props.meta ? h('span', { className: 'fsh-meta' }, props.meta) : null,
          props.extra ? h('span', { className: 'fsh-spacer' }) : null,
          props.extra || null,
        ),
        props.children,
      )
    }

    function Btn(props) {
      return h(
        'button',
        {
          type: 'button',
          className: 'fsh-btn' + (props.primary ? ' primary' : '') + (props.tiny ? ' tiny' : ''),
          onClick: props.onClick,
          disabled: Boolean(props.disabled),
          title: props.title || undefined,
        },
        props.children,
      )
    }

    function Kv(props) {
      return h(
        'div',
        { className: 'fsh-kv' },
        h('span', { className: 'fsh-kv-k' }, props.label || ''),
        h('span', { className: 'fsh-kv-v' }, props.children),
      )
    }

    function Cell(props) {
      return h(
        'div',
        { className: 'fsh-cell' },
        h('span', { className: 'fsh-meta' }, props.label || ''),
        h('b', null, plain(props.value) || '—'),
      )
    }

    function Bar(props) {
      return h('div', { className: 'fsh-bar' }, h('span', { style: { width: pct(props.value) + '%' } }))
    }

    function Note(props) {
      var tone = props.tone === 'err' ? ' err' : props.tone === 'ok' ? ' ok' : props.tone === 'warn' ? ' warn' : ''
      return h('div', { className: 'fsh-note' + tone }, props.children)
    }

    function Empty(props) {
      return h('div', { className: 'fsh-meta' }, props.children || '空')
    }

    function ScrollList(props) {
      return h('div', { className: 'fsh-list' }, props.children)
    }

    function SubRows(props) {
      var rows = arr(props.rows)
      if (rows.length === 0) return h('div', { className: 'fsh-sub' }, (props.title || '') + ' · 空')
      return h(
        'div',
        { className: 'fsh-block' },
        h('div', { className: 'fsh-sub' }, (props.title || '') + ' · ' + rows.length + ' 条'),
        h(
          ScrollList,
          null,
          rows.map(function (row, index) {
            var item = obj(row) || {}
            var label = props.label ? props.label(item) : ''
            var meta = props.meta ? props.meta(item) : ''
            var text = props.text ? props.text(item) : str(item.text, '（空）')
            return h(
              'div',
              { key: str(item.key, 'row-' + index), className: 'fsh-line' },
              label || meta
                ? h(
                    'div',
                    { className: 'fsh-row' },
                    label ? h('span', { className: 'fsh-tag' }, label) : null,
                    meta ? h('span', { className: 'fsh-meta' }, meta) : null,
                  )
                : null,
              h('div', { className: 'fsh-text' }, text),
            )
          }),
        ),
      )
    }

    // =====================================================================
    // 5. 写控件：首次载入人设
    // =====================================================================

    function SeedForm(props) {
      var state = useState({ text: '', busy: false, error: null })
      var view = state[0]
      var setView = state[1]

      function submit() {
        if (view.busy) return
        var text = String(view.text || '')
        if (!text.trim()) {
          setView({ text: text, busy: false, error: '人设是空的，写点再交。' })
          return
        }
        setView({ text: text, busy: true, error: null })
        postJson('/seed', { personaText: text })
          .then(function (result) {
            var body = obj(result) || {}
            if (body.ok === false) {
              setView({ text: text, busy: false, error: reasonText(body.reason) })
              return
            }
            setView({ text: '', busy: false, error: null })
            if (props.onDone) props.onDone()
          })
          .catch(function (error) {
            setView({ text: text, busy: false, error: '建卡没成：' + failText(error) })
          })
      }

      return h(
        'div',
        { className: 'fsh-block' },
        h('div', { className: 'fsh-meta' }, '这段文字会被解析成三张卡并当场封存：记忆卡 → 人格卡 → 性格卡。只此一次。'),
        h('textarea', {
          className: 'fsh-area',
          rows: 9,
          placeholder: '把人设贴在这儿：我是谁 / 底色 / 人味 / 说话 / 主人 / 边界 …',
          value: view.text,
          disabled: view.busy,
          onChange: function (event) {
            setView({ text: event.target.value, busy: view.busy, error: view.error })
          },
        }),
        h(
          'div',
          { className: 'fsh-row' },
          h(Btn, { primary: true, onClick: submit, disabled: view.busy || !String(view.text || '').trim() }, view.busy ? '保存中…' : '建卡（只此一次）'),
          h('span', { className: 'fsh-meta' }, String(view.text || '').length + ' 字'),
        ),
        view.error ? h(Note, { tone: 'err' }, view.error) : null,
      )
    }

    // =====================================================================
    // 6. 写控件：人设包（新建 / 切换 / 废弃 / 恢复 / 删除）
    // =====================================================================

    function versionsText(row) {
      var versions = obj(row) && obj(row.versions) ? row.versions : {}
      var memory = obj(versions.memory)
      var persona = obj(versions.persona)
      var character = obj(versions.character)
      return (
        '记忆 ' + (memory ? 'v' + num(memory.version) : '—') +
        ' · 人格 ' + (persona ? 'v' + num(persona.version) : '—') +
        ' · 性格 ' + (character ? 'v' + num(character.version) : '—') +
        ' · 人设 ' + num(row && row.personaChars) + ' 字'
      )
    }

    function PacksCard(props) {
      var state = useState({ busy: '', error: null, msg: null, creating: false, name: '', text: '' })
      var view = state[0]
      var setView = state[1]

      var packs = arr(props.packs)
      var activeId = String(props.activeId || '')
      var listBad = str(props.listBad)
      var seed = props.initialized !== true && packs.length === 0 && !listBad
      var usable = packs.filter(function (row) {
        return !obj(row) || row.archived !== true
      }).length

      function run(key, path, body, okText) {
        if (view.busy) return
        setView(merge(view, { busy: key, error: null, msg: null }))
        postJson(path, body)
          .then(function (result) {
            var res = obj(result) || {}
            if (res.ok === false) {
              setView(merge(view, { busy: '', error: reasonText(res.reason), msg: null }))
              return
            }
            setView({ busy: '', error: null, msg: okText || null, creating: false, name: '', text: '' })
            if (props.onChanged) props.onChanged()
          })
          .catch(function (error) {
            setView(merge(view, { busy: '', error: failText(error), msg: null }))
          })
      }

      function toggleCreating() {
        if (view.busy) return
        setView(merge(view, { creating: !view.creating, error: null, msg: null }))
      }

      var rows = packs.map(function (pack, index) {
        var row = obj(pack) || {}
        var id = String(row.id || '')
        var isActive = row.active === true || (id !== '' && id === activeId)
        var archived = row.archived === true
        var cardClass = 'fsh-pack' + (isActive ? ' on' : archived ? ' off' : '')
        return h(
          'div',
          { key: id || 'pack-' + index, className: cardClass },
          h(
            'div',
            { className: 'fsh-row' },
            h('span', { className: 'fsh-text', style: { fontWeight: 600 } }, str(row.name, '（无名）')),
            isActive ? h(Chip, { tone: 'ok' }, '当前') : null,
            archived ? h(Chip, { tone: 'muted' }, '已废弃') : null,
            h('span', { className: 'fsh-meta', style: { marginLeft: 'auto' } }, '人设 ' + num(row.personaChars) + ' 字'),
          ),
          h('div', { className: 'fsh-meta' }, versionsText(row)),
          h('div', { className: 'fsh-code' }, id || '（没有 id）'),
          h(
            'div',
            { className: 'fsh-row' },
            isActive
              ? null
              : h(
                  Btn,
                  {
                    onClick: function () {
                      run('switch:' + id, '/packs/switch', { id: id }, '切到「' + str(row.name, id) + '」了。')
                    },
                    disabled: Boolean(view.busy) || archived,
                  },
                  view.busy === 'switch:' + id ? '保存中…' : '切换',
                ),
            archived
              ? h(
                  Btn,
                  {
                    onClick: function () {
                      run('restore:' + id, '/packs/restore', { id: id }, '恢复了，想用就再切过去。')
                    },
                    disabled: Boolean(view.busy),
                  },
                  view.busy === 'restore:' + id ? '保存中…' : '恢复',
                )
              : h(
                  Btn,
                  {
                    onClick: function () {
                      run('archive:' + id, '/packs/archive', { id: id }, '废弃了（卡还在，只是不再能切过去）。')
                    },
                    disabled: Boolean(view.busy) || isActive,
                  },
                  view.busy === 'archive:' + id ? '保存中…' : '废弃',
                ),
            h(
              Btn,
              {
                onClick: function () {
                  if (typeof window !== 'undefined' && window.confirm && !window.confirm('删除「' + str(row.name, id) + '」？会整个挪进回收站，不真删。')) return
                  run('delete:' + id, '/packs/delete', { id: id }, '挪进回收站了。')
                },
                disabled: Boolean(view.busy) || isActive,
              },
              view.busy === 'delete:' + id ? '保存中…' : '删除',
            ),
          ),
        )
      })

      var creator = view.creating
        ? h(
            'div',
            { className: 'fsh-pack', style: { gap: '8px' } },
            h('div', { className: 'fsh-sub' }, '新建一套人设（建卡 → 封存 → 切过去）'),
            h('input', {
              className: 'fsh-input',
              placeholder: '名字（可空，默认「人设 N」）',
              value: view.name,
              disabled: view.busy,
              onChange: function (event) {
                setView(merge(view, { name: event.target.value }))
              },
            }),
            h('textarea', {
              className: 'fsh-area',
              rows: 9,
              placeholder: '新人设正文：我是谁 / 底色 / 人味 / 说话 / 主人 / 边界 …',
              value: view.text,
              disabled: view.busy,
              onChange: function (event) {
                setView(merge(view, { text: event.target.value }))
              },
            }),
            h(
              'div',
              { className: 'fsh-row' },
              h(
                Btn,
                {
                  primary: true,
                  disabled: Boolean(view.busy) || !String(view.text || '').trim(),
                  onClick: function () {
                    run('create', '/packs', { name: view.name, personaText: view.text }, '建好并切过去了。')
                  },
                },
                view.busy === 'create' ? '保存中…' : '创建并切换',
              ),
              h('span', { className: 'fsh-meta' }, String(view.text || '').length + ' 字'),
              h(
                Btn,
                {
                  disabled: Boolean(view.busy),
                  onClick: function () {
                    setView(merge(view, { creating: false }))
                  },
                },
                '取消',
              ),
            ),
          )
        : null

      return h(
        Card,
        {
          title: '人设包',
          meta: seed ? '还没有人设包' : packs.length + ' 套 · 可用 ' + usable,
          extra: seed
            ? null
            : h(Btn, { onClick: toggleCreating, disabled: Boolean(view.busy) }, view.creating ? '收起' : '新建人设'),
        },
        seed ? h(SeedForm, { onDone: props.onChanged }) : null,
        seed ? null : rows.length > 0 ? h(ScrollList, null, rows) : h(Empty, null, '还没有人设包。'),
        seed ? null : creator,
        listBad ? h(Note, { tone: 'err' }, '读不到人设包列表：' + listBad) : null,
        view.error ? h(Note, { tone: 'err' }, view.error) : null,
        view.msg ? h(Note, { tone: 'ok' }, view.msg) : null,
        h(
          'div',
          { className: 'fsh-meta' },
          seed
            ? '交完就变成第一个人设包（记忆卡 → 人格卡 → 性格卡 当场封存）。之后想换人设，用「新建人设」或切换。'
            : '每套人设是独立目录：卡片、事件、记忆、策略、审计各存一份，物理上不共享。当前包不能废弃/删除，先切到别的包；删除只是挪进回收站，手滑还能捞回来。',
        ),
      )
    }

    // =====================================================================
    // 7. 只读卡：成长循环 / 记忆卡 / 人格卡 / 性格卡 / 封存链
    // =====================================================================

    function CycleCard(props) {
      var cycle = obj(props.cycle) || {}
      var policy = obj(props.policy) || {}
      var tickets = obj(cycle.tickets) || {}
      var memory = obj(props.memory)
      var memoryStats = obj(memory && memory.stats) || {}
      var intervalHours = Math.round(num(cycle.intervalMs) / 3600000)
      return h(
        Card,
        { title: '成长循环', meta: intervalHours > 0 ? '每 ' + intervalHours + ' 小时一跳' : '循环间隔没读到' },
        h(
          'div',
          { className: 'fsh-grid' },
          h(Cell, { label: '轮次', value: String(num(cycle.cycles)) }),
          h(Cell, { label: '待写回', value: obj(cycle.pending) ? '1' : '0' }),
          h(Cell, { label: '工单', value: String(num(tickets.open)) }),
          h(Cell, { label: '策略版本', value: 'v' + num(policy.version) }),
        ),
        h(Kv, { label: '上一跳' }, iso(cycle.lastTickAt)),
        h(Kv, { label: '下一次' }, iso(cycle.nextAt)),
        h(Kv, { label: '事件数' }, memory ? String(num(memoryStats.events)) : '—'),
        h(
          'div',
          { className: 'fsh-meta' },
          '工单：总数 ' + num(tickets.total) + ' · 已完成 ' + num(tickets.ended) + ' · 失败 ' + num(tickets.failed) +
            (obj(cycle.pending) ? ' · 有一条在等写回' : ''),
        ),
      )
    }

    function MemoryCard(props) {
      var memory = obj(props.memory)
      var info = obj(props.info) || {}
      if (!memory) {
        return h(Card, { title: '记忆卡', meta: '还没有这张卡' }, h(Empty, null, '人设包建好之后才会有记忆卡。'))
      }
      var stats = obj(memory.stats) || {}
      var substrate = arr(memory.substrate)
      var recent = arr(memory.recent)
      var decay = obj(memory.decay)
      return h(
        Card,
        { title: '记忆卡', meta: 'v' + (info.version ? num(info.version) : '?') + ' · ' + num(stats.memories) + ' 条' },
        h(
          'div',
          { className: 'fsh-grid' },
          h(Cell, { label: '记忆', value: String(num(stats.memories)) }),
          h(Cell, { label: '事件', value: String(num(stats.events)) }),
          h(Cell, { label: '观察', value: String(num(stats.observations)) }),
        ),
        substrate.length > 0 ? h('div', { className: 'fsh-sub' }, '人格基质（六维）') : null,
        substrate.length > 0
          ? h(
              'div',
              { className: 'fsh-grid' },
              substrate.map(function (dim, index) {
                var item = obj(dim) || {}
                return h(
                  'div',
                  { key: str(item.dim, 'dim-' + index), className: 'fsh-cell' },
                  h('span', { className: 'fsh-meta' }, str(item.label) || str(item.dim) || '—'),
                  h('b', null, String(num(item.value))),
                  h(Bar, { value: item.value }),
                )
              }),
            )
          : null,
        h('div', { className: 'fsh-sub' }, '最近记得（最多 10 条 · 越清晰越靠前）'),
        recent.length === 0
          ? h(Empty, null, '还没有记忆。')
          : h(
              ScrollList,
              null,
              recent.map(function (row, index) {
                var item = obj(row) || {}
                return h(
                  'div',
                  { key: str(item.id, 'recent-' + index), className: 'fsh-line' },
                  h('div', { className: 'fsh-text' }, str(item.text, '（空）')),
                  h(Bar, { value: item.clarity }),
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h('span', { className: 'fsh-meta' }, '清晰度 ' + num(item.clarity) + (item.stage ? ' · ' + plain(item.stage) : '') + (item.pinned && str(item.stage) !== '钉住' ? ' · 钉住' : '')),
                    h('span', { className: 'fsh-meta', style: { marginLeft: 'auto' } }, iso(item.at)),
                  ),
                )
              }),
            ),
        decay
          ? h(
              'div',
              { className: 'fsh-meta' },
              '衰减：上次 ' + iso(decay.lastRunAt) + ' · 间隔 ' + num(decay.intervalDays) + ' 天 · 超过 ' + num(decay.archiveAfterDays) + ' 天归档',
            )
          : null,
      )
    }

    function PersonaCard(props) {
      var payload = obj(props.payload)
      var info = obj(props.info) || {}
      if (!payload) {
        return h(Card, { title: '人格卡', meta: '还没有这张卡' }, h(Empty, null, '人设包建好之后才会有。'))
      }
      var identity = obj(payload.identity) || {}
      var anchors = arr(identity.anchors)
      var evolution = obj(payload.evolution)
      return h(
        Card,
        { title: '人格卡', meta: 'v' + (info.version ? num(info.version) : '?') },
        identity.summary ? h('div', { className: 'fsh-text' }, str(identity.summary)) : null,
        h(
          'div',
          { className: 'fsh-row' },
          identity.name ? h(Chip, null, '名字 ' + plain(identity.name)) : null,
          identity.age ? h(Chip, null, '年龄 ' + plain(identity.age)) : null,
          identity.role ? h(Chip, null, '身份 ' + plain(identity.role)) : null,
          h('span', { className: 'fsh-meta' }, '身份锚点 ' + arr(identity.anchors).length + ' 条'),
        ),
        anchors.length > 0
          ? h(
              'div',
              { className: 'fsh-block' },
              h('div', { className: 'fsh-sub' }, '身份锚点 · ' + anchors.length + ' 条'),
              h(
                ScrollList,
                null,
                anchors.map(function (row, index) {
                  var item = obj(row) || {}
                  return h(
                    'div',
                    { key: str(item.key, 'anchor-' + index), className: 'fsh-line' },
                    h('div', { className: 'fsh-row' }, h('span', { className: 'fsh-tag' }, str(item.key, '锚点'))),
                    h('div', { className: 'fsh-text' }, str(item.text, '（空）')),
                  )
                }),
              ),
            )
          : null,
        h(SubRows, {
          title: '价值体系',
          rows: payload.values,
          label: function (item) {
            return str(item.key)
          },
          meta: function (item) {
            return item.weight ? '权重 ' + num(item.weight) : ''
          },
        }),
        h(SubRows, {
          title: '认知模式',
          rows: payload.cognition,
          label: function (item) {
            return str(item.kind, '认知')
          },
          meta: function (item) {
            return iso(item.at)
          },
        }),
        h(SubRows, {
          title: '行为模式',
          rows: payload.behavior,
          label: function () {
            return ''
          },
        }),
        evolution
          ? h(
              'div',
              { className: 'fsh-meta' },
              '演变：从 v' + num(evolution.fromVersion, num(evolution.firstVersion, 1)) + ' 起 · 已并入 ' +
                num(evolution.observationCount) + ' 条观察 · 新增 ' + arr(evolution.added).length + ' · 掉线 ' + arr(evolution.dropped).length,
            )
          : null,
      )
    }

    function CharacterCard(props) {
      var payload = obj(props.payload)
      var info = obj(props.info) || {}
      if (!payload) {
        return h(Card, { title: '性格卡', meta: '还没有这张卡' }, h(Empty, null, '人设包建好之后才会有。'))
      }
      var traits = arr(payload.traits)
      var speech = obj(payload.speech) || {}
      var catchphrases = arr(speech.catchphrases).map(function (row) {
        return typeof row === 'string' ? row : plain(row)
      })
      return h(
        Card,
        { title: '性格卡', meta: 'v' + (info.version ? num(info.version) : '?') },
        traits.length > 0
          ? h(
              'div',
              { className: 'fsh-block' },
              h('div', { className: 'fsh-sub' }, '性格特征 · ' + traits.length + ' 条'),
              h(
                ScrollList,
                null,
                traits.map(function (row, index) {
                  var item = obj(row) || {}
                  return h(
                    'div',
                    { key: str(item.key, 'trait-' + index), className: 'fsh-line' },
                    h(
                      'div',
                      { className: 'fsh-row' },
                      h('span', { className: 'fsh-tag' }, str(item.dim, '特征')),
                      h('span', { className: 'fsh-meta' }, '强度 ' + num(item.strength)),
                    ),
                    h('div', { className: 'fsh-text' }, str(item.text, '（空）')),
                    h(Bar, { value: item.strength }),
                  )
                }),
              ),
            )
          : h(Empty, null, '没有性格特征。'),
        h(SubRows, {
          title: '情绪倾向',
          rows: payload.emotions,
          label: function (item) {
            return str(item.trigger, '触发')
          },
          meta: function (item) {
            return item.strength ? '强度 ' + num(item.strength) : ''
          },
          text: function (item) {
            return str(item.response, '（空）')
          },
        }),
        h(
          'div',
          { className: 'fsh-block' },
          h('div', { className: 'fsh-sub' }, '交流习惯'),
          h(Kv, { label: '句长' }, speech.sentenceLength ? '一句约 ' + num(speech.sentenceLength, 0) + ' 字' : '没记'),
          h(Kv, { label: '语气' }, str(speech.style, '没记')),
          h(Kv, { label: '标点' }, str(speech.punctuation, '没记')),
          h(Kv, { label: '分条' }, '一次最多 ' + num(speech.maxParts, 4) + ' 条'),
          h(Kv, { label: '口头禅' }, catchphrases.length > 0 ? catchphrases.join(' / ') : '没记'),
        ),
        h(SubRows, {
          title: '决策倾向',
          rows: payload.decisions,
          label: function (item) {
            return str(item.kind, '倾向')
          },
          text: function (item) {
            return str(item.rule, '（空）')
          },
        }),
      )
    }

    function chainKindName(kind) {
      if (kind === 'memory') return '记忆卡'
      if (kind === 'persona') return '人格卡'
      if (kind === 'character') return '性格卡'
      return kind
    }

    function VerifyCard(props) {
      var raw = props.verify
      var verify = obj(raw)
      if (!verify) {
        return h(Card, { title: '封存链校验', meta: '读不到' }, h(Note, { tone: 'err' }, '校验接口读不到：' + (str(props.bad) || '未知原因')))
      }
      var chains = obj(verify.chains) || {}
      var audit = obj(verify.audit) || {}
      var dead = obj(props.dead)
      var overall = verify.ok === true
      var kinds = ['memory', 'persona', 'character']
      var chainRows = kinds.filter(function (kind) {
        return obj(chains[kind]) !== null
      })
      var chainReason = str(verify.reason)
      if (chainRows.length === 0) {
        return h(
          Card,
          { title: '封存链校验', meta: '还没有链' },
          h(Note, { tone: 'err' }, '校验没能跑起来：' + reasonText(chainReason || 'no-pack')),
          h('div', { className: 'fsh-meta' }, '三条卡片链都要有卡片之后才会出现。'),
        )
      }
      return h(
        Card,
        {
          title: '封存链校验',
          meta: overall ? '三条卡片链 + 审计链都对得上' : '有链对不上',
          extra: h(Chip, { tone: overall ? 'ok' : 'bad' }, overall ? '校验通过' : '校验失败'),
        },
        h(
          ScrollList,
          null,
          kinds.map(function (kind) {
            var row = obj(chains[kind]) || {}
            var ok = row.ok === true
            return h(
              'div',
              { key: kind, className: 'fsh-line' },
              h(
                'div',
                { className: 'fsh-row' },
                h('span', { className: 'fsh-text', style: { fontWeight: 500 } }, chainKindName(kind)),
                h(Chip, { tone: ok ? 'ok' : row.ok === false ? 'bad' : 'muted' }, ok ? '封条对得上' : row.ok === false ? '封条对不上' : '没有链'),
                h('span', { className: 'fsh-meta' }, row.count !== undefined ? num(row.count) + ' 版' : ''),
              ),
              ok
                ? h('div', { className: 'fsh-meta' }, row.head ? '链头自洽' : '自洽')
                : h(
                    'div',
                    { className: 'fsh-meta' },
                    '原因：' + reasonText(row.reason) + (row.version ? ' · 版本 v' + num(row.version) : ''),
                  ),
              row.head ? h('div', { className: 'fsh-code' }, 'head ' + String(row.head).slice(0, 40)) : null,
            )
          }),
        ),
        h(
          'div',
          { className: 'fsh-line' },
          h(
            'div',
            { className: 'fsh-row' },
            h('span', { className: 'fsh-text', style: { fontWeight: 500 } }, '审计链'),
            h(Chip, { tone: audit.ok === true ? 'ok' : audit.ok === false ? 'bad' : 'muted' }, audit.ok === true ? '对得上' : audit.ok === false ? '对不上' : '没有审计链'),
          ),
          h('div', { className: 'fsh-meta' }, audit.ok === true ? 'hash 链自洽' : '原因：' + reasonText(audit.reason)),
        ),
        dead
          ? h(
              Note,
              { tone: 'err' },
              '检测到死档：' + chainKindName(str(dead.kind, '?')) + ' v' + num(dead.version) +
                '（' + reasonText(dead.reason) + '）。读写都停了，原文件没有被覆盖。',
            )
          : null,
        h('div', { className: 'fsh-meta' }, '封条只算 {schema,kind,version,createdAt,prev,prevHash,payload}；手改卡片会被复算成死档。'),
      )
    }

    // =====================================================================
    // 8. 写控件：读取大肥鱼
    // =====================================================================

    function ReadFishCard(props) {
      var state = useState({ busy: false, msg: null, tone: null })
      var view = state[0]
      var setView = state[1]

      var raw = props.data
      var data = obj(raw) || {}
      var bad = badText(raw)
      var cursor = obj(data.cursor) || {}
      var source = obj(data.source) || {}
      var enabled = data.enabled === true
      var file = str(data.file)
      var interval = minutesText(num(data.intervalMs, 900000))

      function readNow() {
        if (view.busy || !enabled) return
        setView({ busy: true, msg: null, tone: null })
        postJson('/read-fish', {})
          .then(function (result) {
            var res = obj(result) || {}
            if (res.ok === false) {
              setView({ busy: false, tone: 'err', msg: '没读成：' + reasonText(res.reason) })
              return
            }
            setView({
              busy: false,
              tone: 'ok',
              msg:
                '这次读进 ' + num(res.read) + ' 条，入库 ' + num(res.imported) + ' 条，跳过 ' + num(res.skipped) +
                ' 条' + (num(res.noise) > 0 ? '（其中噪声 ' + num(res.noise) + ' 条）' : ''),
            })
            if (props.onChanged) props.onChanged()
          })
          .catch(function (error) {
            setView({ busy: false, tone: 'err', msg: '没读成：' + failText(error) })
          })
      }

      return h(
        Card,
        { title: '读取大肥鱼', meta: enabled ? (num(cursor.imported) > 0 ? '累计入库 ' + num(cursor.imported) + ' 条' : '还没读过') : '未配置' },
        bad ? h(Note, { tone: 'err' }, '读不到大肥鱼状态：' + bad) : null,
        h(Kv, { label: '源文件' }, file || '未配置（fishSourceFile 留空）'),
        h(
          Kv,
          { label: '文件状态' },
          source.exists === true
            ? bytesText(source.size) + ' · 最后修改 ' + iso(source.modifiedAt)
            : enabled
              ? '读不到这个文件'
              : '未配置',
        ),
        h(Kv, { label: '上次读取' }, cursor.lastRunAt ? iso(cursor.lastRunAt) : '还没读过'),
        h(
          Kv,
          { label: '游标' },
          '第 ' + num(cursor.offset) + ' 字节 · 已入库 ' + num(cursor.imported) + ' 条 · 跳过 ' + num(cursor.skipped) + ' 条',
        ),
        h(
          'div',
          { className: 'fsh-row' },
          h(Btn, { primary: true, onClick: readNow, disabled: view.busy || !enabled }, view.busy ? '读取中…' : '立刻读一次'),
          h('span', { className: 'fsh-meta' }, enabled ? '每 ' + interval + ' 分钟自动读一次（只读源文件，不写它）' : '读大肥鱼没配置，先去 cordis 里填 fishSourceFile。'),
        ),
        view.msg ? h(Note, { tone: view.tone === 'err' ? 'err' : 'ok' }, view.msg) : null,
      )
    }

    // =====================================================================
    // 9. 写控件：回收站 / 旧数据迁移 / 最高指令
    // =====================================================================

    function TrashCard(props) {
      var state = useState({ busy: false, msg: null, tone: null })
      var view = state[0]
      var setView = state[1]

      var raw = props.data
      var data = obj(raw) || {}
      var bad = badText(raw)
      var count = num(data.count)
      if (count <= 0 && !bad) return null
      var entries = arr(data.entries).slice(0, 6)

      function purge() {
        if (view.busy) return
        if (typeof window !== 'undefined' && window.confirm && !window.confirm('清空回收站？' + count + ' 个被删的人设包会被彻底删除，不能恢复。')) return
        setView({ busy: true, msg: null, tone: null })
        postJson('/trash/purge', {})
          .then(function (result) {
            var res = obj(result) || {}
            if (res.ok === false) {
              setView({ busy: false, tone: 'err', msg: '清空没成：' + reasonText(res.reason) })
              return
            }
            setView({ busy: false, tone: 'ok', msg: '清空了 ' + num(res.removed) + ' 个。' })
            if (props.onChanged) props.onChanged()
          })
          .catch(function (error) {
            setView({ busy: false, tone: 'err', msg: '清空没成：' + failText(error) })
          })
      }

      return h(
        Card,
        { title: '回收站', meta: count + ' 个 · ' + bytesText(data.bytes) + (data.oldestAt ? ' · 最早 ' + iso(data.oldestAt) : '') },
        bad ? h(Note, { tone: 'err' }, '读不到回收站：' + bad) : null,
        entries.length > 0
          ? h(
              ScrollList,
              null,
              entries.map(function (entry, index) {
                var item = obj(entry) || {}
                return h(
                  'div',
                  { key: str(item.name, 'entry-' + index), className: 'fsh-line' },
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h('span', { className: 'fsh-text' }, str(item.name, '（无名）')),
                    h('span', { className: 'fsh-meta', style: { marginLeft: 'auto' } }, bytesText(item.bytes) + ' · ' + iso(item.at)),
                  ),
                )
              }),
            )
          : null,
        h(
          'div',
          { className: 'fsh-row' },
          h(Btn, { onClick: purge, disabled: view.busy }, view.busy ? '保存中…' : '清空回收站'),
          h('span', { className: 'fsh-meta' }, '删掉的人设包停在这儿；清空之后就真没了。'),
        ),
        h('div', { className: 'fsh-meta' }, '目录：' + str(data.dir, '—')),
        view.msg ? h(Note, { tone: view.tone === 'err' ? 'err' : 'ok' }, view.msg) : null,
      )
    }

    function MigrateCard(props) {
      var state = useState({ scanning: false, busyId: '', scan: null, error: null, msg: null })
      var view = state[0]
      var setView = state[1]

      function scan() {
        if (view.scanning) return
        setView(merge(view, { scanning: true, error: null, msg: null }))
        getJson('/migrate/scan')
          .then(function (data) {
            setView(merge(view, { scanning: false, scan: data, error: null }))
          })
          .catch(function (error) {
            setView(merge(view, { scanning: false, error: failText(error) }))
          })
      }

      function importOne(id, label) {
        if (view.busyId) return
        setView(merge(view, { busyId: id, error: null, msg: null }))
        postJson('/migrate', { id: id })
          .then(function (result) {
            var res = obj(result) || {}
            if (res.ok === false) {
              setView(merge(view, { busyId: '', error: reasonText(res.reason), msg: null }))
              return
            }
            var pack = obj(res.pack) || {}
            setView({
              scanning: false,
              busyId: '',
              scan: null,
              error: null,
              msg: '导入成了一套新包：' + str(pack.name, str(label, id)) + '。想用就到上面切过去。',
            })
            if (props.onChanged) props.onChanged()
          })
          .catch(function (error) {
            setView(merge(view, { busyId: '', error: failText(error), msg: null }))
          })
      }

      var candidates = arr(obj(view.scan) && view.scan.candidates)

      return h(
        Card,
        {
          title: '旧数据迁移',
          meta: view.scan ? '候选 ' + candidates.length + ' 个' : '还没扫描',
          extra: h(Btn, { onClick: scan, disabled: view.scanning }, view.scanning ? '读取中…' : view.scan ? '重新扫描' : '扫描旧数据'),
        },
        h(
          'div',
          { className: 'fsh-meta' },
          '扫 surfcore-port 的人设、surfcore 的角色包、self-core 的投影 md。SQLite 库不解析，只有库的会标成导不了。导入一律新建人设包，不动现有的。',
        ),
        view.scan && candidates.length === 0 ? h(Empty, null, '没发现可迁移的旧数据。') : null,
        candidates.length > 0
          ? h(
              ScrollList,
              null,
              candidates.map(function (candidate, index) {
                var item = obj(candidate) || {}
                var id = str(item.id)
                var importable = item.importable === true
                return h(
                  'div',
                  { key: id || 'cand-' + index, className: 'fsh-pack' + (importable ? '' : ' off') },
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h('span', { className: 'fsh-text', style: { fontWeight: 500 } }, str(item.label, str(item.kind, '旧数据'))),
                    h(Chip, { tone: importable ? 'ok' : 'muted' }, importable ? '可导入' : '导不了'),
                  ),
                  h(
                    'div',
                    { className: 'fsh-meta' },
                    '人设 ' + num(item.personaChars) + ' 字 · 旧记忆 ' + num(item.memoryCount) + ' 条 · ' + bytesText(item.bytes),
                  ),
                  h('div', { className: 'fsh-meta' }, importable ? str(item.note) : '禁用原因：' + str(item.note, '这份旧数据没有可读的人设正文。')),
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h(
                      Btn,
                      {
                        primary: importable,
                        disabled: Boolean(view.busyId) || !importable,
                        onClick: function () {
                          importOne(id, str(item.label))
                        },
                      },
                      view.busyId === id ? '保存中…' : '导入',
                    ),
                  ),
                )
              }),
            )
          : null,
        view.error ? h(Note, { tone: 'err' }, view.error) : null,
        view.msg ? h(Note, { tone: 'ok' }, view.msg) : null,
      )
    }

    function AgentsCard(props) {
      var state = useState({ busy: false, msg: null, tone: null })
      var view = state[0]
      var setView = state[1]

      var raw = props.agents
      var data = obj(raw) || {}
      var bad = badText(raw)
      var file = str(data.file)
      var configured = data.configured === true

      function rebuild() {
        if (view.busy) return
        setView({ busy: true, msg: null, tone: null })
        postJson('/agents/rebuild', {})
          .then(function (result) {
            var res = obj(result) || {}
            if (res.ok === false) {
              setView({ busy: false, tone: 'err', msg: '没写成：' + reasonText(res.reason) })
              return
            }
            setView({
              busy: false,
              tone: 'ok',
              msg: '写好了：' + num(res.chars) + ' 字' + (res.changed ? '（这次有改动）' : '（内容没变）') + '。',
            })
            if (props.onChanged) props.onChanged()
          })
          .catch(function (error) {
            setView({ busy: false, tone: 'err', msg: '没写成：' + failText(error) })
          })
      }

      return h(
        Card,
        {
          title: 'AGENTS.md 最高指令',
          meta: configured ? '只替换标记之间那段' : '未配置',
          extra: h(Btn, { primary: true, onClick: rebuild, disabled: view.busy || !file }, view.busy ? '保存中…' : '重建最高指令'),
        },
        bad ? h(Note, { tone: 'err' }, '读不到 AGENTS.md 状态：' + bad) : null,
        h(Kv, { label: '文件' }, file || '未配置（agentsFile 留空 = 关闭）'),
        configured
          ? h(
              Kv,
              { label: '状态' },
              (data.exists === true ? '文件在' : '文件不在') + ' · ' + (data.hasBlock === true ? '已有最高指令块' : '没有最高指令块') + ' · ' + num(data.chars) + ' 字',
            )
          : null,
        props.preview ? h('div', { className: 'fsh-sub' }, '预览（只读）') : null,
        props.preview ? h('pre', { className: 'fsh-pre' }, str(data.preview, '（还没有可预览的内容）')) : null,
        h('div', { className: 'fsh-meta' }, '只改写 <!-- fish-memory:begin --> 与 <!-- fish-memory:end --> 之间那段；标记外一个字不动，写前留 .bak。'),
        view.msg ? h(Note, { tone: view.tone === 'err' ? 'err' : 'ok' }, view.msg) : null,
      )
    }

    // =====================================================================
    // 10. 第一页：鱼的记忆
    // =====================================================================

    function FishPage() {
      var state = useState({
        loading: true,
        error: null,
        status: null,
        packs: null,
        verify: null,
        cards: null,
        trash: null,
        readFish: null,
        agents: null,
      })
      var view = state[0]
      var setView = state[1]

      function patch(next) {
        setView(function (prev) {
          return merge(prev, next)
        })
      }

      function load() {
        patch({ loading: true, error: null })
        Promise.all([
          getJson('/status'),
          softGet('/packs'),
          softGet('/verify'),
          softGet('/cards'),
          softGet('/trash'),
          softGet('/read-fish'),
          softGet('/agents'),
        ])
          .then(function (results) {
            setView({
              loading: false,
              error: null,
              status: results[0],
              packs: results[1],
              verify: results[2],
              cards: results[3],
              trash: results[4],
              readFish: results[5],
              agents: results[6],
            })
          })
          .catch(function (error) {
            patch({ loading: false, error: errorText(error) })
          })
      }

      useEffect(function () {
        load()
      }, [])

      // ---- 所有 status 字段在这里统一判空 --------------------------------
      var status = obj(view.status)
      var packsData = obj(view.packs)
      var packs = packsData ? arr(packsData.packs) : []
      if (packs.length === 0 && status) packs = arr(status.packs)
      var activeId = packsData && typeof packsData.active === 'string' ? packsData.active : ''
      if (!activeId) {
        for (var index = 0; index < packs.length; index += 1) {
          var candidate = obj(packs[index])
          if (candidate && candidate.active === true) {
            activeId = str(candidate.id)
            break
          }
        }
      }

      var initialized = Boolean(status && status.initialized) || packs.length > 0
      var pack = obj(status && status.pack)
      var packName = pack ? str(pack.name) || str(pack.id) : ''
      var verify = obj(view.verify) || {}
      // 校验接口「读不到 / 没有包」不等于「校验失败」，别把请求失败画成红徽章
      var verifyReachable =
        verify.ok !== undefined && str(verify.reason) !== 'fetch-failed' && str(verify.reason) !== 'no-pack'
      var verifyOk = verifyReachable && typeof verify.ok === 'boolean' ? verify.ok : status && typeof status.verified === 'boolean' ? status.verified : null
      var dead = obj(status && status.dead) || obj(verify.dead)
      var cycle = obj(status && status.cycle) || {}
      var policy = obj(status && status.policy) || {}
      var memory = obj(status && status.memory)
      var cardInfo = obj(status && status.cards) || {}
      var cardsEnvelope = obj(view.cards)
      var cards = cardsEnvelope && obj(cardsEnvelope.cards) ? cardsEnvelope.cards : {}
      var personaPayload = obj(obj(cards.persona) && cards.persona.payload)
      var characterPayload = obj(obj(cards.character) && cards.character.payload)
      var readFishData = obj(view.readFish) || obj(status && status.readFish) || null
      var agentsData = obj(view.agents) || obj(status && status.agents) || null
      var trashData = obj(view.trash)
      var currentPack = Boolean(initialized)
      var packsBad = badText(view.packs)
      var verifyBad = badText(view.verify)
      var cardsBad = badText(view.cards)
      var agentsBad = badText(view.agents)

      var head = h(
        'div',
        { className: 'fsh-head' },
        h('span', { className: 'fsh-title' }, '鱼的记忆'),
        status ? h(Chip, { tone: initialized ? 'ok' : 'muted' }, initialized ? '已封存' : '未初始化') : null,
        packName ? h(Chip, null, '当前包 ' + packName) : null,
        status
          ? h(Chip, { tone: verifyOk === false ? 'bad' : verifyOk === true ? 'ok' : 'muted' }, verifyOk === false ? '校验失败' : verifyOk === true ? '校验通过' : '校验未知')
          : null,
        dead ? h(Chip, { tone: 'bad' }, '死档') : null,
        h(Chip, { tone: 'muted' }, '只读'),
        h(Btn, { onClick: load, disabled: view.loading }, view.loading ? '读取中…' : '刷新'),
      )

      var body = []
      body.push(
        h(PacksCard, {
          key: 'packs',
          packs: packs,
          activeId: activeId,
          initialized: initialized,
          listBad: packsBad,
          onChanged: load,
        }),
      )

      if (view.error) {
        body.push(h(Note, { key: 'load-error', tone: 'err' }, '读不到状态：' + view.error))
      }

      if (currentPack) {
        body.push(h(CycleCard, { key: 'cycle', cycle: cycle, policy: policy, memory: memory }))
        body.push(h(MemoryCard, { key: 'memory', memory: memory, info: obj(cardInfo.memory) }))
        if (cardsBad) body.push(h(Note, { key: 'cards-bad', tone: 'err' }, '读不到卡片内容：' + cardsBad))
        body.push(h(PersonaCard, { key: 'persona', payload: personaPayload, info: obj(cardInfo.persona) }))
        body.push(h(CharacterCard, { key: 'character', payload: characterPayload, info: obj(cardInfo.character) }))
        body.push(h(VerifyCard, { key: 'verify', verify: view.verify, bad: verifyBad, dead: dead }))
        body.push(h(ReadFishCard, { key: 'readfish', data: readFishData, onChanged: load }))
      }

      if (trashData && num(trashData.count) > 0) {
        body.push(h(TrashCard, { key: 'trash', data: view.trash, onChanged: load }))
      } else if (badText(view.trash)) {
        body.push(h(Note, { key: 'trash-bad', tone: 'err' }, '回收站读不到：' + badText(view.trash)))
      }

      body.push(h(MigrateCard, { key: 'migrate', onChanged: load }))

      if (currentPack) {
        body.push(h(AgentsCard, { key: 'agents', agents: agentsData, preview: false, onChanged: load }))
        if (agentsBad) body.push(h(Note, { key: 'agents-bad', tone: 'err' }, '读不到 AGENTS.md 状态：' + agentsBad))
      }

      body.push(
        h(
          'div',
          { key: 'footer', className: 'fsh-note' },
          '卡片本身永远不可改：写入只走记忆角色的 fish_revise，手改文件会被复算成死档。' +
            '这一页能动的只有「用哪套人设」和上面列出的几个写入口，都不碰已封存的卡片内容。' +
            '记忆怎么分层、逐字回溯、审计流、热度话题、最高指令，都在旁边的「鱼的记忆 · 记忆系统」页。',
        ),
      )

      if (!status && !view.error) {
        return h('div', { className: 'fsh-root' }, head, h('div', { className: 'fsh-note' }, '正在读取封存状态…'))
      }

      return h('div', { className: 'fsh-root' }, head, body)
    }

    // =====================================================================
    // 11. 第二页：鱼的记忆 · 记忆系统（只读 + 三处审批写口）
    // =====================================================================

    function LayersCard(props) {
      var raw = props.data
      var data = obj(raw)
      var bad = badText(raw)
      if (!data) {
        return h(Card, { title: '四层分布', meta: '读不到' }, h(Note, { tone: 'err' }, '四层分布读不到：' + (bad || '未知原因')))
      }
      var stats = obj(data.stats) || {}
      var l1 = arr(data.L1)
      var l2 = arr(data.L2)
      var l0 = arr(data.L0)
      var l3 = obj(stats.L3) || {}
      var l1Count = num(obj(stats.L1) && stats.L1.count, l1.length)
      var l2Count = num(obj(stats.L2) && stats.L2.count, l2.length)
      var l0Count = num(obj(stats.L0) && stats.L0.count, l0.length)
      return h(
        Card,
        { title: '四层分布', meta: 'L1 ' + l1Count + ' · L2 ' + l2Count + ' · L0 ' + l0Count + ' · L3 ' + num(l3.files) + ' 份' },
        bad ? h(Note, { tone: 'err' }, '读不到四层分布：' + bad) : null,
        h(
          'div',
          { className: 'fsh-grid' },
          h(Cell, { label: 'L1 常驻事实', value: String(l1Count) }),
          h(Cell, { label: 'L2 近期事件', value: String(l2Count) + (stats.L2 && stats.L2.days ? ' / ' + num(stats.L2.days) + ' 天' : '') }),
          h(Cell, { label: 'L0 线索', value: String(l0Count) }),
          h(Cell, { label: 'L3 归档', value: String(num(l3.files)) + ' 份' }),
        ),
        h(
          'div',
          { className: 'fsh-block' },
          h('div', { className: 'fsh-sub' }, 'L3 归档体积 · ' + bytesText(l3.bytes) + ' / ' + bytesText(l3.quotaBytes)),
          h(Bar, { value: num(l3.quotaRatio) * 100 }),
          h(
            'div',
            { className: 'fsh-meta' },
            '行数 ' + num(l3.lines) + ' · 会话 ' + num(l3.sessions) + ' · 最早 ' + iso(l3.oldestAt) + ' · 最近 ' + iso(l3.newestAt),
          ),
        ),
        h('div', { className: 'fsh-sub' }, 'L1 · 常驻事实'),
        l1.length === 0
          ? h(Empty, null, '没有常驻事实。')
          : h(
              ScrollList,
              null,
              l1.map(function (row, index) {
                var item = obj(row) || {}
                return h(
                  'div',
                  { key: str(item.id, 'l1-' + index), className: 'fsh-line' },
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h('span', { className: 'fsh-tag' }, str(item.field, '事实')),
                    item.pinned ? h(Chip, { tone: 'muted' }, '钉住') : null,
                    h('span', { className: 'fsh-meta', style: { marginLeft: 'auto' } }, '清晰度 ' + num(item.clarity)),
                  ),
                  h('div', { className: 'fsh-text' }, str(item.text, '（空）')),
                )
              }),
            ),
        h('div', { className: 'fsh-sub' }, 'L2 · 近期事件'),
        l2.length === 0
          ? h(Empty, null, '近期没有事件。')
          : h(
              ScrollList,
              null,
              l2.map(function (row, index) {
                var item = obj(row) || {}
                var topics = arr(item.topics).map(function (topic) {
                  return plain(topic)
                })
                return h(
                  'div',
                  { key: str(item.id, 'l2-' + index), className: 'fsh-line' },
                  h('div', { className: 'fsh-text' }, str(item.text, '（空）')),
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h('span', { className: 'fsh-meta' }, iso(item.at) + ' · ' + str(item.source, '未知来源') + ' · 清晰度 ' + num(item.clarity)),
                    topics.length > 0 ? h('span', { className: 'fsh-meta', style: { marginLeft: 'auto' } }, topics.slice(0, 2).join('、')) : null,
                  ),
                )
              }),
            ),
        h('div', { className: 'fsh-sub' }, 'L0 · 线索（只给提示）'),
        l0.length === 0
          ? h(Empty, null, '没有线索。')
          : h(
              ScrollList,
              null,
              l0.map(function (row, index) {
                var item = obj(row) || {}
                return h(
                  'div',
                  { key: str(item.id, 'l0-' + index), className: 'fsh-line' },
                  h('div', { className: 'fsh-row' }, h('span', { className: 'fsh-code' }, str(item.id, '—')), h('span', { className: 'fsh-meta' }, '清晰度 ' + num(item.clarity))),
                  h('div', { className: 'fsh-text' }, str(item.hint, '（空）')),
                )
              }),
            ),
        h('div', { className: 'fsh-meta' }, 'L3 的正文一个字都不进上下文，只有「逐字回溯」会去捞原文。'),
      )
    }

    function VerbatimCard() {
      var state = useState({ q: '', busy: false, result: null, error: null })
      var view = state[0]
      var setView = state[1]

      function search() {
        if (view.busy) return
        var query = String(view.q || '').trim()
        if (!query) {
          setView({ q: view.q, busy: false, result: null, error: '先写一个词再搜。' })
          return
        }
        setView({ q: view.q, busy: true, result: view.result, error: null })
        getJson('/verbatim?q=' + encodeURIComponent(query) + '&limit=8')
          .then(function (data) {
            setView({ q: view.q, busy: false, result: data, error: null })
          })
          .catch(function (error) {
            setView({ q: view.q, busy: false, result: null, error: failText(error) })
          })
      }

      var result = obj(view.result)
      var hits = result ? arr(result.hits) : []

      return h(
        Card,
        { title: '逐字回溯', meta: result ? '命中 ' + num(result.total) + ' 条 · 扫了 ' + num(result.scanned) + ' 行' : 'L3 原文检索（只读）' },
        h(
          'div',
          { className: 'fsh-row' },
          h('input', {
            className: 'fsh-input',
            style: { flex: '1 1 220px' },
            placeholder: '要找回的原话，一个词也行',
            value: view.q,
            disabled: view.busy,
            onChange: function (event) {
              setView(merge(view, { q: event.target.value }))
            },
            onKeyDown: function (event) {
              if (event && event.key === 'Enter') search()
            },
          }),
          h(Btn, { primary: true, onClick: search, disabled: view.busy }, view.busy ? '读取中…' : '搜索'),
        ),
        view.error ? h(Note, { tone: 'err' }, view.error) : null,
        result && hits.length === 0 ? h(Empty, null, '没找到对得上的原话。') : null,
        hits.length > 0
          ? h(
              ScrollList,
              null,
              hits.map(function (hit, index) {
                var item = obj(hit) || {}
                return h(
                  'div',
                  { key: str(item.id, 'hit-' + index), className: 'fsh-line' },
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h('span', { className: 'fsh-tag' }, roleText(item.role)),
                    h('span', { className: 'fsh-meta' }, iso(item.at)),
                    h('span', { className: 'fsh-meta', style: { marginLeft: 'auto' } }, '相关度 ' + num(item.score)),
                  ),
                  h('div', { className: 'fsh-text' }, str(item.text, '（空）')),
                )
              }),
            )
          : null,
        h('div', { className: 'fsh-meta' }, '逐字原文来自 L3 归档（按字节追加，超配额按段删到 90%）。'),
      )
    }

    function AuditCard(props) {
      var raw = props.data
      var data = obj(raw) || {}
      var bad = badText(raw)
      var rows = arr(data.rows)
      return h(
        Card,
        { title: '审计流', meta: '最近 ' + rows.length + ' 条 · 只记元数据' },
        bad ? h(Note, { tone: 'err' }, '读不到审计流：' + bad) : null,
        rows.length === 0
          ? h(Empty, null, '还没有动作。')
          : h(
              ScrollList,
              null,
              rows.map(function (row, index) {
                var item = obj(row) || {}
                var failed = item.ok === false || Boolean(item.error)
                return h(
                  'div',
                  { key: 'audit-' + index, className: 'fsh-line' },
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h(Chip, { tone: failed ? 'bad' : 'muted' }, str(item.kind, '动作')),
                    h('span', { className: 'fsh-text', style: { fontWeight: 500 } }, str(item.action, '（无动作名）')),
                    h('span', { className: 'fsh-meta', style: { marginLeft: 'auto' } }, iso(item.at) + (item.agoText ? ' · ' + plain(item.agoText) : '')),
                  ),
                  h('div', { className: 'fsh-text' }, str(item.digest, '（没有摘要）')),
                  item.error ? h('div', { className: 'fsh-meta', style: { color: 'rgba(220,90,90,.9)' } }, '错误：' + plain(item.error)) : null,
                  str(item.tool) ? h('div', { className: 'fsh-meta' }, '工具：' + str(item.tool)) : null,
                )
              }),
            ),
        h('div', { className: 'fsh-meta' }, 'AUDIT.log 每行一条 JSON，hash 链；与 audit.jsonl 并存。'),
      )
    }

    function TopicsCard(props) {
      var raw = props.data
      var data = obj(raw) || {}
      var bad = badText(raw)
      var top = arr(data.top)
      return h(
        Card,
        { title: '热度话题', meta: top.length + ' 个 · 共 ' + num(data.size) + ' 个候补' },
        bad ? h(Note, { tone: 'err' }, '读不到热度话题：' + bad) : null,
        top.length === 0
          ? h(Empty, null, '还没有话题。')
          : h(
              ScrollList,
              null,
              top.map(function (row, index) {
                var item = obj(row) || {}
                var eventIds = arr(item.eventIds)
                return h(
                  'div',
                  { key: str(item.topic, 'topic-' + index), className: 'fsh-line' },
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h('span', { className: 'fsh-meta', style: { minWidth: '18px' } }, '#' + (index + 1)),
                    h('span', { className: 'fsh-text', style: { fontWeight: 500 } }, str(item.topic, '（空话题）')),
                    h('span', { className: 'fsh-meta', style: { marginLeft: 'auto' } }, '分 ' + num(item.score) + ' · 命中 ' + num(item.hits)),
                  ),
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h('span', { className: 'fsh-meta' }, 'TTL ' + ttlText(item.ttlMs) + ' · 关联事件 ' + eventIds.length + ' 条'),
                    h('span', { className: 'fsh-meta', style: { marginLeft: 'auto' } }, '最近 ' + iso(item.lastAt)),
                  ),
                )
              }),
            ),
        h('div', { className: 'fsh-meta' }, '本地 ZSET 语义：分数可加、每个话题独立过期、话题能联想到事件 id。'),
      )
    }

    function ChangesCard(props) {
      var state = useState({ busy: '', msg: null, tone: null })
      var view = state[0]
      var setView = state[1]

      var raw = props.data
      var data = obj(raw) || {}
      var bad = badText(raw)
      var items = arr(data.items)
      var pending = num(data.pending)
      var total = num(data.total, items.length)
      var contract = obj(props.contract) || {}
      var contractLine = ''
      if (contract.ok === false) {
        contractLine = '契约层状态读不到：' + badText(contract)
      } else if (contract.version || contract.contract) {
        contractLine = '契约 ' + plain(contract.version || contract.contract) + (typeof contract.packId === 'string' ? ' · 包 ' + contract.packId : '')
      }

      function decide(id, approve) {
        if (view.busy) return
        setView({ busy: 'decide:' + id, msg: null, tone: null })
        postJson('/contract/changes/decide', { id: id, approve: approve })
          .then(function (result) {
            var res = obj(result) || {}
            if (res.ok === false) {
              setView({ busy: '', msg: reasonText(res.reason), tone: 'err' })
              return
            }
            setView({
              busy: '',
              tone: 'ok',
              msg: approve ? '批准了。人格卡不会自动改，要点「落地」才会生成新版本。' : '拒绝了，申请记录还在。',
            })
            if (props.onChanged) props.onChanged()
          })
          .catch(function (error) {
            setView({ busy: '', msg: failText(error), tone: 'err' })
          })
      }

      function apply(id) {
        if (view.busy) return
        setView({ busy: 'apply:' + id, msg: null, tone: null })
        postJson('/contract/apply', { id: id })
          .then(function (result) {
            var res = obj(result) || {}
            if (res.ok === false) {
              setView({ busy: '', msg: reasonText(res.reason), tone: 'err' })
              return
            }
            var card = obj(res.card) || {}
            setView({
              busy: '',
              tone: 'ok',
              msg: '落地了：' + (card.kind ? chainKindName(str(card.kind)) + ' ' : '') + (card.newVersion ? 'v' + num(card.newVersion) : '新版本') + '（已封存）。',
            })
            if (props.onChanged) props.onChanged()
          })
          .catch(function (error) {
            setView({ busy: '', msg: failText(error), tone: 'err' })
          })
      }

      return h(
        Card,
        { title: '人格变更申请', meta: '共 ' + total + ' 条 · 待批准 ' + pending },
        bad ? h(Note, { tone: 'err' }, '读不到变更申请：' + bad) : null,
        contractLine ? h('div', { className: 'fsh-meta' }, contractLine) : null,
        items.length === 0
          ? h(Empty, null, '还没有人格变更申请。')
          : h(
              ScrollList,
              null,
              items.map(function (item, index) {
                var row = obj(item) || {}
                var id = str(row.id)
                var stateText = String(row.state || '')
                var changeText = ''
                if (row.change) {
                  try {
                    changeText = JSON.stringify(row.change)
                  } catch (error) {
                    changeText = '[change]'
                  }
                }
                return h(
                  'div',
                  { key: id || 'change-' + index, className: 'fsh-line' },
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h(Chip, { tone: stateText === 'pending' ? 'warn' : stateText === 'approved' || stateText === 'applied' ? 'ok' : 'muted' }, changeStateText(stateText)),
                    h('span', { className: 'fsh-tag' }, '目标 ' + str(row.target, '—')),
                    h('span', { className: 'fsh-meta', style: { marginLeft: 'auto' } }, iso(row.created_at)),
                  ),
                  h('div', { className: 'fsh-text' }, str(row.reason, '（没写原因）')),
                  changeText
                    ? h('div', { className: 'fsh-code' }, changeText.length > 260 ? changeText.slice(0, 260) + '…' : changeText)
                    : null,
                  h(
                    'div',
                    { className: 'fsh-row' },
                    stateText === 'pending'
                      ? h(Btn, { primary: true, onClick: function () { decide(id, true) }, disabled: Boolean(view.busy) }, view.busy === 'decide:' + id ? '保存中…' : '批准')
                      : null,
                    stateText === 'pending'
                      ? h(Btn, { onClick: function () { decide(id, false) }, disabled: Boolean(view.busy) }, '拒绝')
                      : null,
                    stateText === 'approved'
                      ? h(Btn, { primary: true, onClick: function () { apply(id) }, disabled: Boolean(view.busy) }, view.busy === 'apply:' + id ? '保存中…' : '落地')
                      : null,
                    row.applied ? h('span', { className: 'fsh-meta' }, row.applied_version ? '已落地 v' + num(row.applied_version) : '已落地') : null,
                  ),
                )
              }),
            ),
        h('div', { className: 'fsh-meta' }, '批准只改状态并留审计；「落地」才会按 change 生成新的封存版本。'),
        view.msg ? h(Note, { tone: view.tone === 'err' ? 'err' : 'ok' }, view.msg) : null,
      )
    }

    function CrossCard(props) {
      var state = useState({ busy: '', msg: null, tone: null, token: null })
      var view = state[0]
      var setView = state[1]

      var raw = props.data
      var data = obj(raw) || {}
      var bad = badText(raw)
      var pending = arr(data.pending)
      var tokens = arr(data.tokens)
      var ttl = num(data.ttlMinutes, 10)

      function confirm(id, approve) {
        if (view.busy) return
        setView({ busy: 'confirm:' + id, msg: null, tone: null, token: null })
        postJson('/contract/cross-persona/confirm', { requestId: id, approve: approve })
          .then(function (result) {
            var res = obj(result) || {}
            if (res.ok === false) {
              setView({ busy: '', msg: reasonText(res.reason), tone: 'err', token: null })
              return
            }
            if (approve && typeof res.token === 'string' && res.token) {
              setView({
                busy: '',
                tone: 'ok',
                msg: '发了令牌（' + num(res.ttlMinutes, ttl) + ' 分钟内有效，用一次就废）。',
                token: res.token,
              })
            } else {
              setView({ busy: '', tone: 'ok', msg: '拒绝了。', token: null })
            }
            if (props.onChanged) props.onChanged()
          })
          .catch(function (error) {
            setView({ busy: '', msg: failText(error), tone: 'err', token: null })
          })
      }

      return h(
        Card,
        { title: '跨人格读取申请', meta: '待处理 ' + pending.length + ' · 现存令牌 ' + tokens.length + ' · 一次性 ' + ttl + ' 分钟' },
        bad ? h(Note, { tone: 'err' }, '读不到跨人格申请：' + bad) : null,
        pending.length === 0
          ? h(Empty, null, '没有待处理的申请。')
          : h(
              ScrollList,
              null,
              pending.map(function (item, index) {
                var row = obj(item) || {}
                var id = str(row.id)
                var memoryIds = arr(row.memoryIds)
                return h(
                  'div',
                  { key: id || 'cross-' + index, className: 'fsh-line' },
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h('span', { className: 'fsh-tag' }, '跨人格读取'),
                    h('span', { className: 'fsh-text', style: { fontWeight: 500 } }, str(row.personaId, '?') + ' → ' + str(row.targetPersonaId, '?')),
                    h('span', { className: 'fsh-meta', style: { marginLeft: 'auto' } }, iso(row.createdAt)),
                  ),
                  h('div', { className: 'fsh-meta' }, '理由：' + str(row.reason, '（没写）') + ' · 想读 ' + memoryIds.length + ' 条记忆'),
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h(Btn, { primary: true, onClick: function () { confirm(id, true) }, disabled: Boolean(view.busy) }, view.busy === 'confirm:' + id ? '保存中…' : '发令牌'),
                    h(Btn, { onClick: function () { confirm(id, false) }, disabled: Boolean(view.busy) }, '拒绝'),
                  ),
                )
              }),
            ),
        view.token ? h('div', { className: 'fsh-code' }, '令牌：' + view.token) : null,
        tokens.length > 0
          ? h(
              'div',
              { className: 'fsh-block' },
              h('div', { className: 'fsh-sub' }, '现存令牌'),
              tokens.map(function (item, index) {
                var row = obj(item) || {}
                return h(
                  'div',
                  { key: 'token-' + index, className: 'fsh-line' },
                  h(
                    'div',
                    { className: 'fsh-row' },
                    h('span', { className: 'fsh-text' }, '→ ' + str(row.targetPersonaId, '?')),
                    h('span', { className: 'fsh-meta', style: { marginLeft: 'auto' } }, num(row.expiresInSeconds) + ' 秒后失效'),
                  ),
                )
              }),
            )
          : null,
        h('div', { className: 'fsh-meta' }, '跨人格读取默认拒绝；令牌一次性、10 分钟、重启失效。令牌只在这条提示里出现一次，列表不返回它。'),
        view.msg ? h(Note, { tone: view.tone === 'err' ? 'err' : 'ok' }, view.msg) : null,
      )
    }

    function SystemPage() {
      var state = useState({
        loading: true,
        layers: null,
        audit: null,
        topics: null,
        agents: null,
        changes: null,
        cross: null,
        contract: null,
      })
      var view = state[0]
      var setView = state[1]

      function load() {
        setView(function (prev) {
          return merge(prev, { loading: true })
        })
        Promise.all([
          softGet('/layers'),
          softGet('/audit?limit=20'),
          softGet('/topics?limit=8'),
          softGet('/agents'),
          softGet('/contract/changes'),
          softGet('/contract/cross-persona'),
          softGet('/contract/status'),
        ]).then(function (results) {
          setView({
            loading: false,
            layers: results[0],
            audit: results[1],
            topics: results[2],
            agents: results[3],
            changes: results[4],
            cross: results[5],
            contract: results[6],
          })
        })
      }

      useEffect(function () {
        load()
      }, [])

      var contract = obj(view.contract) || {}
      var packId = typeof contract.packId === 'string' ? contract.packId : ''
      var allBad =
        badText(view.layers) && badText(view.audit) && badText(view.topics) && badText(view.changes) && badText(view.cross)

      var head = h(
        'div',
        { className: 'fsh-head' },
        h('span', { className: 'fsh-title' }, '鱼的记忆 · 记忆系统'),
        packId ? h(Chip, null, '当前包 ' + packId) : null,
        h(Chip, { tone: 'muted' }, '只读'),
        h(Btn, { onClick: load, disabled: view.loading }, view.loading ? '读取中…' : '刷新'),
      )

      var body = [
        h(LayersCard, { key: 'layers', data: view.layers }),
        h(VerbatimCard, { key: 'verbatim' }),
        h(AuditCard, { key: 'audit', data: view.audit }),
        h(TopicsCard, { key: 'topics', data: view.topics }),
        h(ChangesCard, { key: 'changes', data: view.changes, contract: view.contract, onChanged: load }),
        h(CrossCard, { key: 'cross', data: view.cross, onChanged: load }),
        h(AgentsCard, { key: 'agents', agents: view.agents, preview: true, onChanged: load }),
      ]

      if (allBad) {
        body.unshift(h(Note, { key: 'all-bad', tone: 'err' }, '这一页的只读接口都读不到，可能是插件没起来或这个包还没建。先看上面第一页的状态。'))
      }

      body.push(
        h(
          'div',
          { key: 'footer', className: 'fsh-note' },
          '这一页的写操作只有三处：批准/拒绝人格变更、落地已批准的变更、确认跨人格读取并发令牌，' +
            '外加底部「重建最高指令」。卡片内容依然没有编辑框。',
        ),
      )

      return h('div', { className: 'fsh-root' }, head, body)
    }

    // =====================================================================
    // 12. 错误边界：渲染炸了显示一句话，别白屏
    // =====================================================================

    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error: error }
      }

      render() {
        if (this.state.error) {
          return h(
            'div',
            { className: 'fsh-root' },
            h(Note, { tone: 'err' }, '页面渲染出错：' + errorText(this.state.error)),
            h('div', { className: 'fsh-meta' }, '刷新一次再试；如果反复出现，看 DSH 日志里这条插件的客户端报错。数据本身没有被改。'),
          )
        }
        return this.props.children
      }
    }

    // =====================================================================
    // 13. 注册：两个 settings.section
    // =====================================================================

    function apply(ctx) {
      ctx.effect(function () {
        var styleId = 'dsh-fish-memory-css'
        if (typeof document !== 'undefined' && document.getElementById(styleId) === null) {
          var tag = document.createElement('style')
          tag.id = styleId
          tag.textContent = CSS
          document.head.appendChild(tag)
        }
        return function () {
          if (typeof document === 'undefined') return
          var el = document.getElementById(styleId)
          if (el !== null && el.parentNode !== null) el.parentNode.removeChild(el)
        }
      }, 'dsh-fish-memory: page styles')

      ctx.slots.inject('settings.section', function () {
        var mainSection = ctx.slots.register(
          {
            name: 'settings.section',
            id: 'fish-memory',
            order: 49,
            label: function () {
              return '鱼的记忆'
            },
          },
          function () {
            return h(Boundary, null, h(FishPage, null))
          },
        )

        var systemSection = ctx.slots.register(
          {
            name: 'settings.section',
            id: 'fish-memory-system',
            order: 50,
            label: function () {
              return '鱼的记忆 · 记忆系统'
            },
          },
          function () {
            return h(Boundary, null, h(SystemPage, null))
          },
        )

        return function () {
          if (typeof mainSection === 'function') mainSection()
          if (typeof systemSection === 'function') systemSection()
        }
      })
    }

    module.exports = {
      name: 'fish-memory-page',
      inject: ['slots'],
      apply: apply,
    }
    return module.exports
  },
})
